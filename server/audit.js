import { getDb } from './db.js';
import { isSensitiveHeaderName, redactSecretsInText } from './crypto.js';

const SENSITIVE_AUDIT_KEYS = new Set([
  'password',
  'password_hash',
  'currentpassword',
  'newpassword',
  'smtp_pass',
  'token',
  'keyvalue',
  'secret',
  'auth_config',
  'auth_config_json',
  'headers_json',
  'csrf_token',
  'csrftoken',
  'authorization',
  'authheadervalue',
  'jwt_secret',
  'token_hash',
]);

export function sanitizeAuditObject(value, depth = 0) {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    return redactSecretsInText(value).slice(0, 1000);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = String(k || '').toLowerCase();
      if (SENSITIVE_AUDIT_KEYS.has(lower) || isSensitiveHeaderName(lower)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = sanitizeAuditObject(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function recordAudit({
  req = null,
  user = null,
  action,
  entityType,
  entityId = '',
  result = 'ok',
  before = null,
  after = null,
}) {
  try {
    const actor = user || req?.user || null;
    const ipAddress = req ? String(req.ip || req.socket?.remoteAddress || '').slice(0, 64) : '';
    const beforeJson = before !== null && before !== undefined ? JSON.stringify(sanitizeAuditObject(before)) : '';
    const afterJson = after !== null && after !== undefined ? JSON.stringify(sanitizeAuditObject(after)) : '';

    getDb()
      .prepare(`
        INSERT INTO audit_logs (
          actor_user_id, actor_email, actor_role, action, entity_type, entity_id,
          result, ip_address, before_json, after_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        actor?.id ?? null,
        String(actor?.email || ''),
        String(actor?.role || ''),
        String(action || 'unknown'),
        String(entityType || 'system'),
        String(entityId ?? ''),
        String(result || 'ok'),
        ipAddress,
        beforeJson,
        afterJson,
        new Date().toISOString()
      );
  } catch (err) {
    console.error('[Audit Error]', err.message);
  }
}
