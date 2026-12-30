import { getDb, getSetting, toPlain } from './db.js';
import { sanitizePublicUrl } from './ssrf.js';

const ALLOWED_RANGES = new Set(['24h', '7d', '30d', '90d', 'custom']);
const MAX_RANGE_DAYS = 366;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return Math.round(sortedValues[idx]);
}

function resolveRange({ range, from, to }) {
  const cleanRange = String(range || '7d').trim().toLowerCase();
  if (!ALLOWED_RANGES.has(cleanRange)) {
    throw badRequest(`Rango de fechas inválido: "${cleanRange}". Usa 24h, 7d, 30d, 90d o custom.`);
  }

  const now = new Date();
  let toDate = now;
  if (to !== undefined && to !== null && String(to).trim() !== '') {
    toDate = new Date(String(to));
    if (Number.isNaN(toDate.getTime())) {
      throw badRequest('La fecha final ("to") no es válida.');
    }
  }

  let fromDate;
  if (cleanRange === 'custom') {
    if (!from || String(from).trim() === '') {
      throw badRequest('Para rango personalizado debes indicar la fecha inicial ("from").');
    }
    fromDate = new Date(String(from));
    if (Number.isNaN(fromDate.getTime())) {
      throw badRequest('La fecha inicial ("from") no es válida.');
    }
  } else if (cleanRange === '90d') {
    fromDate = new Date(toDate.getTime() - 90 * 24 * 60 * 60 * 1000);
  } else if (cleanRange === '30d') {
    fromDate = new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else if (cleanRange === '7d') {
    fromDate = new Date(toDate.getTime() - 7 * 24 * 60 * 60 * 1000);
  } else {
    fromDate = new Date(toDate.getTime() - 24 * 60 * 60 * 1000);
  }

  if (fromDate >= toDate) {
    throw badRequest('La fecha inicial debe ser anterior a la fecha final.');
  }

  const maxSpanMs = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
  if (toDate.getTime() - fromDate.getTime() > maxSpanMs) {
    throw badRequest(`El rango máximo permitido es de ${MAX_RANGE_DAYS} días.`);
  }

  return {
    range: cleanRange,
    fromIso: fromDate.toISOString(),
    toIso: toDate.toISOString(),
    fromDate,
    toDate,
  };
}

function formatBucketLabel(date, spanHours, timeZone = 'America/Mexico_City') {
  try {
    if (spanHours <= 48) {
      return date.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', timeZone });
    }
    if (spanHours <= 240) {
      return date.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', timeZone });
    }
    return date.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', timeZone });
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function computeStats({ range = '7d', from, to, apiId, group, isAuthenticated = false } = {}) {
  const db = getDb();
  const { range: resolvedRange, fromIso, toIso, fromDate, toDate } = resolveRange({ range, from, to });
  const hidePrivateUrls = !isAuthenticated && getSetting('public_hide_private_urls', 'true') === 'true';
  const timeZone = getSetting('timezone', 'America/Mexico_City') || 'America/Mexico_City';

  // Validar apiId si se envió
  let numericApiId = null;
  if (apiId !== undefined && apiId !== null && apiId !== '' && apiId !== 'all') {
    numericApiId = Number(apiId);
    if (!Number.isInteger(numericApiId) || numericApiId <= 0) {
      throw badRequest('El identificador de API ("apiId") debe ser un entero positivo.');
    }
  }

  // Validar group
  const cleanGroup =
    group !== undefined && group !== null && String(group).trim() !== '' && String(group) !== 'all'
      ? String(group).trim().slice(0, 100)
      : null;

  // APIs filtradas: incluye activas no archivadas y archivadas con checks en el periodo
  let apisSql = `
    SELECT id, name, group_name, method, url, current_status, enabled, is_public, is_demo, archived_at
    FROM apis
    WHERE (
      archived_at IS NULL
      OR EXISTS (
        SELECT 1 FROM checks c
        WHERE c.api_id = apis.id AND c.checked_at >= ? AND c.checked_at <= ?
      )
    )
  `;
  const apisParams = [fromIso, toIso];

  if (!isAuthenticated) {
    apisSql += ' AND is_public = 1';
  }
  if (numericApiId !== null) {
    apisSql += ' AND id = ?';
    apisParams.push(numericApiId);
  }
  if (cleanGroup) {
    apisSql += ' AND group_name = ?';
    apisParams.push(cleanGroup);
  }
  apisSql += ' ORDER BY group_name, name';

  const apis = db.prepare(apisSql).all(...apisParams).map(toPlain);
  const apiIds = apis.map((a) => a.id);

  const groupsSql = isAuthenticated
    ? "SELECT DISTINCT group_name FROM apis WHERE group_name != '' AND archived_at IS NULL ORDER BY group_name"
    : "SELECT DISTINCT group_name FROM apis WHERE group_name != '' AND archived_at IS NULL AND is_public = 1 ORDER BY group_name";
  const allGroups = db
    .prepare(groupsSql)
    .all()
    .map((r) => r.group_name);

  if (apiIds.length === 0) {
    return {
      period: { range: resolvedRange, from: fromIso, to: toIso, timezone: timeZone },
      groups: allGroups,
      summary: {
        totalApis: 0,
        totalChecks: 0,
        upChecks: 0,
        degradedChecks: 0,
        downChecks: 0,
        overallUptimePct: 0,
        errorRatePct: 0,
        avgLatencyMs: 0,
        p95LatencyMs: 0,
        p99LatencyMs: 0,
        minLatencyMs: 0,
        maxLatencyMs: 0,
        totalIncidents: 0,
        openIncidents: 0,
        mttrSeconds: 0,
        includesDemo: false,
      },
      timeSeries: [],
      byApi: [],
      statusCodes: [],
      incidents: [],
    };
  }

  const placeholders = apiIds.map(() => '?').join(',');

  const checks = db
    .prepare(`
      SELECT id, api_id, status, status_code, response_time_ms, is_demo, checked_at
      FROM checks
      WHERE api_id IN (${placeholders}) AND checked_at >= ? AND checked_at <= ?
      ORDER BY checked_at ASC
    `)
    .all(...apiIds, fromIso, toIso)
    .map(toPlain);

  const incidents = db
    .prepare(`
      SELECT i.id, i.api_id, a.name AS api_name, a.group_name, i.status, i.incident_type,
             i.started_at, i.first_failure_at, i.confirmed_at, i.resolved_at,
             i.duration_seconds, i.failure_reason, i.last_status_code, i.resolution_type
      FROM incidents i
      JOIN apis a ON a.id = i.api_id
      WHERE i.api_id IN (${placeholders})
        AND i.started_at <= ?
        AND (i.resolved_at IS NULL OR i.resolved_at >= ?)
      ORDER BY i.started_at DESC
      LIMIT 500
    `)
    .all(...apiIds, toIso, fromIso)
    .map(toPlain);

  // Resumen global
  const totalChecks = checks.length;
  let upChecks = 0;
  let degradedChecks = 0;
  let downChecks = 0;
  const latencies = [];
  const statusCodeMap = new Map();
  let includesDemo = apis.some((a) => Boolean(a.is_demo));

  for (const c of checks) {
    if (c.is_demo) includesDemo = true;
    if (c.status === 'up') upChecks++;
    else if (c.status === 'degraded') degradedChecks++;
    else downChecks++;

    if (typeof c.response_time_ms === 'number' && Number.isFinite(c.response_time_ms)) {
      latencies.push(c.response_time_ms);
    }

    const codeKey = c.status_code ? `HTTP ${c.status_code}` : 'Sin respuesta';
    statusCodeMap.set(codeKey, (statusCodeMap.get(codeKey) || 0) + 1);
  }

  latencies.sort((a, b) => a - b);
  const avgLatencyMs = latencies.length
    ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
    : 0;

  const overallUptimePct = totalChecks > 0 ? round2(((upChecks + degradedChecks) / totalChecks) * 100) : 0;
  const errorRatePct = totalChecks > 0 ? round2((downChecks / totalChecks) * 100) : 0;

  const resolvedIncidents = incidents.filter((i) => i.status === 'resolved' && i.duration_seconds != null);
  const openIncidents = incidents.filter((i) => i.status === 'open').length;
  const mttrSeconds = resolvedIncidents.length
    ? Math.round(
        resolvedIncidents.reduce((sum, i) => sum + (Number(i.duration_seconds) || 0), 0) /
          resolvedIncidents.length
      )
    : 0;

  // Serie temporal agrupada dinámicamente
  const spanMs = Math.max(60 * 60 * 1000, toDate.getTime() - fromDate.getTime());
  const spanHours = spanMs / (60 * 60 * 1000);
  let bucketMs;
  if (spanHours <= 48) {
    bucketMs = 60 * 60 * 1000;
  } else if (spanHours <= 240) {
    bucketMs = 6 * 60 * 60 * 1000;
  } else {
    bucketMs = 24 * 60 * 60 * 1000;
  }

  const buckets = new Map();
  for (const c of checks) {
    const t = new Date(c.checked_at).getTime();
    const bucketStart = Math.floor(t / bucketMs) * bucketMs;
    if (!buckets.has(bucketStart)) {
      buckets.set(bucketStart, {
        bucketStart,
        totalChecks: 0,
        upChecks: 0,
        degradedChecks: 0,
        downChecks: 0,
        latencies: [],
      });
    }
    const b = buckets.get(bucketStart);
    b.totalChecks++;
    if (c.status === 'up') b.upChecks++;
    else if (c.status === 'degraded') b.degradedChecks++;
    else b.downChecks++;
    if (typeof c.response_time_ms === 'number') b.latencies.push(c.response_time_ms);
  }

  const timeSeries = Array.from(buckets.values())
    .sort((a, b) => a.bucketStart - b.bucketStart)
    .map((b) => {
      b.latencies.sort((x, y) => x - y);
      const avg = b.latencies.length
        ? Math.round(b.latencies.reduce((s, v) => s + v, 0) / b.latencies.length)
        : 0;
      const d = new Date(b.bucketStart);
      return {
        timestamp: d.toISOString(),
        label: formatBucketLabel(d, spanHours, timeZone),
        totalChecks: b.totalChecks,
        upChecks: b.upChecks,
        degradedChecks: b.degradedChecks,
        downChecks: b.downChecks,
        uptimePct: b.totalChecks > 0 ? round2(((b.upChecks + b.degradedChecks) / b.totalChecks) * 100) : 0,
        errorRatePct: b.totalChecks > 0 ? round2((b.downChecks / b.totalChecks) * 100) : 0,
        avgLatencyMs: avg,
        p95LatencyMs: percentile(b.latencies, 95),
      };
    });

  // Desglose por API
  const byApi = apis.map((api) => {
    const apiChecks = checks.filter((c) => c.api_id === api.id);
    const apiIncidents = incidents.filter((i) => i.api_id === api.id);
    const aUp = apiChecks.filter((c) => c.status === 'up').length;
    const aDeg = apiChecks.filter((c) => c.status === 'degraded').length;
    const aDown = apiChecks.filter((c) => c.status === 'down').length;
    const aTotal = apiChecks.length;
    const aLat = apiChecks
      .map((c) => c.response_time_ms)
      .filter((v) => typeof v === 'number' && Number.isFinite(v))
      .sort((x, y) => x - y);
    const uptimePct = aTotal > 0 ? round2(((aUp + aDeg) / aTotal) * 100) : 0;
    const errorRatePct = aTotal > 0 ? round2((aDown / aTotal) * 100) : 0;

    const nowMs = Date.now();
    const downtimeSeconds = apiIncidents.reduce((sum, inc) => {
      if (inc.duration_seconds != null) return sum + Number(inc.duration_seconds);
      if (inc.status === 'open') {
        return sum + Math.max(0, Math.round((nowMs - new Date(inc.started_at).getTime()) / 1000));
      }
      return sum;
    }, 0);

    let slaStatus = 'sin_datos';
    if (aTotal > 0) {
      if (uptimePct >= 99) slaStatus = 'cumple';
      else if (uptimePct >= 95) slaStatus = 'alerta';
      else slaStatus = 'critico';
    }

    return {
      id: api.id,
      name: api.name,
      group_name: api.group_name,
      method: api.method,
      url: sanitizePublicUrl(api.url, hidePrivateUrls),
      current_status: api.archived_at ? 'paused' : api.current_status,
      is_demo: Boolean(api.is_demo),
      archived: Boolean(api.archived_at),
      totalChecks: aTotal,
      upChecks: aUp,
      degradedChecks: aDeg,
      downChecks: aDown,
      uptimePct,
      errorRatePct,
      avgLatencyMs: aLat.length ? Math.round(aLat.reduce((s, v) => s + v, 0) / aLat.length) : 0,
      p95LatencyMs: percentile(aLat, 95),
      incidentsCount: apiIncidents.length,
      downtimeSeconds,
      slaStatus,
    };
  });

  const statusCodes = Array.from(statusCodeMap.entries())
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count);

  return {
    period: { range: resolvedRange, from: fromIso, to: toIso, timezone: timeZone },
    groups: allGroups,
    summary: {
      totalApis: apis.length,
      totalChecks,
      upChecks,
      degradedChecks,
      downChecks,
      overallUptimePct,
      errorRatePct,
      avgLatencyMs,
      p95LatencyMs: percentile(latencies, 95),
      p99LatencyMs: percentile(latencies, 99),
      minLatencyMs: latencies.length ? Math.round(latencies[0]) : 0,
      maxLatencyMs: latencies.length ? Math.round(latencies[latencies.length - 1]) : 0,
      totalIncidents: incidents.length,
      openIncidents,
      mttrSeconds,
      includesDemo,
    },
    timeSeries,
    byApi,
    statusCodes,
    incidents,
  };
}

export function csvCell(val) {
  let str = String(val ?? '');
  // Neutralizar inyección de fórmulas en Excel/Calc sin afectar números puros
  if (typeof val === 'string' && /^[\s]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function csvRow(cols) {
  return cols.map(csvCell).join(',');
}

export function generateStatsCsv(stats) {
  const lines = [];
  const { period, summary, byApi, incidents } = stats;

  lines.push(csvRow(['REPORTE DE ESTADÍSTICAS Y DISPONIBILIDAD - API PULSE']));
  lines.push(csvRow(['Periodo desde', period.from]));
  lines.push(csvRow(['Periodo hasta', period.to]));
  lines.push(csvRow(['Zona horaria', period.timezone || 'America/Mexico_City']));
  lines.push(csvRow(['Generado el', new Date().toISOString()]));
  lines.push(csvRow(['Incluye datos demo', summary.includesDemo ? 'Sí' : 'No']));
  lines.push('');

  lines.push(csvRow(['RESUMEN EJECUTIVO']));
  lines.push(csvRow(['Métrica', 'Valor']));
  lines.push(csvRow(['APIs evaluadas', summary.totalApis]));
  lines.push(csvRow(['Total de revisiones', summary.totalChecks]));
  lines.push(csvRow(['Revisiones operativas (UP)', summary.upChecks]));
  lines.push(csvRow(['Revisiones degradadas', summary.degradedChecks]));
  lines.push(csvRow(['Revisiones fallidas (DOWN)', summary.downChecks]));
  lines.push(csvRow(['Disponibilidad global (%)', summary.overallUptimePct]));
  lines.push(csvRow(['Tasa de error (%)', summary.errorRatePct]));
  lines.push(csvRow(['Latencia promedio (ms)', summary.avgLatencyMs]));
  lines.push(csvRow(['Latencia P95 (ms)', summary.p95LatencyMs]));
  lines.push(csvRow(['Latencia P99 (ms)', summary.p99LatencyMs]));
  lines.push(csvRow(['Total de incidentes', summary.totalIncidents]));
  lines.push(csvRow(['Incidentes abiertos', summary.openIncidents]));
  lines.push(csvRow(['MTTR promedio (segundos)', summary.mttrSeconds]));
  lines.push('');

  lines.push(csvRow(['ESTADÍSTICAS POR API']));
  lines.push(
    csvRow([
      'API',
      'Grupo',
      'Método',
      'URL',
      'Estado actual',
      'Disponibilidad (%)',
      'Tasa Error (%)',
      'Revisiones',
      'Fallos',
      'Latencia Prom (ms)',
      'Latencia P95 (ms)',
      'Incidentes',
      'Tiempo caído (s)',
      'SLA',
    ])
  );
  for (const row of byApi) {
    lines.push(
      csvRow([
        row.name,
        row.group_name,
        row.method,
        row.url,
        row.current_status,
        row.uptimePct,
        row.errorRatePct,
        row.totalChecks,
        row.downChecks,
        row.avgLatencyMs,
        row.p95LatencyMs,
        row.incidentsCount,
        row.downtimeSeconds,
        row.slaStatus,
      ])
    );
  }
  lines.push('');

  lines.push(csvRow(['INCIDENTES EN EL PERIODO']));
  lines.push(
    csvRow([
      'ID',
      'API',
      'Grupo',
      'Estado',
      'Inicio',
      'Resolución',
      'Duración (s)',
      'Último HTTP',
      'Motivo',
    ])
  );
  for (const inc of incidents) {
    lines.push(
      csvRow([
        inc.id,
        inc.api_name,
        inc.group_name,
        inc.status,
        inc.started_at,
        inc.resolved_at || 'En curso',
        inc.duration_seconds ?? '',
        inc.last_status_code ?? '',
        inc.failure_reason,
      ])
    );
  }

  return '\uFEFF' + lines.join('\r\n');
}
