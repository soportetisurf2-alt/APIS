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

function parseSetCookies(headers) {
  const raw = headers.getSetCookie ? headers.getSetCookie() : [];
  const map = {};
  for (const line of raw) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return { raw, map };
}

test('auth: HttpOnly cookie login, CSRF enforcement, revocation on logout/password change, and rate limiting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-auth-'));
  process.env.DB_PATH = path.join(dir, 'auth.db');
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

  try {
    // 1. Unauthenticated access to admin fails
    const unauth = await fetch(`${base}/api/admin/apis`);
    assert.equal(unauth.status, 401);

    // 2. Public health endpoints work
    const live = await fetch(`${base}/api/health/live`);
    assert.equal(live.status, 200);
    const ready = await fetch(`${base}/api/health/ready`);
    assert.equal(ready.status, 200);

    // 3. Invalid login does not enumerate users
    const badUser = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing@test.local', password: 'wrong' }),
    });
    const badPass = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'wrong' }),
    });
    assert.equal(badUser.status, 401);
    assert.equal(badPass.status, 401);
    assert.deepEqual(await badUser.json(), await badPass.json());

    // 4. Valid login sets HttpOnly session cookie and readable CSRF cookie
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    const { raw, map } = parseSetCookies(loginRes.headers);
    const sessionLine = raw.find((c) => c.startsWith('apipulse_session='));
    assert.ok(sessionLine && /HttpOnly/i.test(sessionLine));
    assert.ok(map.apipulse_csrf);

    const cookieHeader = `apipulse_session=${map.apipulse_session}; apipulse_csrf=${map.apipulse_csrf}`;

    // 5. Mutating request with cookie but WITHOUT CSRF header is rejected (403)
    const noCsrf = await fetch(`${base}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ portal_title: 'Test' }),
    });
    assert.equal(noCsrf.status, 403);

    // 6. Mutating request WITH matching CSRF header succeeds
    const withCsrf = await fetch(`${base}/api/admin/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        'X-CSRF-Token': decodeURIComponent(map.apipulse_csrf),
      },
      body: JSON.stringify({ portal_title: 'API Pulse Test' }),
    });
    assert.equal(withCsrf.status, 200);

    // 7. Password change invalidates old Bearer token
    const oldBearer = loginData.token;
    const pwChange = await fetch(`${base}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${oldBearer}`,
      },
      body: JSON.stringify({
        currentPassword: 'StrongPassword1!',
        newPassword: 'NewStrongPassword2!',
      }),
    });
    assert.equal(pwChange.status, 200);
    const pwData = await pwChange.json();

    const oldTokenCheck = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${oldBearer}` },
    });
    assert.equal(oldTokenCheck.status, 401);

    const newTokenCheck = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${pwData.token}` },
    });
    assert.equal(newTokenCheck.status, 200);

    // 8. Logout revokes new session
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pwData.token}` },
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${pwData.token}` },
    });
    assert.equal(afterLogout.status, 401);

    // 9. Repeated failed logins trigger 429 rate limit
    resetAuthRateLimitersForTests();
    let lastStatus = 0;
    for (let i = 0; i < 7; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@test.local', password: `wrong-${i}` }),
      });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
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
