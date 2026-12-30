import { getDb, getServerPort, getSetting, getSettings, toPlain, withTransaction } from './db.js';
import {
  collectApiSecrets,
  decryptAuthConfig,
  decryptHeadersMap,
  isSensitiveHeaderName,
  redactSecretsInText,
  SecretsDecryptionError,
} from './crypto.js';
import { executeSafeHttpRequest, SsrfPolicyError } from './ssrf.js';
import { sendAlertEmail } from './mailer.js';
import { evaluateLatencyAnomaly } from './anomaly.js';
import { publishEvent } from './events.js';
import { getActiveMaintenanceForApi, refreshMaintenanceStatuses } from './maintenance.js';
import { deliverWebhookChannel, resolveMatchingAlertPolicies } from './notifications.js';
import { generateTraceparent } from './correlation.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_QUEUE_SIZE = 200;
const OUTBOX_BACKOFF_SECONDS = [30, 120, 300, 900, 1800];
const LATENCY_BUCKETS = [
  { max: 50, key: '0-50' },
  { max: 100, key: '50-100' },
  { max: 250, key: '100-250' },
  { max: 500, key: '250-500' },
  { max: 1000, key: '500-1000' },
  { max: 2000, key: '1000-2000' },
  { max: 5000, key: '2000-5000' },
  { max: Infinity, key: '5000+' },
];

const inFlight = new Set();
const waitQueue = [];
const jitterTimers = new Set();
const recentScheduleLags = [];

let activeHttpCount = 0;
let loopTimer = null;
let outboxTimer = null;
let firstBootTimer = null;
let lastPruneAt = 0;
let lastTickAt = null;
let lastLoopError = '';
let outboxProcessing = false;
let draining = false;
let loopStartedAt = null;

function getMaxConcurrent() {
  const val = Number(getSetting('max_concurrent_checks', '5'));
  if (!Number.isFinite(val)) return 5;
  return Math.min(50, Math.max(1, Math.round(val)));
}

function acquireSlot() {
  const maxConc = getMaxConcurrent();
  if (activeHttpCount < maxConc) {
    activeHttpCount += 1;
    return Promise.resolve(true);
  }
  if (waitQueue.length >= MAX_QUEUE_SIZE) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    waitQueue.push(resolve);
  });
}

function releaseSlot() {
  activeHttpCount = Math.max(0, activeHttpCount - 1);
  const maxConc = getMaxConcurrent();
  while (activeHttpCount < maxConc && waitQueue.length > 0) {
    const next = waitQueue.shift();
    activeHttpCount += 1;
    next(true);
  }
}

function recordScheduleLag(lagMs) {
  if (!Number.isFinite(lagMs) || lagMs < 0) return;
  recentScheduleLags.push(Math.round(lagMs));
  if (recentScheduleLags.length > 50) {
    recentScheduleLags.shift();
  }
}

export function isWriteMethod(method) {
  return WRITE_METHODS.has(String(method || 'GET').toUpperCase());
}

export function evaluateExpectedStatus(statusCode, expectedSpec) {
  const code = Number(statusCode);
  if (!Number.isFinite(code)) return false;

  const spec = String(expectedSpec || '2xx').trim();
  if (!spec) return code >= 200 && code < 300;

  const tokens = spec
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    if (/^[1-5]xx$/i.test(token)) {
      const prefix = Number(token[0]);
      if (Math.floor(code / 100) === prefix) return true;
    } else if (/^\d{3}-\d{3}$/.test(token)) {
      const [min, max] = token.split('-').map(Number);
      if (code >= min && code <= max) return true;
    } else if (/^\d{3}$/.test(token)) {
      if (code === Number(token)) return true;
    }
  }
  return false;
}

export function evaluateExpectedBody(bodyText, expectedRule) {
  const rule = String(expectedRule || '').trim();
  if (!rule) return { ok: true };

  if (rule.toLowerCase().startsWith('json:')) {
    const expr = rule.slice(5).trim();
    const eqIndex = expr.indexOf('=');
    if (eqIndex === -1) {
      return { ok: false, error: `Regla JSON inválida "${rule}". Usa formato json:ruta=valor` };
    }
    const jsonPath = expr.slice(0, eqIndex).trim();
    const expectedVal = expr.slice(eqIndex + 1).trim();

    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return { ok: false, error: 'La respuesta no es JSON válido para evaluar la regla esperada.' };
    }

    const segments = jsonPath.split('.').filter(Boolean);
    let current = parsed;
    for (const seg of segments) {
      if (current === null || current === undefined || typeof current !== 'object' || !Object.hasOwn(current, seg)) {
        return { ok: false, error: `Campo JSON "${jsonPath}" no encontrado en la respuesta.` };
      }
      current = current[seg];
    }

    if (String(current) !== expectedVal) {
      return {
        ok: false,
        error: `Valor JSON "${jsonPath}" fue "${String(current)}", se esperaba "${expectedVal}".`,
      };
    }
    return { ok: true };
  }

  if (!String(bodyText || '').includes(rule)) {
    return { ok: false, error: `La respuesta no contiene el texto esperado: "${rule}".` };
  }
  return { ok: true };
}

