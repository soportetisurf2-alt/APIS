import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { resetAuthRateLimitersForTests } from '../server/auth.js';
import { resetKeyCacheForTests } from '../server/crypto.js';

function setupEnv(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  process.env.DISABLE_MONITOR_LOOP = 'true';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();
  return dir;
}

test('P2-03: Multi-point workers deduplicate submissions, distinguish regional vs global outage via quorum, and mark stale worker as unknown', async () => {
  const dir = setupEnv('apipulse-workers-');
  initDb(0);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    const adminHdr = { Authorization: `Bearer ${(await loginRes.json()).token}`, 'Content-Type': 'application/json' };

    // Crear API con quorum_required = 2
    const db = getDb();
    const nowIso = new Date().toISOString();
    const apiId = Number(
      db.prepare(`
        INSERT INTO apis (name, url, method, quorum_required, interval_seconds, enabled, is_public, created_at, updated_at)
        VALUES ('Global API', 'https://example.com/health', 'GET', 2, 60, 1, 0, ?, ?)
      `).run(nowIso, nowIso).lastInsertRowid
    );

    // Registrar dos workers locales simulados
    const w1 = await (
      await fetch(`${base}/api/admin/workers`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ name: 'worker-mx', location: 'CDMX', assigned_api_ids: [apiId] }),
      })
    ).json();
    const w2 = await (
      await fetch(`${base}/api/admin/workers`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ name: 'worker-us', location: 'Virginia', assigned_api_ids: [apiId] }),
      })
    ).json();
    assert.ok(w1.token.startsWith('apw_'));
    assert.ok(w2.token.startsWith('apw_'));

    const w1Hdr = { Authorization: `Bearer ${w1.token}`, 'Content-Type': 'application/json' };
    const w2Hdr = { Authorization: `Bearer ${w2.token}`, 'Content-Type': 'application/json' };

    // Rechazar token inválido
    assert.equal(
      (await fetch(`${base}/api/workers/heartbeat`, { method: 'POST', headers: { Authorization: 'Bearer badtoken1234567890' } })).status,
      401
    );

    // Heartbeat de ambos
    assert.equal((await fetch(`${base}/api/workers/heartbeat`, { method: 'POST', headers: w1Hdr, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/api/workers/heartbeat`, { method: 'POST', headers: w2Hdr, body: '{}' })).status, 200);

    // Ingesta idempotente: MX down, US up -> regional_issue (NO global)
    const r1 = await (
      await fetch(`${base}/api/workers/results`, {
        method: 'POST',
        headers: w1Hdr,
        body: JSON.stringify({ results: [{ api_id: apiId, submission_id: 'mx-sub-1', status: 'down', status_code: 503 }] }),
      })
    ).json();
    assert.equal(r1.accepted, 1);

    // Reenviar mismo submission_id -> duplicates: 1
    const r1Dup = await (
      await fetch(`${base}/api/workers/results`, {
        method: 'POST',
        headers: w1Hdr,
        body: JSON.stringify({ results: [{ api_id: apiId, submission_id: 'mx-sub-1', status: 'down', status_code: 503 }] }),
      })
    ).json();
    assert.equal(r1Dup.accepted, 0);
    assert.equal(r1Dup.duplicates, 1);

    await fetch(`${base}/api/workers/results`, {
      method: 'POST',
      headers: w2Hdr,
      body: JSON.stringify({ results: [{ api_id: apiId, submission_id: 'us-sub-1', status: 'up', status_code: 200 }] }),
    });

    const sumRegional = await (await fetch(`${base}/api/admin/multipoint/summary?apiId=${apiId}`, { headers: adminHdr })).json();
    assert.equal(sumRegional.apis[0].scope, 'regional_issue');

    // US también cae -> global_outage (quorum 2 alcanzado)
    await fetch(`${base}/api/workers/results`, {
      method: 'POST',
      headers: w2Hdr,
      body: JSON.stringify({ results: [{ api_id: apiId, submission_id: 'us-sub-2', status: 'down', status_code: 502 }] }),
    });
    const sumGlobal = await (await fetch(`${base}/api/admin/multipoint/summary?apiId=${apiId}`, { headers: adminHdr })).json();
    assert.equal(sumGlobal.apis[0].scope, 'global_outage');

    // Desconectar worker-us (atrasar heartbeat) -> alerta de salud + estado unknown (NO cuenta como caída)
    const oldIso = new Date(Date.now() - 300_000).toISOString();
    db.prepare('UPDATE monitor_workers SET last_heartbeat_at = ? WHERE id = ?').run(oldIso, w2.worker.id);
    const workersList = await (await fetch(`${base}/api/admin/workers`, { headers: adminHdr })).json();
    assert.ok(workersList.healthAlerts.some((a) => a.workerId === w2.worker.id));
    const apiEntry = workersList.quorumSummary.apis.find((a) => a.apiId === apiId);
    assert.equal(apiEntry.scope, 'regional_issue'); // Solo 1 worker online reportando down
    const usReport = apiEntry.workers.find((w) => w.workerId === w2.worker.id);
    assert.equal(usReport.state, 'unknown');
  } finally {
    server.close();
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-04: Importer parses OpenAPI JSON/YAML & Postman v2, strips secrets, skips scripts, blocks remote $ref, disables write methods, deduplicates cleanly', async () => {
  const dir = setupEnv('apipulse-importer-');
  initDb(0);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    const adminHdr = { Authorization: `Bearer ${(await loginRes.json()).token}`, 'Content-Type': 'application/json' };

    // 1. Esquema inválido -> 400 legible
    const badRes = await fetch(`${base}/api/admin/import/preview`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ format: 'openapi-json', content: '{not json' }),
    });
    assert.equal(badRes.status, 400);

    // 2. OpenAPI YAML con $ref remoto y método POST
    const yamlSpec = `
openapi: 3.0.3
info:
  title: Pedidos YAML
servers:
  - url: https://api.ejemplo.com
paths:
  /health:
    get:
      summary: Salud
  /orders:
    post:
      summary: Crear orden
      requestBody:
        $ref: https://evil.example.com/schema.json
`;
    const yamlPrev = await (
      await fetch(`${base}/api/admin/import/preview`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ format: 'openapi-yaml', content: yamlSpec }),
      })
    ).json();
    assert.equal(yamlPrev.endpoints.length, 2);
    assert.ok(yamlPrev.warnings.some((w) => /\$ref remota/i.test(w)));
    assert.equal(yamlPrev.endpoints.find((e) => e.method === 'POST').disabledByDefault, true);

    // 3. Postman v2 con Bearer token en claro, script test y variable {{host}}
    const postmanSecret = 'POSTMAN_SUPER_SECRET_123';
    const postmanSpec = JSON.stringify({
      info: { name: 'Mi Colección' },
      event: [{ listen: 'test', script: { exec: ['console.log("pwn")'] } }],
      item: [
        {
          name: 'Auth Endpoint',
          request: {
            method: 'GET',
            url: 'https://api.ejemplo.com/profile',
            auth: { type: 'bearer', bearer: [{ key: 'token', value: postmanSecret }] },
            header: [{ key: 'Authorization', value: `Bearer ${postmanSecret}` }],
          },
        },
        {
          name: 'Con variable',
          request: { method: 'GET', url: 'https://{{host}}/ping' },
        },
      ],
    });
    const pmPrev = await (
      await fetch(`${base}/api/admin/import/preview`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ format: 'postman', content: postmanSpec }),
      })
    ).json();
    assert.ok(!JSON.stringify(pmPrev).includes(postmanSecret));
    assert.ok(pmPrev.warnings.some((w) => /script/i.test(w)));
    assert.equal(pmPrev.endpoints[0].authPending, true);
    assert.deepEqual(pmPrev.endpoints[1].unresolvedVars, ['host']);

    // 4. Commit de YAML (POST queda deshabilitado y sin checks ejecutados)
    const commit1 = await (
      await fetch(`${base}/api/admin/import/commit`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ endpoints: yamlPrev.endpoints, dedupeMode: 'skip', environment: 'Pruebas' }),
      })
    ).json();
    assert.equal(commit1.created, 2);

    const db = getDb();
    const postApi = db.prepare("SELECT enabled, allow_write_method, last_checked_at FROM apis WHERE method = 'POST'").get();
    assert.equal(postApi.enabled, 0);
    assert.equal(postApi.allow_write_method, 0);
    assert.equal(postApi.last_checked_at, null);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM checks').get().c), 0);

    // 5. Segunda importación con dedupeMode: 'update' actualiza sin duplicar
    const renamed = yamlPrev.endpoints.map((ep) => ({ ...ep, name: `${ep.name} v2` }));
    const commit2 = await (
      await fetch(`${base}/api/admin/import/commit`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ endpoints: renamed, dedupeMode: 'update' }),
      })
    ).json();
    assert.equal(commit2.created, 0);
    assert.equal(commit2.updated, 2);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM apis').get().c), 2);
  } finally {
    server.close();
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
