import express from 'express';
import { getDb, getDbPath, getServerPort, getSetting, getSettings, setSettings, toPlain } from '../db.js';
import { requireAdmin } from '../auth.js';
import { createConsistentBackup } from '../backup.js';
import {
  decryptAuthConfig,
  decryptHeadersMap,
  encryptAuthConfig,
  encryptHeadersMap,
  encryptSecret,
  isEncrypted,
  isSensitiveHeaderName,
  maskAuthConfigForAdmin,
  maskHeadersForAdmin,
  redactSecretsInText,
} from '../crypto.js';
import {
  executeHttpCheck,
  getMonitorHealth,
  isWriteMethod,
  processOutboxOnce,
  runApiCheck,
} from '../monitor.js';
import { sendTestEmail } from '../mailer.js';
import { createRateLimiter } from '../rateLimit.js';
import { isAlwaysBlockedIp, parseAllowlist, resolveAndValidateTarget, validateTargetUrl } from '../ssrf.js';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ALLOWED_AUTH = new Set(['none', 'bearer', 'api_key', 'basic']);

function parsePositiveIntId(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function parseHeadersInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: {} };
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'El campo de headers no contiene JSON válido.' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Los headers deben ser un objeto clave-valor.' };
  }
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (key.length > 120) return { ok: false, error: `Nombre de header demasiado largo: "${key.slice(0, 30)}..."` };
    if (/[\r\n]/.test(key) || /[\r\n]/.test(String(v ?? ''))) {
      return { ok: false, error: 'Los headers no pueden contener saltos de línea.' };
    }
    clean[key] = String(v ?? '').slice(0, 4096);
  }
  return { ok: true, value: clean };
}

function parseAuthInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: {} };
  let obj = raw;
  if (typeof raw === 'string') {
    if (isEncrypted(raw)) return { ok: true, value: decryptAuthConfig(raw) };
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'La configuración de autenticación no contiene JSON válido.' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'La configuración de autenticación debe ser un objeto.' };
  }
  return { ok: true, value: obj };
}

function isPlaceholderMask(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  return trimmed === '••••••••' || trimmed === '***' || trimmed === '[REDACTED]';
}

function mergeAuthConfig(authType, incoming, existingRaw, clearFlags = {}) {
  const type = String(authType || 'none').toLowerCase();
  if (type === 'none') return {};

  let existing = {};
  try {
    existing = decryptAuthConfig(existingRaw);
  } catch {
    existing = {};
  }

  const out = {};
  if (type === 'bearer') {
    if (clearFlags.clear_token || incoming.clear_token) {
      out.token = '';
    } else if (typeof incoming.token === 'string' && incoming.token.length > 0 && !isPlaceholderMask(incoming.token)) {
      out.token = incoming.token.trim();
    } else {
      out.token = existing.token || '';
    }
  } else if (type === 'api_key') {
    out.keyName = String(incoming.keyName ?? existing.keyName ?? 'X-API-Key').trim().slice(0, 120) || 'X-API-Key';
    if (clearFlags.clear_keyValue || incoming.clear_keyValue) {
      out.keyValue = '';
    } else if (typeof incoming.keyValue === 'string' && incoming.keyValue.length > 0 && !isPlaceholderMask(incoming.keyValue)) {
      out.keyValue = incoming.keyValue.trim();
    } else {
      out.keyValue = existing.keyValue || '';
    }
  } else if (type === 'basic') {
    out.username = String(incoming.username ?? existing.username ?? '').trim().slice(0, 200);
    if (clearFlags.clear_password || incoming.clear_password) {
      out.password = '';
    } else if (typeof incoming.password === 'string' && incoming.password.length > 0 && !isPlaceholderMask(incoming.password)) {
      out.password = incoming.password;
    } else {
      out.password = existing.password || '';
    }
  }
  return out;
}

