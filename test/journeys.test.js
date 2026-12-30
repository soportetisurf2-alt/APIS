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
import { resolveTemplate } from '../server/journeys.js';

test('P2-02: Synthetic Journeys extract & pass token in memory, redact secrets, abort dependent steps, block SSRF & unauthorized writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-journey-'));
  process.env.DB_PATH = path.join(dir, 'journey.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  process.env.DISABLE_MONITOR_LOOP = 'true';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();

  const SECRET_TOKEN = 'secret_journey_tok_999_xyz';
  let step2AuthReceived = '';
  let step3Hits = 0;

  const mockServer = http.createServer((req, res) => {
    if (req.url === '/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: SECRET_TOKEN, user: 'demo' }));
      return;
    }
    if (req.url === '/step2') {
      step2AuthReceived = String(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Devuelve valor distinto para forzar fallo de validación
      res.end(JSON.stringify({ ok: true, state: 'wrong', echoToken: SECRET_TOKEN }));
      return;
    }
    if (req.url === '/step3') {
      step3Hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 1500);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(0);
  setSettings({ ssrf_allowlist: '127.0.0.1' });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Sustitución estrictamente declarativa (no evalúa código)
    const map = new Map([['host', 'api.local']]);
    assert.equal(resolveTemplate('https://{{host}}/{{process.exit(1)}}', map), 'https://api.local/{{process.exit(1)}}');

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    const adminHdr = { Authorization: `Bearer ${(await loginRes.json()).token}`, 'Content-Type': 'application/json' };

    // 2. Bloqueo SSRF al crear journey
    const ssrfRes = await fetch(`${base}/api/admin/journeys`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        name: 'Bad SSRF',
        steps: [{ name: 'Meta', method: 'GET', url: 'http://169.254.169.254/latest/meta-data' }],
      }),
    });
    assert.equal(ssrfRes.status, 400);

    // 3. Flujo login -> step2 (recibe token y falla validación) -> step3 (omitido)
    const createRes = await fetch(`${base}/api/admin/journeys`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        name: 'Login Flow',
        abort_on_failure: true,
        steps: [
          {
            name: 'Login',
            method: 'POST',
            allow_write_method: true,
            url: `http://127.0.0.1:${mockPort}/login`,
            body: '{"user":"demo"}',
            expected_status_codes: '200',
            extract_vars: [{ name: 'authToken', source: 'json', path: 'token', sensitive: true }],
          },
          {
            name: 'Consultar perfil',
            method: 'GET',
            url: `http://127.0.0.1:${mockPort}/step2`,
            headers: { Authorization: 'Bearer {{authToken}}' },
            expected_status_codes: '200',
            expected_json_path: 'state',
            expected_json_value: 'expected_ok',
          },
          {
            name: 'Paso dependiente',
            method: 'GET',
            url: `http://127.0.0.1:${mockPort}/step3`,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const journeyId = (await createRes.json()).journey.id;

    const runRes = await fetch(`${base}/api/admin/journeys/${journeyId}/run`, {
      method: 'POST',
      headers: adminHdr,
    });
    assert.equal(runRes.status, 200);
    const runData = await runRes.json();

    assert.equal(step2AuthReceived, `Bearer ${SECRET_TOKEN}`);
    assert.equal(runData.run.status, 'aborted');
    assert.equal(runData.steps[0].status, 'passed');
    assert.equal(runData.steps[1].status, 'failed');
    assert.equal(runData.steps[2].status, 'skipped');
    assert.equal(step3Hits, 0);

    // El token NUNCA debe aparecer en la respuesta ni en SQLite
    assert.ok(!JSON.stringify(runData).includes(SECRET_TOKEN));
    const dbDump = JSON.stringify(getDb().prepare('SELECT * FROM journey_step_results').all());
    assert.ok(!dbDump.includes(SECRET_TOKEN));

    // 4. Bloqueo de método de escritura sin allow_write_method
    const writeBlockedRes = await fetch(`${base}/api/admin/journeys`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        name: 'Write Guard',
        steps: [{ name: 'No autorizado', method: 'POST', allow_write_method: false, url: `http://127.0.0.1:${mockPort}/login` }],
      }),
    });
    const wgId = (await writeBlockedRes.json()).journey.id;
    const wgRun = await (await fetch(`${base}/api/admin/journeys/${wgId}/run`, { method: 'POST', headers: adminHdr })).json();
    assert.equal(wgRun.steps[0].error_category, 'policy');

    // 5. Respeto de timeout por paso
    const timeoutCreate = await fetch(`${base}/api/admin/journeys`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        name: 'Timeout Check',
        steps: [{ name: 'Lento', method: 'GET', url: `http://127.0.0.1:${mockPort}/slow`, timeout_ms: 500 }],
      }),
    });
    const tId = (await timeoutCreate.json()).journey.id;
    const tRun = await (await fetch(`${base}/api/admin/journeys/${tId}/run`, { method: 'POST', headers: adminHdr })).json();
    assert.equal(tRun.steps[0].status, 'failed');
    assert.equal(tRun.steps[0].error_category, 'timeout');
  } finally {
    server.close();
    mockServer.close();
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
