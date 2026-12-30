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

test('P2-01 & P2-05: Service Topology detects cycles/orphans, marks possible cause without fabricating failure, enforces RBAC, correlates incidents & propagates traceparent', async () => {
  const dir = setupEnv('apipulse-topo-');
  let receivedTraceparent = '';
  const mockServer = http.createServer((req, res) => {
    receivedTraceparent = String(req.headers.traceparent || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  initDb(0);
  setSettings({ ssrf_allowlist: '127.0.0.1', otel_traceparent_propagate: 'true' });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const login = async (email, password) => {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      return (await r.json()).token;
    };

    const adminToken = await login('admin@test.local', 'StrongPassword1!');
    const adminHdr = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // Crear viewer para validar RBAC
    await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ name: 'Viewer', email: 'v@test.local', role: 'viewer', password: 'ViewerPassword1!' }),
    });
    const viewerToken = await login('v@test.local', 'ViewerPassword1!');
    const viewerHdr = { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' };

    // Crear dos APIs reales (una con check mock para traceparent)
    const db = getDb();
    const nowIso = new Date().toISOString();
    const apiAuthId = Number(
      db.prepare(`
        INSERT INTO apis (name, url, method, current_status, enabled, is_public, created_at, updated_at)
        VALUES ('Auth API', ?, 'GET', 'down', 1, 0, ?, ?)
      `).run(`http://127.0.0.1:${mockPort}/auth`, nowIso, nowIso).lastInsertRowid
    );
    const apiOrdersId = Number(
      db.prepare(`
        INSERT INTO apis (name, url, method, current_status, enabled, is_public, created_at, updated_at)
        VALUES ('Orders API', ?, 'GET', 'up', 1, 0, ?, ?)
      `).run(`http://127.0.0.1:${mockPort}/orders`, nowIso, nowIso).lastInsertRowid
    );

    // Verificar RBAC: viewer puede leer topología pero NO crear servicios
    assert.equal((await fetch(`${base}/api/admin/topology`, { headers: viewerHdr })).status, 200);
    assert.equal(
      (await fetch(`${base}/api/admin/services`, { method: 'POST', headers: viewerHdr, body: JSON.stringify({ name: 'No' }) })).status,
      403
    );

    // Crear servicios: Orders depende de Auth (hard, declared) + Orphan
    const sAuth = (
      await (
        await fetch(`${base}/api/admin/services`, {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ name: 'Servicio Auth', owner: 'Equipo Identidad', criticality: 'critical', api_id: apiAuthId }),
        })
      ).json()
    ).service;
    const sOrders = (
      await (
        await fetch(`${base}/api/admin/services`, {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ name: 'Servicio Órdenes', owner: 'Equipo Ventas', criticality: 'high', api_id: apiOrdersId }),
        })
      ).json()
    ).service;
    const sOrphan = (
      await (
        await fetch(`${base}/api/admin/services`, {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ name: 'Servicio Aislado', source: 'observed' }),
        })
      ).json()
    ).service;

    // Crear dependencia Orders -> Auth
    const depRes = await fetch(`${base}/api/admin/dependencies`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        service_id: sOrders.id,
        depends_on_service_id: sAuth.id,
        relation_type: 'hard',
        source: 'declared',
      }),
    });
    assert.equal(depRes.status, 201);

    // Rechazar ciclo Auth -> Orders
    const cycleRes = await fetch(`${base}/api/admin/dependencies`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ service_id: sAuth.id, depends_on_service_id: sOrders.id }),
    });
    assert.equal(cycleRes.status, 400);
    assert.match((await cycleRes.json()).error, /ciclo/i);

    // Consultar topología: Orders sigue con ownStatus === 'up' (NO inventa fallo) y muestra posible causa
    const topo = await (await fetch(`${base}/api/admin/topology`, { headers: viewerHdr })).json();
    const ordersNode = topo.nodes.find((n) => n.id === sOrders.id);
    assert.equal(ordersNode.ownStatus, 'up');
    assert.equal(ordersNode.potentialImpact, 'possible_cause_upstream');
    assert.match(ordersNode.impactNote, /posible causa/i);
    assert.equal(ordersNode.impactedBy[0].serviceId, sAuth.id);
    assert.ok(topo.issues.orphans.some((o) => o.id === sOrphan.id));

    // P2-05: incidentes concurrentes + dependencia -> correlación sugerida con evidencia y limitaciones
    db.prepare(`
      INSERT INTO incidents (api_id, status, severity, started_at, failure_reason)
      VALUES (?, 'open', 'critical', ?, 'Timeout upstream')
    `).run(apiAuthId, nowIso);
    db.prepare(`
      INSERT INTO incidents (api_id, status, severity, started_at, failure_reason)
      VALUES (?, 'open', 'major', ?, 'Error 502')
    `).run(apiOrdersId, nowIso);

    const corr = await (await fetch(`${base}/api/admin/correlations?windowMinutes=15`, { headers: viewerHdr })).json();
    assert.ok(corr.groups.length >= 1);
    const grp = corr.groups[0];
    assert.equal(grp.incidents.length, 2);
    assert.ok(grp.topologyEdges.length >= 1);
    assert.ok(grp.evidence.length >= 2);
    assert.ok(grp.limitations.some((l) => /no demuestra causa raíz/i.test(l)));

    // Propagación W3C traceparent opcional en runApiCheck
    const checkOut = await runApiCheck(apiOrdersId, { origin: 'manual' });
    assert.equal(checkOut.check.status, 'up');
    assert.match(receivedTraceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const storedCheck = db.prepare('SELECT correlation_id FROM checks WHERE id = ?').get(checkOut.check.id);
    assert.equal(storedCheck.correlation_id.length, 32);
  } finally {
    server.close();
    mockServer.close();
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
