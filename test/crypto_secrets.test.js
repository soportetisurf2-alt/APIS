import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decryptAuthConfig,
  decryptHeadersMap,
  decryptSecret,
  encryptAuthConfig,
  encryptHeadersMap,
  encryptSecret,
  initSecretsKey,
  isEncrypted,
  maskAuthConfigForAdmin,
  maskHeadersForAdmin,
  redactSecretsInText,
  resetKeyCacheForTests,
  sanitizeUrlSecrets,
  SecretsDecryptionError,
  SecretsKeyError,
} from '../server/crypto.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-crypto-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.STRICT_SECRETS_KEY;
    delete process.env.NODE_ENV;
    resetKeyCacheForTests();
  }
}

test('AES-256-GCM round-trip and versioned format', () => {
  withTempDir((dir) => {
    const keyHex = crypto.randomBytes(32).toString('hex');
    process.env.SECRETS_ENCRYPTION_KEY = keyHex;
    initSecretsKey(path.join(dir, 'test.db'));

    const plain = 'super-secret-smtp-password-123!';
    const enc = encryptSecret(plain);
    assert.ok(isEncrypted(enc));
    assert.ok(enc.startsWith('enc:v1:'));
    assert.ok(!enc.includes(plain));
    assert.equal(decryptSecret(enc), plain);
  });
});

test('wrong key throws explicit SecretsDecryptionError instead of returning empty', () => {
  withTempDir((dir) => {
    process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    initSecretsKey(path.join(dir, 'test.db'));
    const enc = encryptSecret('top-secret');

    resetKeyCacheForTests();
    process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    initSecretsKey(path.join(dir, 'test.db'));

    assert.throws(() => decryptSecret(enc), SecretsDecryptionError);
  });
});

test('key rotation works via SECRETS_ENCRYPTION_KEY_PREVIOUS', () => {
  withTempDir((dir) => {
    const oldKey = crypto.randomBytes(32).toString('hex');
    const newKey = crypto.randomBytes(32).toString('hex');
    process.env.SECRETS_ENCRYPTION_KEY = oldKey;
    initSecretsKey(path.join(dir, 'test.db'));
    const enc = encryptSecret('rotate-me');

    resetKeyCacheForTests();
    process.env.SECRETS_ENCRYPTION_KEY = newKey;
    process.env.SECRETS_ENCRYPTION_KEY_PREVIOUS = oldKey;
    initSecretsKey(path.join(dir, 'test.db'));

    assert.equal(decryptSecret(enc), 'rotate-me');
  });
});

test('local key file is generated outside SQLite and fails explicitly in strict mode', () => {
  withTempDir((dir) => {
    const dbPath = path.join(dir, 'monitor.db');
    const res = initSecretsKey(dbPath);
    assert.equal(res.source, 'file');
    assert.ok(fs.existsSync(path.join(dir, '.secrets.key')));

    resetKeyCacheForTests();
    const prodDir = path.join(dir, 'prod');
    fs.mkdirSync(prodDir, { recursive: true });
    process.env.STRICT_SECRETS_KEY = 'true';
    assert.throws(() => initSecretsKey(path.join(prodDir, 'monitor.db')), SecretsKeyError);
  });
});

test('headers and auth_config encryption and masking never leak secrets', () => {
  withTempDir((dir) => {
    process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    initSecretsKey(path.join(dir, 'test.db'));

    const rawHeaders = { Accept: 'application/json', 'X-API-Key': 'secret-api-key-999' };
    const encHeaders = encryptHeadersMap(rawHeaders);
    assert.equal(encHeaders.Accept, 'application/json');
    assert.ok(isEncrypted(encHeaders['X-API-Key']));
    assert.deepEqual(decryptHeadersMap(encHeaders), rawHeaders);

    const maskedH = maskHeadersForAdmin(encHeaders);
    assert.deepEqual(maskedH.headers, { Accept: 'application/json' });
    assert.deepEqual(maskedH.sensitive_headers, [{ key: 'X-API-Key', has_value: true }]);

    const encAuth = encryptAuthConfig({ token: 'jwt-super-secret-token' });
    assert.ok(isEncrypted(encAuth));
    assert.deepEqual(decryptAuthConfig(encAuth), { token: 'jwt-super-secret-token' });

    const maskedAuth = maskAuthConfigForAdmin('bearer', encAuth);
    assert.equal(maskedAuth.has_token, true);
    assert.ok(!JSON.stringify(maskedAuth).includes('jwt-super-secret-token'));
  });
});

test('redactSecretsInText and sanitizeUrlSecrets mask credentials', () => {
  const dirtyUrl = 'https://user:pass@api.example.com/v1/health?api_key=XYZ123&ok=1';
  const cleanUrl = sanitizeUrlSecrets(dirtyUrl);
  assert.ok(!cleanUrl.includes('pass'));
  assert.ok(!cleanUrl.includes('XYZ123'));
  assert.ok(cleanUrl.includes('ok=1'));

  const dirtyText = 'Error calling Bearer mysecretvalue123 with {"password":"mypassword"} and token=abc999';
  const cleanText = redactSecretsInText(dirtyText, ['custom-secret-42']);
  assert.ok(!cleanText.includes('mysecretvalue123'));
  assert.ok(!cleanText.includes('mypassword'));
  assert.ok(!cleanText.includes('abc999'));
});
