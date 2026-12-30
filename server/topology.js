import { toPlain } from './db.js';
import { redactSecretsInText } from './crypto.js';

/**
 * Determina si agregar la arista dirigda fromServiceId -> toServiceId
 * ("fromServiceId depende de toServiceId") crearía un ciclo en service_dependencies.
 */
export function wouldCreateCycle(db, fromServiceId, toServiceId) {
  const fromId = Number(fromServiceId);
  const toId = Number(toServiceId);
  if (fromId === toId) return true;

  const rows = db.prepare('SELECT service_id, depends_on_service_id FROM service_dependencies').all();
  const adj = new Map();
  for (const row of rows) {
    const src = Number(row.service_id);
    const dst = Number(row.depends_on_service_id);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }

  // Si desde toId ya podemos llegar a fromId, agregar fromId -> toId cierra un ciclo
  const visited = new Set();
  const stack = [toId];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr === fromId) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    const neighbors = adj.get(curr) || [];
    for (const next of neighbors) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return false;
}

/**
 * Detecta ciclos existentes, nodos huérfanos y servicios sin API enlazada.
 */
export function detectTopologyIssues(services, dependencies) {
  const serviceMap = new Map(services.map((s) => [Number(s.id), s]));
  const adj = new Map();
  const inDegree = new Map();
  const outDegree = new Map();

  for (const s of services) {
    const id = Number(s.id);
    adj.set(id, []);
    inDegree.set(id, 0);
    outDegree.set(id, 0);
  }

  const invalidReferences = [];
  for (const dep of dependencies) {
    const src = Number(dep.service_id);
    const dst = Number(dep.depends_on_service_id);
    if (!serviceMap.has(src) || !serviceMap.has(dst)) {
      invalidReferences.push({ id: dep.id, service_id: src, depends_on_service_id: dst });
      continue;
    }
    adj.get(src).push(dst);
    outDegree.set(src, (outDegree.get(src) || 0) + 1);
    inDegree.set(dst, (inDegree.get(dst) || 0) + 1);
  }

  // Detección DFS de ciclos
  const color = new Map(); // 0=white, 1=gray, 2=black
  const pathStack = [];
  const cycles = [];
  const cycleKeys = new Set();

  function dfs(u) {
    color.set(u, 1);
    pathStack.push(u);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) || 0;
      if (c === 1) {
        const startIdx = pathStack.indexOf(v);
        if (startIdx >= 0) {
          const cycleIds = pathStack.slice(startIdx).concat(v);
          const key = [...new Set(cycleIds)].sort((a, b) => a - b).join(',');
          if (!cycleKeys.has(key)) {
            cycleKeys.add(key);
            cycles.push({
              serviceIds: cycleIds,
              names: cycleIds.map((id) => serviceMap.get(id)?.name || `#${id}`),
            });
          }
        }
      } else if (c === 0) {
        dfs(v);
      }
    }
    pathStack.pop();
    color.set(u, 2);
  }

  for (const s of services) {
    const id = Number(s.id);
    if ((color.get(id) || 0) === 0) dfs(id);
  }

  const orphans = services
    .filter((s) => (inDegree.get(Number(s.id)) || 0) === 0 && (outDegree.get(Number(s.id)) || 0) === 0)
    .map((s) => ({ id: Number(s.id), name: s.name }));

  const unlinkedServices = services
    .filter((s) => !s.api_id)
    .map((s) => ({ id: Number(s.id), name: s.name }));

  return { cycles, orphans, unlinkedServices, invalidReferences };
}

/**
 * Construye el grafo de topología con estado propio real e impacto potencial upstream.
 * Nunca fabrica fallos en los dependientes: `ownStatus` siempre refleja el monitor propio.
 */
