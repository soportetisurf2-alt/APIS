import crypto from 'node:crypto';
import { getDb, getServerPort, getSetting, toPlain, withTransaction } from './db.js';
import {
  decryptHeadersMap,
  encryptHeadersMap,
  isSensitiveHeaderName,
  maskHeadersForAdmin,
  redactSecretsInText,
} from './crypto.js';
import { executeSafeHttpRequest, SsrfPolicyError } from './ssrf.js';
import { evaluateExpectedStatus, isWriteMethod } from './monitor.js';
import { publishEvent } from './events.js';
import { generateTraceparent } from './correlation.js';

const SENSITIVE_VAR_RE = /token|secret|pass|password|key|auth|cookie|jwt|credential|bearer/i;
const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const TEMPLATE_VAR_RE = /\{\{([a-zA-Z0-9_.-]+)\}\}/g;

/**
 * Sustitución estrictamente declarativa de {{varName}}.
 * No evalúa código ni expresiones JavaScript bajo ninguna circunstancia.
 */
export function resolveTemplate(text, varsMap) {
  if (text === null || text === undefined) return '';
  const str = String(text);
  return str.replace(TEMPLATE_VAR_RE, (fullMatch, key) => {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || FORBIDDEN_PATH_KEYS.has(cleanKey)) return fullMatch;
    if (varsMap instanceof Map && varsMap.has(cleanKey)) {
      return String(varsMap.get(cleanKey) ?? '');
    }
    return fullMatch;
  });
}

/**
 * Recorrido seguro por ruta con puntos (ej. "data.items.0.id").
 * Bloquea __proto__, prototype y constructor.
 */
export function extractPathValue(obj, dotPath) {
  if (obj === null || obj === undefined) return { found: false, value: undefined };
  const raw = String(dotPath || '').trim();
  if (!raw) return { found: false, value: undefined };

  const segments = raw.split('.').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return { found: false, value: undefined };

  let current = obj;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) {
      return { found: false, value: undefined };
    }
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(seg)) return { found: false, value: undefined };
      const idx = Number(seg);
      if (idx < 0 || idx >= current.length) return { found: false, value: undefined };
      current = current[idx];
    } else if (Object.prototype.hasOwnProperty.call(current, seg)) {
      current = current[seg];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

/**
 * Extrae variables declarativas desde JSON o headers de respuesta.
 * Los valores sensibles se mantienen solo en memoria y se añaden a sensitiveValuesSet.
 */
export function extractStepVariables(extractRules, response, varsMap, sensitiveValuesSet) {
  const rules = Array.isArray(extractRules) ? extractRules : [];
  const extractedNames = [];
  const missingNames = [];

  let parsedJson = null;
  let jsonAttempted = false;

  for (const rule of rules) {
    const varName = String(rule?.name || '').trim();
    const source = String(rule?.source || 'json').toLowerCase();
    const pathExpr = String(rule?.path || '').trim();
    if (!varName || !pathExpr || !/^[a-zA-Z0-9_.-]+$/.test(varName)) continue;
    if (FORBIDDEN_PATH_KEYS.has(varName)) continue;

    let found = false;
    let value;

    if (source === 'header') {
      const targetLower = pathExpr.toLowerCase();
      const headers = response?.headers || {};
      for (const [hk, hv] of Object.entries(headers)) {
        if (hk.toLowerCase() === targetLower) {
          found = true;
          value = Array.isArray(hv) ? hv[0] : hv;
          break;
        }
      }
    } else if (source === 'json') {
      if (!jsonAttempted) {
        jsonAttempted = true;
        try {
          parsedJson = JSON.parse(response?.bodyText || '');
        } catch {
          parsedJson = null;
        }
      }
      if (parsedJson !== null) {
        const res = extractPathValue(parsedJson, pathExpr);
        found = res.found;
        value = res.value;
      }
    }

    if (found && value !== undefined && value !== null) {
      const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
      varsMap.set(varName, strVal);
      extractedNames.push(varName);
      if (rule?.sensitive === true || SENSITIVE_VAR_RE.test(varName) || SENSITIVE_VAR_RE.test(pathExpr)) {
        if (strVal.length >= 4) sensitiveValuesSet.add(strVal);
      }
    } else {
      missingNames.push(varName);
    }
  }

  return { extractedNames, missingNames };
}

export function sanitizeJourneyStepForClient(stepRow) {
  const s = toPlain(stepRow);
  let rawHeaders = {};
  try {
    rawHeaders = JSON.parse(s.headers_json || '{}');
  } catch {
    rawHeaders = {};
  }
  const { headers, sensitive_headers } = maskHeadersForAdmin(rawHeaders);

  let extractVars = [];
  try {
    const parsed = JSON.parse(s.extract_vars_json || '[]');
    if (Array.isArray(parsed)) extractVars = parsed;
  } catch {
    extractVars = [];
  }

  return {
    id: Number(s.id),
    journey_id: Number(s.journey_id),
    step_order: Number(s.step_order),
    name: s.name,
    url: s.url,
    method: s.method,
    allow_write_method: Boolean(s.allow_write_method),
    headers,
    sensitive_headers,
    body: s.body || '',
    expected_status_codes: s.expected_status_codes || '2xx',
    expected_body_contains: s.expected_body_contains || '',
    expected_json_path: s.expected_json_path || '',
    expected_json_value: s.expected_json_value || '',
    extract_vars: extractVars,
    timeout_ms: Number(s.timeout_ms || 10000),
    abort_on_failure: s.abort_on_failure !== 0,
  };
}

export function prepareStepHeadersJson(rawHeadersObj) {
  if (!rawHeadersObj || typeof rawHeadersObj !== 'object' || Array.isArray(rawHeadersObj)) {
    return '{}';
  }
  const clean = {};
  for (const [k, v] of Object.entries(rawHeadersObj)) {
    const key = String(k || '').trim();
    if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(String(v ?? ''))) continue;
    clean[key] = String(v ?? '').slice(0, 4096);
  }
  return JSON.stringify(encryptHeadersMap(clean));
}

