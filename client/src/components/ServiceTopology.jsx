import React, { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  GitBranch,
  Link2,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api } from '../api.js';
import { StatusBadge } from './StatusBadge.jsx';

export default function ServiceTopology({ userRole = 'viewer', onInspectApi }) {
  const isAdmin = userRole === 'admin';
  const [subView, setSubView] = useState('topology');
  const [graph, setGraph] = useState(null);
  const [apisList, setApisList] = useState([]);
  const [correlations, setCorrelations] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState(null);

  const [serviceForm, setServiceForm] = useState({
    name: '',
    owner: '',
    environment: 'Producción',
    criticality: 'medium',
    api_id: '',
    source: 'declared',
  });
  const [depForm, setDepForm] = useState({
    service_id: '',
    depends_on_service_id: '',
    relation_type: 'hard',
    source: 'declared',
    notes: '',
  });
  const [saving, setSaving] = useState(false);

  const loadAll = useCallback(async () => {
    setError('');
    try {
      const [topoRes, apisRes, corrRes] = await Promise.all([
        api.getTopology(),
        api.getAdminApis(false).catch(() => ({ apis: [] })),
        api.getCorrelations({ rangeHours: 24 }).catch(() => null),
      ]);
      setGraph(topoRes);
      setApisList(apisRes.apis || []);
      setCorrelations(corrRes);
    } catch (err) {
      setError(err.message || 'No se pudo cargar la topología.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleCreateService(e) {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      await api.createService({
        ...serviceForm,
        api_id: serviceForm.api_id ? Number(serviceForm.api_id) : null,
      });
      setServiceForm({ name: '', owner: '', environment: 'Producción', criticality: 'medium', api_id: '', source: 'declared' });
      setMsg({ ok: true, text: 'Servicio agregado a la topología.' });
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateDependency(e) {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      await api.createDependency({
        service_id: Number(depForm.service_id),
        depends_on_service_id: Number(depForm.depends_on_service_id),
        relation_type: depForm.relation_type,
        source: depForm.source,
        notes: depForm.notes,
      });
      setDepForm({ service_id: '', depends_on_service_id: '', relation_type: 'hard', source: 'declared', notes: '' });
      setMsg({ ok: true, text: 'Dependencia registrada correctamente.' });
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteService(id, name) {
    if (!window.confirm(`¿Eliminar el servicio "${name}" y sus dependencias asociadas?`)) return;
    try {
      await api.deleteService(id);
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleDeleteDep(id) {
    try {
      await api.deleteDependency(id);
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[260px] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  if (error) {
    return (
      <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800">
        {error}
      </div>
    );
  }

  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  const issues = graph?.issues || { cycles: [], orphans: [], unlinkedServices: [] };
  const summary = graph?.summary || {};

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Network className="h-5 w-5 text-indigo-600" />
            <h1 className="text-lg font-bold text-slate-900">Topología de Servicios y Correlación</h1>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Relaciones dirigidas declaradas u observadas. Una dependencia caída nunca altera el estado propio de un servicio dependiente: se muestra como posible causa.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSubView('topology')}
            className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
              subView === 'topology' ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Mapa de dependencias
          </button>
          <button
            type="button"
            onClick={() => setSubView('correlations')}
            className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
              subView === 'correlations' ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Correlación sugerida ({correlations?.groups?.length || 0})
          </button>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Actualizar
          </button>
        </div>
      </div>

      {msg && (
        <div
          role={msg.ok ? 'status' : 'alert'}
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
            msg.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {msg.text}
        </div>
      )}

      {subView === 'topology' ? (
        <>
          {/* Resumen compacto */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] font-medium text-slate-500">Servicios catalogados</div>
              <div className="mt-1 text-xl font-bold text-slate-900 tabular-nums">{summary.totalServices || 0}</div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] font-medium text-slate-500">Dependencias</div>
              <div className="mt-1 text-xl font-bold text-slate-900 tabular-nums">{summary.totalDependencies || 0}</div>
              <div className="text-[11px] text-slate-400">
                {summary.declaredEdges || 0} decl. · {summary.observedEdges || 0} obs.
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] font-medium text-slate-500">Con impacto upstream</div>
              <div className="mt-1 text-xl font-bold text-amber-700 tabular-nums">
                {summary.servicesPotentiallyImpacted || 0}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] font-medium text-slate-500">Alertas de grafo</div>
              <div className="mt-1 text-xl font-bold text-slate-900 tabular-nums">
                {(issues.cycles?.length || 0) + (issues.orphans?.length || 0)}
              </div>
              <div className="text-[11px] text-slate-400">
                {issues.cycles?.length || 0} ciclos · {issues.orphans?.length || 0} huérfanos
              </div>
            </div>
          </div>

          {/* Advertencias de ciclos / huérfanos */}
          {issues.cycles?.length > 0 && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-4 w-4" />
                Ciclos detectados en dependencias
              </div>
              <ul className="mt-1 list-disc pl-5">
                {issues.cycles.map((c, idx) => (
                  <li key={idx}>{c.names.join(' → ')}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Nodos de servicio */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h2 className="mb-3 text-sm font-bold text-slate-900">Servicios y estado propio</h2>
            {nodes.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                Aún no hay servicios registrados. {isAdmin ? 'Agrega el primer servicio abajo para comenzar.' : ''}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {nodes.map((node) => (
                  <div
                    key={node.id}
                    className={`rounded-xl border p-4 transition ${
                      node.potentialImpact === 'possible_cause_upstream'
                        ? 'border-amber-300 bg-amber-50/40'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-bold text-slate-900">{node.name}</div>
                        <div className="text-[11px] text-slate-500">
                          {node.environment} · Criticidad: {node.criticality}
                          {node.owner ? ` · ${node.owner}` : ''}
                        </div>
                      </div>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                        {node.source === 'observed' ? 'Observado' : 'Declarado'}
                      </span>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {node.ownStatus === 'unlinked' ? (
                        <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                          Sin monitor vinculado
                        </span>
                      ) : (
                        <StatusBadge status={node.ownStatus} />
                      )}
                      {node.api_latency_ms != null && (
                        <span className="text-[11px] text-slate-500 tabular-nums">{node.api_latency_ms} ms</span>
                      )}
                      {node.open_incidents_count > 0 && (
                        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-700">
                          {node.open_incidents_count} incidente(s)
                        </span>
                      )}
                    </div>

                    {node.impactNote && (
                      <div className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-900">
                        <div className="flex items-center gap-1">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          <span>{node.impactNote}</span>
                        </div>
                        <div className="mt-1 text-[10px] text-amber-800">
                          Upstream: {node.impactedBy.map((u) => `${u.serviceName} (${u.status}, ${u.source})`).join(', ')}
                        </div>
                      </div>
                    )}

                    <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-[11px] text-slate-500">
                      <span>
                        Depende de {node.dependenciesCount} · Usado por {node.dependentsCount}
                      </span>
                      <div className="flex items-center gap-2">
                        {node.api_id && onInspectApi && (
                          <button
                            type="button"
                            onClick={() => onInspectApi(node.api_id)}
                            className="inline-flex items-center gap-1 font-semibold text-indigo-700 hover:underline"
                          >
                            <Link2 className="h-3 w-3" />
                            Inspector
                          </button>
                        )}
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => handleDeleteService(node.id, node.name)}
                            aria-label={`Eliminar servicio ${node.name}`}
                            className="text-slate-400 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Tabla de dependencias dirigidas */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-100 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">Dependencias dirigidas</h2>
            </div>
            {edges.length === 0 ? (
              <p className="p-6 text-center text-xs text-slate-500">No hay dependencias registradas.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Servicio</th>
                      <th className="px-4 py-2.5">Depende de</th>
                      <th className="px-4 py-2.5">Tipo</th>
                      <th className="px-4 py-2.5">Origen</th>
                      <th className="px-4 py-2.5">Estado destino</th>
                      {isAdmin && <th className="px-4 py-2.5 text-right">Acciones</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {edges.map((edge) => (
                      <tr key={edge.id} className="hover:bg-slate-50/60">
                        <td className="px-4 py-2.5 font-semibold text-slate-900">{edge.service_name}</td>
                        <td className="px-4 py-2.5">
                          <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                            <ArrowRight className="h-3 w-3 text-slate-400" />
                            {edge.depends_on_name}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-slate-600">{edge.relation_type}</td>
                        <td className="px-4 py-2.5">
                          <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                            {edge.source === 'observed' ? 'Observada' : 'Declarada'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5">
                          {edge.target_status === 'unlinked' ? (
                            <span className="text-slate-400">Sin monitor</span>
                          ) : (
                            <StatusBadge status={edge.target_status} />
                          )}
                        </td>
                        {isAdmin && (
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => handleDeleteDep(edge.id)}
                              aria-label="Eliminar dependencia"
                              className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Formularios admin */}
          {isAdmin && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <form onSubmit={handleCreateService} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <Plus className="h-4 w-4 text-indigo-600" />
                  Nuevo servicio
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <input
                    required
                    placeholder="Nombre del servicio"
                    value={serviceForm.name}
                    onChange={(e) => setServiceForm({ ...serviceForm, name: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                  <input
                    placeholder="Propietario / equipo"
                    value={serviceForm.owner}
                    onChange={(e) => setServiceForm({ ...serviceForm, owner: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                  <select
                    value={serviceForm.api_id}
                    onChange={(e) => setServiceForm({ ...serviceForm, api_id: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="">Sin monitor vinculado</option>
                    {apisList.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={serviceForm.criticality}
                    onChange={(e) => setServiceForm({ ...serviceForm, criticality: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="critical">Criticidad: Crítica</option>
                    <option value="high">Criticidad: Alta</option>
                    <option value="medium">Criticidad: Media</option>
                    <option value="low">Criticidad: Baja</option>
                  </select>
                </div>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Guardar servicio
                </button>
              </form>

              <form onSubmit={handleCreateDependency} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <GitBranch className="h-4 w-4 text-indigo-600" />
                  Nueva dependencia
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <select
                    required
                    value={depForm.service_id}
                    onChange={(e) => setDepForm({ ...depForm, service_id: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="">Servicio origen...</option>
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                  <select
                    required
                    value={depForm.depends_on_service_id}
                    onChange={(e) => setDepForm({ ...depForm, depends_on_service_id: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="">Depende de...</option>
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={depForm.relation_type}
                    onChange={(e) => setDepForm({ ...depForm, relation_type: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="hard">Relación crítica (hard)</option>
                    <option value="soft">Relación opcional (soft)</option>
                    <option value="async">Asíncrona (async)</option>
                  </select>
                  <select
                    value={depForm.source}
                    onChange={(e) => setDepForm({ ...depForm, source: e.target.value })}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  >
                    <option value="declared">Origen: Declarada</option>
                    <option value="observed">Origen: Observada</option>
                  </select>
                </div>
                <button
                  type="submit"
                  disabled={saving || nodes.length < 2}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                >
                  <Link2 className="h-3.5 w-3.5" />
                  Vincular dependencia
                </button>
              </form>
            </div>
          )}
        </>
      ) : (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
            <strong>Alcance de correlación:</strong> {correlations?.telemetry?.scopeNotice}
          </div>

          {!correlations?.groups?.length ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
              No se detectaron grupos correlacionables en las últimas 24 horas (ventana de {correlations?.windowMinutes || 15} min).
            </div>
          ) : (
            correlations.groups.map((grp) => (
              <div key={grp.id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">{grp.label}</h3>
                    <p className="text-[11px] text-slate-500">
                      Ventana: {new Date(grp.windowStart).toLocaleString()} — {new Date(grp.windowEnd).toLocaleString()}
                    </p>
                  </div>
                  <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                    Confianza sugerida: {grp.confidence}
                  </span>
                </div>

                <div className="mt-3">
                  <div className="text-[11px] font-semibold text-slate-700">Evidencia recopilada:</div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-slate-600">
                    {grp.evidence.map((e, idx) => (
                      <li key={idx}>{e}</li>
                    ))}
                  </ul>
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  {grp.incidents.map((inc) => (
                    <button
                      key={inc.id}
                      type="button"
                      onClick={() => onInspectApi && onInspectApi(inc.apiId)}
                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                    >
                      Incidente #{inc.id} · {inc.apiName}
                    </button>
                  ))}
                  {grp.locations.map((loc) => (
                    <span
                      key={loc}
                      className="rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-700"
                    >
                      Ubicación: {loc}
                    </span>
                  ))}
                </div>

                <div className="mt-3 border-t border-slate-100 pt-2.5 text-[11px] text-slate-500">
                  <strong>Limitaciones:</strong> {grp.limitations.join(' ')}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
