import express from 'express';
import { getDb, getServerPort, getSetting, toPlain, withTransaction } from '../db.js';
import { requireAdmin, requireOperator, requireViewer } from '../auth.js';
import { recordAudit } from '../audit.js';
import { buildTopologyGraph, wouldCreateCycle } from '../topology.js';
import { executeJourney, sanitizeJourneyStepForClient, saveJourneySteps } from '../journeys.js';
import {
  authenticateWorker,
  computeMultiPointSummary,
  evaluateWorkersHealth,
  formatWorkerForAdmin,
  generateWorkerToken,
  hashWorkerToken,
  ingestWorkerResults,
  parseAssignedApiIds,
} from '../workers.js';
import { commitImportedEndpoints, parseSpecPreview } from '../importer.js';
import { buildEventCorrelations, getTelemetryConfig } from '../correlation.js';
import { validateTargetUrl } from '../ssrf.js';

function parseId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const ALLOWED_RELATIONS = new Set(['hard', 'soft', 'async']);
const ALLOWED_SOURCES = new Set(['declared', 'observed']);
const ALLOWED_CRITICALITY = new Set(['critical', 'high', 'medium', 'low']);
const ALLOWED_STEP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

/**
 * Router autenticado de administración/operación para funcionalidades Fase 4 (Enterprise).
 * Se monta dentro de `/api/admin`.
 */
