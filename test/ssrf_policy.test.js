import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  executeSafeHttpRequest,
  isPrivateOrReservedIp,
  normalizeIp,
  sanitizePublicUrl,
  SsrfPolicyError,
  validateTargetUrl,
} from '../server/ssrf.js';

test('IP normalization handles IPv4-mapped IPv6 addresses', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('fc00::1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('172.16.2.20'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
});

test('validateTargetUrl enforces schemes, blocks metadata/private IPs, allows allowlist and strict /api/mock/*', () => {
  assert.equal(validateTargetUrl('file:///etc/passwd').ok, false);
  assert.equal(validateTargetUrl('ftp://example.com/a').ok, false);
  assert.equal(validateTargetUrl('http://user:pass@example.com/').ok, false);
  assert.equal(validateTargetUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateTargetUrl('http://metadata.google.internal/computeMetadata/v1/').ok, false);
  assert.equal(validateTargetUrl('http://172.16.2.20:3001/api/salud').ok, false);

  // Allowlist permits explicitly approved private host
  assert.equal(validateTargetUrl('http://172.16.2.20:3001/api/salud', { allowlist: '172.16.2.20' }).ok, true);
  assert.equal(validateTargetUrl('http://172.16.2.20:3001/api/salud', { allowlist: '172.16.2.0/24' }).ok, true);
  // Metadata remains blocked even if someone puts it in allowlist
  assert.equal(validateTargetUrl('http://169.254.169.254/latest/', { allowlist: '169.254.169.254' }).ok, false);

  // Strict local mock exception
  assert.equal(validateTargetUrl('http://127.0.0.1:3000/api/mock/payments', { localPort: 3000 }).ok, true);
  assert.equal(validateTargetUrl('http://127.0.0.1:3000/api/admin/apis', { localPort: 3000 }).ok, false);
  assert.equal(validateTargetUrl('http://127.0.0.1:3000/api/mock/../admin/apis', { localPort: 3000 }).ok, false);
  assert.equal(validateTargetUrl('http://127.0.0.1:4000/api/mock/payments', { localPort: 3000 }).ok, false);
});

test('sanitizePublicUrl hides private URLs and redacts public query secrets', () => {
  assert.equal(sanitizePublicUrl('http://172.16.2.20:3001/api/salud', true), 'Endpoint interno (protegido)');
  assert.equal(
    sanitizePublicUrl('https://api.public-demo.com/health?token=secret&env=prod', true),
    'https://api.public-demo.com/health?token=***&env=prod'
  );
});

test('executeSafeHttpRequest blocks cross-origin credential leakage, disallowed redirects, and oversized bodies', async () => {
  const receivedHeaders = [];
  const serverA = http.createServer((req, res) => {
    if (req.url === '/redirect-blocked') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url === '/redirect-cross') {
      res.writeHead(302, { Location: `http://127.0.0.1:${serverB.address().port}/target` });
      res.end();
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('A'.repeat(20_000));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });

  const serverB = http.createServer((req, res) => {
    receivedHeaders.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
  await new Promise((r) => serverB.listen(0, '127.0.0.1', r));

  const portA = serverA.address().port;
  const portB = serverB.address().port;
  const allowlist = `127.0.0.1:${portA},127.0.0.1:${portB}`;

  try {
    // 1. Disallowed redirect to metadata is blocked
    await assert.rejects(
      () =>
        executeSafeHttpRequest({
          url: `http://127.0.0.1:${portA}/redirect-blocked`,
          allowlist,
          localPort: portA,
        }),
      SsrfPolicyError
    );

    // 2. Cross-origin redirect strips Authorization and X-API-Key headers
    const redirRes = await executeSafeHttpRequest({
      url: `http://127.0.0.1:${portA}/redirect-cross`,
      headers: { Authorization: 'Bearer super-secret', 'X-API-Key': 'abc123', Accept: 'application/json' },
      allowlist,
      localPort: portA,
      sensitiveHeaderNames: ['Authorization', 'X-API-Key'],
    });
    assert.equal(redirRes.statusCode, 200);
    assert.equal(redirRes.redirectCount, 1);
    assert.equal(receivedHeaders[0].authorization, undefined);
    assert.equal(receivedHeaders[0]['x-api-key'], undefined);
    assert.equal(receivedHeaders[0].accept, 'application/json');

    // 3. Oversized body triggers size_limit error
    await assert.rejects(
      () =>
        executeSafeHttpRequest({
          url: `http://127.0.0.1:${portA}/big`,
          allowlist,
          localPort: portA,
          maxResponseBytes: 4096,
        }),
      (err) => err.errorCategory === 'size_limit'
    );
  } finally {
    serverA.close();
    serverB.close();
  }
});
