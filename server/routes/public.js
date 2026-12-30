import express from 'express';
import { getDb, getSetting, toPlain } from '../db.js';
import { computeStats, generateStatsCsv } from '../stats.js';

export function createPublicRouter() {
  const router = express.Router();

  router.get('/overview', (req, res) => {
    const db = getDb();
    const portalTitle = getSetting('portal_title', 'API Pulse');
    const smtpMode = getSetting('smtp_mode', 'test');
    const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    // Solo campos públicos (sin auth_config_json, headers_json, alert_emails, ni body)
    const rawApis = db
      .prepare(`
        SELECT id, name, description, group_name, url, method, enabled,
               current_status, last_checked_at, last_status_code,
               last_response_time_ms, last_error, interval_seconds
        FROM apis
        ORDER BY group_name ASC, name ASC
      `)
      .all()
      .map(toPlain);

    const recentChecksStmt = db.prepare(`
      SELECT status, status_code, response_time_ms, error_message, checked_at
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
        .map(toPlain)
        .reverse();

      return {
        ...api,
        enabled: Boolean(api.enabled),
        uptime24h: total > 0 ? Math.round((healthy / total) * 10000) / 100 : null,
        avgLatency24h: avgLatency,
        recentChecks,
      };
    });

    const openIncidentsCount = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM incidents WHERE status = 'open'").get().cnt
    );

    const recentIncidents = db
      .prepare(`
        SELECT i.id, i.api_id, a.name AS api_name, a.group_name, i.status,
               i.started_at, i.resolved_at, i.duration_seconds, i.failure_reason, i.last_status_code
        FROM incidents i
        JOIN apis a ON a.id = i.api_id
        ORDER BY i.started_at DESC
        LIMIT 15
      `)
      .all()
      .map(toPlain);

    const groups = Array.from(new Set(apis.map((a) => a.group_name).filter(Boolean))).sort();

    let globalStatus = 'operational';
    if (downCount > 0) globalStatus = 'outage';
    else if (degradedCount > 0) globalStatus = 'degraded';
    else if (apis.length === 0) globalStatus = 'empty';

    const avgLatencyGlobal = latencyList.length
      ? Math.round(latencyList.reduce((acc, v) => acc + v, 0) / latencyList.length)
      : 0;

    res.json({
      portalTitle,
      smtpMode,
      generatedAt: new Date().toISOString(),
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

  router.get('/', (req, res) => {
    try {
      const { range, from, to, apiId, group } = req.query;
      const stats = computeStats({ range, from, to, apiId, group });
      res.json(stats);
    } catch (err) {
      res.status(500).json({ error: 'Error al calcular estadísticas: ' + err.message });
    }
  });

  router.get('/export.csv', (req, res) => {
    try {
      const { range, from, to, apiId, group } = req.query;
      const stats = computeStats({ range, from, to, apiId, group });
      const csv = generateStatsCsv(stats);
      const dateStr = new Date().toISOString().slice(0, 10);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="reporte-apis-${dateStr}.csv"`);
      res.send(csv);
    } catch (err) {
      res.status(500).json({ error: 'Error al exportar reporte CSV: ' + err.message });
    }
  });

  return router;
}