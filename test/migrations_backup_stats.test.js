import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { closeDb, getDb, getSetting, initDb, toPlain } from '../server/db.js';
import { createConsistentBackup, verifyDatabaseFile } from '../server/backup.js';
import { resetKeyCacheForTests } from '../server/crypto.js';
import { pruneAndConsolidateChecks } from '../server/monitor.js';
import { computeStats, csvCell, generateStatsCsv } from '../server/stats.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROD_DB_PATH = path.resolve(__dirname, '..', 'data', 'monitor.db');

test('migrations: v1.0 copy migrates cleanly without data loss, auto-allowlists 172.16.2.20, is idempotent, and backup restores cleanly', () => {
  if (!fs.existsSync(PROD_DB_PATH)) {
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-mig-'));
  const copyDbPath = path.join(dir, 'monitor-copy.db');
  // Crear copia consistente de solo lectura del DB real (nunca modificar el original)
  const srcBackup = createConsistentBackup(copyDbPath, { dbPath: PROD_DB_PATH });
  assert.equal(srcBackup.ok, true);

  // Leer conteos originales de la copia antes de migrar
  const preDb = new DatabaseSync(copyDbPath, { readOnly: true });
  const preApis = Number(preDb.prepare('SELECT COUNT(*) AS c FROM apis').get().c);
  const preChecks = Number(preDb.prepare('SELECT COUNT(*) AS c FROM checks').get().c);
  const preIncidents = Number(preDb.prepare('SELECT COUNT(*) AS c FROM incidents').get().c);
  preDb.close();

  process.env.DB_PATH = copyDbPath;
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  resetKeyCacheForTests();

  try {
    // 1. Primera migración
    initDb(3000);
    const db = getDb();
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM apis').get().c), preApis);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM checks').get().c), preChecks);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM incidents').get().c), preIncidents);
    assert.equal(getSetting('demo_seeded'), 'true');
    assert.ok(getSetting('ssrf_allowlist').includes('172.16.2.20'));

    // 2. Segunda ejecución es idempotente
    const migCountBefore = Number(db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c);
    closeDb();
    initDb(3000);
    assert.equal(Number(getDb().prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c), migCountBefore);

    // 3. Respaldo consistente post-migración pasa integridad y FK
    const backupTarget = path.join(dir, 'post-migration-backup.db');
    const bkp = createConsistentBackup(backupTarget, { dbInstance: getDb(), dbPath: copyDbPath });
    assert.equal(bkp.ok, true);
    assert.equal(bkp.integrityOk, true);
    assert.equal(bkp.fkOk, true);
    assert.ok(verifyDatabaseFile(backupTarget).tables.includes('notification_outbox'));

    // 4. Deleting all APIs does NOT regenerate demo APIs
    getDb().prepare('DELETE FROM apis').run();
    closeDb();
    initDb(3000);
    assert.equal(Number(getDb().prepare('SELECT COUNT(*) AS c FROM apis').get().c), 0);
  } finally {
    closeDb();
    resetKeyCacheForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention consolidates old checks into check_rollups before deletion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-roll-'));
  process.env.DB_PATH = path.join(dir, 'roll.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();

  try {
    initDb(3000);
    const db = getDb();
    const nowIso = new Date().toISOString();
    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (name, group_name, url, method, enabled, current_status, created_at, updated_at)
          VALUES ('Old Api', 'Test', 'https://example.com/health', 'GET', 1, 'up', ?, ?)
        `)
        .run(nowIso, nowIso).lastInsertRowid
    );

    const oldTs1 = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const oldTs2 = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000 + 60_000).toISOString();
    db.prepare('INSERT INTO checks (api_id, status, status_code, response_time_ms, checked_at) VALUES (?, ?, ?, ?, ?)').run(
      apiId,
      'up',
      200,
      120,
      oldTs1
    );
    db.prepare('INSERT INTO checks (api_id, status, status_code, response_time_ms, checked_at) VALUES (?, ?, ?, ?, ?)').run(
      apiId,
      'down',
      503,
      300,
      oldTs2
    );

    const res = pruneAndConsolidateChecks({ force: true, retentionDaysOverride: 90 });
    assert.equal(res.consolidated, 2);
    assert.equal(res.deleted, 2);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM checks WHERE api_id = ?').get(apiId).c), 0);

    const rollup = toPlain(db.prepare('SELECT * FROM check_rollups WHERE api_id = ?').get(apiId));
    assert.equal(rollup.total_checks, 2);
    assert.equal(rollup.up_checks, 1);
    assert.equal(rollup.down_checks, 1);
    assert.equal(rollup.latency_min, 120);
    assert.equal(rollup.latency_max, 300);
  } finally {
    closeDb();
    resetKeyCacheForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stats privacy filtering, invalid range rejection, and CSV formula neutralization with BOM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-csv-'));
  process.env.DB_PATH = path.join(dir, 'csv.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();

  try {
    initDb(3000);
    const db = getDb();
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO apis (name, group_name, url, method, is_public, enabled, current_status, created_at, updated_at)
      VALUES ('=CMD|calc', 'Priv', 'http://172.16.2.20:3001/api/salud', 'GET', 1, 1, 'up', ?, ?)
    `).run(nowIso, nowIso);

    db.prepare(`
      INSERT INTO apis (name, group_name, url, method, is_public, enabled, current_status, created_at, updated_at)
      VALUES ('Solo Admin', 'Priv', 'https://admin.internal.local/health', 'GET', 0, 1, 'up', ?, ?)
    `).run(nowIso, nowIso);

    assert.throws(() => computeStats({ range: 'invalid' }), (err) => err.statusCode === 400);
    assert.throws(() => computeStats({ apiId: 'abc' }), (err) => err.statusCode === 400);

    const anonStats = computeStats({ range: '7d', isAuthenticated: false });
    assert.equal(anonStats.byApi.length, 1);
    assert.equal(anonStats.byApi[0].url, 'Endpoint interno (protegido)');

    const adminStats = computeStats({ range: '7d', isAuthenticated: true });
    assert.equal(adminStats.byApi.length, 2);

    const csv = generateStatsCsv(anonStats);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes("'=CMD|calc"));
    assert.equal(csvCell('+1+2'), "'+1+2");
    assert.equal(csvCell(-5), '-5');
  } finally {
    closeDb();
    resetKeyCacheForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