function buildRequestHeadersAndAuth(apiConfig) {
  const headers = {};
  const sensitiveHeaderNames = [];

  const rawHeaders = apiConfig.headers ?? apiConfig.headers_json;
  const decodedHeaders = decryptHeadersMap(rawHeaders);
  for (const [k, v] of Object.entries(decodedHeaders)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey) continue;
    headers[cleanKey] = String(v ?? '');
    if (isSensitiveHeaderName(cleanKey)) {
      sensitiveHeaderNames.push(cleanKey);
    }
  }

  const authType = String(apiConfig.auth_type || 'none').toLowerCase();
  const authCfg = decryptAuthConfig(apiConfig.auth_config ?? apiConfig.auth_config_json);

  if (authType === 'bearer' && authCfg.token) {
    headers['Authorization'] = `Bearer ${String(authCfg.token).trim()}`;
    sensitiveHeaderNames.push('Authorization');
  } else if (authType === 'api_key' && authCfg.keyName && authCfg.keyValue) {
    const kName = String(authCfg.keyName).trim();
    headers[kName] = String(authCfg.keyValue).trim();
    sensitiveHeaderNames.push(kName);
  } else if (authType === 'basic' && (authCfg.username || authCfg.password)) {
    const encoded = Buffer.from(`${authCfg.username || ''}:${authCfg.password || ''}`).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
    sensitiveHeaderNames.push('Authorization');
  }

  return { headers, sensitiveHeaderNames };
}

function getEffectiveDegradedThreshold(apiConfig) {
  const apiLevel = Number(apiConfig?.degraded_threshold_ms);
  if (Number.isFinite(apiLevel) && apiLevel >= 200) return apiLevel;
  const globalLevel = Number(getSetting('degraded_threshold_ms', '1500'));
  return Math.max(200, Number.isFinite(globalLevel) ? globalLevel : 1500);
}