function mergeHeaders(incomingHeaders, sensitiveHeaderUpdates, existingRawJson) {
  let existing = {};
  try {
    existing = decryptHeadersMap(existingRawJson);
  } catch {
    existing = {};
  }

  const merged = {};

  // Conservar o actualizar headers no sensibles enviados desde formulario
  for (const [k, v] of Object.entries(incomingHeaders || {})) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (isSensitiveHeaderName(key)) {
      // Si se envía vacío o máscara para un header sensible existente, conservar
      const matchExisting = Object.keys(existing).find((ek) => ek.toLowerCase() === key.toLowerCase());
      if ((!v || isPlaceholderMask(v)) && matchExisting) {
        merged[key] = existing[matchExisting];
      } else if (v && !isPlaceholderMask(v)) {
        merged[key] = String(v);
      }
    } else {
      merged[key] = String(v ?? '');
    }
  }

  // Gestión explícita de headers sensibles (keep / set / delete)
  if (Array.isArray(sensitiveHeaderUpdates)) {
    for (const item of sensitiveHeaderUpdates) {
      const key = String(item?.key || '').trim();
      if (!key) continue;
      const action = String(item?.action || 'keep').toLowerCase();
      if (action === 'delete') {
        for (const mk of Object.keys(merged)) {
          if (mk.toLowerCase() === key.toLowerCase()) delete merged[mk];
        }
        continue;
      }
      if (action === 'set') {
        const val = String(item?.value ?? '');
        if (val && !isPlaceholderMask(val)) {
          merged[key] = val;
        }
      } else {
        // keep
        const matchExisting = Object.keys(existing).find((ek) => ek.toLowerCase() === key.toLowerCase());
        if (matchExisting) {
          merged[matchExisting] = existing[matchExisting];
        }
      }
    }
  }

  return merged;
}

function validateApiPayload(body, existingRow = null) {
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const groupName = String(body.group_name || 'General').trim() || 'General';
  const url = String(body.url || '').trim();
  const method = String(body.method || 'GET').toUpperCase();
  const authType = String(body.auth_type || 'none').toLowerCase();
  const expectedStatus = String(body.expected_status_codes || '2xx').trim() || '2xx';
  const expectedBody = String(body.expected_body_contains || '').trim();
  const alertEmails = String(body.alert_emails || '').trim();
  const bodyStr = String(body.body || '');

  if (!name || name.length > 160) {
    return { error: 'El nombre de la API es obligatorio (máximo 160 caracteres).' };
  }
  if (description.length > 500) {
    return { error: 'La descripción no puede exceder 500 caracteres.' };
  }
  if (groupName.length > 80) {
    return { error: 'El grupo no puede exceder 80 caracteres.' };
  }
  if (url.length > 2048) {
    return { error: 'La URL excede la longitud máxima permitida.' };
  }
  if (!ALLOWED_METHODS.has(method)) {
    return { error: `Método HTTP inválido: ${method}.` };
  }
  if (!ALLOWED_AUTH.has(authType)) {
    return { error: `Tipo de autenticación inválido: ${authType}.` };
  }
  if (bodyStr.length > 100_000) {
    return { error: 'El cuerpo de la petición excede 100 KB.' };
  }
  if (expectedStatus.length > 100) {
    return { error: 'La especificación de códigos HTTP es demasiado larga.' };
  }
  if (expectedBody.length > 500) {
    return { error: 'La validación de respuesta es demasiado larga.' };
  }
  if (alertEmails.length > 1000) {
    return { error: 'La lista de correos es demasiado larga.' };
  }

  // Validación SSRF síncrona
  const allowlist = getSetting('ssrf_allowlist', '');
  const urlCheck = validateTargetUrl(url, { allowlist, localPort: getServerPort() });
  if (!urlCheck.ok) {
    return { error: urlCheck.error };
  }

  const parsedHeaders = parseHeadersInput(body.headers ?? body.headers_json);
  if (!parsedHeaders.ok) return { error: parsedHeaders.error };

  const parsedAuth = parseAuthInput(body.auth_config ?? body.auth_config_json);
  if (!parsedAuth.ok) return { error: parsedAuth.error };

  const existingAuthRaw = existingRow ? existingRow.auth_config_json : '{}';
  const existingHeadersRaw = existingRow ? existingRow.headers_json : '{}';

  const mergedAuth = mergeAuthConfig(authType, parsedAuth.value, existingAuthRaw, body);
  const mergedHeaders = mergeHeaders(
    parsedHeaders.value,
    body.sensitive_header_updates,
    existingHeadersRaw
  );

  // Política de métodos de escritura
  const isWrite = isWriteMethod(method);
  let allowWriteMethod = 0;
  if (isWrite) {
    const explicitlyConfirmed =
      body.allow_write_method === true ||
      body.allow_write_method === 1 ||
      body.write_method_confirmed === true;
    const isDemoMock = urlCheck.isMock;
    allowWriteMethod = explicitlyConfirmed || isDemoMock ? 1 : 0;
  }

  const degradedThresholdRaw = body.degraded_threshold_ms;
  const degradedThresholdMs =
    degradedThresholdRaw !== undefined && degradedThresholdRaw !== null && degradedThresholdRaw !== ''
      ? clampInt(degradedThresholdRaw, 200, 60000, null)
      : null;

  return {
    data: {
      name,
      description,
      group_name: groupName,
      url,
      method,
      headers_json: JSON.stringify(encryptHeadersMap(mergedHeaders)),
      auth_type: authType,
      auth_config_json: encryptAuthConfig(mergedAuth),
      body: bodyStr,
      expected_status_codes: expectedStatus,
      expected_body_contains: expectedBody,
      timeout_ms: clampInt(body.timeout_ms, 1000, 60000, 10000),
      interval_seconds: clampInt(body.interval_seconds, 10, 86400, 60),
      failure_threshold: clampInt(body.failure_threshold, 1, 20, 2),
      recovery_threshold: clampInt(body.recovery_threshold, 1, 20, 1),
      degraded_threshold_ms: degradedThresholdMs,
      alert_emails: alertEmails,
      enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
      is_public: body.is_public === false || body.is_public === 0 ? 0 : 1,
      is_demo: urlCheck.isMock || Boolean(existingRow?.is_demo) ? 1 : 0,
      allow_write_method: allowWriteMethod,
    },
    isWriteMethod: isWrite,
  };
}

