import express from 'express';
import { attachOptionalUser } from '../auth.js';
import { redactSecretsInText } from '../crypto.js';
import { getDb, getSetting, toPlain } from '../db.js';
import { getMonitorHealth } from '../monitor.js';
import { sanitizePublicUrl } from '../ssrf.js';
import { computeStats, generateStatsCsv } from '../stats.js';

function summarizeTls(rawTlsJson, warnDays = 30, criticalDays = 7) {
  if (!rawTlsJson) return { applicable: false, status: 'not_applicable' };
  let tls;
  try {
    tls = JSON.parse(rawTlsJson);
  } catch {
    return { applicable: false, status: 'not_applicable' };
  }
  if (!tls || !tls.applicable) {
    return { applicable: false, status: 'not_applicable' };
  }
  if (!tls.valid) {
    return {
      applicable: true,
      valid: false,
      daysRemaining: tls.daysRemaining ?? null,
      validTo: tls.validTo || null,
      status: 'invalid',
    };
  }
  const days = typeof tls.daysRemaining === 'number' ? tls.daysRemaining : null;
  let status = 'ok';
  if (days !== null && days <= criticalDays) status = 'critical';
  else if (days !== null && days <= warnDays) status = 'warning';
  return {
    applicable: true,
    valid: true,
    daysRemaining: days,
    validTo: tls.validTo || null,
    status,
  };
}

function parseTags(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter((t) => typeof t === 'string' && t.trim()) : [];
  } catch {
    return [];
  }
}

