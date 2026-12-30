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
import { publishEvent, resetEventBusForTests } from '../server/events.js';

test('SSE /api/admin/events enforces auth, streams versioned events, and resyncs missed events via Last-Event-ID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-sse-'));
  process.env.DB_PATH = path.join(dir, 'sse.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  resetAuthRateLimitersForTests();
  resetEventBusForTests();

  initDb(0);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Unauthenticated SSE request returns 401
    const unauth = await fetch(`${base}/api/admin/events`);
    assert.equal(unauth.status, 401);

    // 2. Login
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'StrongPassword1!' }),
    });
    const { token } = await loginRes.json();

    // 3. Publicar evento #1 antes de conectar y evento #2 mientras se reconecta
    const ev1 = publishEvent('check.completed', { apiId: 1, apiName: 'Test A', status: 'up' });
    const ev2 = publishEvent('monitor.status_changed', { apiId: 1, previousStatus: 'up', currentStatus: 'down' });

    const controller = new AbortController();
    const res = await fetch(`${base}/api/admin/events`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Last-Event-ID': String(ev1.id),
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    // Emitir evento #3 en vivo
    setTimeout(() => {
      publishEvent('incident.opened', { apiId: 1, apiName: 'Test A', failureReason: 'HTTP 503' });
    }, 30);

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !collected.includes('incident.opened')) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    controller.abort();

    assert.ok(collected.includes('scheduler.health'), 'Debe enviar salud inicial');
    assert.ok(collected.includes(`id: ${ev2.id}`), 'Debe reenviar evento perdido #2 tras Last-Event-ID');
    assert.ok(!collected.includes(`id: ${ev1.id}\n`), 'No debe duplicar evento #1 ya recibido');
    assert.ok(collected.includes('incident.opened'), 'Debe entregar evento #3 en tiempo real');
  } finally {
    server.close();
    closeDb();
    resetKeyCacheForTests();
    resetAuthRateLimitersForTests();
    resetEventBusForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