function formatAdminApiRow(row) {
  const api = toPlain(row);
  let headersObj = {};
  try {
    headersObj = JSON.parse(api.headers_json || '{}');
  } catch {
    headersObj = {};
  }
  const { headers, sensitive_headers } = maskHeadersForAdmin(headersObj);
  const auth_config = maskAuthConfigForAdmin(api.auth_type, api.auth_config_json);

  return {
    id: api.id,
    name: api.name,
    description: api.description,
    group_name: api.group_name,
    url: api.url,
    method: api.method,
    headers,
    sensitive_headers,
    auth_type: api.auth_type,
    auth_config,
    body: api.body,
    expected_status_codes: api.expected_status_codes,
    expected_body_contains: api.expected_body_contains,
    timeout_ms: api.timeout_ms,
    interval_seconds: api.interval_seconds,
    failure_threshold: api.failure_threshold,
    recovery_threshold: Number(api.recovery_threshold || 1),
    degraded_threshold_ms: api.degraded_threshold_ms,
    alert_emails: api.alert_emails,
    enabled: Boolean(api.enabled),
    is_public: api.is_public !== 0,
    is_demo: Boolean(api.is_demo),
    allow_write_method: Boolean(api.allow_write_method),
    archived_at: api.archived_at || null,
    current_status: api.current_status,
    consecutive_failures: api.consecutive_failures,
    consecutive_successes: Number(api.consecutive_successes || 0),
    first_failure_at: api.first_failure_at || null,
    last_checked_at: api.last_checked_at,
    last_status_code: api.last_status_code,
    last_response_time_ms: api.last_response_time_ms,
    last_error: api.last_error ? redactSecretsInText(api.last_error) : '',
    created_at: api.created_at,
    updated_at: api.updated_at,
  };
}

