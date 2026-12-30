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
import { computeStats, generateStatsCsv } from '../server/stats.js';

test('channels & reports: webhook SSRF blocked, simulated webhook routed via policy, secrets masked, and comparison/maintenance stats match DB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-ch-'));
  process.env.DB_PATH = path.join(dir, 'ch.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();

  const mockServer = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(mockPort);
  setSettings({ ssrf_allowlist: `127.0.0.1:${mockPort}`, smtp_mode: 'test', alert_cooldown_minutes: '0' });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const { token } = await (
      await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
      })
    ).json();
    const hdr = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 1. SSRF blocks metadata webhook URL
    const badCh = await fetch(`${base}/api/admin/channels`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'Metadata Hook',
        channel_type: 'webhook',
        delivery_mode: 'live',
        config: { url: 'http://169.254.169.254/latest/meta-data/' },
      }),
    });
    assert.equal(badCh.status, 400);

    // 2. Valid simulated webhook hides secret
    const okChRes = await fetch(`${base}/api/admin/channels`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'Ops Hook',
        channel_type: 'webhook',
        delivery_mode: 'simulated',
        config: { url: 'https://hooks.example.com/alerts', authHeaderName: 'X-Hook-Key', authHeaderValue: 'SECRET-HOOK-VALUE' },
      }),
    });
    assert.equal(okChRes.status, 201);
    const okChText = await okChRes.text();
    assert.ok(!okChText.includes('SECRET-HOOK-VALUE'));
    const chId = JSON.parse(okChText).channel.id;

    // 3. Policy routes critical incident to Ops Hook
    const polRes = await fetch(`${base}/api/admin/alert-policies`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        name: 'Critical to Ops',
        scope_type: 'all',
        min_severity: 'critical',
        channel_id: chId,
        events: ['down', 'recovery'],
      }),
    });
    assert.equal(polRes.status, 201);

    const db = getDb();
    const nowIso = new Date().toISOString();
    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (name, group_name, criticality, url, method, failure_threshold, enabled, current_status, created_at, updated_at)
          VALUES ('Crit API', 'Prod', 'critical', ?, 'GET', 1, 1, 'up', ?, ?)
        `)
        .run(`http://127.0.0.1:${mockPort}/fail`, nowIso, nowIso).lastInsertRowid
    );

    await runApiCheck(apiId, { origin: 'manual' });
    const whOutbox = db
      .prepare("SELECT * FROM notification_outbox WHERE api_id = ? AND channel_type = 'webhook'")
      .get(apiId);
    assert.ok(whOutbox, 'Debe encolar notificación para canal webhook coincidente');
    assert.equal(whOutbox.status, 'simulated');

    // 4. Stats comparison & CSV include severity + maintenance + delta
    const prevCheckIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    db.prepare('INSERT INTO checks (api_id, status, status_code, response_time_ms, checked_at) VALUES (?, ?, 200, 100, ?)').run(apiId, 'up', prevCheckIso);

    const fromIso = new Date(Date.now() - 24 * 3600_000).toISOString();
    const toIso = new Date(Date.now() + 60_000).toISOString();
    db.prepare(`
      INSERT INTO maintenance_windows (title, scope_type, api_id, starts_at, ends_at, exclude_from_slo, status, created_at, updated_at)
      VALUES ('Ventana SLO', 'api', ?, ?, ?, 1, 'active', ?, ?)
    `).run(apiId, new Date(Date.now() - 600_000).toISOString(), new Date(Date.now() - 300_000).toISOString(), nowIso, nowIso);

    const stats = computeStats({ range: 'custom', from: fromIso, to: toIso, apiId, isAuthenticated: true });
    assert.equal(stats.summary.incidentsBySeverity.critical, 1);
    assert.ok(stats.summary.totalMaintenanceSeconds >= 299);
    assert.ok(stats.summary.comparison);
    assert.equal(stats.summary.comparison.previousTotalChecks, 1);

    const csv = generateStatsCsv(stats);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('Tiempo excluido por mantenimiento'));
    assert.ok(csv.includes('Delta disponibilidad vs periodo anterior'));
  } finally {
    server.close();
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
