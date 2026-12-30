import { toPlain } from './db.js';

export function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeMad(values, medianValue = null) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const med = medianValue !== null ? medianValue : computeMedian(values);
  const deviations = values.map((v) => Math.abs(v - med));
  return computeMedian(deviations);
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function readNum(settings, key, fallback, min, max) {
  const raw = settings && settings[key] !== undefined ? Number(settings[key]) : fallback;
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

export function getAnomalyConfig(settings = {}) {
  return {
    enabled: String(settings.anomaly_enabled ?? 'true') !== 'false',
    windowHours: Math.round(readNum(settings, 'anomaly_window_hours', 24, 1, 168)),
    minSamples: Math.round(readNum(settings, 'anomaly_min_samples', 15, 5, 500)),
    zThreshold: readNum(settings, 'anomaly_z_threshold', 3.5, 1.5, 10),
    minDeltaMs: Math.round(readNum(settings, 'anomaly_min_delta_ms', 150, 10, 10000)),
    consecutiveRequired: Math.round(readNum(settings, 'anomaly_consecutive_required', 3, 1, 10)),
    cooldownMinutes: Math.round(readNum(settings, 'anomaly_cooldown_minutes', 30, 0, 1440)),
  };
}

/**
 * Evalúa si la latencia del check actual representa una anomalía sostenida
 * respecto al comportamiento habitual (mediana + MAD) sin proveedor externo.
 */
export function evaluateLatencyAnomaly({ db, api, check, settings = {}, includeDemo = false }) {
  const cfg = getAnomalyConfig(settings);
  if (!cfg.enabled) {
    return { eligible: false, reason: 'disabled', event: null, anomaly: null };
  }
  if (!check || !['up', 'degraded'].includes(check.status)) {
    return { eligible: false, reason: 'non_healthy_check', event: null, anomaly: null };
  }
  const observedMs = Number(check.response_time_ms);
  if (!Number.isFinite(observedMs) || observedMs < 0) {
    return { eligible: false, reason: 'missing_latency', event: null, anomaly: null };
  }
  if (!includeDemo && api.is_demo) {
    return { eligible: false, reason: 'demo_excluded', event: null, anomaly: null };
  }

  const checkTimeMs = new Date(check.checked_at || Date.now()).getTime();
  const windowStartIso = new Date(checkTimeMs - cfg.windowHours * 60 * 60 * 1000).toISOString();

  // Muestras históricas válidas excluyendo el check actual, caídas y (salvo includeDemo) datos demo
  const baseParams = [api.id, windowStartIso, check.checked_at || new Date().toISOString()];
  let sql = `
    SELECT id, response_time_ms, checked_at
    FROM checks
    WHERE api_id = ?
      AND checked_at >= ?
      AND checked_at <= ?
      AND status IN ('up', 'degraded')
      AND response_time_ms IS NOT NULL
  `;
  if (check.id) {
    sql += ' AND id != ?';
    baseParams.push(Number(check.id));
  }
  if (!includeDemo) {
    sql += ' AND is_demo = 0';
  }
  sql += ' ORDER BY checked_at DESC LIMIT 500';

  const historyRows = db.prepare(sql).all(...baseParams).map(toPlain);

  // Separar racha reciente para no contaminar excesivamente el baseline con los últimos hits anómalos
  const recentForStreak = historyRows.slice(0, Math.max(0, cfg.consecutiveRequired - 1));
  const baselineRows = historyRows.slice(Math.max(0, cfg.consecutiveRequired - 1));
  const effectiveBaseline = baselineRows.length >= cfg.minSamples ? baselineRows : historyRows;

  if (effectiveBaseline.length < cfg.minSamples) {
    return {
      eligible: false,
      reason: 'insufficient_samples',
      sampleCount: effectiveBaseline.length,
      minSamples: cfg.minSamples,
      event: null,
      anomaly: null,
    };
  }

  const latencies = effectiveBaseline
    .map((r) => Number(r.response_time_ms))
    .filter((v) => Number.isFinite(v) && v >= 0);

  if (latencies.length < cfg.minSamples) {
    return {
      eligible: false,
      reason: 'insufficient_samples',
      sampleCount: latencies.length,
      minSamples: cfg.minSamples,
      event: null,
      anomaly: null,
    };
  }

  const median = computeMedian(latencies);
  const mad = computeMad(latencies, median);
  const sigma = Math.max(mad * 1.4826, median * 0.1, 10);

  const scoreFor = (val) => (val - median) / sigma;
  const isAnomalousValue = (val) => scoreFor(val) >= cfg.zThreshold && (val - median) >= cfg.minDeltaMs;

  const deviationScore = round1(scoreFor(observedMs));
  const deltaMs = round1(observedMs - median);
  const currentIsAnomalous = isAnomalousValue(observedMs);

  const openRow = db
    .prepare("SELECT * FROM anomaly_events WHERE api_id = ? AND metric = 'latency_ms' AND status = 'open' LIMIT 1")
    .get(api.id);
  const openAnomaly = openRow ? toPlain(openRow) : null;

  const stats = {
    medianMs: round1(median),
    madMs: round1(mad),
    sigmaMs: round1(sigma),
    observedMs: round1(observedMs),
    deltaMs,
    deviationScore,
    sampleCount: latencies.length,
    windowHours: cfg.windowHours,
    zThreshold: cfg.zThreshold,
    minDeltaMs: cfg.minDeltaMs,
  };

  if (currentIsAnomalous) {
    // Contar racha consecutiva de valores anómalos (incluyendo actual)
    let streak = 1;
    for (const r of recentForStreak) {
      if (isAnomalousValue(Number(r.response_time_ms))) {
        streak += 1;
      } else {
        break;
      }
    }

    const severity = deviationScore >= cfg.zThreshold * 1.6 ? 'critical' : 'warning';
    const explanation =
      `Latencia observada (${stats.observedMs} ms) supera la línea base habitual ` +
      `(mediana ${stats.medianMs} ms, MAD ${stats.madMs} ms) en +${stats.deltaMs} ms ` +
      `(desviación ${stats.deviationScore}σ ≥ ${cfg.zThreshold}σ, mínimo +${cfg.minDeltaMs} ms; ` +
      `${stats.sampleCount} muestras válidas en ${cfg.windowHours} h, racha ${streak}/${cfg.consecutiveRequired}).`;

    if (openAnomaly) {
      const nextHits = Number(openAnomaly.consecutive_hits || 1) + 1;
      db.prepare(`
        UPDATE anomaly_events
        SET severity = ?,
            baseline_median_ms = ?,
            baseline_mad_ms = ?,
            observed_ms = ?,
            deviation_score = ?,
            sample_count = ?,
            rule_explanation = ?,
            consecutive_hits = ?,
            last_observed_at = ?
        WHERE id = ?
      `).run(
        severity,
        stats.medianMs,
        stats.madMs,
        stats.observedMs,
        stats.deviationScore,
        stats.sampleCount,
        explanation,
        nextHits,
        check.checked_at,
        openAnomaly.id
      );
      const updated = toPlain(db.prepare('SELECT * FROM anomaly_events WHERE id = ?').get(openAnomaly.id));
      return { eligible: true, event: 'updated', anomaly: updated, stats };
    }

    if (streak < cfg.consecutiveRequired) {
      return {
        eligible: true,
        event: null,
        reason: 'below_streak',
        streak,
        consecutiveRequired: cfg.consecutiveRequired,
        anomaly: null,
        stats,
      };
    }

    // Cooldown opcional desde la última anomalía resuelta de esta API
    if (cfg.cooldownMinutes > 0) {
      const lastResolved = db
        .prepare("SELECT resolved_at FROM anomaly_events WHERE api_id = ? AND metric = 'latency_ms' AND status = 'resolved' ORDER BY resolved_at DESC LIMIT 1")
        .get(api.id);
      if (lastResolved?.resolved_at) {
        const elapsedMs = checkTimeMs - new Date(lastResolved.resolved_at).getTime();
        if (elapsedMs < cfg.cooldownMinutes * 60_000) {
          return {
            eligible: true,
            event: null,
            reason: 'cooldown',
            anomaly: null,
            stats,
          };
        }
      }
    }

    const ins = db
      .prepare(`
        INSERT OR IGNORE INTO anomaly_events (
          api_id, metric, status, severity, baseline_median_ms, baseline_mad_ms,
          observed_ms, deviation_score, sample_count, window_hours, rule_explanation,
          consecutive_hits, started_at, last_observed_at
        ) VALUES (?, 'latency_ms', 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        api.id,
        severity,
        stats.medianMs,
        stats.madMs,
        stats.observedMs,
        stats.deviationScore,
        stats.sampleCount,
        cfg.windowHours,
        explanation,
        streak,
        check.checked_at,
        check.checked_at
      );

    if (Number(ins.changes || 0) === 0) {
      return { eligible: true, event: null, reason: 'deduplicated', anomaly: null, stats };
    }

    const created = toPlain(db.prepare('SELECT * FROM anomaly_events WHERE id = ?').get(Number(ins.lastInsertRowid)));
    return { eligible: true, event: 'detected', anomaly: created, stats };
  }

  // Resolver si volvió a rango normal (histéresis 0.8x)
  if (openAnomaly) {
    const backToNormal = deviationScore < cfg.zThreshold * 0.8 || (observedMs - median) < cfg.minDeltaMs;
    if (backToNormal) {
      db.prepare(`
        UPDATE anomaly_events
        SET status = 'resolved',
            resolved_at = ?,
            last_observed_at = ?
        WHERE id = ?
      `).run(check.checked_at, check.checked_at, openAnomaly.id);
      const resolved = toPlain(db.prepare('SELECT * FROM anomaly_events WHERE id = ?').get(openAnomaly.id));
      return { eligible: true, event: 'resolved', anomaly: resolved, stats };
    }
  }

  return { eligible: true, event: null, anomaly: null, stats };
}