export function saveJourneySteps(tx, journeyId, stepsInput) {
  tx.prepare('DELETE FROM journey_steps WHERE journey_id = ?').run(journeyId);
  const insertStep = tx.prepare(`
    INSERT INTO journey_steps (
      journey_id, step_order, name, url, method, allow_write_method,
      headers_json, body, expected_status_codes, expected_body_contains,
      expected_json_path, expected_json_value, extract_vars_json,
      timeout_ms, abort_on_failure
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stepsInput.forEach((st, idx) => {
    const method = String(st.method || 'GET').toUpperCase();
    const allowWrite = isWriteMethod(method) && (st.allow_write_method === true || st.allow_write_method === 1) ? 1 : 0;
    const extractVars = Array.isArray(st.extract_vars)
      ? st.extract_vars
          .map((ev) => ({
            name: String(ev?.name || '').trim().slice(0, 60),
            source: ev?.source === 'header' ? 'header' : 'json',
            path: String(ev?.path || '').trim().slice(0, 120),
            sensitive: Boolean(ev?.sensitive) || SENSITIVE_VAR_RE.test(String(ev?.name || '')),
          }))
          .filter((ev) => ev.name && ev.path)
          .slice(0, 20)
      : [];

    const timeoutMs = Math.min(60000, Math.max(500, Number(st.timeout_ms) || 10000));
    insertStep.run(
      journeyId,
      idx + 1,
      String(st.name || `Paso ${idx + 1}`).trim().slice(0, 120),
      String(st.url || '').trim().slice(0, 2048),
      method,
      allowWrite,
      prepareStepHeadersJson(st.headers),
      String(st.body || '').slice(0, 50000),
      String(st.expected_status_codes || '2xx').trim().slice(0, 100),
      String(st.expected_body_contains || '').trim().slice(0, 500),
      String(st.expected_json_path || '').trim().slice(0, 160),
      String(st.expected_json_value ?? '').trim().slice(0, 300),
      JSON.stringify(extractVars),
      timeoutMs,
      st.abort_on_failure === false || st.abort_on_failure === 0 ? 0 : 1
    );
  });
}

function collectSecretsFromHeaders(headersObj, sensitiveValuesSet) {
  for (const [k, v] of Object.entries(headersObj || {})) {
    const val = String(v ?? '').trim();
    if (!val || val.length < 4) continue;
    if (isSensitiveHeaderName(k) || SENSITIVE_VAR_RE.test(k)) {
      sensitiveValuesSet.add(val);
      if (val.toLowerCase().startsWith('bearer ') && val.length > 10) {
        sensitiveValuesSet.add(val.slice(7).trim());
      }
    }
  }
}

export async function executeJourney(journeyId, { triggerSource = 'manual' } = {}) {
  const db = getDb();
  const id = Number(journeyId);
  const journeyRow = db.prepare('SELECT * FROM journeys WHERE id = ?').get(id);
  if (!journeyRow) return null;
  const journey = toPlain(journeyRow);

  const stepRows = db
    .prepare('SELECT * FROM journey_steps WHERE journey_id = ? ORDER BY step_order ASC, id ASC')
    .all(id)
    .map(toPlain);

  const startedAtPerf = performance.now();
  const startedIso = new Date().toISOString();
  const propagateTrace = getSetting('otel_traceparent_propagate', 'false') === 'true';
  const trace = propagateTrace ? generateTraceparent() : null;
  const correlationId = trace ? trace.traceId : crypto.randomBytes(16).toString('hex');

  const runInsert = db
    .prepare(`
      INSERT INTO journey_runs (
        journey_id, status, trigger_source, started_at, total_steps, correlation_id
      ) VALUES (?, 'running', ?, ?, ?, ?)
    `)
    .run(id, triggerSource, startedIso, stepRows.length, correlationId);
  const runId = Number(runInsert.lastInsertRowid);

  // Variables en memoria (nunca se persisten valores sensibles en SQLite)
  const varsMap = new Map();
  const sensitiveValuesSet = new Set();
  const allowlist = getSetting('ssrf_allowlist', '');
  const localPort = getServerPort();
  const maxResponseBytes = Math.min(
    5 * 1024 * 1024,
    Math.max(4096, Number(getSetting('max_response_bytes', '1048576')) || 1048576)
  );
  const journeyTimeoutMs = Math.min(180000, Math.max(1000, Number(journey.timeout_ms) || 30000));
  const deadline = Date.now() + journeyTimeoutMs;

  let aborted = false;
  let passedSteps = 0;
  let firstError = '';
  const stepResults = [];

  const insertResult = db.prepare(`
    INSERT INTO journey_step_results (
      run_id, step_id, step_order, step_name, status, status_code, duration_ms,
      error_category, error_message, evidence_json, executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const step of stepRows) {
    const stepExecIso = new Date().toISOString();

    if (aborted) {
      const msg = 'Omitido por fallo en paso anterior.';
      insertResult.run(
        runId,
        step.id,
        step.step_order,
        step.name,
        'skipped',
        null,
        0,
        'aborted',
        msg,
        JSON.stringify({ skipped: true }),
        stepExecIso
      );
      stepResults.push({
        step_order: step.step_order,
        step_name: step.name,
        status: 'skipped',
        status_code: null,
        duration_ms: 0,
        error_category: 'aborted',
        error_message: msg,
        evidence: { skipped: true },
        executed_at: stepExecIso,
      });
      continue;
    }

    const remainingJourneyMs = deadline - Date.now();
    if (remainingJourneyMs <= 50) {
      const msg = `Se agotó el tiempo máximo total del journey (${journeyTimeoutMs} ms).`;
      if (!firstError) firstError = msg;
      insertResult.run(
        runId,
        step.id,
        step.step_order,
        step.name,
        'failed',
        null,
        0,
        'timeout',
        msg,
        JSON.stringify({ timeoutMs: journeyTimeoutMs }),
        stepExecIso
      );
      stepResults.push({
        step_order: step.step_order,
        step_name: step.name,
        status: 'failed',
        status_code: null,
        duration_ms: 0,
        error_category: 'timeout',
        error_message: msg,
        evidence: { timeoutMs: journeyTimeoutMs },
        executed_at: stepExecIso,
      });
      aborted = true;
      continue;
    }

    const method = String(step.method || 'GET').toUpperCase();
    if (isWriteMethod(method) && !step.allow_write_method) {
      const msg = `Método de escritura ${method} bloqueado: requiere autorización explícita en el paso.`;
      if (!firstError) firstError = msg;
      insertResult.run(
        runId,
        step.id,
        step.step_order,
        step.name,
        'failed',
        null,
        0,
        'policy',
        msg,
        JSON.stringify({ blockedMethod: method }),
        stepExecIso
      );
      stepResults.push({
        step_order: step.step_order,
        step_name: step.name,
        status: 'failed',
        status_code: null,
        duration_ms: 0,
        error_category: 'policy',
        error_message: msg,
        evidence: { blockedMethod: method },
        executed_at: stepExecIso,
      });
      if (step.abort_on_failure || journey.abort_on_failure) aborted = true;
      continue;
    }

    // Descifrar cabeceras y aplicar sustitución declarativa
    let decodedHeaders = {};
    try {
      decodedHeaders = decryptHeadersMap(step.headers_json || '{}');
    } catch {
      decodedHeaders = {};
    }
    collectSecretsFromHeaders(decodedHeaders, sensitiveValuesSet);

    const resolvedUrl = resolveTemplate(step.url, varsMap);
    const resolvedHeaders = {};
    const sensitiveHeaderNames = [];
    for (const [hk, hv] of Object.entries(decodedHeaders)) {
      resolvedHeaders[hk] = resolveTemplate(hv, varsMap);
      if (isSensitiveHeaderName(hk)) sensitiveHeaderNames.push(hk);
    }
    if (trace) {
      resolvedHeaders['traceparent'] = trace.traceparent;
    }
    const resolvedBody = ['POST', 'PUT', 'PATCH'].includes(method) ? resolveTemplate(step.body || '', varsMap) : '';
    if (resolvedBody) {
      const hasCt = Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === 'content-type');
      if (!hasCt) resolvedHeaders['Content-Type'] = 'application/json';
    }

    const stepTimeoutMs = Math.min(Number(step.timeout_ms) || 10000, remainingJourneyMs);
    let extractRules = [];
    try {
      const parsed = JSON.parse(step.extract_vars_json || '[]');
      if (Array.isArray(parsed)) extractRules = parsed;
    } catch {
      extractRules = [];
    }

    const stepStart = performance.now();
    try {
      const res = await executeSafeHttpRequest({
        url: resolvedUrl,
        method,
        headers: resolvedHeaders,
        body: resolvedBody,
        timeoutMs: stepTimeoutMs,
        maxResponseBytes,
        maxRedirects: 5,
        allowlist,
        localPort,
        sensitiveHeaderNames,
      });

      const durationMs = Math.max(1, Math.round(performance.now() - stepStart));
      const statusOk = evaluateExpectedStatus(res.statusCode, step.expected_status_codes);
      let stepError = '';
      let errorCategory = 'none';

      if (!statusOk) {
        errorCategory = 'http_status';
        stepError = `Código HTTP ${res.statusCode} no coincide con (${step.expected_status_codes || '2xx'}).`;
      } else if (step.expected_body_contains) {
        const needle = resolveTemplate(step.expected_body_contains, varsMap);
        if (!res.bodyText.includes(needle)) {
          errorCategory = 'content';
          stepError = `La respuesta no contiene el texto esperado.`;
        }
      }

      if (!stepError && step.expected_json_path) {
        let jsonBody = null;
        try {
          jsonBody = JSON.parse(res.bodyText);
        } catch {
          errorCategory = 'content';
          stepError = 'La respuesta no es JSON válido para validar expected_json_path.';
        }
        if (!stepError) {
          const checkVal = extractPathValue(jsonBody, step.expected_json_path);
          if (!checkVal.found) {
            errorCategory = 'assertion';
            stepError = `No se encontró la ruta JSON "${step.expected_json_path}".`;
          } else if (step.expected_json_value !== undefined && step.expected_json_value !== '') {
            const actualStr = typeof checkVal.value === 'object' ? JSON.stringify(checkVal.value) : String(checkVal.value);
            const expectedStr = resolveTemplate(step.expected_json_value, varsMap);
            if (actualStr !== expectedStr) {
              errorCategory = 'assertion';
              stepError = `Valor JSON en "${step.expected_json_path}" ("${actualStr.slice(0, 80)}") no coincide con "${expectedStr.slice(0, 80)}".`;
            }
          }
        }
      }

      let extractedMeta = { extractedNames: [], missingNames: [] };
      if (!stepError && extractRules.length > 0) {
        extractedMeta = extractStepVariables(extractRules, res, varsMap, sensitiveValuesSet);
        if (extractedMeta.missingNames.length > 0) {
          errorCategory = 'extraction';
          stepError = `No se pudieron extraer las variables: ${extractedMeta.missingNames.join(', ')}.`;
        }
      }

      const safeError = stepError ? redactSecretsInText(stepError, [...sensitiveValuesSet]) : '';
      const evidence = {
        method,
        responseBytes: res.responseBytes,
        redirectCount: res.redirectCount,
        extractedVars: extractedMeta.extractedNames, // solo nombres, NUNCA valores
      };
      const stepStatus = safeError ? 'failed' : 'passed';

      if (stepStatus === 'passed') {
        passedSteps += 1;
      } else {
        if (!firstError) firstError = `Paso ${step.step_order} (${step.name}): ${safeError}`;
        if (step.abort_on_failure || journey.abort_on_failure) aborted = true;
      }

      insertResult.run(
        runId,
        step.id,
        step.step_order,
        step.name,
        stepStatus,
        res.statusCode,
        durationMs,
        errorCategory,
        safeError,
        JSON.stringify(evidence),
        stepExecIso
      );
      stepResults.push({
        step_order: step.step_order,
        step_name: step.name,
        status: stepStatus,
        status_code: res.statusCode,
        duration_ms: durationMs,
        error_category: errorCategory,
        error_message: safeError,
        evidence,
        executed_at: stepExecIso,
      });
    } catch (err) {
      const durationMs = Math.max(1, Math.round(performance.now() - stepStart));
      let category = err?.errorCategory || 'connection';
      if (err instanceof SsrfPolicyError || err?.code === 'SSRF_POLICY_BLOCKED') {
        category = 'policy';
      }
      const safeError = redactSecretsInText(err?.message || 'Error de conexión', [...sensitiveValuesSet]);
      if (!firstError) firstError = `Paso ${step.step_order} (${step.name}): ${safeError}`;
      if (step.abort_on_failure || journey.abort_on_failure) aborted = true;

      const evidence = { method, failedBeforeResponse: true };
      insertResult.run(
        runId,
        step.id,
        step.step_order,
        step.name,
        'failed',
        null,
        durationMs,
        category,
        safeError,
        JSON.stringify(evidence),
        stepExecIso
      );
      stepResults.push({
        step_order: step.step_order,
        step_name: step.name,
        status: 'failed',
        status_code: null,
        duration_ms: durationMs,
        error_category: category,
        error_message: safeError,
        evidence,
        executed_at: stepExecIso,
      });
    }
  }

  // Limpiar explícitamente referencias en memoria
  varsMap.clear();
  sensitiveValuesSet.clear();

  const finishedIso = new Date().toISOString();
  const totalDurationMs = Math.max(1, Math.round(performance.now() - startedAtPerf));
  const finalStatus =
    passedSteps === stepRows.length ? 'passed' : aborted ? 'aborted' : 'failed';

  withTransaction((tx) => {
    tx.prepare(`
      UPDATE journey_runs
      SET status = ?, finished_at = ?, duration_ms = ?, passed_steps = ?, error_summary = ?
      WHERE id = ?
    `).run(finalStatus, finishedIso, totalDurationMs, passedSteps, firstError, runId);

    tx.prepare(`
      UPDATE journeys
      SET last_status = ?, last_run_at = ?, last_duration_ms = ?, updated_at = ?
      WHERE id = ?
    `).run(finalStatus, finishedIso, totalDurationMs, finishedIso, id);
  });

  publishEvent('journey.run', {
    journeyId: id,
    journeyName: journey.name,
    runId,
    status: finalStatus,
    passedSteps,
    totalSteps: stepRows.length,
    durationMs: totalDurationMs,
    finishedAt: finishedIso,
  });

  return {
    run: toPlain(db.prepare('SELECT * FROM journey_runs WHERE id = ?').get(runId)),
    steps: stepResults,
  };
}