function validateAllowlistInput(raw) {
  const cleaned = String(raw || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of cleaned) {
    const bare = item.replace(/^\[|\]$/g, '').split('/')[0].split(':')[0].toLowerCase();
    if (isAlwaysBlockedIp(bare) || bare === 'metadata.google.internal' || bare === 'metadata.goog') {
      return { ok: false, error: `No se permite incluir la dirección de metadatos "${item}" en la lista blanca.` };
    }
  }
  return { ok: true, value: Array.from(new Set(cleaned)).join(',') };
}

function formatSettingsForResponse(s) {
  return {
    smtp_mode: s.smtp_mode || 'test',
    smtp_host: s.smtp_host || '',
    smtp_port: s.smtp_port || '587',
    smtp_secure: s.smtp_secure === 'true',
    smtp_user: s.smtp_user || '',
    has_smtp_pass: Boolean(s.smtp_pass),
    smtp_from_name: s.smtp_from_name || 'API Pulse Monitor',
    smtp_from_email: s.smtp_from_email || '',
    default_alert_emails: s.default_alert_emails || '',
    notify_on_recovery: s.notify_on_recovery !== 'false',
    alert_cooldown_minutes: Number(s.alert_cooldown_minutes ?? 15),
    portal_title: s.portal_title || 'API Pulse',
    degraded_threshold_ms: Number(s.degraded_threshold_ms ?? 1500),
    retention_days: Number(s.retention_days ?? 90),
    max_concurrent_checks: Number(s.max_concurrent_checks ?? 5),
    max_response_bytes: Number(s.max_response_bytes ?? 1048576),
    capture_response_snippets: s.capture_response_snippets === 'true',
    public_hide_private_urls: s.public_hide_private_urls !== 'false',
    ssrf_allowlist: s.ssrf_allowlist || '',
    timezone: s.timezone || 'America/Mexico_City',
  };
}

