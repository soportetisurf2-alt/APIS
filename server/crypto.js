import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENC_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const KEY_BYTES = 32;

const SENSITIVE_QUERY_PARAMS = new Set([
  'token',
  'key',
  'apikey',
  'api_key',
  'secret',
  'password',
  'pass',
  'access_token',
  'refresh_token',
  'auth',
  'sig',
  'signature',
  'x-api-key',
  'client_secret',
]);

let primaryKey = null;
let previousKey = null;
let initializedForPath = null;

export class SecretsDecryptionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretsDecryptionError';
    this.code = 'SECRETS_DECRYPTION_FAILED';
  }
}

export class SecretsKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretsKeyError';
    this.code = 'SECRETS_KEY_INVALID';
  }
}

function parseKeyMaterial(raw, label) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex');
  } else {
    try {
      const decoded = Buffer.from(trimmed, 'base64');
      if (decoded.length === KEY_BYTES) {
        buf = decoded;
      }
    } catch {
      buf = null;
    }
  }

  if (!buf || buf.length !== KEY_BYTES) {
    throw new SecretsKeyError(
      `La clave ${label} debe representar exactamente 32 bytes (64 caracteres hexadecimales o base64 válido).`
    );
  }
  return buf;
}

export function resetKeyCacheForTests() {
  primaryKey = null;
  previousKey = null;
  initializedForPath = null;
}

export function initSecretsKey(dbPath) {
  const resolvedDbPath = path.resolve(dbPath || path.join(process.cwd(), 'data', 'monitor.db'));
  const keyFilePath = process.env.SECRETS_KEY_FILE
    ? path.resolve(process.env.SECRETS_KEY_FILE)
    : path.join(path.dirname(resolvedDbPath), '.secrets.key');

  const envKeyRaw = process.env.SECRETS_ENCRYPTION_KEY;
  if (envKeyRaw && envKeyRaw.trim()) {
    primaryKey = parseKeyMaterial(envKeyRaw, 'SECRETS_ENCRYPTION_KEY');
  } else if (fs.existsSync(keyFilePath)) {
    const fileContent = fs.readFileSync(keyFilePath, 'utf8');
    primaryKey = parseKeyMaterial(fileContent, `en ${keyFilePath}`);
  } else {
    const strict =
      process.env.NODE_ENV === 'production' ||
      String(process.env.STRICT_SECRETS_KEY || '').toLowerCase() === 'true';
    if (strict) {
      throw new SecretsKeyError(
        'Falta SECRETS_ENCRYPTION_KEY (o archivo de clave). En producción o con STRICT_SECRETS_KEY=true debes definir una clave explícita de 32 bytes.'
      );
    }

    fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
    const generated = crypto.randomBytes(KEY_BYTES);
    fs.writeFileSync(keyFilePath, generated.toString('hex') + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    primaryKey = generated;
    console.warn(
      `[Seguridad] SECRETS_ENCRYPTION_KEY no está definida; se generó una clave local en "${keyFilePath}" fuera de SQLite. Respalda este archivo de forma segura o migra la clave a una variable de entorno.`
    );
  }

  const prevRaw = process.env.SECRETS_ENCRYPTION_KEY_PREVIOUS;
  previousKey = prevRaw && prevRaw.trim()
    ? parseKeyMaterial(prevRaw, 'SECRETS_ENCRYPTION_KEY_PREVIOUS')
    : null;

  initializedForPath = resolvedDbPath;
  return { keyFilePath, source: envKeyRaw && envKeyRaw.trim() ? 'env' : 'file' };
}

function getActiveKey() {
  if (!primaryKey) {
    throw new SecretsKeyError(
      'La clave de cifrado de secretos no ha sido inicializada. Llama a initSecretsKey() primero.'
    );
  }
  return primaryKey;
}

export function getSecretsKeyStatus() {
  return {
    initialized: Boolean(primaryKey),
    hasPreviousKey: Boolean(previousKey),
    initializedForPath,
  };
}

export function isEncrypted(val) {
  return typeof val === 'string' && val.startsWith(ENC_PREFIX);
}

export function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined) return '';
  const str = String(plaintext);
  if (str === '') return '';
  if (isEncrypted(str)) return str;

  const key = getActiveKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENC_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

