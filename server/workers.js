import crypto from 'node:crypto';
import { getDb, getSetting, toPlain } from './db.js';
import { redactSecretsInText } from './crypto.js';
import { publishEvent } from './events.js';
import { recordAudit } from './audit.js';

export function generateWorkerToken() {
  return `apw_${crypto.randomBytes(24).toString('hex')}`;
}

export function hashWorkerToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function authenticateWorker(req, _res, next) {
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return _res.status(401).json({ error: 'Token de worker requerido (Authorization: Bearer).' });
  }
  const token = authHeader.slice(7).trim();
  if (!token || token.length < 16) {
    return _res.status(401).json({ error: 'Token de worker inválido.' });
  }
  const incomingHash = hashWorkerToken(token);
  const rows = getDb()
    .prepare('SELECT * FROM monitor_workers WHERE enabled = 1')
    .all()
    .map(toPlain);

  const matched = rows.find((w) => safeEqualHex(w.token_hash, incomingHash));
  if (!matched) {
    return _res.status(401).json({ error: 'Credenciales de worker no autorizadas.' });
  }

  req.worker = matched;
  return next();
}

export function parseAssignedApiIds(rawJson) {
  try {
    const arr = JSON.parse(rawJson || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

export function formatWorkerForAdmin(row) {
  const w = toPlain(row);
  let lastMetadata = {};
  try {
    lastMetadata = JSON.parse(w.last_metadata_json || '{}');
  } catch {
    lastMetadata = {};
  }
  return {
    id: Number(w.id),
    name: w.name,
    location: w.location,
    region: w.region || '',
    assigned_api_ids: parseAssignedApiIds(w.assigned_api_ids_json),
    status: w.status || 'offline',
    enabled: Boolean(w.enabled),
    heartbeat_interval_seconds: Number(w.heartbeat_interval_seconds || 30),
    last_heartbeat_at: w.last_heartbeat_at || null,
    last_metadata: lastMetadata,
    alerted_offline: Boolean(w.alerted_offline),
    created_at: w.created_at,
    updated_at: w.updated_at,
  };
}

/**
 * Evalúa la salud de todos los workers según heartbeat.
 * Si un worker deja de reportar, su estado pasa a 'stale' (dato ausente = desconocido, NO caída de API).
 */
export function evaluateWorkersHealth(db = getDb(), nowMs = Date.now()) {
  const staleSetting = Math.max(15, Number(getSetting('worker_stale_seconds', '90')) || 90);
  const rows = db.prepare('SELECT * FROM monitor_workers ORDER BY name ASC').all().map(toPlain);
  const healthAlerts = [];
  const formattedWorkers = [];

  for (const w of rows) {
    let nextStatus = w.status || 'offline';
    let nextAlerted = Number(w.alerted_offline || 0);

    if (!w.enabled) {
      nextStatus = 'disabled';
    } else if (!w.last_heartbeat_at) {
      nextStatus = 'offline';
    } else {
      const hbMs = new Date(w.last_heartbeat_at).getTime();
      const maxSilenceMs = Math.max(staleSetting, Number(w.heartbeat_interval_seconds || 30) * 3) * 1000;
      if (Number.isNaN(hbMs) || nowMs - hbMs > maxSilenceMs) {
        nextStatus = 'stale';
        const message = `Worker "${w.name}" (${w.location}) sin heartbeat — sus mediciones se marcan como estado desconocido.`;
        healthAlerts.push({
          workerId: Number(w.id),
          workerName: w.name,
          location: w.location,
          severity: 'warning',
          status: 'stale',
          lastHeartbeatAt: w.last_heartbeat_at,
          message,
        });

        if (nextAlerted === 0) {
          nextAlerted = 1;
          publishEvent('worker.health', {
            workerId: Number(w.id),
            workerName: w.name,
            location: w.location,
            status: 'stale',
            severity: 'warning',
            message,
          });
          recordAudit({
            action: 'worker.disconnected',
            entityType: 'worker',
            entityId: w.id,
            after: { name: w.name, location: w.location, lastHeartbeatAt: w.last_heartbeat_at },
          });
        }
      } else {
        nextStatus = 'online';
        nextAlerted = 0;
      }
    }

    if (nextStatus !== w.status || nextAlerted !== Number(w.alerted_offline || 0)) {
      db.prepare('UPDATE monitor_workers SET status = ?, alerted_offline = ?, updated_at = ? WHERE id = ?').run(
        nextStatus,
        nextAlerted,
        new Date(nowMs).toISOString(),
        w.id
      );
      w.status = nextStatus;
      w.alerted_offline = nextAlerted;
    }

    formattedWorkers.push(formatWorkerForAdmin(w));
  }

  return { workers: formattedWorkers, healthAlerts };
}

/**
 * Ingesta idempotente de resultados de checks desde un worker autenticado.
 */
export function ingestWorkerResults(db, worker, resultsArray) {
  const list = Array.isArray(resultsArray) ? resultsArray.slice(0, 100) : [];
  const assignedIds = new Set(parseAssignedApiIds(worker.assigned_api_ids_json));
  const nowIso = new Date().toISOString();

  let accepted = 0;
  let duplicates = 0;
  let rejected = 0;
  const affectedApiIds = new Set();

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO worker_check_results (
      worker_id, api_id, submission_id, location, status, status_code,
      response_time_ms, error_category, error_message, checked_at, received_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const item of list) {
    const apiId = Number(item?.api_id ?? item?.apiId);
    const submissionId = String(item?.submission_id ?? item?.submissionId ?? '').trim().slice(0, 128);
    const status = String(item?.status || '').toLowerCase();

    if (!Number.isInteger(apiId) || apiId <= 0 || !submissionId || !['up', 'degraded', 'down'].includes(status)) {
      rejected += 1;
      continue;
    }

    // Si el worker tiene asignación explícita, verificar que esta API le corresponde
    if (assignedIds.size > 0 && !assignedIds.has(apiId)) {
      rejected += 1;
      continue;
    }

    const apiExists = db.prepare('SELECT id FROM apis WHERE id = ? AND archived_at IS NULL').get(apiId);
    if (!apiExists) {
      rejected += 1;
      continue;
    }

    const checkedDate = item?.checked_at ? new Date(item.checked_at) : new Date(nowIso);
    const checkedIso = Number.isNaN(checkedDate.getTime()) ? nowIso : checkedDate.toISOString();
    const statusCode =
      item?.status_code !== undefined && item?.status_code !== null && Number.isFinite(Number(item.status_code))
        ? Math.round(Number(item.status_code))
        : null;
    const responseTimeMs =
      item?.response_time_ms !== undefined &&
      item?.response_time_ms !== null &&
      Number.isFinite(Number(item.response_time_ms))
        ? Math.max(0, Math.round(Number(item.response_time_ms)))
        : null;
    const errorCategory = String(item?.error_category || 'none').slice(0, 40);
    const errorMessage = redactSecretsInText(String(item?.error_message || '').slice(0, 500));
    const location = String(item?.location || worker.location || 'remote').slice(0, 80);
    let metadataJson = '{}';
    if (item?.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)) {
      metadataJson = redactSecretsInText(JSON.stringify(item.metadata)).slice(0, 1000);
    }

    const res = insertStmt.run(
      Number(worker.id),
      apiId,
      submissionId,
      location,
      status,
      statusCode,
      responseTimeMs,
      errorCategory,
      errorMessage,
      checkedIso,
      nowIso,
      metadataJson
    );

    if (Number(res.changes || 0) > 0) {
      accepted += 1;
      affectedApiIds.add(apiId);
    } else {
      duplicates += 1;
    }
  }

  // Actualizar heartbeat implícito del worker
  db.prepare(`
    UPDATE monitor_workers
    SET status = 'online', last_heartbeat_at = ?, alerted_offline = 0, updated_at = ?
    WHERE id = ?
  `).run(nowIso, nowIso, Number(worker.id));

  // Recalcular resumen quorum para las APIs afectadas
  for (const apiId of affectedApiIds) {
    const summary = computeMultiPointSummary(db, apiId);
    const apiEntry = summary.apis[0];
    if (apiEntry) {
      db.prepare('UPDATE apis SET multi_point_status = ? WHERE id = ?').run(apiEntry.scope, apiId);
    }
  }

  return { accepted, duplicates, rejected, affectedApiIds: [...affectedApiIds] };
}

/**
 * Evalúa el quorum multipunto por API.
 * Workers desconectados/stale se reportan explícitamente como 'unknown', jamás como 'down'.
 */
export function computeMultiPointSummary(db = getDb(), targetApiId = null) {
  const { workers, healthAlerts } = evaluateWorkersHealth(db);
  const enabledWorkers = workers.filter((w) => w.enabled);

  const apiRows = targetApiId
    ? db.prepare('SELECT id, name, group_name, interval_seconds, quorum_required, current_status FROM apis WHERE id = ?').all(Number(targetApiId))
    : db.prepare('SELECT id, name, group_name, interval_seconds, quorum_required, current_status FROM apis WHERE archived_at IS NULL ORDER BY name ASC').all();

  const nowMs = Date.now();
  const apis = apiRows.map((row) => {
    const api = toPlain(row);
    const apiId = Number(api.id);
    const quorum = Math.max(1, Number(api.quorum_required || 1));
    const maxAgeMs = Math.max(Number(api.interval_seconds || 60) * 4, 300) * 1000;
    const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();

    const byWorker = [];
    let onlineReporting = 0;
    let downCount = 0;
    let degradedCount = 0;
    let unknownWorkers = 0;

    for (const w of enabledWorkers) {
      // Si el worker tiene lista explícita de APIs y no incluye esta, omitir
      if (w.assigned_api_ids.length > 0 && !w.assigned_api_ids.includes(apiId)) continue;

      if (w.status !== 'online') {
        unknownWorkers += 1;
        byWorker.push({
          workerId: w.id,
          workerName: w.name,
          location: w.location,
          workerStatus: w.status,
          state: 'unknown',
          note: 'Worker desconectado/sin heartbeat — no se cuenta como caída',
          checkedAt: null,
          responseTimeMs: null,
        });
        continue;
      }

      const latestRow = db
        .prepare(`
          SELECT * FROM worker_check_results
          WHERE worker_id = ? AND api_id = ? AND checked_at >= ?
          ORDER BY checked_at DESC, id DESC
          LIMIT 1
        `)
        .get(w.id, apiId, cutoffIso);

      if (!latestRow) {
        unknownWorkers += 1;
        byWorker.push({
          workerId: w.id,
          workerName: w.name,
          location: w.location,
          workerStatus: w.status,
          state: 'unknown',
          note: 'Sin mediciones recientes',
          checkedAt: null,
          responseTimeMs: null,
        });
        continue;
      }

      const latest = toPlain(latestRow);
      onlineReporting += 1;
      if (latest.status === 'down') downCount += 1;
      else if (latest.status === 'degraded') degradedCount += 1;

      byWorker.push({
        workerId: w.id,
        workerName: w.name,
        location: w.location,
        workerStatus: w.status,
        state: latest.status,
        statusCode: latest.status_code,
        responseTimeMs: latest.response_time_ms,
        errorMessage: latest.error_message ? redactSecretsInText(latest.error_message) : '',
        checkedAt: latest.checked_at,
      });
    }

    let scope = 'unknown';
    let label = 'Sin datos de workers activos';
    if (onlineReporting === 0) {
      scope = 'unknown';
      label = 'Sin datos de workers activos';
    } else if (downCount >= quorum) {
      scope = 'global_outage';
      label = 'Falla global confirmada por quorum';
    } else if (downCount > 0 && downCount < quorum) {
      scope = 'regional_issue';
      label = 'Falla regional/parcial (sin quorum global)';
    } else if (degradedCount > 0) {
      scope = 'degraded';
      label = 'Degradación detectada en una o más ubicaciones';
    } else {
      scope = 'operational';
      label = 'Operativo multipunto';
    }

    return {
      apiId,
      apiName: api.name,
      groupName: api.group_name,
      quorumRequired: quorum,
      onlineReporting,
      downCount,
      degradedCount,
      unknownWorkers,
      scope,
      label,
      workers: byWorker,
    };
  });

  return {
    workersSummary: {
      total: workers.length,
      online: workers.filter((w) => w.status === 'online').length,
      stale: workers.filter((w) => w.status === 'stale').length,
      offline: workers.filter((w) => w.status === 'offline').length,
    },
    healthAlerts,
    apis,
  };
}
