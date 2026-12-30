import express from 'express';
import { attachOptionalUser } from '../auth.js';
import { redactSecretsInText } from '../crypto.js';
import { getDb, getSetting, toPlain } from '../db.js';
import { getMonitorHealth } from '../monitor.js';
import { sanitizePublicUrl } from '../ssrf.js';
import { computeStats, generateStatsCsv } from '../stats.js';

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
    const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    // Solo campos públicos (nunca headers_json, auth_config_json, alert_emails ni body)
    const rawApisSql = isAuthenticated
      ? `
        SELECT id, name, description, group_name, url, method, enabled, is_public, is_demo,
               current_status, last_checked_at, last_status_code,
               last_response_time_ms, last_error, interval_seconds
        FROM apis
        WHERE archived_at IS NULL
        ORDER BY group_name ASC, name ASC
      `
      : `
        SELECT id, name, description, group_name, url, method, enabled, is_public, is_demo,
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
    let total24h = 0;
    let healthy24h = 0;
    const latencyList = [];

    const apis = rawApis.map((api) => {
      const s = stats24hStmt.get(api.id, cutoff24h);
      const total = Number(s?.total || 0);
      const healthy = Number(s?.healthy || 0);
      const avgLatency = s?.avg_latency != null ? Math.round(Number(s.avg_latency)) : null;

      total24h += total;
      healthy24h += healthy;
      if (avgLatency != null && api.enabled) latencyList.push(avgLatency);

      if (!api.enabled || api.current_status === 'paused') {
        pausedCount++;
      } else if (api.current_status === 'up') {
        upCount++;
      } else if (api.current_status === 'degraded') {
        degradedCount++;
      } else if (api.current_status === 'down') {
        downCount++;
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

      return {
        id: api.id,
        name: api.name,
        description: api.description,
        group_name: api.group_name,
        url: sanitizePublicUrl(api.url, hidePrivateUrls),
        method: api.method,
        enabled: Boolean(api.enabled),
        is_public: Boolean(api.is_public),
        is_demo: Boolean(api.is_demo),
        current_status: api.current_status,
        last_checked_at: api.last_checked_at,
        last_status_code: api.last_status_code,
        last_response_time_ms: api.last_response_time_ms,
        last_error: api.last_error ? redactSecretsInText(api.last_error) : '',
        interval_seconds: api.interval_seconds,
        uptime24h: total > 0 ? Math.round((healthy / total) * 10000) / 100 : null,
        avgLatency24h: avgLatency,
        recentChecks,
      };
    });

    const visibleIds = apis.map((a) => a.id);
    let openIncidentsCount = 0;
    let recentIncidents = [];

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
    }

    const groups = Array.from(new Set(apis.map((a) => a.group_name).filter(Boolean))).sort();

    let globalStatus = 'operational';
    if (downCount > 0) globalStatus = 'outage';
    else if (degradedCount > 0) globalStatus = 'degraded';
    else if (apis.length === 0) globalStatus = 'empty';

    const avgLatencyGlobal = latencyList.length
      ? Math.round(latencyList.reduce((acc, v) => acc + v, 0) / latencyList.length)
      : 0;

    const health = getMonitorHealth();

    res.json({
      portalTitle,
      smtpMode: isAuthenticated ? smtpMode : undefined,
      timezone: timeZone,
      generatedAt: new Date().toISOString(),
      schedulerStale: Boolean(health.stale),
      globalStatus,
      kpis: {
        totalApis: apis.length,
        activeApis: apis.length - pausedCount,
        upCount,
        degradedCount,
        downCount,
        pausedCount,
        uptime24h: total24h > 0 ? Math.round((healthy24h / total24h) * 10000) / 100 : 100,
        avgLatency24h: avgLatencyGlobal,
        openIncidents: openIncidentsCount,
      },
      groups,
      apis,
      recentIncidents,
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
