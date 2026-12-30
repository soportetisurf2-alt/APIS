import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb, setSettings, toPlain } from '../server/db.js';
import { createApp } from '../server/app.js';
import { resetAuthRateLimitersForTests } from '../server/auth.js';
import { resetKeyCacheForTests } from '../server/crypto.js';
import { runApiCheck } from '../server/monitor.js';

test('maintenance silences alerts while recording checks; incident center supports ack, notes, diagnosis, and audited manual resolve', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-maint-'));
  process.env.DB_PATH = path.join(dir, 'maint.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();

  const mockServer = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'maintenance' }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(mockPort);
  setSettings({
    ssrf_allowlist: `127.0.0.1:${mockPort}`,
    smtp_mode: 'test',
    default_alert_emails: 'ops@test.local',
    alert_cooldown_minutes: '0',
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
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const db = getDb();
    const now = Date.now();
    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (name, group_name, criticality, url, method, failure_threshold, enabled, current_status, created_at, updated_at)
          VALUES ('Maint API', 'Core', 'critical', ?, 'GET', 1, 1, 'up', ?, ?)
        `)
        .run(`http://127.0.0.1:${mockPort}/health`, new Date(now).toISOString(), new Date(now).toISOString()).lastInsertRowid
    );

    // 1. Crear ventana activa de mantenimiento mute_alerts + exclude_from_slo
    const mwRes = await fetch(`${base}/api/admin/maintenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Despliegue programado',
        scope_type: 'api',
        api_id: apiId,
        starts_at: new Date(now - 60_000).toISOString(),
        ends_at: new Date(now + 3600_000).toISOString(),
        mode: 'mute_alerts',
        exclude_from_slo: true,
      }),
    });
    assert.equal(mwRes.status, 201);
    const { window: mw } = await mwRes.json();

    // 2. Check falla: se registra in_maintenance=1, abre incidente, pero SILENCIA alertas
    const chk = await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(chk.check.in_maintenance, true);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE api_id = ? AND status = 'open'").get(apiId).c), 1);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM notification_outbox WHERE api_id = ?').get(apiId).c), 0);

    // 3. Cancelar ventana de mantenimiento
    const cancelRes = await fetch(`${base}/api/admin/maintenance/${mw.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelRes.status, 200);

    // 4. Nuevo check en fallo tras fin de mantenimiento SÍ encola alerta sin duplicar incidente
    await runApiCheck(apiId, { origin: 'manual' });
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE api_id = ? AND status = 'open'").get(apiId).c), 1);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM notification_outbox WHERE api_id = ?').get(apiId).c), 1);

    // 5. Centro de incidentes: ack, nota, causa y cierre manual con justificación
    const incRow = toPlain(db.prepare('SELECT * FROM incidents WHERE api_id = ? LIMIT 1').get(apiId));
    assert.equal(incRow.severity, 'critical');

    const ackRes = await fetch(`${base}/api/admin/incidents/${incRow.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ acknowledge: true, assigned_to: 'Equipo Guardia', cause_confidence: 'probable', cause_summary: 'Reiniciando pod' }),
    });
    assert.equal(ackRes.status, 200);

    const noteRes = await fetch(`${base}/api/admin/incidents/${incRow.id}/notes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Se inició rollback controlado.' }),
    });
    assert.equal(noteRes.status, 201);

    // Cierre manual sin justificación -> 400
    const badClose = await fetch(`${base}/api/admin/incidents/${incRow.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ resolve_manual: true, resolution_notes: '' }),
    });
    assert.equal(badClose.status, 400);

    // Cierre manual válido -> 200
    const okClose = await fetch(`${base}/api/admin/incidents/${incRow.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ resolve_manual: true, resolution_notes: 'Cerrado tras confirmar ventana concluida.' }),
    });
    assert.equal(okClose.status, 200);
    const detail = await (await fetch(`${base}/api/admin/incidents/${incRow.id}`, { headers })).json();
    assert.equal(detail.incident.resolution_type, 'manual');
    assert.ok(detail.events.some((e) => e.actor_type === 'system'));
    assert.ok(detail.events.some((e) => e.actor_type === 'user' && e.event_type === 'note'));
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