export function createPublicRouter() {
  const router = express.Router();
  router.use(attachOptionalUser);

  router.get('/overview', (req, res) => {
    const db = getDb();
    const isAuthenticated = Boolean(req.user);
    const portalTitle = getSetting('portal_title', 'API Pulse');
    const smtpMode = getSetting('smtp_mode', 'test');
    const timeZone = getSetting('timezone', 'America/Mexico_City') || 'America/Mexico_City';
    const hidePrivateUrls = !isAuthenticated && getSetting('public_hide_private_urls', 'true') === 'true';
    const staleMultiplier = Math.max(2, Number(getSetting('stale_check_multiplier', '3')) || 3);
    const nowMs = Date.now();
    const cutoff24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();

    // Solo campos públicos (nunca headers_json, auth_config_json, alert_emails ni body)
    const rawApisSql = isAuthenticated
      ? `
        SELECT id, name, description, group_name, environment, criticality, owner, tags_json,
               slo_target_pct, ssl_warn_days, ssl_critical_days, last_tls_json,
               url, method, enabled, is_public, is_demo,
               current_status, last_checked_at, last_status_code,
               last_response_time_ms, last_error, interval_seconds
        FROM apis
        WHERE archived_at IS NULL
        ORDER BY group_name ASC, name ASC
      `
      : `
        SELECT id, name, description, group_name, environment, criticality, owner, tags_json,
               slo_target_pct, ssl_warn_days, ssl_critical_days, last_tls_json,
               url, method, enabled, is_public, is_demo,
               current_status, last_checked_at, last_status_code,
               last_response_time_ms, last_error, interval_seconds
        FROM apis
        WHERE archived_at IS NULL AND is_public = 1
        ORDER BY group_name ASC, name ASC
      `;

    const rawApis = db.prepare(rawApisSql).all().map(toPlain);

    const recentChecksStmt = db.prepare(`
      SELECT status, status_code, response_time_ms, error_message, error_category, checked_at
      FROM checks
      WHERE api_id = ?
      ORDER BY checked_at DESC
      LIMIT 30
    `);

    const stats24hStmt = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('up', 'degraded') THEN 1 ELSE 0 END) AS healthy,
        AVG(response_time_ms) AS avg_latency
      FROM checks
      WHERE api_id = ? AND checked_at >= ?
    `);

    let upCount = 0;
    let degradedCount = 0;
    let downCount = 0;
    let pausedCount = 0;
    let pendingCount = 0;
    let staleApisCount = 0;
    let total24h = 0;
    let healthy24h = 0;
    const latencyList = [];
    const groupStatsMap = new Map();

    const apis = rawApis.map((api) => {
      const s = stats24hStmt.get(api.id, cutoff24h);
      const total = Number(s?.total || 0);
      const healthy = Number(s?.healthy || 0);
      const avgLatency = s?.avg_latency != null ? Math.round(Number(s.avg_latency)) : null;

      total24h += total;
      healthy24h += healthy;
      if (avgLatency != null && api.enabled) latencyList.push(avgLatency);

      const intervalMs = Math.max(10, Number(api.interval_seconds) || 60) * 1000;
      const staleThresholdMs = Math.max(intervalMs * staleMultiplier, 120_000);
      const lastMs = api.last_checked_at ? new Date(api.last_checked_at).getTime() : 0;
      const isStaleData = Boolean(api.enabled && lastMs > 0 && nowMs - lastMs > staleThresholdMs);

      if (isStaleData) staleApisCount += 1;

      if (!api.enabled || api.current_status === 'paused') {
        pausedCount++;
      } else if (api.current_status === 'up') {
        upCount++;
      } else if (api.current_status === 'degraded') {
        degradedCount++;
      } else if (api.current_status === 'down') {
        downCount++;
      } else {
        pendingCount++;
      }

      const grp = api.group_name || 'General';
      if (!groupStatsMap.has(grp)) {
        groupStatsMap.set(grp, { group: grp, total: 0, healthy: 0, activeApis: 0, downApis: 0 });
      }
      const gEntry = groupStatsMap.get(grp);
      gEntry.total += total;
      gEntry.healthy += healthy;
      if (api.enabled) {
        gEntry.activeApis += 1;
        if (api.current_status === 'down') gEntry.downApis += 1;
      }

      const recentChecks = recentChecksStmt
        .all(api.id)
        .map((row) => {
          const c = toPlain(row);
          return {
            status: c.status,
            status_code: c.status_code,
            response_time_ms: c.response_time_ms,
            error_message: c.error_message ? redactSecretsInText(c.error_message) : '',
            error_category: c.error_category || 'none',
            checked_at: c.checked_at,
          };
        })
        .reverse();

      const lastTls = summarizeTls(
        api.last_tls_json,
        Number(api.ssl_warn_days ?? 30),
        Number(api.ssl_critical_days ?? 7)
      );

      return {
        id: api.id,
        name: api.name,
        description: api.description,
        group_name: grp,
        environment: api.environment || (api.is_demo ? 'Demo' : 'Producción'),
        criticality: api.criticality || 'medium',
        owner: isAuthenticated ? api.owner || '' : '',
        tags: parseTags(api.tags_json),
        slo_target_pct: Number(api.slo_target_pct ?? 99),
        url: sanitizePublicUrl(api.url, hidePrivateUrls),
        method: api.method,
        enabled: Boolean(api.enabled),
        is_public: Boolean(api.is_public),
        is_demo: Boolean(api.is_demo),
        current_status: api.current_status,
        isStaleData,
        last_checked_at: api.last_checked_at,
        last_status_code: api.last_status_code,
        last_response_time_ms: api.last_response_time_ms,
        last_error: api.last_error ? redactSecretsInText(api.last_error) : '',
        interval_seconds: api.interval_seconds,
        uptime24h: total > 0 ? Math.round((healthy / total) * 10000) / 100 : null,
        avgLatency24h: avgLatency,
        last_tls: lastTls,
        recentChecks,
      };
    });

    const visibleIds = apis.map((a) => a.id);
    let openIncidentsCount = 0;
    let recentIncidents = [];
    let openAnomalies = [];

    if (visibleIds.length > 0) {
      const ph = visibleIds.map(() => '?').join(',');
      openIncidentsCount = Number(
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM incidents WHERE status = 'open' AND api_id IN (${ph})`)
          .get(...visibleIds).cnt
      );
      recentIncidents = db
        .prepare(`
          SELECT i.id, i.api_id, a.name AS api_name, a.group_name, i.status, i.incident_type,
                 i.started_at, i.first_failure_at, i.confirmed_at, i.resolved_at,
                 i.duration_seconds, i.failure_reason, i.last_status_code, i.resolution_type
          FROM incidents i
          JOIN apis a ON a.id = i.api_id
          WHERE i.api_id IN (${ph})
          ORDER BY i.started_at DESC
          LIMIT 15
        `)
        .all(...visibleIds)
        .map((row) => {
          const inc = toPlain(row);
          inc.failure_reason = inc.failure_reason ? redactSecretsInText(inc.failure_reason) : '';
          return inc;
        });

      openAnomalies = db
        .prepare(`
          SELECT ae.id, ae.api_id, a.name AS api_name, ae.severity,
                 ae.baseline_median_ms, ae.observed_ms, ae.deviation_score,
                 ae.sample_count, ae.rule_explanation, ae.started_at
          FROM anomaly_events ae
          JOIN apis a ON a.id = ae.api_id
          WHERE ae.status = 'open' AND ae.api_id IN (${ph})
          ORDER BY ae.started_at DESC
          LIMIT 20
        `)
        .all(...visibleIds)
        .map(toPlain);
    }

    const groups = Array.from(new Set(apis.map((a) => a.group_name).filter(Boolean))).sort();
    const availabilityByGroup = Array.from(groupStatsMap.values())
      .map((g) => ({
        group: g.group,
        activeApis: g.activeApis,
        downApis: g.downApis,
        uptime24h: g.total > 0 ? Math.round((g.healthy / g.total) * 10000) / 100 : null,
      }))
      .sort((a, b) => a.group.localeCompare(b.group));

    const health = getMonitorHealth();
    const activeApisCount = apis.length - pausedCount;

    let globalStatus = 'operational';
    if (apis.length === 0) globalStatus = 'empty';
    else if (downCount > 0) globalStatus = 'outage';
    else if (degradedCount > 0) globalStatus = 'degraded';
    else if (health.stale || (activeApisCount > 0 && staleApisCount >= activeApisCount)) globalStatus = 'stale';
    else if (activeApisCount > 0 && upCount === 0 && pendingCount > 0) globalStatus = 'pending';

    const avgLatencyGlobal = latencyList.length
      ? Math.round(latencyList.reduce((acc, v) => acc + v, 0) / latencyList.length)
      : null;

    res.json({
      portalTitle,
      smtpMode: isAuthenticated ? smtpMode : undefined,
      timezone: timeZone,
      generatedAt: new Date().toISOString(),
      schedulerStale: Boolean(health.stale),
      globalStatus,
      kpis: {
        totalApis: apis.length,
        activeApis: activeApisCount,
        upCount,
        degradedCount,
        downCount,
        pausedCount,
        pendingCount,
        staleApisCount,
        activeAnomalyCount: openAnomalies.length,
        uptime24h: total24h > 0 ? Math.round((healthy24h / total24h) * 10000) / 100 : null,
        avgLatency24h: avgLatencyGlobal,
        openIncidents: openIncidentsCount,
      },
      groups,
      availabilityByGroup,
      apis,
      recentIncidents,
      openAnomalies,
    });
  });

  return router;
}

export function createStatsRouter() {
  const router = express.Router();
  router.use(attachOptionalUser);

  router.get('/', (req, res) => {
    try {
      const { range, from, to, apiId, group } = req.query;
      const stats = computeStats({
        range,
        from,
        to,
        apiId,
        group,
        isAuthenticated: Boolean(req.user),
      });
      res.json(stats);
    } catch (err) {
      if (err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      console.error('[Stats Error]', err.message);
      return res.status(500).json({ error: 'Error al calcular estadísticas.' });
    }
  });

  router.get('/export.csv', (req, res) => {
    try {
      const { range, from, to, apiId, group } = req.query;
      const stats = computeStats({
        range,
        from,
        to,
        apiId,
        group,
        isAuthenticated: Boolean(req.user),
      });
      const csv = generateStatsCsv(stats);
      const dateStr = new Date().toISOString().slice(0, 10);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="reporte-apis-${dateStr}.csv"`);
      res.send(csv);
    } catch (err) {
      if (err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      console.error('[Stats CSV Error]', err.message);
      return res.status(500).json({ error: 'Error al exportar reporte CSV.' });
    }
  });

  return router;
}