export async function executeHttpCheck(apiConfig, options = {}) {
  const { dryRun = false } = options;
  const method = String(apiConfig.method || 'GET').toUpperCase();
  const url = String(apiConfig.url || '').trim();
  const timeoutMs = Math.min(60000, Math.max(1000, Number(apiConfig.timeout_ms) || 10000));
  const degradedThresholdMs = getEffectiveDegradedThreshold(apiConfig);
  const maxResponseBytes = Math.min(
    5 * 1024 * 1024,
    Math.max(4096, Number(getSetting('max_response_bytes', '1048576')) || 1048576)
  );
  const captureSnippets = getSetting('capture_response_snippets', 'false') === 'true';
  const allowlist = getSetting('ssrf_allowlist', '');
  const localPort = options.localPort ?? getServerPort();

  const startedIso = new Date().toISOString();
  let correlationId = '';

  // Política de métodos de escritura
  if (isWriteMethod(method) && !apiConfig.allow_write_method && !options.writeMethodConfirmed) {
    const finishedIso = new Date().toISOString();
    return {
      status: 'down',
      status_code: null,
      response_time_ms: 0,
      error_message: `Ejecución bloqueada por política: el método ${method} requiere autorización explícita.`,
      error_category: 'policy',
      response_snippet: '',
      response_bytes: 0,
      checked_at: finishedIso,
      started_at: startedIso,
      finished_at: finishedIso,
      redirect_count: 0,
      correlation_id: correlationId,
    };
  }

  let headers;
  let sensitiveHeaderNames;
  let knownSecrets = [];
  try {
    knownSecrets = collectApiSecrets(apiConfig);
    const built = buildRequestHeadersAndAuth(apiConfig);
    headers = built.headers;
    sensitiveHeaderNames = built.sensitiveHeaderNames;
  } catch (err) {
    const finishedIso = new Date().toISOString();
    const isDecryptErr = err instanceof SecretsDecryptionError || err?.code === 'SECRETS_DECRYPTION_FAILED';
    return {
      status: 'down',
      status_code: null,
      response_time_ms: 0,
      error_message: isDecryptErr
        ? 'No se pudieron descifrar las credenciales configuradas para esta API.'
        : 'Error interno preparando encabezados de autenticación.',
      error_category: 'internal',
      response_snippet: '',
      response_bytes: 0,
      checked_at: finishedIso,
      started_at: startedIso,
      finished_at: finishedIso,
      redirect_count: 0,
      correlation_id: correlationId,
    };
  }

  let requestBody = '';
  if (['POST', 'PUT', 'PATCH'].includes(method) && apiConfig.body) {
    requestBody = String(apiConfig.body);
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (!hasContentType) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const startedAtPerf = performance.now();
  if (getSetting('otel_traceparent_propagate', 'false') === 'true') {
    const trace = generateTraceparent();
    headers['traceparent'] = trace.traceparent;
    correlationId = trace.traceId;
  }

  try {
    const res = await executeSafeHttpRequest({
      url,
      method,
      headers,
      body: requestBody,
      timeoutMs,
      maxResponseBytes,
      maxRedirects: 5,
      allowlist,
      localPort,
      sensitiveHeaderNames,
    });

    const finishedIso = new Date().toISOString();
    const responseTimeMs = res.durationMs;
    const rawSnippet = res.bodyText.replace(/\s+/g, ' ').trim();
    const shouldKeepSnippet = dryRun || captureSnippets;
    const snippetLimit = dryRun ? 300 : 400;
    const snippet = shouldKeepSnippet
      ? redactSecretsInText(rawSnippet, knownSecrets).slice(0, snippetLimit)
      : '';

    const statusOk = evaluateExpectedStatus(res.statusCode, apiConfig.expected_status_codes);
    const timingsJson = res.timings ? JSON.stringify(res.timings) : '';
    const tlsJson = res.tls ? JSON.stringify(res.tls) : '';
    const baseMeta = {
      response_snippet: snippet,
      response_bytes: res.responseBytes,
      http_version: res.httpVersion || '',
      timings: res.timings || null,
      timings_json: timingsJson,
      tls: res.tls || null,
      tls_json: tlsJson,
      checked_at: finishedIso,
      started_at: startedIso,
      finished_at: finishedIso,
      redirect_count: res.redirectCount,
      correlation_id: correlationId,
    };

    if (!statusOk) {
      return {
        status: 'down',
        status_code: res.statusCode,
        response_time_ms: responseTimeMs,
        error_message: `Código HTTP ${res.statusCode} no coincide con lo esperado (${apiConfig.expected_status_codes || '2xx'}).`,
        error_category: 'http_status',
        ...baseMeta,
      };
    }

    const bodyEval = evaluateExpectedBody(res.bodyText, apiConfig.expected_body_contains);
    if (!bodyEval.ok) {
      return {
        status: 'down',
        status_code: res.statusCode,
        response_time_ms: responseTimeMs,
        error_message: redactSecretsInText(bodyEval.error, knownSecrets),
        error_category: 'content',
        ...baseMeta,
      };
    }

    if (responseTimeMs > degradedThresholdMs) {
      return {
        status: 'degraded',
        status_code: res.statusCode,
        response_time_ms: responseTimeMs,
        error_message: `Latencia elevada (${responseTimeMs} ms > ${degradedThresholdMs} ms).`,
        error_category: 'none',
        ...baseMeta,
      };
    }

    return {
      status: 'up',
      status_code: res.statusCode,
      response_time_ms: responseTimeMs,
      error_message: '',
      error_category: 'none',
      ...baseMeta,
    };
  } catch (err) {
    const finishedIso = new Date().toISOString();
    const responseTimeMs = Math.max(1, Math.round(performance.now() - startedAtPerf));
    let category = err?.errorCategory || 'connection';
    if (err instanceof SsrfPolicyError || err?.code === 'SSRF_POLICY_BLOCKED') {
      category = 'policy';
    }
    const safeMsg = redactSecretsInText(err?.message || 'Error de conexión', knownSecrets);
    const tlsObj = err?.tlsInfo ? { ...err.tlsInfo, error: redactSecretsInText(err.tlsInfo.error || '', knownSecrets) } : null;

    if (category === 'policy') {
      console.warn(`[Monitor SSRF] Rechazo de política para "${apiConfig.name || 'prueba'}": ${safeMsg}`);
    }

    return {
      status: 'down',
      status_code: null,
      response_time_ms: responseTimeMs,
      error_message: safeMsg,
      error_category: category,
      response_snippet: '',
      response_bytes: 0,
      http_version: '',
      timings: null,
      timings_json: '',
      tls: tlsObj,
      tls_json: tlsObj ? JSON.stringify(tlsObj) : '',
      checked_at: finishedIso,
      started_at: startedIso,
      finished_at: finishedIso,
      redirect_count: 0,
      correlation_id: correlationId,
    };
  }
}

function enqueueOutbox(tx, { dedupeKey, apiId, incidentId, eventType, payload, nextAttemptAtIso, channelId = null, channelType = 'email' }) {
  const nowIso = new Date().toISOString();
  tx.prepare(`
    INSERT OR IGNORE INTO notification_outbox (
      dedupe_key, api_id, incident_id, event_type, payload_json, status,
      attempts, max_attempts, next_attempt_at, last_error, channel_id, channel_type,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', 0, 5, ?, '', ?, ?, ?, ?)
  `).run(
    dedupeKey,
    apiId,
    incidentId,
    eventType,
    JSON.stringify(payload || {}),
    nextAttemptAtIso || nowIso,
    channelId,
    channelType,
    nowIso,
    nowIso
  );
}

function recordIncidentEvent(tx, { incidentId, eventType, actorType = 'system', actorUserId = null, actorName = 'Sistema', message, metadata = {}, createdAt }) {
  tx.prepare(`
    INSERT INTO incident_events (incident_id, event_type, actor_type, actor_user_id, actor_name, message, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    incidentId,
    eventType,
    actorType,
    actorUserId,
    actorName,
    message || '',
    JSON.stringify(metadata || {}),
    createdAt || new Date().toISOString()
  );
}

function mapCriticalityToSeverity(criticality) {
  const c = String(criticality || 'medium').toLowerCase();
  if (c === 'critical') return 'critical';
  if (c === 'high') return 'major';
  return 'minor';
}

function enqueueIncidentNotifications(tx, { api, incident, eventType, check, nextAttemptAtIso }) {
  // Canal SMTP global por defecto
  const defaultKey = `${eventType}:incident:${incident.id}`;
  enqueueOutbox(tx, {
    dedupeKey: defaultKey,
    apiId: api.id,
    incidentId: incident.id,
    eventType,
    payload: { check },
    nextAttemptAtIso,
    channelId: null,
    channelType: 'email',
  });
  const keys = [defaultKey];

  // Políticas multicanal adicionales (email custom / webhook)
  const policies = resolveMatchingAlertPolicies(tx, {
    api,
    eventType,
    severity: incident.severity || mapCriticalityToSeverity(api.criticality),
    nowDate: new Date(check.checked_at || Date.now()),
  });
  for (const pol of policies) {
    const chKey = `${eventType}:incident:${incident.id}:ch:${pol.channel_id}`;
    enqueueOutbox(tx, {
      dedupeKey: chKey,
      apiId: api.id,
      incidentId: incident.id,
      eventType,
      payload: { check, policyId: pol.id },
      nextAttemptAtIso,
      channelId: pol.channel_id,
      channelType: pol.channel_type || 'webhook',
    });
    keys.push(chKey);
  }
  return keys;
}

export async function runApiCheck(apiId, options = {}) {
  if (draining) return null;
  const id = Number(apiId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (inFlight.has(id)) return null;

  const row = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
  if (!row) return null;
  const api = toPlain(row);
  if (api.archived_at) return null;

  // Política de métodos de escritura antes de ejecutar
  if (isWriteMethod(api.method) && !api.allow_write_method) {
    return {
      blocked: true,
      error: `El método ${api.method} requiere autorización explícita antes de ejecutarse.`,
    };
  }

  const origin = options.origin || (api.is_demo ? 'demo' : 'scheduler');
  const scheduledAtIso = options.scheduledAt || null;

  inFlight.add(id);
  let slotAcquired = false;

  try {
    slotAcquired = await acquireSlot();
    if (!slotAcquired || draining) {
      return null;
    }

    if (scheduledAtIso) {
      const lag = Date.now() - new Date(scheduledAtIso).getTime();
      if (lag >= 0) recordScheduleLag(lag);
    }

    const check = await executeHttpCheck(api, { dryRun: false });

    let incidentEvent = null;
    let affectedIncident = null;
    let previousStatus = api.current_status;
    let anomalyResult = null;
    let queuedOutboxKeys = [];

    const updatedApi = withTransaction((tx) => {
      // Leer estado actual dentro de la transacción
      const freshRow = tx.prepare('SELECT * FROM apis WHERE id = ?').get(id);
      if (!freshRow) return null;
      const freshApi = toPlain(freshRow);
      previousStatus = freshApi.current_status;
      const activeMaint = getActiveMaintenanceForApi(tx, freshApi, check.checked_at);

      const insertRes = tx
        .prepare(`
          INSERT INTO checks (
            api_id, status, status_code, response_time_ms, error_message, response_snippet,
            origin, scheduled_at, started_at, finished_at, error_category, response_bytes,
            is_demo, in_maintenance, timings_json, tls_json, http_version, redirect_count, correlation_id, checked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          check.status,
          check.status_code,
          check.response_time_ms,
          check.error_message,
          check.response_snippet,
          origin,
          scheduledAtIso,
          check.started_at,
          check.finished_at,
          check.error_category || 'none',
          check.response_bytes ?? 0,
          freshApi.is_demo ? 1 : 0,
          activeMaint ? 1 : 0,
          check.timings_json || '',
          check.tls_json || '',
          check.http_version || '',
          Number(check.redirect_count || 0),
          check.correlation_id || '',
          check.checked_at
        );
      check.id = Number(insertRes.lastInsertRowid);
      check.in_maintenance = Boolean(activeMaint);

      if (check.tls_json) {
        tx.prepare('UPDATE apis SET last_tls_json = ? WHERE id = ?').run(check.tls_json, id);
      }

      const failureThreshold = Math.max(1, Number(freshApi.failure_threshold) || 1);
      const recoveryThreshold = Math.max(1, Number(freshApi.recovery_threshold) || 1);

      if (check.status === 'down') {
        const newConsecutiveFailures = (Number(freshApi.consecutive_failures) || 0) + 1;
        const firstFailureAt = freshApi.first_failure_at || check.checked_at;

        tx.prepare(`
          UPDATE apis
          SET current_status = 'down',
              consecutive_failures = ?,
              consecutive_successes = 0,
              first_failure_at = ?,
              last_checked_at = ?,
              last_status_code = ?,
              last_response_time_ms = ?,
              last_error = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          newConsecutiveFailures,
          firstFailureAt,
          check.checked_at,
          check.status_code,
          check.response_time_ms,
          check.error_message,
          check.checked_at,
          id
        );

        if (newConsecutiveFailures >= failureThreshold) {
          const openRow = tx
            .prepare("SELECT * FROM incidents WHERE api_id = ? AND incident_type = 'outage' AND status = 'open' LIMIT 1")
            .get(id);

          let incident;
          const incSeverity = mapCriticalityToSeverity(freshApi.criticality);
          if (!openRow) {
            const incRes = tx
              .prepare(`
                INSERT INTO incidents (
                  api_id, incident_type, severity, status, started_at, first_failure_at, confirmed_at,
                  failure_reason, last_status_code, alert_sent, recovery_sent
                ) VALUES (?, 'outage', ?, 'open', ?, ?, ?, ?, ?, 0, 0)
              `)
              .run(
                id,
                incSeverity,
                check.checked_at,
                firstFailureAt,
                check.checked_at,
                check.error_message,
                check.status_code
              );
            incident = {
              id: Number(incRes.lastInsertRowid),
              api_id: id,
              incident_type: 'outage',
              severity: incSeverity,
              status: 'open',
              started_at: check.checked_at,
              first_failure_at: firstFailureAt,
              confirmed_at: check.checked_at,
              failure_reason: check.error_message,
              last_status_code: check.status_code,
              alert_sent: 0,
              recovery_sent: 0,
            };
            recordIncidentEvent(tx, {
              incidentId: incident.id,
              eventType: 'opened',
              message: activeMaint
                ? `Incidente abierto durante ventana de mantenimiento "${activeMaint.title}" (alertas silenciadas).`
                : `Incidente confirmado tras ${newConsecutiveFailures} fallo(s): ${check.error_message}`,
              metadata: { statusCode: check.status_code, errorCategory: check.error_category, inMaintenance: Boolean(activeMaint) },
              createdAt: check.checked_at,
            });
            incidentEvent = 'opened';
          } else {
            incident = toPlain(openRow);
            tx.prepare('UPDATE incidents SET failure_reason = ?, last_status_code = ? WHERE id = ?').run(
              check.error_message,
              check.status_code,
              incident.id
            );
            incident.failure_reason = check.error_message;
            incident.last_status_code = check.status_code;
          }
          affectedIncident = incident;

          if (!incident.alert_sent && !activeMaint) {
            const cooldownRow = tx.prepare("SELECT value FROM settings WHERE key = 'alert_cooldown_minutes'").get();
            const cooldownMin = Math.max(0, Number(cooldownRow?.value ?? 15) || 0);
            const lastAlertRow = tx
              .prepare(`
                SELECT sent_at FROM email_logs
                WHERE api_id = ? AND event_type = 'down' AND status IN ('sent', 'simulated')
                ORDER BY sent_at DESC LIMIT 1
              `)
              .get(id);

            let nextAttemptAtIso = check.checked_at;
            if (cooldownMin > 0 && lastAlertRow?.sent_at) {
              const eligibleMs = new Date(lastAlertRow.sent_at).getTime() + cooldownMin * 60_000;
              if (eligibleMs > new Date(check.checked_at).getTime()) {
                nextAttemptAtIso = new Date(eligibleMs).toISOString();
              }
            }

            const newKeys = enqueueIncidentNotifications(tx, {
              api: freshApi,
              incident,
              eventType: 'down',
              check,
              nextAttemptAtIso,
            });
            queuedOutboxKeys.push(...newKeys);
          }
        }
      } else {
        // up o degraded
        const newConsecutiveSuccesses = (Number(freshApi.consecutive_successes) || 0) + 1;
        tx.prepare(`
          UPDATE apis
          SET current_status = ?,
              consecutive_failures = 0,
              consecutive_successes = ?,
              first_failure_at = NULL,
              last_checked_at = ?,
              last_status_code = ?,
              last_response_time_ms = ?,
              last_error = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          check.status,
          newConsecutiveSuccesses,
          check.checked_at,
          check.status_code,
          check.response_time_ms,
          check.error_message,
          check.checked_at,
          id
        );

        const openRow = tx
          .prepare("SELECT * FROM incidents WHERE api_id = ? AND incident_type = 'outage' AND status = 'open' LIMIT 1")
          .get(id);

        if (openRow && newConsecutiveSuccesses >= recoveryThreshold) {
          const incident = toPlain(openRow);
          const durationSeconds = Math.max(
            1,
            Math.round((new Date(check.checked_at).getTime() - new Date(incident.started_at).getTime()) / 1000)
          );
          const isPartial = check.status === 'degraded';
          const resolutionType = isPartial ? 'partial_degraded' : 'full';

          tx.prepare(`
            UPDATE incidents
            SET status = 'resolved',
                resolved_at = ?,
                duration_seconds = ?,
                resolution_type = ?
            WHERE id = ?
          `).run(check.checked_at, durationSeconds, resolutionType, incident.id);

          incident.status = 'resolved';
          incident.resolved_at = check.checked_at;
          incident.duration_seconds = durationSeconds;
          incident.resolution_type = resolutionType;
          affectedIncident = incident;
          incidentEvent = isPartial ? 'partial_resolved' : 'resolved';

          recordIncidentEvent(tx, {
            incidentId: incident.id,
            eventType: isPartial ? 'partial_resolved_auto' : 'resolved_auto',
            message: isPartial
              ? `Recuperación parcial automática tras ${newConsecutiveSuccesses} respuesta(s) válida(s) con latencia elevada (${check.response_time_ms} ms).`
              : `Recuperación total automática confirmada tras ${newConsecutiveSuccesses} respuesta(s) normal(es) (${durationSeconds}s).`,
            metadata: { statusCode: check.status_code, responseTimeMs: check.response_time_ms, durationSeconds },
            createdAt: check.checked_at,
          });

          // Cancelar alerta 'down' pendiente si nunca se envió
          if (!incident.alert_sent) {
            tx.prepare(`
              UPDATE notification_outbox
              SET status = 'cancelled', updated_at = ?
              WHERE incident_id = ? AND event_type = 'down' AND status IN ('pending', 'failed')
            `).run(check.checked_at, incident.id);
          } else if (!activeMaint) {
            const notifyRow = tx.prepare("SELECT value FROM settings WHERE key = 'notify_on_recovery'").get();
            const notifyRecovery = (notifyRow?.value ?? 'true') === 'true';
            if (notifyRecovery) {
              const eventType = isPartial ? 'partial_recovery' : 'recovery';
              const recKeys = enqueueIncidentNotifications(tx, {
                api: freshApi,
                incident,
                eventType,
                check,
                nextAttemptAtIso: check.checked_at,
              });
              queuedOutboxKeys.push(...recKeys);
            }
          }
        }
      }

      return toPlain(tx.prepare('SELECT * FROM apis WHERE id = ?').get(id));
    });

    if (!updatedApi) return null;

    // Evaluar anomalías estadísticas locales (mediana + MAD) sin proveedor externo
    try {
      anomalyResult = evaluateLatencyAnomaly({
        db: getDb(),
        api: updatedApi,
        check,
        settings: getSettings(),
        includeDemo: Boolean(options.includeDemoAnomalies),
      });
    } catch (err) {
      lastLoopError = `Error evaluando anomalías: ${err.message}`;
    }

    // Emitir eventos SSE versionados (sanitizados, sin secretos)
    publishEvent('check.completed', {
      apiId: id,
      apiName: updatedApi.name,
      groupName: updatedApi.group_name,
      environment: updatedApi.environment,
      criticality: updatedApi.criticality,
      status: check.status,
      statusCode: check.status_code,
      responseTimeMs: check.response_time_ms,
      errorCategory: check.error_category || 'none',
      errorMessage: check.error_message ? redactSecretsInText(check.error_message) : '',
      origin,
      checkedAt: check.checked_at,
      checkId: check.id,
    });

    if (previousStatus !== updatedApi.current_status) {
      publishEvent('monitor.status_changed', {
        apiId: id,
        apiName: updatedApi.name,
        previousStatus,
        currentStatus: updatedApi.current_status,
        checkedAt: check.checked_at,
      });
    }

    if (incidentEvent === 'opened' && affectedIncident) {
      publishEvent('incident.opened', {
        incidentId: affectedIncident.id,
        apiId: id,
        apiName: updatedApi.name,
        failureReason: affectedIncident.failure_reason,
        startedAt: affectedIncident.started_at,
      });
    } else if ((incidentEvent === 'resolved' || incidentEvent === 'partial_resolved') && affectedIncident) {
      publishEvent('incident.resolved', {
        incidentId: affectedIncident.id,
        apiId: id,
        apiName: updatedApi.name,
        resolutionType: affectedIncident.resolution_type,
        durationSeconds: affectedIncident.duration_seconds,
        resolvedAt: affectedIncident.resolved_at,
      });
    }

    if (anomalyResult?.event === 'detected' && anomalyResult.anomaly) {
      publishEvent('anomaly.detected', {
        anomalyId: anomalyResult.anomaly.id,
        apiId: id,
        apiName: updatedApi.name,
        severity: anomalyResult.anomaly.severity,
        observedMs: anomalyResult.anomaly.observed_ms,
        baselineMedianMs: anomalyResult.anomaly.baseline_median_ms,
        deviationScore: anomalyResult.anomaly.deviation_score,
        explanation: anomalyResult.anomaly.rule_explanation,
      });
    } else if (anomalyResult?.event === 'resolved' && anomalyResult.anomaly) {
      publishEvent('anomaly.resolved', {
        anomalyId: anomalyResult.anomaly.id,
        apiId: id,
        apiName: updatedApi.name,
        resolvedAt: anomalyResult.anomaly.resolved_at,
      });
    }

    let alertResult = null;
    if (origin === 'manual') {
      const processed = await processOutboxOnce();
      if (queuedOutboxKeys.length > 0) {
        alertResult = processed.results.find((r) => queuedOutboxKeys.includes(r.dedupeKey)) || null;
      }
    } else if (queuedOutboxKeys.length > 0) {
      processOutboxOnce().catch((err) => {
        console.error('[Outbox] Error procesando alertas en segundo plano:', err.message);
      });
    }

    return { check, api: updatedApi, incident: affectedIncident, incidentEvent, alertResult, anomalyResult };
  } finally {
    if (slotAcquired) releaseSlot();
    inFlight.delete(id);
  }
}