export function createEnterpriseAdminRouter() {
  const router = express.Router();

  // =========================================================================
  // P2-01 — Mapa de dependencias / Service Topology
  // =========================================================================
  router.get('/topology', requireViewer, (_req, res) => {
    res.json(buildTopologyGraph(getDb()));
  });

  router.get('/services', requireViewer, (_req, res) => {
    const graph = buildTopologyGraph(getDb());
    res.json({ services: graph.nodes, issues: graph.issues });
  });

  router.post('/services', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'El nombre del servicio es obligatorio.' });

    const description = String(b.description || '').trim().slice(0, 500);
    const owner = String(b.owner || '').trim().slice(0, 120);
    const criticality = ALLOWED_CRITICALITY.has(String(b.criticality || '').toLowerCase())
      ? String(b.criticality).toLowerCase()
      : 'medium';
    const environment = String(b.environment || 'Producción').trim().slice(0, 60) || 'Producción';
    const source = ALLOWED_SOURCES.has(String(b.source || '').toLowerCase())
      ? String(b.source).toLowerCase()
      : 'declared';
    const apiId = b.api_id !== undefined && b.api_id !== null && b.api_id !== '' ? parseId(b.api_id) : null;

    const db = getDb();
    if (apiId) {
      const apiExists = db.prepare('SELECT id FROM apis WHERE id = ?').get(apiId);
      if (!apiExists) return res.status(400).json({ error: 'La API vinculada no existe.' });
    }

    const nowIso = new Date().toISOString();
    const ins = db
      .prepare(`
        INSERT INTO services (name, description, owner, criticality, environment, api_id, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(name, description, owner, criticality, environment, apiId, source, nowIso, nowIso);
    const id = Number(ins.lastInsertRowid);
    const created = toPlain(db.prepare('SELECT * FROM services WHERE id = ?').get(id));

    recordAudit({ req, action: 'service.create', entityType: 'service', entityId: id, after: created });
    res.status(201).json({ service: created });
  });

  router.patch('/services/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de servicio inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM services WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Servicio no encontrado.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name || '').trim().slice(0, 120) : existing.name;
    if (!name) return res.status(400).json({ error: 'El nombre del servicio no puede quedar vacío.' });

    const description = b.description !== undefined ? String(b.description || '').trim().slice(0, 500) : existing.description;
    const owner = b.owner !== undefined ? String(b.owner || '').trim().slice(0, 120) : existing.owner;
    const criticality =
      b.criticality !== undefined && ALLOWED_CRITICALITY.has(String(b.criticality).toLowerCase())
        ? String(b.criticality).toLowerCase()
        : existing.criticality;
    const environment =
      b.environment !== undefined ? String(b.environment || 'Producción').trim().slice(0, 60) : existing.environment;
    const source =
      b.source !== undefined && ALLOWED_SOURCES.has(String(b.source).toLowerCase())
        ? String(b.source).toLowerCase()
        : existing.source;
    const apiId =
      b.api_id === null || b.api_id === ''
        ? null
        : b.api_id !== undefined
          ? parseId(b.api_id)
          : existing.api_id;

    if (apiId) {
      const apiExists = db.prepare('SELECT id FROM apis WHERE id = ?').get(apiId);
      if (!apiExists) return res.status(400).json({ error: 'La API vinculada no existe.' });
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE services
      SET name = ?, description = ?, owner = ?, criticality = ?, environment = ?, api_id = ?, source = ?, updated_at = ?
      WHERE id = ?
    `).run(name, description, owner, criticality, environment, apiId, source, nowIso, id);

    const updated = toPlain(db.prepare('SELECT * FROM services WHERE id = ?').get(id));
    recordAudit({ req, action: 'service.update', entityType: 'service', entityId: id, before: existing, after: updated });
    res.json({ service: updated });
  });

  router.delete('/services/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de servicio inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT id, name FROM services WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Servicio no encontrado.' });

    db.prepare('DELETE FROM services WHERE id = ?').run(id);
    recordAudit({ req, action: 'service.delete', entityType: 'service', entityId: id, before: toPlain(existing) });
    res.json({ ok: true });
  });

  router.get('/dependencies', requireViewer, (_req, res) => {
    const graph = buildTopologyGraph(getDb());
    res.json({ dependencies: graph.edges, issues: graph.issues });
  });

  router.post('/dependencies', requireAdmin, (req, res) => {
    const b = req.body || {};
    const serviceId = parseId(b.service_id);
    const dependsOnId = parseId(b.depends_on_service_id);
    if (!serviceId || !dependsOnId) {
      return res.status(400).json({ error: 'Selecciona el servicio origen y la dependencia destino.' });
    }
    if (serviceId === dependsOnId) {
      return res.status(400).json({ error: 'Un servicio no puede depender de sí mismo.' });
    }

    const db = getDb();
    const src = db.prepare('SELECT id FROM services WHERE id = ?').get(serviceId);
    const dst = db.prepare('SELECT id FROM services WHERE id = ?').get(dependsOnId);
    if (!src || !dst) {
      return res.status(404).json({ error: 'Uno o ambos servicios no existen.' });
    }
    if (wouldCreateCycle(db, serviceId, dependsOnId)) {
      return res.status(400).json({ error: 'No se permite crear la dependencia porque generaría un ciclo.' });
    }

    const relationType = ALLOWED_RELATIONS.has(String(b.relation_type || '').toLowerCase())
      ? String(b.relation_type).toLowerCase()
      : 'hard';
    const source = ALLOWED_SOURCES.has(String(b.source || '').toLowerCase())
      ? String(b.source).toLowerCase()
      : 'declared';
    const notes = String(b.notes || '').trim().slice(0, 300);
    const nowIso = new Date().toISOString();

    try {
      const ins = db
        .prepare(`
          INSERT INTO service_dependencies (service_id, depends_on_service_id, relation_type, source, notes, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(serviceId, dependsOnId, relationType, source, notes, nowIso);
      const id = Number(ins.lastInsertRowid);
      const created = toPlain(db.prepare('SELECT * FROM service_dependencies WHERE id = ?').get(id));
      recordAudit({ req, action: 'dependency.create', entityType: 'dependency', entityId: id, after: created });
      return res.status(201).json({ dependency: created });
    } catch (err) {
      if (String(err.message || '').includes('UNIQUE')) {
        return res.status(409).json({ error: 'Esa dependencia ya existe.' });
      }
      throw err;
    }
  });

  router.patch('/dependencies/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de dependencia inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM service_dependencies WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Dependencia no encontrada.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const relationType =
      b.relation_type !== undefined && ALLOWED_RELATIONS.has(String(b.relation_type).toLowerCase())
        ? String(b.relation_type).toLowerCase()
        : existing.relation_type;
    const source =
      b.source !== undefined && ALLOWED_SOURCES.has(String(b.source).toLowerCase())
        ? String(b.source).toLowerCase()
        : existing.source;
    const notes = b.notes !== undefined ? String(b.notes || '').trim().slice(0, 300) : existing.notes;

    db.prepare(`
      UPDATE service_dependencies SET relation_type = ?, source = ?, notes = ? WHERE id = ?
    `).run(relationType, source, notes, id);

    const updated = toPlain(db.prepare('SELECT * FROM service_dependencies WHERE id = ?').get(id));
    recordAudit({ req, action: 'dependency.update', entityType: 'dependency', entityId: id, before: existing, after: updated });
    res.json({ dependency: updated });
  });

  router.delete('/dependencies/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de dependencia inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT * FROM service_dependencies WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Dependencia no encontrada.' });

    db.prepare('DELETE FROM service_dependencies WHERE id = ?').run(id);
    recordAudit({ req, action: 'dependency.delete', entityType: 'dependency', entityId: id, before: toPlain(existing) });
    res.json({ ok: true });
  });

  // =========================================================================
  // P2-02 — Synthetic Journeys
  // =========================================================================
  function validateJourneyStepsInput(stepsInput) {
    if (!Array.isArray(stepsInput) || stepsInput.length === 0) {
      return { error: 'Debes definir al menos un paso para el journey.' };
    }
    if (stepsInput.length > 20) {
      return { error: 'Un journey no puede exceder 20 pasos.' };
    }
    const allowlist = getSetting('ssrf_allowlist', '');
    const localPort = getServerPort();

    for (let i = 0; i < stepsInput.length; i++) {
      const st = stepsInput[i] || {};
      const method = String(st.method || 'GET').toUpperCase();
      if (!ALLOWED_STEP_METHODS.has(method)) {
        return { error: `Paso ${i + 1}: método HTTP inválido (${method}).` };
      }
      const url = String(st.url || '').trim();
      if (!url) return { error: `Paso ${i + 1}: la URL es obligatoria.` };
      // Permitir {{var}} en el path/query pero validar si no tiene plantilla en el host
      const sanitizedForCheck = url.replace(/\{\{[a-zA-Z0-9_.-]+\}\}/g, 'placeholder');
      const check = validateTargetUrl(sanitizedForCheck, { allowlist, localPort });
      if (!check.ok) {
        return { error: `Paso ${i + 1}: ${check.error}` };
      }
    }
    return { ok: true };
  }

  router.get('/journeys', requireViewer, (_req, res) => {
    const db = getDb();
    const journeys = db
      .prepare('SELECT * FROM journeys ORDER BY name ASC')
      .all()
      .map((row) => {
        const j = toPlain(row);
        const stepCount = Number(
          db.prepare('SELECT COUNT(*) AS c FROM journey_steps WHERE journey_id = ?').get(j.id).c
        );
        return {
          ...j,
          enabled: Boolean(j.enabled),
          abort_on_failure: Boolean(j.abort_on_failure),
          step_count: stepCount,
        };
      });
    res.json({ journeys });
  });

  router.get('/journeys/:id', requireViewer, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de journey inválido.' });
    const db = getDb();
    const row = db.prepare('SELECT * FROM journeys WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Journey no encontrado.' });
    const j = toPlain(row);
    const steps = db
      .prepare('SELECT * FROM journey_steps WHERE journey_id = ? ORDER BY step_order ASC, id ASC')
      .all(id)
      .map(sanitizeJourneyStepForClient);

    res.json({
      journey: {
        ...j,
        enabled: Boolean(j.enabled),
        abort_on_failure: Boolean(j.abort_on_failure),
        steps,
      },
    });
  });

  router.post('/journeys', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'El nombre del journey es obligatorio.' });

    const stepsCheck = validateJourneyStepsInput(b.steps);
    if (stepsCheck.error) return res.status(400).json({ error: stepsCheck.error });

    const description = String(b.description || '').trim().slice(0, 500);
    const environment = String(b.environment || 'Pruebas').trim().slice(0, 60) || 'Pruebas';
    const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;
    const timeoutMs = Math.min(180000, Math.max(1000, Number(b.timeout_ms) || 30000));
    const abortOnFailure = b.abort_on_failure === false || b.abort_on_failure === 0 ? 0 : 1;
    const nowIso = new Date().toISOString();

    const id = withTransaction((tx) => {
      const ins = tx
        .prepare(`
          INSERT INTO journeys (name, description, environment, enabled, timeout_ms, abort_on_failure, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(name, description, environment, enabled, timeoutMs, abortOnFailure, nowIso, nowIso);
      const newId = Number(ins.lastInsertRowid);
      saveJourneySteps(tx, newId, b.steps);
      return newId;
    });

    const db = getDb();
    const created = toPlain(db.prepare('SELECT * FROM journeys WHERE id = ?').get(id));
    const steps = db
      .prepare('SELECT * FROM journey_steps WHERE journey_id = ? ORDER BY step_order ASC')
      .all(id)
      .map(sanitizeJourneyStepForClient);

    recordAudit({ req, action: 'journey.create', entityType: 'journey', entityId: id, after: { name, environment, stepsCount: steps.length } });
    res.status(201).json({ journey: { ...created, enabled: Boolean(created.enabled), abort_on_failure: Boolean(created.abort_on_failure), steps } });
  });

  router.patch('/journeys/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de journey inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM journeys WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Journey no encontrado.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    if (b.steps !== undefined) {
      const stepsCheck = validateJourneyStepsInput(b.steps);
      if (stepsCheck.error) return res.status(400).json({ error: stepsCheck.error });
    }

    const name = b.name !== undefined ? String(b.name || '').trim().slice(0, 120) : existing.name;
    if (!name) return res.status(400).json({ error: 'El nombre del journey no puede estar vacío.' });
    const description = b.description !== undefined ? String(b.description || '').trim().slice(0, 500) : existing.description;
    const environment = b.environment !== undefined ? String(b.environment || 'Pruebas').trim().slice(0, 60) : existing.environment;
    const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled;
    const timeoutMs =
      b.timeout_ms !== undefined ? Math.min(180000, Math.max(1000, Number(b.timeout_ms) || 30000)) : existing.timeout_ms;
    const abortOnFailure = b.abort_on_failure !== undefined ? (b.abort_on_failure ? 1 : 0) : existing.abort_on_failure;
    const nowIso = new Date().toISOString();

    withTransaction((tx) => {
      tx.prepare(`
        UPDATE journeys
        SET name = ?, description = ?, environment = ?, enabled = ?, timeout_ms = ?, abort_on_failure = ?, updated_at = ?
        WHERE id = ?
      `).run(name, description, environment, enabled, timeoutMs, abortOnFailure, nowIso, id);
      if (b.steps !== undefined) {
        saveJourneySteps(tx, id, b.steps);
      }
    });

    const updated = toPlain(db.prepare('SELECT * FROM journeys WHERE id = ?').get(id));
    const steps = db
      .prepare('SELECT * FROM journey_steps WHERE journey_id = ? ORDER BY step_order ASC')
      .all(id)
      .map(sanitizeJourneyStepForClient);

    recordAudit({ req, action: 'journey.update', entityType: 'journey', entityId: id, after: { name, environment, stepsCount: steps.length } });
    res.json({ journey: { ...updated, enabled: Boolean(updated.enabled), abort_on_failure: Boolean(updated.abort_on_failure), steps } });
  });

  router.delete('/journeys/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de journey inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT id, name FROM journeys WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Journey no encontrado.' });
    db.prepare('DELETE FROM journeys WHERE id = ?').run(id);
    recordAudit({ req, action: 'journey.delete', entityType: 'journey', entityId: id, before: toPlain(existing) });
    res.json({ ok: true });
  });

  router.post('/journeys/:id/run', requireOperator, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de journey inválido.' });
    const result = await executeJourney(id, { triggerSource: 'manual' });
    if (!result) return res.status(404).json({ error: 'Journey no encontrado.' });
    recordAudit({ req, action: 'journey.run', entityType: 'journey', entityId: id, after: { runId: result.run.id, status: result.run.status } });
    res.json(result);
  });

  router.get('/journeys/:id/runs', requireViewer, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de journey inválido.' });
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 15));
    const db = getDb();
    const runs = db
      .prepare('SELECT * FROM journey_runs WHERE journey_id = ? ORDER BY started_at DESC, id DESC LIMIT ?')
      .all(id, limit)
      .map((r) => {
        const run = toPlain(r);
        const steps = db
          .prepare('SELECT * FROM journey_step_results WHERE run_id = ? ORDER BY step_order ASC, id ASC')
          .all(run.id)
          .map((sr) => {
            const plain = toPlain(sr);
            let evidence = {};
            try {
              evidence = JSON.parse(plain.evidence_json || '{}');
            } catch {
              evidence = {};
            }
            return { ...plain, evidence };
          });
        return { ...run, steps };
      });
    res.json({ runs });
  });

  // =========================================================================
  // P2-03 — Monitoreo multipunto (Workers + Quorum)
  // =========================================================================
  router.get('/workers', requireViewer, (_req, res) => {
    const db = getDb();
    const { workers, healthAlerts } = evaluateWorkersHealth(db);
    const quorumSummary = computeMultiPointSummary(db);
    res.json({ workers, healthAlerts, quorumSummary });
  });

  router.post('/workers', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 80);
    const location = String(b.location || '').trim().slice(0, 80);
    if (!name || !location) {
      return res.status(400).json({ error: 'El nombre y la ubicación del worker son obligatorios.' });
    }
    const region = String(b.region || '').trim().slice(0, 80);
    const hbInterval = Math.min(600, Math.max(10, Number(b.heartbeat_interval_seconds) || 30));
    const assignedIds = Array.isArray(b.assigned_api_ids)
      ? [...new Set(b.assigned_api_ids.map(parseId).filter(Boolean))]
      : [];

    const rawToken = generateWorkerToken();
    const tokenHash = hashWorkerToken(rawToken);
    const nowIso = new Date().toISOString();

    try {
      const db = getDb();
      const ins = db
        .prepare(`
          INSERT INTO monitor_workers (
            name, location, region, token_hash, assigned_api_ids_json,
            status, enabled, heartbeat_interval_seconds, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'offline', 1, ?, ?, ?)
        `)
        .run(name, location, region, tokenHash, JSON.stringify(assignedIds), hbInterval, nowIso, nowIso);
      const id = Number(ins.lastInsertRowid);
      const created = formatWorkerForAdmin(db.prepare('SELECT * FROM monitor_workers WHERE id = ?').get(id));
      recordAudit({ req, action: 'worker.create', entityType: 'worker', entityId: id, after: { name, location, region } });
      // El token en claro se entrega UNA ÚNICA VEZ al crear el worker
      return res.status(201).json({ worker: created, token: rawToken });
    } catch (err) {
      if (String(err.message || '').includes('UNIQUE')) {
        return res.status(409).json({ error: `Ya existe un worker con el nombre "${name}".` });
      }
      throw err;
    }
  });

  router.patch('/workers/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de worker inválido.' });
    const db = getDb();
    const existingRow = db.prepare('SELECT * FROM monitor_workers WHERE id = ?').get(id);
    if (!existingRow) return res.status(404).json({ error: 'Worker no encontrado.' });
    const existing = toPlain(existingRow);

    const b = req.body || {};
    const location = b.location !== undefined ? String(b.location || '').trim().slice(0, 80) : existing.location;
    const region = b.region !== undefined ? String(b.region || '').trim().slice(0, 80) : existing.region;
    const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled;
    const hbInterval =
      b.heartbeat_interval_seconds !== undefined
        ? Math.min(600, Math.max(10, Number(b.heartbeat_interval_seconds) || 30))
        : existing.heartbeat_interval_seconds;
    const assignedIds =
      b.assigned_api_ids !== undefined && Array.isArray(b.assigned_api_ids)
        ? [...new Set(b.assigned_api_ids.map(parseId).filter(Boolean))]
        : parseAssignedApiIds(existing.assigned_api_ids_json);

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE monitor_workers
      SET location = ?, region = ?, enabled = ?, heartbeat_interval_seconds = ?, assigned_api_ids_json = ?, updated_at = ?
      WHERE id = ?
    `).run(location, region, enabled, hbInterval, JSON.stringify(assignedIds), nowIso, id);

    const updated = formatWorkerForAdmin(db.prepare('SELECT * FROM monitor_workers WHERE id = ?').get(id));
    recordAudit({ req, action: 'worker.update', entityType: 'worker', entityId: id, after: updated });
    res.json({ worker: updated });
  });

  router.post('/workers/:id/rotate-token', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de worker inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT id, name FROM monitor_workers WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Worker no encontrado.' });

    const newToken = generateWorkerToken();
    db.prepare('UPDATE monitor_workers SET token_hash = ?, updated_at = ? WHERE id = ?').run(
      hashWorkerToken(newToken),
      new Date().toISOString(),
      id
    );
    recordAudit({ req, action: 'worker.rotate_token', entityType: 'worker', entityId: id });
    res.json({ ok: true, token: newToken });
  });

  router.delete('/workers/:id', requireAdmin, (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID de worker inválido.' });
    const db = getDb();
    const existing = db.prepare('SELECT id, name FROM monitor_workers WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Worker no encontrado.' });
    db.prepare('DELETE FROM monitor_workers WHERE id = ?').run(id);
    recordAudit({ req, action: 'worker.delete', entityType: 'worker', entityId: id, before: toPlain(existing) });
    res.json({ ok: true });
  });

  router.get('/multipoint/summary', requireViewer, (req, res) => {
    const apiId = req.query.apiId ? parseId(req.query.apiId) : null;
    res.json(computeMultiPointSummary(getDb(), apiId));
  });

  // =========================================================================
  // P2-04 — Importador OpenAPI y Postman
  // =========================================================================
  router.post('/import/preview', requireAdmin, (req, res) => {
    try {
      const { format = 'auto', content = '', baseUrlOverride = '' } = req.body || {};
      const preview = parseSpecPreview(getDb(), { format, content, baseUrlOverride });
      res.json(preview);
    } catch (err) {
      res.status(400).json({ error: err.message || 'No se pudo procesar la especificación.' });
    }
  });

  router.post('/import/commit', requireAdmin, (req, res) => {
    try {
      const { endpoints = [], dedupeMode = 'skip', environment = 'Pruebas' } = req.body || {};
      const result = commitImportedEndpoints(getDb(), { endpoints, dedupeMode, environment });
      recordAudit({
        req,
        action: 'import.commit',
        entityType: 'api',
        entityId: 'batch',
        after: { created: result.created, updated: result.updated, skipped: result.skipped, dedupeMode },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message || 'No se pudieron importar los endpoints.' });
    }
  });

  // =========================================================================
  // P2-05 — Correlación de eventos y telemetría
  // =========================================================================
  router.get('/correlations', requireViewer, (req, res) => {
    const windowMinutes = req.query.windowMinutes ? Number(req.query.windowMinutes) : undefined;
    const rangeHours = req.query.rangeHours ? Number(req.query.rangeHours) : 24;
    res.json(buildEventCorrelations(getDb(), { windowMinutes, rangeHours }));
  });

  router.get('/telemetry', requireViewer, (_req, res) => {
    res.json({ telemetry: getTelemetryConfig() });
  });

  return router;
}

/**
 * Router autenticado por token de worker (`Authorization: Bearer apw_...`).
 * Se monta en `/api/workers`.
 */
export function createWorkerIngestRouter() {
  const router = express.Router();

  router.post('/heartbeat', authenticateWorker, (req, res) => {
    const nowIso = new Date().toISOString();
    const metadata =
      req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
        ? JSON.stringify(req.body.metadata).slice(0, 1000)
        : '{}';

    getDb()
      .prepare(`
        UPDATE monitor_workers
        SET status = 'online', last_heartbeat_at = ?, last_metadata_json = ?, alerted_offline = 0, updated_at = ?
        WHERE id = ?
      `)
      .run(nowIso, metadata, nowIso, Number(req.worker.id));

    res.json({
      ok: true,
      workerId: Number(req.worker.id),
      serverTime: nowIso,
      assignedApiIds: parseAssignedApiIds(req.worker.assigned_api_ids_json),
    });
  });

  router.post('/results', authenticateWorker, (req, res) => {
    const results = req.body?.results;
    if (!Array.isArray(results)) {
      return res.status(400).json({ error: 'El campo "results" debe ser un arreglo.' });
    }
    const outcome = ingestWorkerResults(getDb(), req.worker, results);
    res.json({ ok: true, ...outcome });
  });

  return router;
}
