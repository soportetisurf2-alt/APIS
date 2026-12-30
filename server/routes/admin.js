import express from 'express';
import bcrypt from 'bcryptjs';
import { getDb, getDbPath, getServerPort, getSetting, getSettings, setSettings, toPlain } from '../db.js';
import {
  ALLOWED_ROLES,
  requireAdmin,
  requireOperator,
  requireViewer,
  validatePasswordStrength,
} from '../auth.js';
import { recordAudit } from '../audit.js';
import { createConsistentBackup } from '../backup.js';
import { refreshMaintenanceStatuses } from '../maintenance.js';
import {
  deliverWebhookChannel,
  encryptChannelConfig,
  maskChannelForAdmin,
  validateChannelConfig,
} from '../notifications.js';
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
import { getEventsSince, subscribeEvents } from '../events.js';
import { computeStats, percentile } from '../stats.js';
import { sendTestEmail } from '../mailer.js';
import { createRateLimiter } from '../rateLimit.js';
import { isAlwaysBlockedIp, resolveAndValidateTarget, validateTargetUrl } from '../ssrf.js';
import { createEnterpriseAdminRouter } from './enterprise.js';
import { evaluateWorkersHealth } from '../workers.js';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ALLOWED_AUTH = new Set(['none', 'bearer', 'api_key', 'basic']);
const ALLOWED_CRITICALITY = new Set(['critical', 'high', 'medium', 'low']);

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

  const environment = String(body.environment ?? existingRow?.environment ?? (urlCheck.isMock ? 'Demo' : 'Producción')).trim().slice(0, 60) || 'Producción';
  const rawCrit = String(body.criticality ?? existingRow?.criticality ?? 'medium').toLowerCase();
  const criticality = ALLOWED_CRITICALITY.has(rawCrit) ? rawCrit : 'medium';
  const owner = String(body.owner ?? existingRow?.owner ?? '').trim().slice(0, 120);

  let tagsArr = [];
  if (Array.isArray(body.tags)) {
    tagsArr = body.tags.map((t) => String(t || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20);
  } else if (typeof body.tags === 'string') {
    tagsArr = body.tags.split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 20);
  } else if (existingRow?.tags_json) {
    try {
      const p = JSON.parse(existingRow.tags_json);
      if (Array.isArray(p)) tagsArr = p;
    } catch {
      tagsArr = [];
    }
  }

  const sloTargetRaw = Number(body.slo_target_pct ?? existingRow?.slo_target_pct ?? 99);
  const slo_target_pct = Number.isFinite(sloTargetRaw)
    ? Math.round(Math.min(100, Math.max(50, sloTargetRaw)) * 100) / 100
    : 99;
  const sloLatencyRaw = body.slo_latency_ms;
  const slo_latency_ms =
    sloLatencyRaw !== undefined && sloLatencyRaw !== null && sloLatencyRaw !== ''
      ? clampInt(sloLatencyRaw, 50, 60000, null)
      : existingRow?.slo_latency_ms ?? null;
  const ssl_warn_days = clampInt(body.ssl_warn_days ?? existingRow?.ssl_warn_days, 1, 180, 30);
  const ssl_critical_days = clampInt(body.ssl_critical_days ?? existingRow?.ssl_critical_days, 1, ssl_warn_days, Math.min(7, ssl_warn_days));
  const quorum_required = clampInt(body.quorum_required ?? existingRow?.quorum_required, 1, 20, 1);

  return {
    data: {
      name,
      description,
      group_name: groupName,
      environment,
      criticality,
      owner,
      tags_json: JSON.stringify(tagsArr),
      slo_target_pct,
      slo_latency_ms,
      ssl_warn_days,
      ssl_critical_days,
      quorum_required,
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

  let tags = [];
  try {
    const parsed = JSON.parse(api.tags_json || '[]');
    if (Array.isArray(parsed)) tags = parsed;
  } catch {
    tags = [];
  }

  let last_tls = null;
  if (api.last_tls_json) {
    try {
      last_tls = JSON.parse(api.last_tls_json);
    } catch {
      last_tls = null;
    }
  }

  const next_check_at =
    api.enabled && !api.archived_at && api.last_checked_at
      ? new Date(new Date(api.last_checked_at).getTime() + Math.max(10, Number(api.interval_seconds) || 60) * 1000).toISOString()
      : null;

  return {
    id: api.id,
    name: api.name,
    description: api.description,
    group_name: api.group_name,
    environment: api.environment || (api.is_demo ? 'Demo' : 'Producción'),
    criticality: api.criticality || 'medium',
    owner: api.owner || '',
    tags,
    slo_target_pct: Number(api.slo_target_pct ?? 99),
    slo_latency_ms: api.slo_latency_ms ?? null,
    ssl_warn_days: Number(api.ssl_warn_days ?? 30),
    ssl_critical_days: Number(api.ssl_critical_days ?? 7),
    quorum_required: Number(api.quorum_required ?? 1),
    multi_point_status: api.multi_point_status || '',
    last_tls,
    next_check_at,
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
    anomaly_enabled: s.anomaly_enabled !== 'false',
    anomaly_window_hours: Number(s.anomaly_window_hours ?? 24),
    anomaly_min_samples: Number(s.anomaly_min_samples ?? 15),
    anomaly_z_threshold: Number(s.anomaly_z_threshold ?? 3.5),
    anomaly_min_delta_ms: Number(s.anomaly_min_delta_ms ?? 150),
    anomaly_consecutive_required: Number(s.anomaly_consecutive_required ?? 3),
    anomaly_cooldown_minutes: Number(s.anomaly_cooldown_minutes ?? 30),
    stale_check_multiplier: Number(s.stale_check_multiplier ?? 3),
    otel_enabled: s.otel_enabled === 'true',
    otel_traceparent_propagate: s.otel_traceparent_propagate === 'true',
    otel_service_name: s.otel_service_name || 'api-pulse',
    correlation_window_minutes: Number(s.correlation_window_minutes ?? 15),
    worker_stale_seconds: Number(s.worker_stale_seconds ?? 90),
  };
}

export function createAdminRouter() {
  const router = express.Router();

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

  // Listar todas las APIs (sin secretos en claro) — lectura para viewer/operator/admin
  router.get('/apis', requireViewer, (req, res) => {
    const includeArchived = req.query.includeArchived === 'true';
    const sql = includeArchived
      ? 'SELECT * FROM apis ORDER BY archived_at IS NOT NULL ASC, group_name ASC, name ASC'
      : 'SELECT * FROM apis WHERE archived_at IS NULL ORDER BY group_name ASC, name ASC';
    const rows = getDb().prepare(sql).all();
    res.json({ apis: rows.map(formatAdminApiRow) });
  });

  // Stream SSE autenticado en vivo (sin JWT en URL)
  router.get('/events', requireViewer, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const writeEvent = (ev) => {
      res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    // Reenviar eventos perdidos tras reconexión
    const lastIdRaw = req.headers['last-event-id'] ?? req.query.lastEventId;
    if (lastIdRaw !== undefined && lastIdRaw !== '') {
      const missed = getEventsSince(Number(lastIdRaw));
      for (const ev of missed) {
        writeEvent(ev);
      }
    }

    // Enviar estado inicial del scheduler inmediatamente
    const initPayload = {
      id: 0,
      version: 1,
      type: 'scheduler.health',
      timestamp: new Date().toISOString(),
      data: getMonitorHealth(),
    };
    res.write(`event: scheduler.health\ndata: ${JSON.stringify(initPayload)}\n\n`);

    const unsubscribe = subscribeEvents((ev) => {
      writeEvent(ev);
    });

    if (!unsubscribe) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Límite de conexiones SSE alcanzado.' })}\n\n`);
      res.end();
      return;
    }

    const heartbeat = setInterval(() => {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 20_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // Ficha detallada de una API (sanitizada) para API Inspector
  router.get('/apis/:id', requireViewer, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const db = getDb();
    const row = db.prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'API no encontrada.' });

    const openIncidentRow = db
      .prepare("SELECT * FROM incidents WHERE api_id = ? AND status = 'open' ORDER BY started_at DESC LIMIT 1")
      .get(id);
    const activeAnomalyRow = db
      .prepare("SELECT * FROM anomaly_events WHERE api_id = ? AND status = 'open' ORDER BY started_at DESC LIMIT 1")
      .get(id);

    res.json({
      api: formatAdminApiRow(row),
      openIncident: openIncidentRow ? toPlain(openIncidentRow) : null,
      activeAnomaly: activeAnomalyRow ? toPlain(activeAnomalyRow) : null,
    });
  });

  // Historial paginado y filtrable de checks por API
  router.get('/apis/:id/checks', requireViewer, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const db = getDb();
    const exists = db.prepare('SELECT id FROM apis WHERE id = ?').get(id);
    if (!exists) return res.status(404).json({ error: 'API no encontrada.' });

    const limit = clampInt(req.query.limit, 1, 100, 25);
    const offset = clampInt(req.query.offset, 0, 100000, 0);

    const conditions = ['api_id = ?'];
    const params = [id];

    if (req.query.status && ['up', 'degraded', 'down'].includes(String(req.query.status))) {
      conditions.push('status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.statusCode && String(req.query.statusCode).trim() !== '') {
      const code = Number(req.query.statusCode);
      if (Number.isInteger(code)) {
        conditions.push('status_code = ?');
        params.push(code);
      }
    }
    if (req.query.errorCategory && String(req.query.errorCategory).trim() !== '') {
      conditions.push('error_category = ?');
      params.push(String(req.query.errorCategory).trim());
    }
    if (req.query.origin && ['scheduler', 'manual', 'demo'].includes(String(req.query.origin))) {
      conditions.push('origin = ?');
      params.push(String(req.query.origin));
    }
    if (req.query.from) {
      const d = new Date(String(req.query.from));
      if (!Number.isNaN(d.getTime())) {
        conditions.push('checked_at >= ?');
        params.push(d.toISOString());
      }
    }
    if (req.query.to) {
      const d = new Date(String(req.query.to));
      if (!Number.isNaN(d.getTime())) {
        conditions.push('checked_at <= ?');
        params.push(d.toISOString());
      }
    }

    const where = conditions.join(' AND ');
    const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM checks WHERE ${where}`).get(...params).c);
    const rows = db
      .prepare(`
        SELECT id, api_id, status, status_code, response_time_ms, error_message, error_category,
               response_snippet, response_bytes, origin, scheduled_at, started_at, finished_at,
               is_demo, timings_json, tls_json, http_version, redirect_count, checked_at
        FROM checks
        WHERE ${where}
        ORDER BY checked_at DESC, id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset)
      .map((r) => {
        const c = toPlain(r);
        let timings = null;
        let tls = null;
        if (c.timings_json) {
          try {
            timings = JSON.parse(c.timings_json);
          } catch {
            timings = null;
          }
        }
        if (c.tls_json) {
          try {
            tls = JSON.parse(c.tls_json);
          } catch {
            tls = null;
          }
        }
        return {
          id: c.id,
          api_id: c.api_id,
          status: c.status,
          status_code: c.status_code,
          response_time_ms: c.response_time_ms,
          error_message: c.error_message ? redactSecretsInText(c.error_message) : '',
          error_category: c.error_category || 'none',
          response_snippet: c.response_snippet ? redactSecretsInText(c.response_snippet) : '',
          response_bytes: c.response_bytes,
          origin: c.origin,
          scheduled_at: c.scheduled_at,
          started_at: c.started_at,
          finished_at: c.finished_at,
          is_demo: Boolean(c.is_demo),
          http_version: c.http_version || null,
          redirect_count: Number(c.redirect_count || 0),
          timings,
          tls,
          checked_at: c.checked_at,
        };
      });

    res.json({ checks: rows, total, limit, offset });
  });

  // Resumen técnico y percentiles de tiempos medidos para API Inspector
  router.get('/apis/:id/diagnostics', requireViewer, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const db = getDb();
    const row = db.prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'API no encontrada.' });

    const range = ['24h', '7d', '30d'].includes(String(req.query.range)) ? String(req.query.range) : '24h';
    const hours = range === '30d' ? 720 : range === '7d' ? 168 : 24;
    const fromIso = new Date(Date.now() - hours * 3_600_000).toISOString();

    const errorCategories = db
      .prepare(`
        SELECT error_category, COUNT(*) AS count
        FROM checks
        WHERE api_id = ? AND checked_at >= ? AND status = 'down'
        GROUP BY error_category
        ORDER BY count DESC
      `)
      .all(id, fromIso)
      .map(toPlain);

    const timedRows = db
      .prepare(`
        SELECT timings_json
        FROM checks
        WHERE api_id = ? AND checked_at >= ? AND timings_json IS NOT NULL AND timings_json != ''
        ORDER BY checked_at DESC
        LIMIT 300
      `)
      .all(id, fromIso);

    const phases = { dnsMs: [], tcpMs: [], tlsMs: [], ttfbMs: [], downloadMs: [], totalMs: [] };
    for (const tr of timedRows) {
      try {
        const t = JSON.parse(tr.timings_json);
        for (const key of Object.keys(phases)) {
          if (typeof t[key] === 'number' && Number.isFinite(t[key])) {
            phases[key].push(t[key]);
          }
        }
      } catch {
        // Ignorar registros malformados
      }
    }

    const timingSummary = {};
    for (const [key, arr] of Object.entries(phases)) {
      if (arr.length === 0) {
        timingSummary[key] = null;
      } else {
        arr.sort((a, b) => a - b);
        timingSummary[key] = {
          samples: arr.length,
          avgMs: Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100) / 100,
          p50Ms: percentile(arr, 50),
          p95Ms: percentile(arr, 95),
          maxMs: Math.round(arr[arr.length - 1] * 100) / 100,
        };
      }
    }

    const sloStats = computeStats({ range, apiId: id, isAuthenticated: true });
    const recentAnomalies = db
      .prepare(`
        SELECT * FROM anomaly_events
        WHERE api_id = ?
        ORDER BY started_at DESC
        LIMIT 10
      `)
      .all(id)
      .map(toPlain);

    const formattedApi = formatAdminApiRow(row);
    res.json({
      range,
      api: formattedApi,
      slo: sloStats.byApi[0] || null,
      errorCategories,
      timingSamples: timedRows.length,
      timingSummary,
      tls: formattedApi.last_tls,
      anomalies: recentAnomalies,
    });
  });

  // Listar eventos de anomalías estadísticas
  router.get('/anomalies', requireViewer, (req, res) => {
    const db = getDb();
    const limit = clampInt(req.query.limit, 1, 200, 50);
    const conditions = [];
    const params = [];

    if (req.query.status && ['open', 'resolved'].includes(String(req.query.status))) {
      conditions.push('ae.status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.apiId) {
      const apiId = parsePositiveIntId(req.query.apiId);
      if (apiId) {
        conditions.push('ae.api_id = ?');
        params.push(apiId);
      }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(`
        SELECT ae.*, a.name AS api_name, a.group_name, a.environment
        FROM anomaly_events ae
        JOIN apis a ON a.id = ae.api_id
        ${where}
        ORDER BY ae.started_at DESC
        LIMIT ?
      `)
      .all(...params, limit)
      .map(toPlain);

    res.json({ anomalies: rows });
  });

  // Probar solicitud HTTP sin persistir (antes «prueba en seco»)
  router.post('/apis/test', requireAdmin, manualCheckLimiter, async (req, res) => {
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
  router.post('/apis', requireAdmin, async (req, res) => {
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
          name, description, group_name, environment, criticality, owner, tags_json,
          slo_target_pct, slo_latency_ms, ssl_warn_days, ssl_critical_days, quorum_required,
          url, method, headers_json, auth_type, auth_config_json,
          body, expected_status_codes, expected_body_contains, timeout_ms, interval_seconds,
          failure_threshold, recovery_threshold, degraded_threshold_ms, alert_emails,
          enabled, is_public, is_demo, allow_write_method, current_status,
          consecutive_failures, consecutive_successes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `)
      .run(
        d.name,
        d.description,
        d.group_name,
        d.environment,
        d.criticality,
        d.owner,
        d.tags_json,
        d.slo_target_pct,
        d.slo_latency_ms,
        d.ssl_warn_days,
        d.ssl_critical_days,
        d.quorum_required,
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
    const formatted = formatAdminApiRow(row);
    recordAudit({ req, action: 'api.create', entityType: 'api', entityId: newId, after: formatted });
    res.status(201).json({
      api: formatted,
      initialCheckSkipped: d.enabled && parsed.isWriteMethod && !d.allow_write_method,
    });
  });

  // Actualizar API
  router.put('/apis/:id', requireAdmin, (req, res) => {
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
        SET name = ?, description = ?, group_name = ?, environment = ?, criticality = ?,
            owner = ?, tags_json = ?, slo_target_pct = ?, slo_latency_ms = ?,
            ssl_warn_days = ?, ssl_critical_days = ?, quorum_required = ?, url = ?, method = ?,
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
        d.environment,
        d.criticality,
        d.owner,
        d.tags_json,
        d.slo_target_pct,
        d.slo_latency_ms,
        d.ssl_warn_days,
        d.ssl_critical_days,
        d.quorum_required,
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
    const formatted = formatAdminApiRow(updated);
    recordAudit({ req, action: 'api.update', entityType: 'api', entityId: id, before: formatAdminApiRow(existing), after: formatted });
    res.json({ api: formatted });
  });

  // Pausar / Reanudar API (admin u operador)
  router.patch('/apis/:id/toggle', requireOperator, (req, res) => {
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
    const formatted = formatAdminApiRow(updated);
    recordAudit({ req, action: nextEnabled ? 'api.resume' : 'api.pause', entityType: 'api', entityId: id });
    res.json({ api: formatted });
  });

  // Archivar API (borrado lógico que conserva checks e incidentes)
  router.post('/apis/:id/archive', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const nowIso = new Date().toISOString();
    getDb()
      .prepare("UPDATE apis SET archived_at = ?, enabled = 0, current_status = 'paused', updated_at = ? WHERE id = ?")
      .run(nowIso, nowIso, id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    recordAudit({ req, action: 'api.archive', entityType: 'api', entityId: id, before: { name: existing.name } });
    res.json({ ok: true, api: formatAdminApiRow(updated) });
  });

  // Restaurar API archivada (queda pausada hasta que el admin la habilite)
  router.post('/apis/:id/restore', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de API inválido.' });

    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const nowIso = new Date().toISOString();
    getDb()
      .prepare("UPDATE apis SET archived_at = NULL, enabled = 0, current_status = 'paused', updated_at = ? WHERE id = ?")
      .run(nowIso, id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    recordAudit({ req, action: 'api.restore', entityType: 'api', entityId: id, before: { name: existing.name } });
    res.json({ ok: true, api: formatAdminApiRow(updated) });
  });

  // Eliminar definitivamente una API (requiere confirmación explícita con el nombre)
  router.delete('/apis/:id', requireAdmin, (req, res) => {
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
    recordAudit({ req, action: 'api.delete', entityType: 'api', entityId: id, before: { name: existing.name } });
    res.json({ ok: true });
  });

  // Ejecutar revisión manual inmediata (admin u operador)
  router.post('/apis/:id/check', requireOperator, manualCheckLimiter, async (req, res) => {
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
  router.get('/settings', requireAdmin, (_req, res) => {
    res.json({ settings: formatSettingsForResponse(getSettings()) });
  });

  // Guardar configuración
  router.put('/settings', requireAdmin, (req, res) => {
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
      anomaly_enabled: b.anomaly_enabled === false || b.anomaly_enabled === 'false' ? 'false' : 'true',
      anomaly_window_hours: String(clampInt(b.anomaly_window_hours ?? existing.anomaly_window_hours, 1, 168, 24)),
      anomaly_min_samples: String(clampInt(b.anomaly_min_samples ?? existing.anomaly_min_samples, 5, 500, 15)),
      anomaly_z_threshold: String(
        Math.min(10, Math.max(1.5, Number(b.anomaly_z_threshold ?? existing.anomaly_z_threshold ?? 3.5) || 3.5))
      ),
      anomaly_min_delta_ms: String(clampInt(b.anomaly_min_delta_ms ?? existing.anomaly_min_delta_ms, 10, 10000, 150)),
      anomaly_consecutive_required: String(
        clampInt(b.anomaly_consecutive_required ?? existing.anomaly_consecutive_required, 1, 10, 3)
      ),
      anomaly_cooldown_minutes: String(
        clampInt(b.anomaly_cooldown_minutes ?? existing.anomaly_cooldown_minutes, 0, 1440, 30)
      ),
      stale_check_multiplier: String(clampInt(b.stale_check_multiplier ?? existing.stale_check_multiplier, 2, 20, 3)),
      otel_enabled:
        b.otel_enabled !== undefined
          ? b.otel_enabled === true || b.otel_enabled === 'true'
            ? 'true'
            : 'false'
          : existing.otel_enabled || 'false',
      otel_traceparent_propagate:
        b.otel_traceparent_propagate !== undefined
          ? b.otel_traceparent_propagate === true || b.otel_traceparent_propagate === 'true'
            ? 'true'
            : 'false'
          : existing.otel_traceparent_propagate || 'false',
      otel_service_name:
        String(b.otel_service_name ?? existing.otel_service_name ?? 'api-pulse').trim().slice(0, 80) || 'api-pulse',
      correlation_window_minutes: String(
        clampInt(b.correlation_window_minutes ?? existing.correlation_window_minutes, 1, 180, 15)
      ),
      worker_stale_seconds: String(
        clampInt(b.worker_stale_seconds ?? existing.worker_stale_seconds, 15, 3600, 90)
      ),
    };

    if (b.clear_smtp_pass === true) {
      updates.smtp_pass = '';
    } else if (typeof b.smtp_pass === 'string' && b.smtp_pass.length > 0 && !isPlaceholderMask(b.smtp_pass)) {
      updates.smtp_pass = encryptSecret(b.smtp_pass);
    }

    setSettings(updates);
    recordAudit({ req, action: 'settings.update', entityType: 'settings', entityId: 'global', before: formatSettingsForResponse(existing), after: formatSettingsForResponse(getSettings()) });
    res.json({
      ok: true,
      message: 'Configuración guardada correctamente.',
      settings: formatSettingsForResponse(getSettings()),
    });
  });

  // Enviar correo de prueba
  router.post('/settings/test-email', requireAdmin, testEmailLimiter, async (req, res) => {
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
  router.get('/emails', requireAdmin, (req, res) => {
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
  router.get('/health', requireViewer, (_req, res) => {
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
    const { workers } = evaluateWorkersHealth(db);

    res.json({
      status: monitor.dbOk && !monitor.stale ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      monitor,
      workersHealth: {
        total: workers.length,
        online: workers.filter((w) => w.status === 'online').length,
        stale: workers.filter((w) => w.status === 'stale').length,
        offline: workers.filter((w) => w.status === 'offline').length,
      },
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
  router.get('/outbox', requireAdmin, (req, res) => {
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
  router.post('/outbox/:id/retry', requireAdmin, async (req, res) => {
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
  router.post('/backup', requireAdmin, (req, res) => {
    try {
      const result = createConsistentBackup(undefined, {
        dbInstance: getDb(),
        dbPath: getDbPath(),
      });
      recordAudit({ req, action: 'backup.create', entityType: 'backup', entityId: result.fileName });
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

  // =========================================================================
  // FASE 3 — Centro de Incidentes (P1-07)
  // =========================================================================
  router.get('/incidents', requireViewer, (req, res) => {
    const db = getDb();
    const limit = clampInt(req.query.limit, 1, 200, 50);
    const offset = clampInt(req.query.offset, 0, 100000, 0);
    const conditions = [];
    const params = [];

    if (req.query.status && ['open', 'resolved'].includes(String(req.query.status))) {
      conditions.push('i.status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.severity && ['critical', 'major', 'minor'].includes(String(req.query.severity))) {
      conditions.push('i.severity = ?');
      params.push(String(req.query.severity));
    }
    if (req.query.group && String(req.query.group) !== 'all') {
      conditions.push('a.group_name = ?');
      params.push(String(req.query.group));
    }
    if (req.query.apiId) {
      const apiId = parsePositiveIntId(req.query.apiId);
      if (apiId) {
        conditions.push('i.api_id = ?');
        params.push(apiId);
      }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = Number(
      db.prepare(`SELECT COUNT(*) AS c FROM incidents i JOIN apis a ON a.id = i.api_id ${where}`).get(...params).c
    );
    const rows = db
      .prepare(`
        SELECT i.*, a.name AS api_name, a.group_name, a.environment, a.criticality
        FROM incidents i
        JOIN apis a ON a.id = i.api_id
        ${where}
        ORDER BY i.status = 'open' DESC, i.started_at DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset)
      .map((r) => {
        const inc = toPlain(r);
        let tags = [];
        try {
          tags = JSON.parse(inc.tags_json || '[]');
        } catch {
          tags = [];
        }
        return { ...inc, tags, failure_reason: redactSecretsInText(inc.failure_reason || '') };
      });

    res.json({ incidents: rows, total, limit, offset });
  });

  router.get('/incidents/:id', requireViewer, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de incidente inválido.' });
    const db = getDb();
    const row = db
      .prepare(`
        SELECT i.*, a.name AS api_name, a.group_name, a.environment, a.url AS api_url, a.method AS api_method
        FROM incidents i
        JOIN apis a ON a.id = i.api_id
        WHERE i.id = ?
      `)
      .get(id);
    if (!row) return res.status(404).json({ error: 'Incidente no encontrado.' });
    const incident = toPlain(row);
    try {
      incident.tags = JSON.parse(incident.tags_json || '[]');
    } catch {
      incident.tags = [];
    }
    const events = db
      .prepare('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY created_at ASC, id ASC')
      .all(id)
      .map(toPlain);

    const endIso = incident.resolved_at || new Date().toISOString();
    const startMinus = new Date(new Date(incident.first_failure_at || incident.started_at).getTime() - 120_000).toISOString();
    const relatedChecks = db
      .prepare(`
        SELECT id, status, status_code, response_time_ms, error_category, error_message, checked_at
        FROM checks
        WHERE api_id = ? AND checked_at >= ? AND checked_at <= ?
        ORDER BY checked_at DESC
        LIMIT 20
      `)
      .all(incident.api_id, startMinus, endIso)
      .map(toPlain);

    res.json({ incident, events, relatedChecks });
  });

  router.patch('/incidents/:id', requireOperator, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de incidente inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Incidente no encontrado.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const nowIso = new Date().toISOString();
    const updates = {};
    const eventMsgs = [];

    if (b.acknowledge === true && !existing.acknowledged_at) {
      updates.acknowledged_at = nowIso;
      updates.acknowledged_by = req.user.name || req.user.email;
      eventMsgs.push({ type: 'acknowledged', msg: `Incidente reconocido por ${updates.acknowledged_by}.` });
    }
    if (b.assigned_to !== undefined) {
      updates.assigned_to = String(b.assigned_to || '').trim().slice(0, 120);
      eventMsgs.push({ type: 'assigned', msg: `Asignado a: ${updates.assigned_to || 'Sin asignar'}.` });
    }
    if (b.severity && ['critical', 'major', 'minor'].includes(String(b.severity))) {
      updates.severity = String(b.severity);
    }
    if (b.cause_confidence && ['unknown', 'probable', 'confirmed'].includes(String(b.cause_confidence))) {
      updates.cause_confidence = String(b.cause_confidence);
    }
    if (b.cause_summary !== undefined) {
      updates.cause_summary = redactSecretsInText(String(b.cause_summary || '').trim().slice(0, 1000));
    }
    if (b.resolution_notes !== undefined) {
      updates.resolution_notes = redactSecretsInText(String(b.resolution_notes || '').trim().slice(0, 2000));
    }
    if (b.postmortem !== undefined) {
      updates.postmortem = redactSecretsInText(String(b.postmortem || '').trim().slice(0, 5000));
    }
    if (Array.isArray(b.tags)) {
      updates.tags_json = JSON.stringify(b.tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean).slice(0, 20));
    }

    if (b.resolve_manual === true && existing.status === 'open') {
      const justification = String(b.resolution_notes || '').trim();
      if (justification.length < 5) {
        return res.status(400).json({
          error: 'Para cerrar manualmente un incidente debes escribir una justificación técnica (mínimo 5 caracteres).',
        });
      }
      const durationSeconds = Math.max(
        1,
        Math.round((new Date(nowIso).getTime() - new Date(existing.started_at).getTime()) / 1000)
      );
      updates.status = 'resolved';
      updates.resolved_at = nowIso;
      updates.duration_seconds = durationSeconds;
      updates.resolution_type = 'manual';
      eventMsgs.push({ type: 'resolved_manual', msg: `Resuelto manualmente: ${redactSecretsInText(justification)}` });
    }

    if (Object.keys(updates).length === 0) {
      return res.json({ ok: true, incident: existing });
    }

    const setCols = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE incidents SET ${setCols} WHERE id = ?`).run(...Object.values(updates), id);

    for (const ev of eventMsgs) {
      db.prepare(`
        INSERT INTO incident_events (incident_id, event_type, actor_type, actor_user_id, actor_name, message, metadata_json, created_at)
        VALUES (?, ?, 'user', ?, ?, ?, '{}', ?)
      `).run(id, ev.type, req.user.id, req.user.name || req.user.email, ev.msg, nowIso);
    }

    const updated = toPlain(db.prepare('SELECT * FROM incidents WHERE id = ?').get(id));
    recordAudit({ req, action: 'incident.update', entityType: 'incident', entityId: id, before: existing, after: updated });
    res.json({ ok: true, incident: updated });
  });

  router.post('/incidents/:id/notes', requireOperator, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de incidente inválido.' });
    const message = redactSecretsInText(String(req.body?.message || '').trim().slice(0, 2000));
    if (!message) return res.status(400).json({ error: 'La nota no puede estar vacía.' });

    const db = getDb();
    const exists = db.prepare('SELECT id FROM incidents WHERE id = ?').get(id);
    if (!exists) return res.status(404).json({ error: 'Incidente no encontrado.' });

    const nowIso = new Date().toISOString();
    const ins = db
      .prepare(`
        INSERT INTO incident_events (incident_id, event_type, actor_type, actor_user_id, actor_name, message, metadata_json, created_at)
        VALUES (?, 'note', 'user', ?, ?, ?, '{}', ?)
      `)
      .run(id, req.user.id, req.user.name || req.user.email, message, nowIso);

    recordAudit({ req, action: 'incident.note', entityType: 'incident', entityId: id });
    res.status(201).json({
      event: toPlain(db.prepare('SELECT * FROM incident_events WHERE id = ?').get(Number(ins.lastInsertRowid))),
    });
  });

  // =========================================================================
  // FASE 3 — Ventanas de Mantenimiento (P1-06)
  // =========================================================================
  router.get('/maintenance', requireViewer, (_req, res) => {
    const db = getDb();
    refreshMaintenanceStatuses(db);
    const rows = db
      .prepare(`
        SELECT m.*, a.name AS api_name
        FROM maintenance_windows m
        LEFT JOIN apis a ON a.id = m.api_id
        ORDER BY m.starts_at DESC
        LIMIT 100
      `)
      .all()
      .map((r) => ({ ...toPlain(r), exclude_from_slo: Boolean(r.exclude_from_slo) }));
    res.json({ windows: rows });
  });

  router.post('/maintenance', requireOperator, (req, res) => {
    const b = req.body || {};
    const title = String(b.title || '').trim().slice(0, 140);
    const reason = String(b.reason || '').trim().slice(0, 500);
    const owner = String(b.owner || req.user.name || req.user.email || '').trim().slice(0, 120);
    const scopeType = ['all', 'group', 'api'].includes(String(b.scope_type)) ? String(b.scope_type) : 'api';
    const apiId = scopeType === 'api' ? parsePositiveIntId(b.api_id) : null;
    const groupName = scopeType === 'group' ? String(b.group_name || '').trim().slice(0, 80) : '';
    const mode = b.mode === 'suspend_checks' ? 'suspend_checks' : 'mute_alerts';
    const excludeFromSlo = b.exclude_from_slo === true || b.exclude_from_slo === 1 ? 1 : 0;
    const timezone = String(b.timezone || getSetting('timezone', 'America/Mexico_City')).trim().slice(0, 64);

    if (!title) return res.status(400).json({ error: 'El título de la ventana es obligatorio.' });
    if (scopeType === 'api' && !apiId) return res.status(400).json({ error: 'Selecciona una API válida.' });
    if (scopeType === 'group' && !groupName) return res.status(400).json({ error: 'Indica el nombre del grupo.' });

    const startDate = new Date(String(b.starts_at || ''));
    const endDate = new Date(String(b.ends_at || ''));
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
      return res.status(400).json({ error: 'Las fechas de inicio y fin no son válidas (fin debe ser posterior al inicio).' });
    }

    const nowIso = new Date().toISOString();
    const startsAt = startDate.toISOString();
    const endsAt = endDate.toISOString();
    const status = endsAt <= nowIso ? 'completed' : startsAt <= nowIso ? 'active' : 'scheduled';

    const db = getDb();
    const ins = db
      .prepare(`
        INSERT INTO maintenance_windows (
          title, reason, owner, scope_type, api_id, group_name, starts_at, ends_at,
          timezone, mode, exclude_from_slo, status, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(title, reason, owner, scopeType, apiId, groupName, startsAt, endsAt, timezone, mode, excludeFromSlo, status, req.user.email, nowIso, nowIso);

    const created = toPlain(db.prepare('SELECT * FROM maintenance_windows WHERE id = ?').get(Number(ins.lastInsertRowid)));
    recordAudit({ req, action: 'maintenance.create', entityType: 'maintenance_window', entityId: created.id, after: created });
    res.status(201).json({ window: { ...created, exclude_from_slo: Boolean(created.exclude_from_slo) } });
  });

  router.patch('/maintenance/:id', requireOperator, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de mantenimiento inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM maintenance_windows WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Ventana de mantenimiento no encontrada.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const nowIso = new Date().toISOString();
    const status = b.status === 'cancelled' ? 'cancelled' : existing.status;
    const title = b.title !== undefined ? String(b.title).trim().slice(0, 140) : existing.title;
    const reason = b.reason !== undefined ? String(b.reason).trim().slice(0, 500) : existing.reason;
    const mode = b.mode === 'suspend_checks' ? 'suspend_checks' : b.mode === 'mute_alerts' ? 'mute_alerts' : existing.mode;
    const excludeFromSlo = b.exclude_from_slo !== undefined ? (b.exclude_from_slo ? 1 : 0) : existing.exclude_from_slo;

    db.prepare(`
      UPDATE maintenance_windows
      SET title = ?, reason = ?, mode = ?, exclude_from_slo = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(title, reason, mode, excludeFromSlo, status, nowIso, id);

    const updated = toPlain(db.prepare('SELECT * FROM maintenance_windows WHERE id = ?').get(id));
    recordAudit({ req, action: status === 'cancelled' ? 'maintenance.cancel' : 'maintenance.update', entityType: 'maintenance_window', entityId: id, before: existing, after: updated });
    res.json({ window: { ...updated, exclude_from_slo: Boolean(updated.exclude_from_slo) } });
  });

  // =========================================================================
  // FASE 3 — Canales Multicanal y Políticas de Alerta (P1-08)
  // =========================================================================
  router.get('/channels', requireAdmin, (_req, res) => {
    const rows = getDb().prepare('SELECT * FROM notification_channels ORDER BY id DESC').all();
    res.json({ channels: rows.map(maskChannelForAdmin) });
  });

  router.post('/channels', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 100);
    const channelType = ['email', 'webhook'].includes(String(b.channel_type)) ? String(b.channel_type) : 'webhook';
    const deliveryMode = b.delivery_mode === 'live' ? 'live' : 'simulated';
    const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;
    if (!name) return res.status(400).json({ error: 'El nombre del canal es obligatorio.' });

    const cfg = encryptChannelConfig(channelType, b.config || {}, {});
    const valErr = validateChannelConfig(channelType, cfg, { allowlist: getSetting('ssrf_allowlist', ''), localPort: getServerPort() });
    if (valErr) return res.status(400).json({ error: valErr });

    const nowIso = new Date().toISOString();
    const db = getDb();
    const ins = db
      .prepare(`
        INSERT INTO notification_channels (name, channel_type, config_json, delivery_mode, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(name, channelType, JSON.stringify(cfg), deliveryMode, enabled, nowIso, nowIso);
    const created = maskChannelForAdmin(db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(Number(ins.lastInsertRowid)));
    recordAudit({ req, action: 'channel.create', entityType: 'channel', entityId: created.id, after: created });
    res.status(201).json({ channel: created });
  });

  router.put('/channels/:id', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Canal no encontrado.' });
    const existing = toPlain(existingRow);

    let prevCfg = {};
    try {
      prevCfg = JSON.parse(existing.config_json || '{}');
    } catch {
      prevCfg = {};
    }

    const b = req.body || {};
    const name = String(b.name ?? existing.name).trim().slice(0, 100);
    const deliveryMode = b.delivery_mode === 'live' ? 'live' : b.delivery_mode === 'simulated' ? 'simulated' : existing.delivery_mode;
    const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled;
    const nextCfg = encryptChannelConfig(existing.channel_type, b.config || {}, prevCfg);
    const valErr = validateChannelConfig(existing.channel_type, nextCfg, { allowlist: getSetting('ssrf_allowlist', ''), localPort: getServerPort() });
    if (valErr) return res.status(400).json({ error: valErr });

    db.prepare(`
      UPDATE notification_channels
      SET name = ?, config_json = ?, delivery_mode = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(name, JSON.stringify(nextCfg), deliveryMode, enabled, new Date().toISOString(), id);

    const updated = maskChannelForAdmin(db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(id));
    recordAudit({ req, action: 'channel.update', entityType: 'channel', entityId: id, after: updated });
    res.json({ channel: updated });
  });

  router.delete('/channels/:id', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
    const resDel = getDb().prepare('DELETE FROM notification_channels WHERE id = ?').run(id);
    if (resDel.changes === 0) return res.status(404).json({ error: 'Canal no encontrado.' });
    recordAudit({ req, action: 'channel.delete', entityType: 'channel', entityId: id });
    res.json({ ok: true });
  });

  router.post('/channels/:id/test', requireAdmin, testEmailLimiter, async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
    const row = getDb().prepare('SELECT * FROM notification_channels WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Canal no encontrado.' });
    const ch = toPlain(row);

    let result;
    if (ch.channel_type === 'email') {
      let cfg = {};
      try {
        cfg = JSON.parse(ch.config_json || '{}');
      } catch {
        cfg = {};
      }
      result = await sendTestEmail(cfg.recipients || '');
    } else {
      result = await deliverWebhookChannel({
        channel: ch,
        eventType: 'test',
        api: { id: null, name: 'Prueba de canal', group_name: 'Sistema', url: '', method: 'GET' },
        incident: null,
        check: { status: 'up', status_code: 200, response_time_ms: 15, error_category: 'none' },
        globalTestMode: getSetting('smtp_mode', 'test') === 'test',
      });
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.get('/alert-policies', requireAdmin, (_req, res) => {
    const rows = getDb()
      .prepare(`
        SELECT p.*, c.name AS channel_name, c.channel_type, a.name AS api_name
        FROM alert_policies p
        JOIN notification_channels c ON c.id = p.channel_id
        LEFT JOIN apis a ON a.id = p.api_id
        ORDER BY p.id DESC
      `)
      .all()
      .map((r) => {
        const p = toPlain(r);
        try {
          p.events = JSON.parse(p.events_json || '[]');
        } catch {
          p.events = [];
        }
        try {
          p.quiet_hours = JSON.parse(p.quiet_hours_json || '{}');
        } catch {
          p.quiet_hours = {};
        }
        p.enabled = Boolean(p.enabled);
        return p;
      });
    res.json({ policies: rows });
  });

  router.post('/alert-policies', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    const channelId = parsePositiveIntId(b.channel_id);
    const scopeType = ['all', 'group', 'api'].includes(String(b.scope_type)) ? String(b.scope_type) : 'all';
    const apiId = scopeType === 'api' ? parsePositiveIntId(b.api_id) : null;
    const groupName = scopeType === 'group' ? String(b.group_name || '').trim().slice(0, 80) : '';
    const minSeverity = ['minor', 'major', 'critical'].includes(String(b.min_severity)) ? String(b.min_severity) : 'minor';
    const events = Array.isArray(b.events) && b.events.length ? b.events : ['down', 'recovery', 'partial_recovery'];
    const cooldownMin = clampInt(b.cooldown_minutes, 0, 1440, 15);
    const quietHours = b.quiet_hours && typeof b.quiet_hours === 'object' ? b.quiet_hours : {};
    const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;

    if (!name) return res.status(400).json({ error: 'El nombre de la política es obligatorio.' });
    if (!channelId) return res.status(400).json({ error: 'Selecciona un canal de notificación.' });

    const db = getDb();
    const chExists = db.prepare('SELECT id FROM notification_channels WHERE id = ?').get(channelId);
    if (!chExists) return res.status(404).json({ error: 'Canal no encontrado.' });

    const nowIso = new Date().toISOString();
    const ins = db
      .prepare(`
        INSERT INTO alert_policies (
          name, scope_type, api_id, group_name, min_severity, events_json,
          channel_id, cooldown_minutes, quiet_hours_json, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(name, scopeType, apiId, groupName, minSeverity, JSON.stringify(events), channelId, cooldownMin, JSON.stringify(quietHours), enabled, nowIso, nowIso);

    const created = toPlain(db.prepare('SELECT * FROM alert_policies WHERE id = ?').get(Number(ins.lastInsertRowid)));
    recordAudit({ req, action: 'alert_policy.create', entityType: 'alert_policy', entityId: created.id, after: created });
    res.status(201).json({ policy: created });
  });

  router.patch('/alert-policies/:id', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de política inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT * FROM alert_policies WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Política no encontrada.' });

    const nextEnabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;
    db.prepare('UPDATE alert_policies SET enabled = ?, updated_at = ? WHERE id = ?').run(nextEnabled, new Date().toISOString(), id);
    const updated = toPlain(db.prepare('SELECT * FROM alert_policies WHERE id = ?').get(id));
    recordAudit({ req, action: 'alert_policy.update', entityType: 'alert_policy', entityId: id, after: { enabled: Boolean(nextEnabled) } });
    res.json({ policy: updated });
  });

  router.delete('/alert-policies/:id', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de política inválido.' });
    const resDel = getDb().prepare('DELETE FROM alert_policies WHERE id = ?').run(id);
    if (resDel.changes === 0) return res.status(404).json({ error: 'Política no encontrada.' });
    recordAudit({ req, action: 'alert_policy.delete', entityType: 'alert_policy', entityId: id });
    res.json({ ok: true });
  });

  // =========================================================================
  // FASE 3 — Administración de Usuarios, Roles y Sesiones (P1-09)
  // =========================================================================
  router.get('/users', requireAdmin, (_req, res) => {
    const rows = getDb()
      .prepare(`
        SELECT u.id, u.email, u.name, u.role, u.is_active, u.must_change_password,
               u.created_at, u.last_login_at,
               (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ?) AS active_sessions
        FROM users u
        ORDER BY u.id ASC
      `)
      .all(new Date().toISOString())
      .map((r) => {
        const u = toPlain(r);
        return {
          ...u,
          is_active: Boolean(u.is_active),
          must_change_password: Boolean(u.must_change_password),
        };
      });
    res.json({ users: rows });
  });

  router.post('/users', requireAdmin, (req, res) => {
    const b = req.body || {};
    const email = String(b.email || '').trim().toLowerCase();
    const name = String(b.name || '').trim().slice(0, 100);
    const role = String(b.role || 'viewer').toLowerCase();
    const password = String(b.password || '');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
    }
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio.' });
    if (!ALLOWED_ROLES.has(role)) return res.status(400).json({ error: 'Rol inválido. Usa admin, operator o viewer.' });

    const pwErr = validatePasswordStrength(password);
    if (pwErr) return res.status(400).json({ error: pwErr });

    const db = getDb();
    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (exists) return res.status(409).json({ error: 'Ya existe un usuario con ese correo.' });

    const hash = bcrypt.hashSync(password, 10);
    const nowIso = new Date().toISOString();
    const ins = db
      .prepare(`
        INSERT INTO users (email, name, password_hash, role, is_active, must_change_password, token_version, created_at)
        VALUES (?, ?, ?, ?, 1, ?, 1, ?)
      `)
      .run(email, name, hash, role, b.must_change_password === true ? 1 : 0, nowIso);

    const created = toPlain(
      db.prepare('SELECT id, email, name, role, is_active, must_change_password, created_at FROM users WHERE id = ?').get(Number(ins.lastInsertRowid))
    );
    recordAudit({ req, action: 'user.create', entityType: 'user', entityId: created.id, after: created });
    res.status(201).json({ user: { ...created, is_active: Boolean(created.is_active) } });
  });

  router.patch('/users/:id', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de usuario inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT id, email, name, role, is_active, token_version FROM users WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Usuario no encontrado.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const nextRole = b.role !== undefined ? String(b.role).toLowerCase() : existing.role;
    if (!ALLOWED_ROLES.has(nextRole)) return res.status(400).json({ error: 'Rol inválido.' });
    const nextActive = b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active;
    const nextName = b.name !== undefined ? String(b.name).trim().slice(0, 100) || existing.name : existing.name;

    // Impedir dejar el sistema sin ningún administrador activo
    if (existing.role === 'admin' && existing.is_active && (nextRole !== 'admin' || !nextActive)) {
      const activeAdmins = Number(
        db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND is_active = 1").get().c
      );
      if (activeAdmins <= 1) {
        return res.status(400).json({ error: 'No puedes desactivar o degradar al último administrador activo.' });
      }
    }

    const nowIso = new Date().toISOString();
    const revokeSessions = (!nextActive && existing.is_active) || nextRole !== existing.role;
    const nextVersion = Number(existing.token_version || 1) + (revokeSessions ? 1 : 0);

    db.prepare(`
      UPDATE users SET name = ?, role = ?, is_active = ?, token_version = ? WHERE id = ?
    `).run(nextName, nextRole, nextActive, nextVersion, id);

    if (revokeSessions) {
      db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso, id);
    }

    const updated = toPlain(db.prepare('SELECT id, email, name, role, is_active, last_login_at FROM users WHERE id = ?').get(id));
    recordAudit({ req, action: 'user.update', entityType: 'user', entityId: id, before: existing, after: updated });
    res.json({ user: { ...updated, is_active: Boolean(updated.is_active) } });
  });

  router.post('/users/:id/revoke-sessions', requireAdmin, (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de usuario inválido.' });
    const db = getDb();
    const exists = db.prepare('SELECT id, email FROM users WHERE id = ?').get(id);
    if (!exists) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const nowIso = new Date().toISOString();
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(id);
    const rev = db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso, id);
    recordAudit({ req, action: 'user.revoke_sessions', entityType: 'user', entityId: id, after: { revokedCount: Number(rev.changes || 0) } });
    res.json({ ok: true, revokedCount: Number(rev.changes || 0) });
  });

  // =========================================================================
  // FASE 3 — Auditoría Append-Only Sanitizada (P1-09)
  // =========================================================================
  router.get('/audit', requireAdmin, (req, res) => {
    const db = getDb();
    const limit = clampInt(req.query.limit, 1, 200, 50);
    const offset = clampInt(req.query.offset, 0, 100000, 0);
    const conditions = [];
    const params = [];

    if (req.query.action) {
      conditions.push('action LIKE ?');
      params.push(`%${String(req.query.action).trim()}%`);
    }
    if (req.query.entityType) {
      conditions.push('entity_type = ?');
      params.push(String(req.query.entityType).trim());
    }
    if (req.query.actorEmail) {
      conditions.push('actor_email LIKE ?');
      params.push(`%${String(req.query.actorEmail).trim()}%`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM audit_logs ${where}`).get(...params).c);
    const rows = db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
      .map(toPlain);

    res.json({ logs: rows, total, limit, offset });
  });

  // Rutas Fase 4 — Enterprise (Topología, Journeys, Multipunto, Importador, Correlación)
  router.use(createEnterpriseAdminRouter());

  return router;
}
