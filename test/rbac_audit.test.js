import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeDb, initDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { resetAuthRateLimitersForTests } from '../server/auth.js';
import { resetKeyCacheForTests } from '../server/crypto.js';

test('RBAC & Audit: viewer cannot mutate, operator cannot change settings/users, deactivated user loses access, audit hides secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-rbac-'));
  process.env.DB_PATH = path.join(dir, 'rbac.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();

  initDb(0);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = async (email, password) => {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    return { status: r.status, data: await r.json() };
  };

  try {
    const adminLogin = await login('admin@test.local', 'StrongPassword1!');
    const adminHdr = { Authorization: `Bearer ${adminLogin.data.token}`, 'Content-Type': 'application/json' };

    // Crear viewer y operator
    const vRes = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ name: 'Lector', email: 'viewer@test.local', role: 'viewer', password: 'ViewerPassword1!' }),
    });
    assert.equal(vRes.status, 201);
    const viewerUser = (await vRes.json()).user;

    const oRes = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ name: 'Operador', email: 'op@test.local', role: 'operator', password: 'OperatorPassword1!' }),
    });
    assert.equal(oRes.status, 201);

    const viewerHdr = { Authorization: `Bearer ${(await login('viewer@test.local', 'ViewerPassword1!')).data.token}`, 'Content-Type': 'application/json' };
    const opHdr = { Authorization: `Bearer ${(await login('op@test.local', 'OperatorPassword1!')).data.token}`, 'Content-Type': 'application/json' };

    // Viewer can read APIs and incidents, cannot create API or maintenance or read settings/audit
    assert.equal((await fetch(`${base}/api/admin/apis`, { headers: viewerHdr })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/incidents`, { headers: viewerHdr })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/apis`, { method: 'POST', headers: viewerHdr, body: JSON.stringify({ name: 'X' }) })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/settings`, { headers: viewerHdr })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/audit`, { headers: viewerHdr })).status, 403);

    // Operator can read maintenance, cannot modify settings or users
    assert.equal((await fetch(`${base}/api/admin/maintenance`, { headers: opHdr })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/settings`, { method: 'PUT', headers: opHdr, body: JSON.stringify({ portal_title: 'Hack' }) })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/users`, { headers: opHdr })).status, 403);

    // Admin cannot deactivate last active admin
    const selfDeact = await fetch(`${base}/api/admin/users/${adminLogin.data.user.id}`, {
      method: 'PATCH',
      headers: adminHdr,
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(selfDeact.status, 400);

    // Deactivating viewer revokes session immediately
    const deactV = await fetch(`${base}/api/admin/users/${viewerUser.id}`, {
      method: 'PATCH',
      headers: adminHdr,
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(deactV.status, 200);
    assert.equal((await fetch(`${base}/api/admin/apis`, { headers: viewerHdr })).status, 401);

    // Save SMTP secret and confirm audit logs never leak it
    await fetch(`${base}/api/admin/settings`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ smtp_pass: 'SUPER-SECRET-SMTP-XYZ987' }),
    });
    const auditRes = await fetch(`${base}/api/admin/audit`, { headers: adminHdr });
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.text();
    assert.ok(!auditBody.includes('SUPER-SECRET-SMTP-XYZ987'));
    assert.ok(!auditBody.includes('ViewerPassword1!'));
    assert.ok(auditBody.includes('rbac.denied'));
  } finally {
    server.close();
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
