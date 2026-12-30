import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb, setSettings } from '../server/db.js';
import { createApp } from '../server/app.js';
import { resetAuthRateLimitersForTests } from '../server/auth.js';
import { resetKeyCacheForTests } from '../server/crypto.js';
import { runApiCheck } from '../server/monitor.js';

test('inspector: records real HTTP timings, HTTP not-applicable TLS, legacy checks stay null, paginated/filtered history & diagnostics work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-insp-'));
  process.env.DB_PATH = path.join(dir, 'insp.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();

  let failMode = false;
  const mockServer = http.createServer((_req, res) => {
    setTimeout(() => {
      if (failMode) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'down' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      }
    }, 15);
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(mockPort);
  setSettings({
    ssrf_allowlist: `127.0.0.1:${mockPort}`,
    smtp_mode: 'test',
  });

  const app = createApp();
  const apiServer = http.createServer(app);
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    const { token } = await loginRes.json();
    const authHeaders = { Authorization: `Bearer ${token}` };

    const db = getDb();
    const nowIso = new Date().toISOString();
    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (
            name, group_name, environment, criticality, owner, tags_json, slo_target_pct,
            url, method, expected_status_codes, expected_body_contains,
            timeout_ms, interval_seconds, failure_threshold, enabled, current_status, created_at, updated_at
          ) VALUES ('Inspector API', 'Core', 'Staging', 'high', 'Equipo Core', '["core","v1"]', 99.5, ?, 'GET', '200', 'json:status=ok', 5000, 60, 2, 1, 'pending', ?, ?)
        `)
        .run(`http://127.0.0.1:${mockPort}/salud`, nowIso, nowIso).lastInsertRowid
    );

    // Check legado sin instrumentación
    db.prepare(`
      INSERT INTO checks (api_id, status, status_code, response_time_ms, checked_at)
      VALUES (?, 'up', 200, 42, ?)
    `).run(apiId, new Date(Date.now() - 60_000).toISOString());

    // 1 check HTTP 200 medido y 1 check HTTP 503 medido
    const okCheck = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(okCheck.check.status, 'up');
    assert.ok(okCheck.check.timings);
    assert.equal(typeof okCheck.check.timings.ttfbMs, 'number');
    assert.equal(typeof okCheck.check.timings.totalMs, 'number');
    assert.equal(okCheck.check.timings.tlsMs, null);
    assert.equal(okCheck.check.tls.applicable, false);

    failMode = true;
    const downCheck = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(downCheck.check.status, 'down');
    assert.equal(downCheck.check.error_category, 'http_status');

    // GET /api/admin/apis/:id
    const detRes = await fetch(`${base}/api/admin/apis/${apiId}`, { headers: authHeaders });
    assert.equal(detRes.status, 200);
    const det = await detRes.json();
    assert.equal(det.api.environment, 'Staging');
    assert.equal(det.api.criticality, 'high');
    assert.equal(det.api.slo_target_pct, 99.5);
    assert.deepEqual(det.api.tags, ['core', 'v1']);

    // GET /api/admin/apis/:id/checks con paginación y filtro
    const allChecksRes = await fetch(`${base}/api/admin/apis/${apiId}/checks?limit=2&offset=0`, { headers: authHeaders });
    const allChecks = await allChecksRes.json();
    assert.equal(allChecks.total, 3);
    assert.equal(allChecks.checks.length, 2);

    const legacyRes = await fetch(`${base}/api/admin/apis/${apiId}/checks?limit=2&offset=2`, { headers: authHeaders });
    const legacy = await legacyRes.json();
    assert.equal(legacy.checks[0].timings, null);

    const downOnlyRes = await fetch(`${base}/api/admin/apis/${apiId}/checks?errorCategory=http_status`, { headers: authHeaders });
    const downOnly = await downOnlyRes.json();
    assert.equal(downOnly.total, 1);
    assert.equal(downOnly.checks[0].status_code, 503);

    // GET /api/admin/apis/:id/diagnostics
    const diagRes = await fetch(`${base}/api/admin/apis/${apiId}/diagnostics?range=24h`, { headers: authHeaders });
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.timingSamples, 2);
    assert.ok(diag.timingSummary.ttfbMs.p95Ms >= 0);
    assert.equal(diag.timingSummary.tlsMs, null);
    assert.equal(diag.tls.applicable, false);
    assert.equal(diag.errorCategories[0].error_category, 'http_status');
  } finally {
    apiServer.close();
    mockServer.close();
    closeDb();
    resetKeyCacheForTests();
    resetAuthRateLimitersForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