function tryDecryptWithKey(parts, key) {
  const [ivB64, tagB64, cipherB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new SecretsDecryptionError('Formato de secreto cifrado inválido.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function decryptSecret(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str === '') return '';
  if (!isEncrypted(str)) return str;

  const payload = str.slice(ENC_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new SecretsDecryptionError('Formato de secreto cifrado corrupto o versión no soportada.');
  }

  const key = getActiveKey();
  try {
    return tryDecryptWithKey(parts, key);
  } catch {
    if (previousKey) {
      try {
        return tryDecryptWithKey(parts, previousKey);
      } catch {
        // continúa al error explícito
      }
    }
    throw new SecretsDecryptionError(
      'No se pudo descifrar un secreto almacenado. Verifica SECRETS_ENCRYPTION_KEY o el archivo .secrets.key.'
    );
  }
}

export function isSensitiveHeaderName(name) {
  const lower = String(name || '').trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === 'authorization' ||
    lower === 'proxy-authorization' ||
    lower === 'cookie' ||
    lower === 'set-cookie' ||
    lower === 'x-api-key' ||
    lower === 'api-key' ||
    lower === 'x-auth-token' ||
    lower === 'x-access-token' ||
    lower === 'x-csrf-token'
  ) {
    return true;
  }
  return /(secret|token|key|password|passwd|auth|cookie|credential)/i.test(lower);
}

function safeParseObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function encryptHeadersMap(headersObj) {
  const obj = safeParseObject(headersObj);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey) continue;
    const strVal = String(v ?? '');
    out[cleanKey] = isSensitiveHeaderName(cleanKey) && strVal ? encryptSecret(strVal) : strVal;
  }
  return out;
}

export function decryptHeadersMap(headersObj) {
  const obj = safeParseObject(headersObj);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey) continue;
    const strVal = String(v ?? '');
    out[cleanKey] = isEncrypted(strVal) ? decryptSecret(strVal) : strVal;
  }
  return out;
}

export function maskHeadersForAdmin(headersObj) {
  const obj = safeParseObject(headersObj);
  const headers = {};
  const sensitive_headers = [];
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey) continue;
    const strVal = String(v ?? '');
    if (isSensitiveHeaderName(cleanKey)) {
      sensitive_headers.push({ key: cleanKey, has_value: strVal.length > 0 });
    } else {
      headers[cleanKey] = strVal;
    }
  }
  return { headers, sensitive_headers };
}

export function encryptAuthConfig(authObj) {
  if (!authObj) return '{}';
  if (typeof authObj === 'string' && isEncrypted(authObj)) return authObj;
  const obj = safeParseObject(authObj);
  if (Object.keys(obj).length === 0) return '{}';
  return encryptSecret(JSON.stringify(obj));
}

export function decryptAuthConfig(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const str = String(raw).trim();
  if (!str || str === '{}') return {};
  const decoded = isEncrypted(str) ? decryptSecret(str) : str;
  return safeParseObject(decoded);
}

export function maskAuthConfigForAdmin(authType, rawAuth) {
  const type = String(authType || 'none').toLowerCase();
  let cfg = {};
  let decryption_error = false;
  try {
    cfg = decryptAuthConfig(rawAuth);
  } catch {
    decryption_error = true;
    cfg = {};
  }

  const masked = {
    keyName: type === 'api_key' ? String(cfg.keyName || 'X-API-Key') : '',
    username: type === 'basic' ? String(cfg.username || '') : '',
    has_token: Boolean(cfg.token),
    has_keyValue: Boolean(cfg.keyValue),
    has_password: Boolean(cfg.password),
  };
  if (decryption_error) {
    masked.decryption_error = true;
  }
  return masked;
}

export function sanitizeUrlSecrets(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return '';
  try {
    const parsed = new URL(str);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '***');
      }
    }
    return parsed.toString();
  } catch {
    return str
      .replace(/([?&](?:token|key|apikey|api_key|secret|password|pass|access_token|refresh_token|auth|sig|signature|client_secret)=)[^&#\s]*/gi, '$1***')
      .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@');
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactSecretsInText(text, extraSecrets = []) {
  let out = String(text ?? '');
  if (!out) return '';

  // Secretos conocidos explícitos
  for (const secret of extraSecrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4) {
      out = out.replace(new RegExp(escapeRegExp(s), 'g'), '***');
    }
  }

  // Authorization Bearer / Basic
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***');
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1***');

  // Posibles tokens JWT
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, 'eyJ***.***.***');

  // Credenciales en URLs
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@');
  out = out.replace(
    /(^|[\s?&;])((?:token|key|apikey|api_key|secret|password|pass|access_token|refresh_token|auth|sig|signature|client_secret)=)[^&#\s"'<>]*/gi,
    '$1$2***'
  );

  // Pares JSON/texto comunes con secretos
  out = out.replace(
    /("(?:password|passwd|smtp_pass|secret|api_key|apikey|access_token|refresh_token|client_secret|authorization|x-api-key)"\s*:\s*")([^"]+)(")/gi,
    '$1***$3'
  );

  return out;
}

export function collectApiSecrets(apiConfig) {
  const secrets = [];
  if (!apiConfig) return secrets;
  try {
    const auth = decryptAuthConfig(apiConfig.auth_config ?? apiConfig.auth_config_json);
    if (auth.token) secrets.push(String(auth.token));
    if (auth.keyValue) secrets.push(String(auth.keyValue));
    if (auth.password) secrets.push(String(auth.password));
  } catch {
    // No propagar si el secreto está dañado aquí
  }
  try {
    const headers = decryptHeadersMap(apiConfig.headers ?? apiConfig.headers_json);
    for (const [k, v] of Object.entries(headers)) {
      if (isSensitiveHeaderName(k) && v) {
        secrets.push(String(v));
      }
    }
  } catch {
    // Ignorar
  }
  return secrets;
}