export function createAdminRouter() {
  const router = express.Router();
  router.use(requireAdmin);

  const manualCheckLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    keyGenerator: (req) => `check:${req.user?.id || req.ip}`,
    message: 'Límite de pruebas manuales alcanzado. Espera un minuto antes de reintentar.',
  });

  const testEmailLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 5,
    keyGenerator: (req) => `test-email:${req.user?.id || req.ip}`,
    message: 'Límite de correos de prueba alcanzado (máximo 5 cada 5 minutos).',
  });

  // Listar todas las APIs (sin secretos en claro)
  router.get('/apis', (req, res) => {
    const includeArchived = req.query.includeArchived === 'true';
    const sql = includeArchived
      ? 'SELECT * FROM apis ORDER BY archived_at IS NOT NULL ASC, group_name ASC, name ASC'
      : 'SELECT * FROM apis WHERE archived_at IS NULL ORDER BY group_name ASC, name ASC';
    const rows = getDb().prepare(sql).all();
    res.json({ apis: rows.map(formatAdminApiRow) });
  });

  // Probar solicitud HTTP sin persistir (antes «prueba en seco»)
  router.post('/apis/test', manualCheckLimiter, async (req, res) => {
    const b = req.body || {};
    const method = String(b.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return res.status(400).json({ error: `Método HTTP inválido: ${method}.` });
    }

    const allowlist = getSetting('ssrf_allowlist', '');
    const urlCheck = validateTargetUrl(b.url, { allowlist, localPort: getServerPort() });
    if (!urlCheck.ok) {
      return res.status(400).json({ error: urlCheck.error });
    }

    let existingRow = null;
    if (b.apiId) {
      const apiId = parsePositiveIntId(b.apiId);
      if (apiId) {
        existingRow = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(apiId) || null;
      }
    }

    const writeConfirmed =
      b.write_method_confirmed === true ||
      b.allow_write_method === true ||
      Boolean(existingRow?.allow_write_method) ||
      urlCheck.isMock;

    if (isWriteMethod(method) && !writeConfirmed) {
      return res.status(400).json({
        error: `El método ${method} puede generar efectos secundarios. Confirma explícitamente la ejecución antes de probar la solicitud.`,
      });
    }

    const parsedHeaders = parseHeadersInput(b.headers ?? b.headers_json);
    if (!parsedHeaders.ok) return res.status(400).json({ error: parsedHeaders.error });

    const parsedAuth = parseAuthInput(b.auth_config ?? b.auth_config_json);
    if (!parsedAuth.ok) return res.status(400).json({ error: parsedAuth.error });

    const mergedAuth = mergeAuthConfig(
      b.auth_type || 'none',
      parsedAuth.value,
      existingRow ? existingRow.auth_config_json : '{}',
      b
    );
    const mergedHeaders = mergeHeaders(
      parsedHeaders.value,
      b.sensitive_header_updates,
      existingRow ? existingRow.headers_json : '{}'
    );

    const config = {
      name: String(b.name || 'Prueba manual'),
      url: b.url,
      method,
      headers: mergedHeaders,
      auth_type: b.auth_type || 'none',
      auth_config: mergedAuth,
      body: b.body || '',
      expected_status_codes: b.expected_status_codes || '2xx',
      expected_body_contains: b.expected_body_contains || '',
      timeout_ms: clampInt(b.timeout_ms, 1000, 60000, 10000),
      degraded_threshold_ms: b.degraded_threshold_ms || undefined,
      allow_write_method: writeConfirmed ? 1 : 0,
    };

    const result = await executeHttpCheck(config, {
      dryRun: true,
      writeMethodConfirmed: writeConfirmed,
    });
    res.json({ result });
  });

  // Crear API
  router.post('/apis', async (req, res) => {
    const parsed = validateApiPayload(req.body || {}, null);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    // Validación DNS/SSRF antes de persistir
    try {
      await resolveAndValidateTarget(parsed.data.url, {
        allowlist: getSetting('ssrf_allowlist', ''),
        localPort: getServerPort(),
      });
    } catch (err) {
      if (err.code === 'SSRF_POLICY_BLOCKED') {
        return res.status(400).json({ error: err.message });
      }
      // Si es error DNS temporal, permitir guardar pero no fallar el alta
    }

    const d = parsed.data;
    const nowIso = new Date().toISOString();
    const initialStatus = d.enabled ? 'pending' : 'paused';

    const insertRes = getDb()
      .prepare(`
        INSERT INTO apis (
          name, description, group_name, url, method, headers_json, auth_type, auth_config_json,
          body, expected_status_codes, expected_body_contains, timeout_ms, interval_seconds,
          failure_threshold, recovery_threshold, degraded_threshold_ms, alert_emails,
          enabled, is_public, is_demo, allow_write_method, current_status,
          consecutive_failures, consecutive_successes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `)
      .run(
        d.name,
        d.description,
        d.group_name,
        d.url,
        d.method,
        d.headers_json,
        d.auth_type,
        d.auth_config_json,
        d.body,
        d.expected_status_codes,
        d.expected_body_contains,
        d.timeout_ms,
        d.interval_seconds,
        d.failure_threshold,
        d.recovery_threshold,
        d.degraded_threshold_ms,
        d.alert_emails,
        d.enabled,
        d.is_public,
        d.is_demo,
        d.allow_write_method,
        initialStatus,
        nowIso,
        nowIso
      );

    const newId = Number(insertRes.lastInsertRowid);

    // No ejecutar check inicial automático en métodos de escritura sin autorización explícita
    const shouldRunInitial =
      d.enabled &&
      req.body?.runInitialCheck !== false &&
      (!parsed.isWriteMethod || Boolean(d.allow_write_method));

    if (shouldRunInitial) {
      await runApiCheck(newId, { origin: 'manual' }).catch(() => null);
    }

    const row = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(newId);
    res.status(201).json({
      api: formatAdminApiRow(row),
      initialCheckSkipped: d.enabled && parsed.isWriteMethod && !d.allow_write_method,
    });
  });

  // Actualizar API
  router.put('/apis/:id', (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const parsed = validateApiPayload(req.body || {}, toPlain(existing));
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const d = parsed.data;
    const nowIso = new Date().toISOString();
    const isArchived = Boolean(existing.archived_at);
    const nextEnabled = isArchived ? 0 : d.enabled;
    const nextStatus = !nextEnabled
      ? 'paused'
      : existing.current_status === 'paused'
        ? 'pending'
        : existing.current_status;

    getDb()
      .prepare(`
        UPDATE apis
        SET name = ?, description = ?, group_name = ?, url = ?, method = ?,
            headers_json = ?, auth_type = ?, auth_config_json = ?, body = ?,
            expected_status_codes = ?, expected_body_contains = ?, timeout_ms = ?,
            interval_seconds = ?, failure_threshold = ?, recovery_threshold = ?,
            degraded_threshold_ms = ?, alert_emails = ?, enabled = ?, is_public = ?,
            allow_write_method = ?, current_status = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        d.name,
        d.description,
        d.group_name,
        d.url,
        d.method,
        d.headers_json,
        d.auth_type,
        d.auth_config_json,
        d.body,
        d.expected_status_codes,
        d.expected_body_contains,
        d.timeout_ms,
        d.interval_seconds,
        d.failure_threshold,
        d.recovery_threshold,
        d.degraded_threshold_ms,
        d.alert_emails,
        nextEnabled,
        d.is_public,
        d.allow_write_method,
        nextStatus,
        nowIso,
        id
      );

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ api: formatAdminApiRow(updated) });
  });

  // Pausar / Reanudar API
  router.patch('/apis/:id/toggle', (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });
    if (existing.archived_at) {
      return res.status(400).json({ error: 'No se puede reanudar una API archivada. Restáurala primero.' });
    }

    const nextEnabled = existing.enabled ? 0 : 1;
    const nextStatus = nextEnabled ? 'pending' : 'paused';
    getDb()
      .prepare('UPDATE apis SET enabled = ?, current_status = ?, updated_at = ? WHERE id = ?')
      .run(nextEnabled, nextStatus, new Date().toISOString(), id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ api: formatAdminApiRow(updated) });
  });

  // Archivar API (borrado lógico que conserva checks e incidentes)
  router.post('/apis/:id/archive', (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const nowIso = new Date().toISOString();
    getDb()
      .prepare("UPDATE apis SET archived_at = ?, enabled = 0, current_status = 'paused', updated_at = ? WHERE id = ?")
      .run(nowIso, nowIso, id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ ok: true, api: formatAdminApiRow(updated) });
  });

  // Restaurar API archivada (queda pausada hasta que el admin la habilite)
  router.post('/apis/:id/restore', (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const nowIso = new Date().toISOString();
    getDb()
      .prepare("UPDATE apis SET archived_at = NULL, enabled = 0, current_status = 'paused', updated_at = ? WHERE id = ?")
      .run(nowIso, id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ ok: true, api: formatAdminApiRow(updated) });
  });

  // Eliminar definitivamente una API (requiere confirmación explícita con el nombre)
  router.delete('/apis/:id', (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT id, name FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const confirmName = String(req.body?.confirmName ?? req.query?.confirmName ?? '').trim();
    if (confirmName !== existing.name) {
      return res.status(400).json({
        error: `Para eliminar definitivamente esta API debes confirmar escribiendo su nombre exacto: "${existing.name}".`,
      });
    }

    const result = getDb().prepare('DELETE FROM apis WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: 'API no encontrada.' });
    res.json({ ok: true });
  });

  // Ejecutar revisión manual inmediata
  router.post('/apis/:id/check', manualCheckLimiter, async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT id, archived_at FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });
    if (existing.archived_at) {
      return res.status(400).json({ error: 'No se puede revisar una API archivada.' });
    }

    const outcome = await runApiCheck(id, { origin: 'manual' });
    if (!outcome) {
      return res.status(409).json({ error: 'Ya hay una revisión en curso para esta API.' });
    }
    if (outcome.blocked) {
      return res.status(400).json({ error: outcome.error });
    }

    res.json({
      check: outcome.check,
      api: formatAdminApiRow(outcome.api),
      incidentEvent: outcome.incidentEvent,
      alertResult: outcome.alertResult,
    });
  });

  // Obtener configuración (nunca expone contraseña SMTP en texto plano)
  router.get('/settings', (_req, res) => {
    res.json({ settings: formatSettingsForResponse(getSettings()) });
  });

  // Guardar configuración
  router.put('/settings', (req, res) => {
    const b = req.body || {};
    const existing = getSettings();

    const allowlistCheck = validateAllowlistInput(b.ssrf_allowlist ?? existing.ssrf_allowlist ?? '');
    if (!allowlistCheck.ok) {
      return res.status(400).json({ error: allowlistCheck.error });
    }

    const updates = {
      smtp_mode: b.smtp_mode === 'smtp' ? 'smtp' : 'test',
      smtp_host: String(b.smtp_host ?? existing.smtp_host ?? '').trim().slice(0, 255),
      smtp_port: String(clampInt(b.smtp_port, 1, 65535, 587)),
      smtp_secure: b.smtp_secure === true || b.smtp_secure === 'true' ? 'true' : 'false',
      smtp_user: String(b.smtp_user ?? existing.smtp_user ?? '').trim().slice(0, 255),
      smtp_from_name: String(b.smtp_from_name ?? existing.smtp_from_name ?? 'API Pulse Monitor').trim().slice(0, 120),
      smtp_from_email: String(b.smtp_from_email ?? existing.smtp_from_email ?? '').trim().slice(0, 255),
      default_alert_emails: String(b.default_alert_emails ?? existing.default_alert_emails ?? '').trim().slice(0, 2000),
      notify_on_recovery: b.notify_on_recovery === false || b.notify_on_recovery === 'false' ? 'false' : 'true',
      alert_cooldown_minutes: String(clampInt(b.alert_cooldown_minutes, 0, 1440, 15)),
      portal_title: String(b.portal_title ?? existing.portal_title ?? 'API Pulse').trim().slice(0, 80) || 'API Pulse',
      degraded_threshold_ms: String(clampInt(b.degraded_threshold_ms, 200, 30000, 1500)),
      retention_days: String(clampInt(b.retention_days ?? existing.retention_days, 1, 3650, 90)),
      max_concurrent_checks: String(clampInt(b.max_concurrent_checks ?? existing.max_concurrent_checks, 1, 50, 5)),
      capture_response_snippets:
        b.capture_response_snippets === true || b.capture_response_snippets === 'true' ? 'true' : 'false',
      public_hide_private_urls:
        b.public_hide_private_urls === false || b.public_hide_private_urls === 'false' ? 'false' : 'true',
      ssrf_allowlist: allowlistCheck.value,
      timezone: String(b.timezone ?? existing.timezone ?? 'America/Mexico_City').trim().slice(0, 64) || 'America/Mexico_City',
    };

    if (b.clear_smtp_pass === true) {
      updates.smtp_pass = '';
    } else if (typeof b.smtp_pass === 'string' && b.smtp_pass.length > 0 && !isPlaceholderMask(b.smtp_pass)) {
      updates.smtp_pass = encryptSecret(b.smtp_pass);
    }

    setSettings(updates);
    res.json({
      ok: true,
      message: 'Configuración guardada correctamente.',
      settings: formatSettingsForResponse(getSettings()),
    });
  });

  // Enviar correo de prueba
  router.post('/settings/test-email', testEmailLimiter, async (req, res) => {
    const { to, config } = req.body || {};
    const target = String(to || '').trim();
    if (!target || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido para la prueba.' });
    }
    const result = await sendTestEmail(target, config || null);
    if (!result.ok) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Historial de correos / alertas (paginado)
  router.get('/emails', (req, res) => {
    const limit = clampInt(req.query.limit, 1, 200, 100);
    const offset = clampInt(req.query.offset, 0, 100000, 0);

    const db = getDb();
    const total = Number(db.prepare('SELECT COUNT(*) AS c FROM email_logs').get().c);
    const rows = db
      .prepare(`
        SELECT e.*, a.name AS api_name
        FROM email_logs e
        LEFT JOIN apis a ON a.id = e.api_id
        ORDER BY e.sent_at DESC
        LIMIT ? OFFSET ?
      `)
      .all(limit, offset)
      .map(toPlain);

    res.json({ emails: rows, total, limit, offset });
  });

  // Salud detallada del motor de monitoreo y BD
  router.get('/health', (_req, res) => {
    const monitor = getMonitorHealth();
    const db = getDb();
    const apiCounts = toPlain(
      db
        .prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS activeTotal,
            SUM(CASE WHEN archived_at IS NULL AND enabled = 1 THEN 1 ELSE 0 END) AS enabledTotal,
            SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archivedTotal
          FROM apis
        `)
        .get()
    );
    const openIncidents = Number(db.prepare("SELECT COUNT(*) AS c FROM incidents WHERE status = 'open'").get().c);
    const totalChecks = Number(db.prepare('SELECT COUNT(*) AS c FROM checks').get().c);
    const totalRollups = Number(db.prepare('SELECT COUNT(*) AS c FROM check_rollups').get().c);

    res.json({
      status: monitor.dbOk && !monitor.stale ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      monitor,
      database: {
        ok: monitor.dbOk,
        apis: apiCounts,
        openIncidents,
        totalChecks,
        totalRollups,
      },
    });
  });

  // Cola de notificaciones (outbox)
  router.get('/outbox', (req, res) => {
    const limit = clampInt(req.query.limit, 1, 200, 50);
    const rows = getDb()
      .prepare(`
        SELECT o.id, o.dedupe_key, o.api_id, a.name AS api_name, o.incident_id,
               o.event_type, o.status, o.attempts, o.max_attempts,
               o.next_attempt_at, o.last_error, o.email_log_id,
               o.created_at, o.updated_at, o.sent_at
        FROM notification_outbox o
        LEFT JOIN apis a ON a.id = o.api_id
        ORDER BY o.id DESC
        LIMIT ?
      `)
      .all(limit)
      .map(toPlain);

    res.json({ items: rows });
  });

  // Reintentar entrada fallida/muerta de la cola de alertas
  router.post('/outbox/:id/retry', async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de notificación inválido.' });

    const db = getDb();
    const row = db.prepare('SELECT * FROM notification_outbox WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Notificación no encontrada.' });

    const item = toPlain(row);
    if (item.status === 'sent' || item.status === 'simulated') {
      return res.status(400).json({ error: 'Esta notificación ya fue procesada correctamente.' });
    }

    const nowIso = new Date().toISOString();
    const nextMax = Math.max(Number(item.max_attempts || 5), Number(item.attempts || 0) + 3);
    db.prepare(`
      UPDATE notification_outbox
      SET status = 'pending',
          next_attempt_at = ?,
          max_attempts = ?,
          updated_at = ?
      WHERE id = ?
    `).run(nowIso, nextMax, nowIso, id);

    await processOutboxOnce();
    const updated = toPlain(db.prepare('SELECT * FROM notification_outbox WHERE id = ?').get(id));
    res.json({ ok: true, item: updated });
  });

  // Respaldo consistente de SQLite (WAL-safe via VACUUM INTO)
  router.post('/backup', (_req, res) => {
    try {
      const result = createConsistentBackup(undefined, {
        dbInstance: getDb(),
        dbPath: getDbPath(),
      });
      res.json({
        ok: true,
        backup: {
          fileName: result.fileName,
          createdAt: result.createdAt,
          sizeBytes: result.sizeBytes,
          integrityOk: result.integrityOk,
          fkOk: result.fkOk,
          tablesCount: result.tables.length,
        },
      });
    } catch (err) {
      console.error('[Backup API Error]', err.message);
      res.status(500).json({ error: 'No se pudo generar el respaldo de la base de datos.' });
    }
  });

  return router;
}