export async function processOutboxOnce({ limit = 20 } = {}) {
  if (outboxProcessing) {
    return { processed: 0, results: [] };
  }
  outboxProcessing = true;
  const results = [];

  try {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const rows = db
      .prepare(`
        SELECT * FROM notification_outbox
        WHERE status IN ('pending', 'failed')
          AND next_attempt_at <= ?
          AND attempts < max_attempts
        ORDER BY next_attempt_at ASC, id ASC
        LIMIT ?
      `)
      .all(nowIso, limit)
      .map(toPlain);

    for (const item of rows) {
      const incRow = item.incident_id
        ? db.prepare('SELECT * FROM incidents WHERE id = ?').get(item.incident_id)
        : null;
      const incident = incRow ? toPlain(incRow) : null;

      // Cancelar alerta de caída si el incidente ya fue resuelto antes de enviarse
      if (item.event_type === 'down' && incident && incident.status === 'resolved') {
        db.prepare(`
          UPDATE notification_outbox
          SET status = 'cancelled', updated_at = ?
          WHERE id = ?
        `).run(new Date().toISOString(), item.id);
        continue;
      }

      const apiRow = item.api_id ? db.prepare('SELECT * FROM apis WHERE id = ?').get(item.api_id) : null;
      if (!apiRow) {
        db.prepare(`
          UPDATE notification_outbox
          SET status = 'cancelled', last_error = 'API eliminada', updated_at = ?
          WHERE id = ?
        `).run(new Date().toISOString(), item.id);
        continue;
      }
      const api = toPlain(apiRow);

      let payload = {};
      try {
        payload = JSON.parse(item.payload_json || '{}');
      } catch {
        payload = {};
      }

      const attemptNum = Number(item.attempts || 0) + 1;
      const globalSmtpMode = getSetting('smtp_mode', 'test');
      let sendRes;

      if (item.channel_type === 'webhook' && item.channel_id) {
        const chRow = db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(item.channel_id);
        if (!chRow || !chRow.enabled) {
          db.prepare("UPDATE notification_outbox SET status = 'cancelled', last_error = 'Canal deshabilitado o eliminado', updated_at = ? WHERE id = ?").run(
            new Date().toISOString(),
            item.id
          );
          continue;
        }
        sendRes = await deliverWebhookChannel({
          channel: toPlain(chRow),
          eventType: item.event_type,
          api,
          incident,
          check: payload.check || null,
          globalTestMode: globalSmtpMode === 'test',
        });
      } else {
        let recipientsOverride = '';
        if (item.channel_id) {
          const chRow = db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(item.channel_id);
          if (chRow && chRow.enabled) {
            try {
              const chCfg = JSON.parse(chRow.config_json || '{}');
              recipientsOverride = chCfg.recipients || '';
            } catch {
              recipientsOverride = '';
            }
          }
        }
        sendRes = await sendAlertEmail({
          eventType: item.event_type,
          api,
          incident,
          check: payload.check || null,
          recipientsOverride,
        });
      }

      const finishedIso = new Date().toISOString();
      if (sendRes.ok) {
        withTransaction((tx) => {
          tx.prepare(`
            UPDATE notification_outbox
            SET status = ?,
                attempts = ?,
                email_log_id = ?,
                last_error = '',
                sent_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(sendRes.status === 'simulated' ? 'simulated' : 'sent', attemptNum, sendRes.logId ?? null, finishedIso, finishedIso, item.id);

          if (incident) {
            if (item.event_type === 'down') {
              tx.prepare('UPDATE incidents SET alert_sent = 1 WHERE id = ?').run(incident.id);
            } else if (item.event_type === 'recovery' || item.event_type === 'partial_recovery') {
              tx.prepare('UPDATE incidents SET recovery_sent = 1 WHERE id = ?').run(incident.id);
            }
          }
        });
      } else {
        const maxAttempts = Number(item.max_attempts || 5);
        const isDead = attemptNum >= maxAttempts;
        const backoffSec = OUTBOX_BACKOFF_SECONDS[Math.min(attemptNum - 1, OUTBOX_BACKOFF_SECONDS.length - 1)];
        const nextRetryIso = new Date(Date.now() + backoffSec * 1000).toISOString();

        db.prepare(`
          UPDATE notification_outbox
          SET status = ?,
              attempts = ?,
              email_log_id = ?,
              last_error = ?,
              next_attempt_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          isDead ? 'dead' : 'failed',
          attemptNum,
          sendRes.logId ?? null,
          redactSecretsInText(sendRes.error || 'Error de envío'),
          nextRetryIso,
          finishedIso,
          item.id
        );
      }

      results.push({
        id: item.id,
        dedupeKey: item.dedupe_key,
        eventType: item.event_type,
        ok: sendRes.ok,
        status: sendRes.status,
        error: sendRes.error || null,
        logId: sendRes.logId ?? null,
      });

      publishEvent('alert.updated', {
        outboxId: item.id,
        apiId: item.api_id,
        apiName: api.name,
        incidentId: item.incident_id,
        eventType: item.event_type,
        status: sendRes.ok ? (sendRes.status === 'simulated' ? 'simulated' : 'sent') : 'failed',
        attempt: attemptNum,
      });
    }

    return { processed: results.length, results };
  } finally {
    outboxProcessing = false;
  }
}

function getLatencyBucketKey(ms) {
  for (const b of LATENCY_BUCKETS) {
    if (ms <= b.max) return b.key;
  }
  return '5000+';
}

export function pruneAndConsolidateChecks({ force = false, retentionDaysOverride = null } = {}) {
  const now = Date.now();
  if (!force && now - lastPruneAt < 60 * 60 * 1000) {
    return { consolidated: 0, deleted: 0 };
  }
  lastPruneAt = now;

  const rawDays = retentionDaysOverride ?? Number(getSetting('retention_days', '90'));
  const retentionDays = Math.min(3650, Math.max(1, Number.isFinite(rawDays) ? rawDays : 90));
  const cutoffIso = new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  try {
    return withTransaction((tx) => {
      const oldRows = tx
        .prepare(`
          SELECT api_id, status, response_time_ms, is_demo, checked_at
          FROM checks
          WHERE checked_at < ?
          ORDER BY checked_at ASC
        `)
        .all(cutoffIso)
        .map(toPlain);

      if (oldRows.length === 0) {
        return { consolidated: 0, deleted: 0 };
      }

      const agg = new Map();
      for (const r of oldRows) {
        const d = new Date(r.checked_at);
        d.setUTCMinutes(0, 0, 0);
        const bucketStart = d.toISOString();
        const isDemo = r.is_demo ? 1 : 0;
        const key = `${r.api_id}|${bucketStart}|${isDemo}`;

        if (!agg.has(key)) {
          agg.set(key, {
            apiId: r.api_id,
            bucketStart,
            isDemo,
            total: 0,
            up: 0,
            degraded: 0,
            down: 0,
            latCount: 0,
            latSum: 0,
            latMin: null,
            latMax: null,
            hist: {},
          });
        }
        const entry = agg.get(key);
        entry.total += 1;
        if (r.status === 'up') entry.up += 1;
        else if (r.status === 'degraded') entry.degraded += 1;
        else entry.down += 1;

        if (typeof r.response_time_ms === 'number' && Number.isFinite(r.response_time_ms)) {
          const lat = Math.round(r.response_time_ms);
          entry.latCount += 1;
          entry.latSum += lat;
          entry.latMin = entry.latMin === null ? lat : Math.min(entry.latMin, lat);
          entry.latMax = entry.latMax === null ? lat : Math.max(entry.latMax, lat);
          const bk = getLatencyBucketKey(lat);
          entry.hist[bk] = (entry.hist[bk] || 0) + 1;
        }
      }

      const selectExisting = tx.prepare(`
        SELECT * FROM check_rollups
        WHERE api_id = ? AND bucket_start = ? AND is_demo = ?
      `);
      const upsertStmt = tx.prepare(`
        INSERT INTO check_rollups (
          api_id, bucket_start, is_demo, total_checks, up_checks, degraded_checks, down_checks,
          latency_count, latency_sum, latency_min, latency_max, latency_hist_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(api_id, bucket_start, is_demo) DO UPDATE SET
          total_checks = excluded.total_checks,
          up_checks = excluded.up_checks,
          degraded_checks = excluded.degraded_checks,
          down_checks = excluded.down_checks,
          latency_count = excluded.latency_count,
          latency_sum = excluded.latency_sum,
          latency_min = excluded.latency_min,
          latency_max = excluded.latency_max,
          latency_hist_json = excluded.latency_hist_json
      `);

      for (const e of agg.values()) {
        const prev = selectExisting.get(e.apiId, e.bucketStart, e.isDemo);
        if (prev) {
          let prevHist = {};
          try {
            prevHist = JSON.parse(prev.latency_hist_json || '{}');
          } catch {
            prevHist = {};
          }
          for (const [bk, count] of Object.entries(e.hist)) {
            prevHist[bk] = (prevHist[bk] || 0) + count;
          }
          const minLat =
            prev.latency_min === null
              ? e.latMin
              : e.latMin === null
                ? Number(prev.latency_min)
                : Math.min(Number(prev.latency_min), e.latMin);
          const maxLat =
            prev.latency_max === null
              ? e.latMax
              : e.latMax === null
                ? Number(prev.latency_max)
                : Math.max(Number(prev.latency_max), e.latMax);

          upsertStmt.run(
            e.apiId,
            e.bucketStart,
            e.isDemo,
            Number(prev.total_checks) + e.total,
            Number(prev.up_checks) + e.up,
            Number(prev.degraded_checks) + e.degraded,
            Number(prev.down_checks) + e.down,
            Number(prev.latency_count) + e.latCount,
            Number(prev.latency_sum) + e.latSum,
            minLat,
            maxLat,
            JSON.stringify(prevHist)
          );
        } else {
          upsertStmt.run(
            e.apiId,
            e.bucketStart,
            e.isDemo,
            e.total,
            e.up,
            e.degraded,
            e.down,
            e.latCount,
            e.latSum,
            e.latMin,
            e.latMax,
            JSON.stringify(e.hist)
          );
        }
      }

      const delRes = tx.prepare('DELETE FROM checks WHERE checked_at < ?').run(cutoffIso);
      return { consolidated: oldRows.length, deleted: Number(delRes.changes || 0), buckets: agg.size };
    });
  } catch (err) {
    lastLoopError = `Error consolidando historial: ${err.message}`;
    console.error('[Monitor] Error al consolidar/depurar historial antiguo:', err.message);
    return { consolidated: 0, deleted: 0, error: err.message };
  }
}

async function tick({ isInitialBoot = false } = {}) {
  if (draining) return;
  lastTickAt = new Date().toISOString();
  pruneAndConsolidateChecks();
  publishEvent('scheduler.health', getMonitorHealth());

  let rows;
  try {
    const db = getDb();
    refreshMaintenanceStatuses(db);
    rows = db
      .prepare('SELECT id, group_name, interval_seconds, last_checked_at, method, allow_write_method FROM apis WHERE enabled = 1 AND archived_at IS NULL')
      .all()
      .map(toPlain);
  } catch (err) {
    lastLoopError = err.message;
    return;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dueApis = [];
  for (const row of rows) {
    const apiId = Number(row.id);
    if (inFlight.has(apiId)) continue;
    if (isWriteMethod(row.method) && !row.allow_write_method) continue;

    // Respetar ventanas de mantenimiento con modo suspend_checks
    const activeMaint = getActiveMaintenanceForApi(getDb(), row, nowIso);
    if (activeMaint && activeMaint.mode === 'suspend_checks') continue;

    const intervalMs = Math.max(10, Number(row.interval_seconds) || 60) * 1000;
    const lastMs = row.last_checked_at ? new Date(row.last_checked_at).getTime() : 0;
    if (!lastMs || nowMs - lastMs >= intervalMs) {
      dueApis.push({ apiId, intervalMs, scheduledAt: nowIso });
    }
  }

  dueApis.forEach((item, idx) => {
    if (isInitialBoot && dueApis.length > 1) {
      // Dispersión inicial anti-burst (0..min(interval, 10s))
      const maxSpread = Math.min(item.intervalMs, 10_000);
      const delay = Math.min(maxSpread, idx * 450 + Math.floor(Math.random() * 400));
      const t = setTimeout(() => {
        jitterTimers.delete(t);
        if (!draining) {
          runApiCheck(item.apiId, { origin: 'scheduler', scheduledAt: item.scheduledAt }).catch((err) => {
            lastLoopError = err.message;
            console.error(`[Monitor] Error revisando API #${item.apiId}:`, err.message);
          });
        }
      }, delay);
      jitterTimers.add(t);
    } else {
      runApiCheck(item.apiId, { origin: 'scheduler', scheduledAt: item.scheduledAt }).catch((err) => {
        lastLoopError = err.message;
        console.error(`[Monitor] Error revisando API #${item.apiId}:`, err.message);
      });
    }
  });
}

export function getMonitorHealth() {
  const nowMs = Date.now();
  const loopActive = Boolean(loopTimer);
  const lastTickAgeMs = lastTickAt ? Math.max(0, nowMs - new Date(lastTickAt).getTime()) : null;
  // Considerar atrasado si el loop está activo y pasaron > 30s desde último tick
  const stale = loopActive ? lastTickAgeMs === null || lastTickAgeMs > 30_000 : false;

  let outboxPending = 0;
  let outboxFailed = 0;
  let outboxDead = 0;
  let dbOk = true;
  try {
    const db = getDb();
    outboxPending = Number(db.prepare("SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'pending'").get().c);
    outboxFailed = Number(db.prepare("SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'failed'").get().c);
    outboxDead = Number(db.prepare("SELECT COUNT(*) AS c FROM notification_outbox WHERE status = 'dead'").get().c);
  } catch {
    dbOk = false;
  }

  const avgScheduleLagMs = recentScheduleLags.length
    ? Math.round(recentScheduleLags.reduce((s, v) => s + v, 0) / recentScheduleLags.length)
    : 0;

  return {
    loopActive,
    draining,
    stale,
    dbOk,
    lastTickAt,
    lastTickAgeMs,
    inFlightCount: inFlight.size,
    activeHttpCount,
    queueDepth: waitQueue.length,
    maxConcurrent: getMaxConcurrent(),
    avgScheduleLagMs,
    outboxPending,
    outboxFailed,
    outboxDead,
    lastError: lastLoopError || null,
    uptimeSeconds: loopStartedAt ? Math.round((nowMs - loopStartedAt) / 1000) : 0,
  };
}

export function startMonitorLoop() {
  if (loopTimer) return;
  draining = false;
  loopStartedAt = Date.now();
  loopTimer = setInterval(() => tick({ isInitialBoot: false }), 5000);
  outboxTimer = setInterval(() => {
    if (!draining) {
      processOutboxOnce().catch((err) => {
        lastLoopError = err.message;
      });
    }
  }, 15_000);
  firstBootTimer = setTimeout(() => {
    firstBootTimer = null;
    tick({ isInitialBoot: true });
  }, 2000);
}

export async function stopMonitorLoop({ waitMs = 10_000 } = {}) {
  draining = true;
  if (firstBootTimer) {
    clearTimeout(firstBootTimer);
    firstBootTimer = null;
  }
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  if (outboxTimer) {
    clearInterval(outboxTimer);
    outboxTimer = null;
  }
  for (const t of jitterTimers) {
    clearTimeout(t);
  }
  jitterTimers.clear();

  const deadline = Date.now() + Math.max(0, waitMs);
  while (inFlight.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  draining = false;
}