export function buildTopologyGraph(db) {
  const serviceRows = db
    .prepare(`
      SELECT s.*,
             a.name AS api_name,
             a.group_name AS api_group,
             a.current_status AS api_status,
             a.last_response_time_ms AS api_latency_ms,
             a.last_status_code AS api_status_code,
             a.last_checked_at AS api_last_checked_at,
             a.last_error AS api_last_error,
             a.archived_at AS api_archived_at,
             (
               SELECT COUNT(*) FROM incidents i
               WHERE i.api_id = s.api_id AND i.status = 'open'
             ) AS open_incidents_count
      FROM services s
      LEFT JOIN apis a ON a.id = s.api_id
      ORDER BY s.name ASC
    `)
    .all()
    .map(toPlain);

  const depRows = db
    .prepare('SELECT * FROM service_dependencies ORDER BY id ASC')
    .all()
    .map(toPlain);

  const issues = detectTopologyIssues(serviceRows, depRows);

  const serviceById = new Map();
  const depsByService = new Map(); // service_id -> [{ targetId, relation_type, source }]
  const dependentsByService = new Map(); // targetId -> [service_id]

  for (const s of serviceRows) {
    const id = Number(s.id);
    const ownStatus =
      s.api_id && !s.api_archived_at ? s.api_status || 'pending' : 'unlinked';
    serviceById.set(id, {
      id,
      name: s.name,
      description: s.description || '',
      owner: s.owner || '',
      criticality: s.criticality || 'medium',
      environment: s.environment || 'Producción',
      api_id: s.api_id ? Number(s.api_id) : null,
      api_name: s.api_name || null,
      api_group: s.api_group || null,
      api_latency_ms: s.api_latency_ms ?? null,
      api_status_code: s.api_status_code ?? null,
      api_last_checked_at: s.api_last_checked_at || null,
      api_last_error: s.api_last_error ? redactSecretsInText(s.api_last_error) : '',
      open_incidents_count: Number(s.open_incidents_count || 0),
      source: s.source || 'declared',
      ownStatus,
      created_at: s.created_at,
      updated_at: s.updated_at,
    });
    depsByService.set(id, []);
    dependentsByService.set(id, []);
  }

  for (const d of depRows) {
    const src = Number(d.service_id);
    const dst = Number(d.depends_on_service_id);
    if (!depsByService.has(src) || !serviceById.has(dst)) continue;
    depsByService.get(src).push({
      id: Number(d.id),
      targetId: dst,
      relation_type: d.relation_type || 'hard',
      source: d.source || 'declared',
    });
    dependentsByService.get(dst).push(src);
  }

  const nodes = serviceRows.map((s) => {
    const id = Number(s.id);
    const base = serviceById.get(id);

    // Recorrido transitivo upstream (protegido contra ciclos)
    const impactedBy = [];
    const visited = new Set([id]);
    const queue = (depsByService.get(id) || []).map((edge) => ({
      nodeId: edge.targetId,
      relationType: edge.relation_type,
      source: edge.source,
      depth: 1,
    }));

    while (queue.length > 0) {
      const curr = queue.shift();
      if (visited.has(curr.nodeId)) continue;
      visited.add(curr.nodeId);

      const upstream = serviceById.get(curr.nodeId);
      if (!upstream) continue;

      if (upstream.ownStatus === 'down' || upstream.ownStatus === 'degraded') {
        impactedBy.push({
          serviceId: upstream.id,
          serviceName: upstream.name,
          apiId: upstream.api_id,
          status: upstream.ownStatus,
          relationType: curr.relationType,
          source: curr.source,
          depth: curr.depth,
          label: curr.depth === 1 ? 'dependencia directa' : 'dependencia transitiva',
        });
      }

      for (const nextEdge of depsByService.get(curr.nodeId) || []) {
        if (!visited.has(nextEdge.targetId)) {
          queue.push({
            nodeId: nextEdge.targetId,
            relationType: curr.relationType === 'soft' ? 'soft' : nextEdge.relation_type,
            source: nextEdge.source,
            depth: curr.depth + 1,
          });
        }
      }
    }

    const hasHardDown = impactedBy.some((i) => i.status === 'down' && i.relationType === 'hard');
    const hasSoftDownOrDegraded = impactedBy.length > 0;

    let potentialImpact = 'none';
    let impactNote = '';
    if (hasHardDown) {
      potentialImpact = 'possible_cause_upstream';
      impactNote = 'Posible causa por dependencia caída (no confirma fallo propio)';
    } else if (hasSoftDownOrDegraded) {
      potentialImpact = 'degraded_dependency';
      impactNote = 'Posible impacto por dependencia degradada u opcional (no confirma fallo propio)';
    }

    return {
      ...base,
      impactedBy,
      dependentsCount: (dependentsByService.get(id) || []).length,
      dependenciesCount: (depsByService.get(id) || []).length,
      potentialImpact,
      impactNote,
    };
  });

  const edges = depRows.map((d) => {
    const src = Number(d.service_id);
    const dst = Number(d.depends_on_service_id);
    return {
      id: Number(d.id),
      service_id: src,
      service_name: serviceById.get(src)?.name || `#${src}`,
      depends_on_service_id: dst,
      depends_on_name: serviceById.get(dst)?.name || `#${dst}`,
      relation_type: d.relation_type || 'hard',
      source: d.source || 'declared',
      notes: d.notes || '',
      target_status: serviceById.get(dst)?.ownStatus || 'unlinked',
      created_at: d.created_at,
    };
  });

  return {
    nodes,
    edges,
    issues,
    summary: {
      totalServices: nodes.length,
      totalDependencies: edges.length,
      declaredEdges: edges.filter((e) => e.source === 'declared').length,
      observedEdges: edges.filter((e) => e.source === 'observed').length,
      servicesDown: nodes.filter((n) => n.ownStatus === 'down').length,
      servicesPotentiallyImpacted: nodes.filter((n) => n.potentialImpact !== 'none').length,
      cyclesCount: issues.cycles.length,
      orphansCount: issues.orphans.length,
    },
  };
}
