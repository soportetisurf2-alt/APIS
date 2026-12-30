import crypto from 'node:crypto';
import { getDb, getSetting, toPlain } from './db.js';
import { redactSecretsInText } from './crypto.js';

/**
 * Genera un identificador W3C Trace Context válido (`00-<32hex>-<16hex>-01`).
 */
export function generateTraceparent() {
  const traceId = crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  return {
    traceId,
    spanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

export function getTelemetryConfig() {
  return {
    otelEnabled: getSetting('otel_enabled', 'false') === 'true',
    propagateTraceparent: getSetting('otel_traceparent_propagate', 'false') === 'true',
    serviceName: getSetting('otel_service_name', 'api-pulse'),
    correlationWindowMinutes: Math.max(1, Math.min(180, Number(getSetting('correlation_window_minutes', '15')) || 15)),
    scopeNotice:
      'API Pulse propaga únicamente cabeceras W3C traceparent opcionales y correlaciona eventos locales. Sin instrumentación OpenTelemetry remota en los servicios destino, no existen trazas internas de APIs de terceros.',
  };
}

/**
 * Correlaciona temporalmente incidentes, anomalías, dependencias de topología y ubicaciones de workers.
 * Devuelve exclusivamente grupos SUGERIDOS con evidencia y limitaciones explícitas.
 */
export function buildEventCorrelations(db = getDb(), { windowMinutes, rangeHours = 24 } = {}) {
  const winMin = Math.max(
    1,
    Math.min(180, Number(windowMinutes ?? getSetting('correlation_window_minutes', '15')) || 15)
  );
  const winMs = winMin * 60_000;
  const hours = Math.max(1, Math.min(720, Number(rangeHours) || 24));
  const cutoffIso = new Date(Date.now() - hours * 3_600_000).toISOString();

  const incidents = db
    .prepare(`
      SELECT i.id, i.api_id, i.status, i.severity, i.started_at, i.resolved_at,
             i.failure_reason, a.name AS api_name, a.group_name, a.environment
      FROM incidents i
      JOIN apis a ON a.id = i.api_id
      WHERE i.started_at >= ? OR i.status = 'open'
      ORDER BY i.started_at DESC
      LIMIT 150
    `)
    .all(cutoffIso)
    .map((r) => {
      const inc = toPlain(r);
      return {
        ...inc,
        failure_reason: redactSecretsInText(inc.failure_reason || ''),
        startedMs: new Date(inc.started_at).getTime(),
      };
    })
    .filter((i) => Number.isFinite(i.startedMs));

  const anomalies = db
    .prepare(`
      SELECT ae.id, ae.api_id, ae.status, ae.severity, ae.observed_ms,
             ae.baseline_median_ms, ae.started_at, a.name AS api_name
      FROM anomaly_events ae
      JOIN apis a ON a.id = ae.api_id
      WHERE ae.started_at >= ? OR ae.status = 'open'
      ORDER BY ae.started_at DESC
      LIMIT 150
    `)
    .all(cutoffIso)
    .map((r) => {
      const an = toPlain(r);
      return { ...an, startedMs: new Date(an.started_at).getTime() };
    })
    .filter((a) => Number.isFinite(a.startedMs));

  const services = db.prepare('SELECT id, name, api_id FROM services').all().map(toPlain);
  const serviceByApi = new Map();
  const serviceById = new Map();
  for (const s of services) {
    serviceById.set(Number(s.id), s);
    if (s.api_id) serviceByApi.set(Number(s.api_id), s);
  }

  const deps = db.prepare('SELECT * FROM service_dependencies').all().map(toPlain);
  const depEdgesBetweenApis = [];
  for (const d of deps) {
    const srcSvc = serviceById.get(Number(d.service_id));
    const dstSvc = serviceById.get(Number(d.depends_on_service_id));
    if (!srcSvc || !dstSvc || !srcSvc.api_id || !dstSvc.api_id) continue;
    depEdgesBetweenApis.push({
      id: Number(d.id),
      fromApiId: Number(srcSvc.api_id),
      fromName: srcSvc.name,
      toApiId: Number(dstSvc.api_id),
      toName: dstSvc.name,
      relationType: d.relation_type || 'hard',
      source: d.source || 'declared',
    });
  }

  const workerFails = db
    .prepare(`
      SELECT api_id, location, status, checked_at
      FROM worker_check_results
      WHERE checked_at >= ? AND status IN ('down', 'degraded')
      ORDER BY checked_at DESC
      LIMIT 200
    `)
    .all(cutoffIso)
    .map((r) => {
      const wf = toPlain(r);
      return { ...wf, checkedMs: new Date(wf.checked_at).getTime() };
    });

  // Agrupamiento temporal por ventana (clustering simple de incidentes ordenados ascendente)
  const sortedIncs = [...incidents].sort((a, b) => a.startedMs - b.startedMs);
  const clusters = [];
  for (const inc of sortedIncs) {
    const last = clusters[clusters.length - 1];
    if (last && inc.startedMs - last.endMs <= winMs) {
      last.incidents.push(inc);
      last.endMs = Math.max(last.endMs, inc.startedMs);
    } else {
      clusters.push({
        startMs: inc.startedMs,
        endMs: inc.startedMs,
        incidents: [inc],
      });
    }
  }

  const groups = [];
  clusters.forEach((cl, idx) => {
    const apiIds = new Set(cl.incidents.map((i) => Number(i.api_id)));

    const matchedAnomalies = anomalies.filter(
      (a) => a.startedMs >= cl.startMs - winMs && a.startedMs <= cl.endMs + winMs
    );
    const matchedEdges = depEdgesBetweenApis.filter(
      (e) => apiIds.has(e.fromApiId) && apiIds.has(e.toApiId)
    );
    const matchedLocations = new Set();
    for (const wf of workerFails) {
      if (apiIds.has(Number(wf.api_id)) && wf.checkedMs >= cl.startMs - winMs && wf.checkedMs <= cl.endMs + winMs) {
        matchedLocations.add(wf.location);
      }
    }

    const totalSignals = cl.incidents.length + matchedAnomalies.length + matchedEdges.length + matchedLocations.size;
    if (totalSignals < 2) return; // Solo sugerir si hay al menos dos señales correlacionables

    const evidence = [];
    if (cl.incidents.length > 1) {
      evidence.push(`${cl.incidents.length} incidentes iniciados dentro de una ventana de ${winMin} min.`);
    }
    if (matchedEdges.length > 0) {
      const desc = matchedEdges.map((e) => `${e.fromName} → ${e.toName} (${e.source})`).join(', ');
      evidence.push(`Dependencia(s) registrada(s) entre APIs afectadas: ${desc}.`);
    }
    if (matchedAnomalies.length > 0) {
      evidence.push(`${matchedAnomalies.length} anomalía(s) de latencia coinciden en la misma ventana temporal.`);
    }
    if (matchedLocations.size > 0) {
      evidence.push(`Ubicación(es) multipunto con fallos en ventana: ${[...matchedLocations].join(', ')}.`);
    }

    const confidence = matchedEdges.length > 0 || matchedLocations.size > 1 ? 'medium' : 'low';

    groups.push({
      id: `corr-${idx + 1}-${cl.startMs}`,
      label: 'Grupo sugerido de correlación',
      confidence,
      windowMinutes: winMin,
      windowStart: new Date(cl.startMs).toISOString(),
      windowEnd: new Date(cl.endMs).toISOString(),
      incidents: cl.incidents.map((i) => ({
        id: Number(i.id),
        apiId: Number(i.api_id),
        apiName: i.api_name,
        status: i.status,
        severity: i.severity,
        startedAt: i.started_at,
        failureReason: i.failure_reason,
      })),
      anomalies: matchedAnomalies.map((a) => ({
        id: Number(a.id),
        apiId: Number(a.api_id),
        apiName: a.api_name,
        observedMs: a.observed_ms,
        baselineMedianMs: a.baseline_median_ms,
        startedAt: a.started_at,
      })),
      topologyEdges: matchedEdges,
      locations: [...matchedLocations],
      evidence,
      limitations: [
        'La coincidencia temporal y topológica NO demuestra causa raíz definitiva.',
        'Sin instrumentación OpenTelemetry remota en las APIs externas, no se dispone de trazas internas de terceros.',
      ],
    });
  });

  return {
    windowMinutes: winMin,
    rangeHours: hours,
    generatedAt: new Date().toISOString(),
    telemetry: getTelemetryConfig(),
    groups: groups.reverse(),
  };
}
