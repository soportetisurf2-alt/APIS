import { getDb, getSetting, toPlain } from './db.js';
import { sendAlertEmail } from './mailer.js';

const inFlight = new Set();
let loopTimer = null;
let lastPruneAt = 0;

function safeJsonParse(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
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
      if (current === null || current === undefined || typeof current !== 'object' || !(seg in current)) {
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
  const rawHeaders = safeJsonParse(apiConfig.headers_json, {});
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k && String(k).trim()) {
        headers[String(k).trim()] = String(v ?? '');
      }
    }
  }

  const authType = String(apiConfig.auth_type || 'none').toLowerCase();
  const authCfg = safeJsonParse(apiConfig.auth_config_json, {});

  if (authType === 'bearer' && authCfg.token) {
    headers['Authorization'] = `Bearer ${String(authCfg.token).trim()}`;
  } else if (authType === 'api_key' && authCfg.keyName && authCfg.keyValue) {
    headers[String(authCfg.keyName).trim()] = String(authCfg.keyValue).trim();
  } else if (authType === 'basic' && (authCfg.username || authCfg.password)) {
    const encoded = Buffer.from(`${authCfg.username || ''}:${authCfg.password || ''}`).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  }

  return headers;
}

export async function executeHttpCheck(apiConfig) {
  const method = String(apiConfig.method || 'GET').toUpperCase();
  const url = String(apiConfig.url || '').trim();
  const timeoutMs = Math.min(60000, Math.max(1000, Number(apiConfig.timeout_ms) || 10000));
  const degradedThresholdMs = Math.max(200, Number(getSetting('degraded_threshold_ms', '1500')) || 1500);
  const checkedAt = new Date().toISOString();

  if (!/^https?:\/\//i.test(url)) {
    return {
      status: 'down',
      status_code: null,
      response_time_ms: 0,
      error_message: 'La URL debe iniciar con http:// o https://',
      response_snippet: '',
      checked_at: checkedAt,
    };
  }

  const headers = buildRequestHeadersAndAuth(apiConfig);
  const fetchOptions = {
    method,
    headers,
    redirect: 'follow',
  };

  if (['POST', 'PUT', 'PATCH'].includes(method) && apiConfig.body) {
    fetchOptions.body = String(apiConfig.body);
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (!hasContentType) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  fetchOptions.signal = controller.signal;

  const startedAt = performance.now();

  try {
    const response = await fetch(url, fetchOptions);
    const bodyText = await response.text();
    const responseTimeMs = Math.max(1, Math.round(performance.now() - startedAt));
    const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 400);

    const statusOk = evaluateExpectedStatus(response.status, apiConfig.expected_status_codes);
    if (!statusOk) {
      return {
        status: 'down',
        status_code: response.status,
        response_time_ms: responseTimeMs,
        error_message: `Código HTTP ${response.status} no coincide con lo esperado (${apiConfig.expected_status_codes || '2xx'}).`,
        response_snippet: snippet,
        checked_at: checkedAt,
      };
    }

    const bodyEval = evaluateExpectedBody(bodyText, apiConfig.expected_body_contains);
    if (!bodyEval.ok) {
      return {
        status: 'down',
        status_code: response.status,
        response_time_ms: responseTimeMs,
        error_message: bodyEval.error,
        response_snippet: snippet,
        checked_at: checkedAt,
      };
    }

    if (responseTimeMs > degradedThresholdMs) {
      return {
        status: 'degraded',
        status_code: response.status,
        response_time_ms: responseTimeMs,
        error_message: `Latencia elevada (${responseTimeMs} ms > ${degradedThresholdMs} ms).`,
        response_snippet: snippet,
        checked_at: checkedAt,
      };
    }

    return {
      status: 'up',
      status_code: response.status,
      response_time_ms: responseTimeMs,
      error_message: '',
      response_snippet: snippet,
      checked_at: checkedAt,
    };
  } catch (err) {
    const responseTimeMs = Math.max(1, Math.round(performance.now() - startedAt));
    let errorMessage = err?.message || 'Error de conexión';
    if (err?.name === 'AbortError') {
      errorMessage = `Tiempo de espera agotado (timeout de ${timeoutMs} ms).`;
    } else if (err?.cause?.message) {
      errorMessage = `${errorMessage} (${err.cause.message})`;
    }

    return {
      status: 'down',
      status_code: null,
      response_time_ms: responseTimeMs,
      error_message: errorMessage,
      response_snippet: '',
      checked_at: checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runApiCheck(apiId) {
  const id = Number(apiId);
  if (inFlight.has(id)) {
    return null;
  }

  const row = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
  if (!row) return null;

  const api = toPlain(row);
  inFlight.add(id);

  try {
    const check = await executeHttpCheck(api);
    const db = getDb();

    const insertRes = db
      .prepare(`
        INSERT INTO checks (api_id, status, status_code, response_time_ms, error_message, response_snippet, checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        check.status,
        check.status_code,
        check.response_time_ms,
        check.error_message,
        check.response_snippet,
        check.checked_at
      );

    check.id = Number(insertRes.lastInsertRowid);
    const threshold = Math.max(1, Number(api.failure_threshold) || 1);
    let newConsecutiveFailures = Number(api.consecutive_failures) || 0;
    let incidentEvent = null;
    let alertResult = null;

    if (check.status === 'down') {
      newConsecutiveFailures += 1;
      db.prepare(`
        UPDATE apis
        SET current_status = 'down',
            consecutive_failures = ?,
            last_checked_at = ?,
            last_status_code = ?,
            last_response_time_ms = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        newConsecutiveFailures,
        check.checked_at,
        check.status_code,
        check.response_time_ms,
        check.error_message,
        check.checked_at,
        id
      );

      if (newConsecutiveFailures >= threshold) {
        const openRow = db
          .prepare("SELECT * FROM incidents WHERE api_id = ? AND status = 'open' ORDER BY started_at DESC LIMIT 1")
          .get(id);

        let incident;
        if (!openRow) {
          const incRes = db
            .prepare(`
              INSERT INTO incidents (api_id, status, started_at, failure_reason, last_status_code, alert_sent, recovery_sent)
              VALUES (?, 'open', ?, ?, ?, 0, 0)
            `)
            .run(id, check.checked_at, check.error_message, check.status_code);
          incident = {
            id: Number(incRes.lastInsertRowid),
            api_id: id,
            status: 'open',
            started_at: check.checked_at,
            failure_reason: check.error_message,
            last_status_code: check.status_code,
            alert_sent: 0,
          };
          incidentEvent = 'opened';
        } else {
          incident = toPlain(openRow);
          db.prepare('UPDATE incidents SET failure_reason = ?, last_status_code = ? WHERE id = ?').run(
            check.error_message,
            check.status_code,
            incident.id
          );
        }

        if (!incident.alert_sent) {
          const cooldownMin = Math.max(0, Number(getSetting('alert_cooldown_minutes', '15')) || 0);
          const lastAlertRow = db
            .prepare("SELECT sent_at FROM email_logs WHERE api_id = ? AND event_type = 'down' ORDER BY sent_at DESC LIMIT 1")
            .get(id);
          const inCooldown =
            cooldownMin > 0 &&
            lastAlertRow &&
            Date.now() - new Date(lastAlertRow.sent_at).getTime() < cooldownMin * 60_000;

          if (!inCooldown) {
            alertResult = await sendAlertEmail({ eventType: 'down', api, incident, check });
            if (alertResult.ok) {
              db.prepare('UPDATE incidents SET alert_sent = 1 WHERE id = ?').run(incident.id);
            }
          }
        }
      }
    } else {
      newConsecutiveFailures = 0;
      db.prepare(`
        UPDATE apis
        SET current_status = ?,
            consecutive_failures = 0,
            last_checked_at = ?,
            last_status_code = ?,
            last_response_time_ms = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        check.status,
        check.checked_at,
        check.status_code,
        check.response_time_ms,
        check.error_message,
        check.checked_at,
        id
      );

      const openRow = db
        .prepare("SELECT * FROM incidents WHERE api_id = ? AND status = 'open' ORDER BY started_at DESC LIMIT 1")
        .get(id);

      if (openRow) {
        const incident = toPlain(openRow);
        const durationSeconds = Math.max(
          1,
          Math.round((new Date(check.checked_at).getTime() - new Date(incident.started_at).getTime()) / 1000)
        );
        db.prepare(`
          UPDATE incidents
          SET status = 'resolved',
              resolved_at = ?,
              duration_seconds = ?
          WHERE id = ?
        `).run(check.checked_at, durationSeconds, incident.id);

        incident.resolved_at = check.checked_at;
        incident.duration_seconds = durationSeconds;
        incidentEvent = 'resolved';

        const notifyRecovery = getSetting('notify_on_recovery', 'true') === 'true';
        if (notifyRecovery && incident.alert_sent) {
          alertResult = await sendAlertEmail({ eventType: 'recovery', api, incident, check });
          if (alertResult.ok) {
            db.prepare('UPDATE incidents SET recovery_sent = 1 WHERE id = ?').run(incident.id);
          }
        }
      }
    }

    const updatedApi = toPlain(db.prepare('SELECT * FROM apis WHERE id = ?').get(id));
    return { check, api: updatedApi, incidentEvent, alertResult };
  } finally {
    inFlight.delete(id);
  }
}

function pruneOldChecks() {
  const now = Date.now();
  if (now - lastPruneAt < 60 * 60 * 1000) return;
  lastPruneAt = now;
  const cutoffIso = new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString();
  try {
    getDb().prepare('DELETE FROM checks WHERE checked_at < ?').run(cutoffIso);
  } catch (err) {
    console.error('[Monitor] Error al depurar historial antiguo:', err.message);
  }
}

async function tick() {
  pruneOldChecks();
  let rows;
  try {
    rows = getDb()
      .prepare('SELECT id, interval_seconds, last_checked_at FROM apis WHERE enabled = 1')
      .all();
  } catch {
    return;
  }

  const nowMs = Date.now();
  for (const row of rows) {
    const apiId = Number(row.id);
    if (inFlight.has(apiId)) continue;

    const intervalMs = Math.max(10, Number(row.interval_seconds) || 60) * 1000;
    const lastMs = row.last_checked_at ? new Date(row.last_checked_at).getTime() : 0;

    if (!lastMs || nowMs - lastMs >= intervalMs) {
      runApiCheck(apiId).catch((err) => {
        console.error(`[Monitor] Error revisando API #${apiId}:`, err.message);
      });
    }
  }
}

export function startMonitorLoop() {
  if (loopTimer) return;
  loopTimer = setInterval(tick, 5000);
  // Primera verificación poco después de arrancar
  setTimeout(tick, 2000);
}

export function stopMonitorLoop() {
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
}