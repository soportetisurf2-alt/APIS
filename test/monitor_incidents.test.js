import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb, setSettings, toPlain } from '../server/db.js';
import { resetKeyCacheForTests } from '../server/crypto.js';
import { processOutboxOnce, runApiCheck } from '../server/monitor.js';

test('incidents: single open outage, partial vs full recovery, recovery_threshold, concurrency dedupe, and write policy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-mon-'));
  process.env.DB_PATH = path.join(dir, 'mon.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();

  let mockStatus = 200;
  let mockDelayMs = 0;
  let hitCount = 0;

  const mockServer = http.createServer((req, res) => {
    hitCount += 1;
    setTimeout(() => {
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: mockStatus === 200 ? 'ok' : 'error' }));
    }, mockDelayMs);
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(mockPort);
  setSettings({
    ssrf_allowlist: `127.0.0.1:${mockPort}`,
    smtp_mode: 'test',
    default_alert_emails: 'ops@test.local',
    alert_cooldown_minutes: '0',
    degraded_threshold_ms: '250',
    notify_on_recovery: 'true',
  });

  try {
    const db = getDb();
    const nowIso = new Date().toISOString();

    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (
            name, group_name, url, method, expected_status_codes, expected_body_contains,
            timeout_ms, interval_seconds, failure_threshold, recovery_threshold, enabled,
            current_status, created_at, updated_at
          ) VALUES ('Mock GET', 'Test', ?, 'GET', '200', 'json:status=ok', 5000, 60, 2, 2, 1, 'up', ?, ?)
        `)
        .run(`http://127.0.0.1:${mockPort}/health`, nowIso, nowIso).lastInsertRowid
    );

    // 1. Concurrent runApiCheck on same API executes only once
    mockDelayMs = 80;
    const beforeHits = hitCount;
    const [r1, r2] = await Promise.all([
      runApiCheck(apiId, { origin: 'manual' }),
      runApiCheck(apiId, { origin: 'manual' }),
    ]);
    assert.ok(r1 || r2);
    assert.ok(!(r1 && r2), 'Dos checks simultáneos para la misma API no deben ejecutarse a la vez');
    assert.equal(hitCount - beforeHits, 1);

    // 2. up -> down (1st failure, threshold=2 => no incident yet)
    mockDelayMs = 0;
    mockStatus = 503;
    const d1 = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(d1.check.status, 'down');
    assert.equal(d1.check.error_category, 'http_status');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE api_id = ?").get(apiId).c), 0);

    // 3. 2nd consecutive failure opens ONE incident & queues ONE outbox alert
    const d2 = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(d2.incidentEvent, 'opened');
    const d3 = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(d3.incidentEvent, null);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE api_id = ? AND status = 'open'").get(apiId).c), 1);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM notification_outbox WHERE api_id = ? AND event_type = 'down'").get(apiId).c), 1);

    // 4. First degraded response does NOT resolve yet because recovery_threshold=2
    mockStatus = 200;
    mockDelayMs = 320;
    const deg1 = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(deg1.check.status, 'degraded');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE api_id = ? AND status = 'open'").get(apiId).c), 1);

    // 5. Second degraded response resolves with partial_degraded & queues partial_recovery email
    const deg2 = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(deg2.incidentEvent, 'partial_resolved');
    const inc = toPlain(db.prepare('SELECT * FROM incidents WHERE api_id = ? ORDER BY id DESC LIMIT 1').get(apiId));
    assert.equal(inc.status, 'resolved');
    assert.equal(inc.resolution_type, 'partial_degraded');
    assert.equal(inc.recovery_sent, 1);

    const partialEmail = db
      .prepare("SELECT * FROM email_logs WHERE api_id = ? AND event_type = 'partial_recovery'")
      .get(apiId);
    assert.ok(partialEmail, 'Debe registrar correo de recuperación parcial');

    // 6. Write method without authorization is blocked before sending HTTP
    const writeApiId = Number(
      db
        .prepare(`
          INSERT INTO apis (
            name, group_name, url, method, allow_write_method, enabled, current_status, created_at, updated_at
          ) VALUES ('Unsafe POST', 'Test', ?, 'POST', 0, 1, 'pending', ?, ?)
        `)
        .run(`http://127.0.0.1:${mockPort}/mutate`, nowIso, nowIso).lastInsertRowid
    );
    const hitsBeforeWrite = hitCount;
    const blockedRes = await runApiCheck(writeApiId, { origin: 'manual' });
    assert.equal(blockedRes.blocked, true);
    assert.equal(hitCount, hitsBeforeWrite);

    // 7. Failed SMTP leaves outbox failed and does NOT mark alert_sent = 1
    setSettings({ smtp_mode: 'smtp', smtp_host: '', smtp_port: '587' });
    const incFailId = Number(
      db
        .prepare(`
          INSERT INTO incidents (api_id, incident_type, status, started_at, first_failure_at, confirmed_at, failure_reason, alert_sent)
          VALUES (?, 'outage', 'open', ?, ?, ?, 'Falla de prueba', 0)
        `)
        .run(apiId, nowIso, nowIso, nowIso).lastInsertRowid
    );
    db.prepare(`
      INSERT INTO notification_outbox (dedupe_key, api_id, incident_id, event_type, payload_json, status, attempts, max_attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, 'down', '{}', 'pending', 0, 5, ?, ?, ?)
    `).run(`down:incident:${incFailId}`, apiId, incFailId, nowIso, nowIso, nowIso);

    await processOutboxOnce();
    const outboxRow = toPlain(
      db.prepare('SELECT * FROM notification_outbox WHERE dedupe_key = ?').get(`down:incident:${incFailId}`)
    );
    assert.equal(outboxRow.status, 'failed');
    assert.equal(outboxRow.attempts, 1);
    const incCheck = toPlain(db.prepare('SELECT alert_sent FROM incidents WHERE id = ?').get(incFailId));
    assert.equal(incCheck.alert_sent, 0);
  } finally {
    mockServer.close();
    closeDb();
    resetKeyCacheForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
