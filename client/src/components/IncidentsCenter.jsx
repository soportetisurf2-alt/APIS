import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MessageSquare,
  RefreshCw,
  UserCheck,
  X,
} from 'lucide-react';
import { api } from '../api.js';
import { StatusBadge, formatDateTime, formatDuration } from './StatusBadge.jsx';

const SEV_BADGES = {
  critical: { label: 'Crítico', cls: 'bg-rose-100 text-rose-800 border-rose-200' },
  major: { label: 'Mayor', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
  minor: { label: 'Menor', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
};

export default function IncidentsCenter({ userRole = 'viewer', onInspectApi }) {
  const canOperate = userRole === 'admin' || userRole === 'operator';
  const [incidents, setIncidents] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');

  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [assignedTo, setAssignedTo] = useState('');
  const [causeConfidence, setCauseConfidence] = useState('unknown');
  const [causeSummary, setCauseSummary] = useState('');
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [actionMsg, setActionMsg] = useState(null);

  const loadList = useCallback(async () => {
    try {
      const res = await api.getIncidents({ status: statusFilter, severity: severityFilter, limit: 100 });
      setIncidents(res.incidents || []);
      setTotal(res.total || 0);
      setError('');
    } catch (err) {
      setError(err.message || 'No se pudieron cargar los incidentes.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, severityFilter]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  async function openDetail(id) {
    setDetailLoading(true);
    setActionMsg(null);
    try {
      const res = await api.getIncidentDetail(id);
      setDetail(res);
      setAssignedTo(res.incident.assigned_to || '');
      setCauseConfidence(res.incident.cause_confidence || 'unknown');
      setCauseSummary(res.incident.cause_summary || '');
      setResolutionNotes(res.incident.resolution_notes || '');
    } catch (err) {
      setError(err.message);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleAck() {
    if (!detail) return;
    setSaving(true);
    setActionMsg(null);
    try {
      await api.updateIncident(detail.incident.id, { acknowledge: true });
      setActionMsg({ ok: true, text: 'Incidente reconocido.' });
      await openDetail(detail.incident.id);
      await loadList();
    } catch (err) {
      setActionMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveDiagnosis(e) {
    e.preventDefault();
    if (!detail) return;
    setSaving(true);
    setActionMsg(null);
    try {
      await api.updateIncident(detail.incident.id, {
        assigned_to: assignedTo,
        cause_confidence: causeConfidence,
        cause_summary: causeSummary,
        resolution_notes: resolutionNotes,
      });
      setActionMsg({ ok: true, text: 'Diagnóstico guardado.' });
      await openDetail(detail.incident.id);
      await loadList();
    } catch (err) {
      setActionMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleManualResolve() {
    if (!detail) return;
    setSaving(true);
    setActionMsg(null);
    try {
      await api.updateIncident(detail.incident.id, {
        resolve_manual: true,
        resolution_notes: resolutionNotes,
      });
      setActionMsg({ ok: true, text: 'Incidente cerrado manualmente y auditado.' });
      await openDetail(detail.incident.id);
      await loadList();
    } catch (err) {
      setActionMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleAddNote(e) {
    e.preventDefault();
    if (!detail || !noteText.trim()) return;
    setSaving(true);
    setActionMsg(null);
    try {
      await api.addIncidentNote(detail.incident.id, noteText.trim());
      setNoteText('');
      await openDetail(detail.incident.id);
    } catch (err) {
      setActionMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-900">Centro de Incidentes</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Seguimiento operativo, reconocimiento, asignación, notas cronológicas y causa raíz. {total} registro(s).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filtrar estado de incidente"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
          >
            <option value="">Todos los estados</option>
            <option value="open">Abiertos</option>
            <option value="resolved">Resueltos</option>
          </select>
          <select
            aria-label="Filtrar severidad"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
          >
            <option value="">Todas las severidades</option>
            <option value="critical">Crítico</option>
            <option value="major">Mayor</option>
            <option value="minor">Menor</option>
          </select>
          <button
            type="button"
            onClick={loadList}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refrescar
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-800">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {loading ? (
          <div className="flex min-h-[200px] items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
          </div>
        ) : incidents.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            No se encontraron incidentes para los filtros seleccionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">ID / Severidad</th>
                  <th className="px-4 py-3">Servicio</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3">Asignado / Ack</th>
                  <th className="px-4 py-3">Inicio</th>
                  <th className="px-4 py-3">Duración</th>
                  <th className="px-4 py-3 text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {incidents.map((inc) => {
                  const sev = SEV_BADGES[inc.severity] || SEV_BADGES.major;
                  return (
                    <tr key={inc.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-slate-500">#{inc.id}</span>
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${sev.cls}`}>
                            {sev.label}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{inc.api_name}</div>
                        <div className="max-w-xs truncate text-[11px] text-slate-500">{inc.failure_reason}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            inc.status === 'open'
                              ? 'bg-rose-100 text-rose-700'
                              : inc.resolution_type === 'partial_degraded'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-emerald-100 text-emerald-700'
                          }`}
                        >
                          {inc.status === 'open'
                            ? 'Abierto'
                            : inc.resolution_type === 'manual'
                              ? 'Cerrado manual'
                              : inc.resolution_type === 'partial_degraded'
                                ? 'Recup. parcial'
                                : 'Resuelto'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div>{inc.assigned_to || 'Sin asignar'}</div>
                        <div className="text-[11px] text-slate-400">
                          {inc.acknowledged_by ? `Ack: ${inc.acknowledged_by}` : 'Sin reconocer'}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-600 tabular-nums">
                        {formatDateTime(inc.started_at)}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-700 tabular-nums">
                        {inc.status === 'open' ? 'En curso' : formatDuration(inc.duration_seconds)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => openDetail(inc.id)}
                          className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                        >
                          Gestionar
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {(detail || detailLoading) && (
        <Modal onClose={() => setDetail(null)} label="Detalle de incidente">
          <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  {detail ? `Incidente #${detail.incident.id} — ${detail.incident.api_name}` : 'Cargando...'}
                </h2>
                {detail && (
                  <p className="text-xs text-slate-500">
                    Detectado: {formatDateTime(detail.incident.first_failure_at || detail.incident.started_at)} • Confirmado: {formatDateTime(detail.incident.confirmed_at || detail.incident.started_at)}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setDetail(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X aria-label="Cerrar ventana" className="h-5 w-5" />
              </button>
            </div>

            {detail && (
              <div className="flex-1 space-y-5 overflow-y-auto p-6 text-xs">
                {actionMsg && (
                  <div className={`rounded-xl border px-3.5 py-2 ${actionMsg.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
                    {actionMsg.text}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <div className="space-y-0.5">
                    <div className="font-semibold text-slate-800">{detail.incident.failure_reason}</div>
                    <div className="text-slate-500">
                      Estado: <strong>{detail.incident.status === 'open' ? 'Abierto' : 'Resuelto'}</strong>
                      {detail.incident.acknowledged_by && ` • Reconocido por ${detail.incident.acknowledged_by}`}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    {onInspectApi && (
                      <button
                        type="button"
                        onClick={() => { setDetail(null); onInspectApi(detail.incident.api_id); }}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        Inspeccionar API
                      </button>
                    )}
                    {canOperate && !detail.incident.acknowledged_at && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleAck}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-700"
                      >
                        <UserCheck className="h-3.5 w-3.5" /> Reconocer
                      </button>
                    )}
                  </div>
                </div>

                {/* Diagnóstico y resolución */}
                {canOperate && (
                  <form onSubmit={handleSaveDiagnosis} className="space-y-3 rounded-xl border border-slate-200 p-4">
                    <h3 className="font-bold text-slate-800">Diagnóstico y gestión</h3>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label htmlFor="inc-assigned" className="mb-1 block font-semibold text-slate-700">Asignado a</label>
                        <input
                          id="inc-assigned"
                          value={assignedTo}
                          onChange={(e) => setAssignedTo(e.target.value)}
                          placeholder="Responsable o equipo"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                      </div>
                      <div>
                        <label htmlFor="inc-cause-conf" className="mb-1 block font-semibold text-slate-700">Confianza de causa</label>
                        <select
                          id="inc-cause-conf"
                          value={causeConfidence}
                          onChange={(e) => setCauseConfidence(e.target.value)}
                          className="w-full rounded-lg border border-slate-300 bg-slate-50 px-3 py-2"
                        >
                          <option value="unknown">Desconocida</option>
                          <option value="probable">Probable</option>
                          <option value="confirmed">Confirmada</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label htmlFor="inc-cause" className="mb-1 block font-semibold text-slate-700">Resumen de causa</label>
                      <input
                        id="inc-cause"
                        value={causeSummary}
                        onChange={(e) => setCauseSummary(e.target.value)}
                        placeholder="Describe brevemente la evidencia observada"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2"
                      />
                    </div>
                    <div>
                      <label htmlFor="inc-res-notes" className="mb-1 block font-semibold text-slate-700">Resolución técnica / justificación de cierre manual</label>
                      <textarea
                        id="inc-res-notes"
                        rows={2}
                        value={resolutionNotes}
                        onChange={(e) => setResolutionNotes(e.target.value)}
                        placeholder="Acción correctiva o motivo de cierre manual..."
                        className="w-full rounded-lg border border-slate-300 px-3 py-2"
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="submit"
                        disabled={saving}
                        className="rounded-lg bg-slate-900 px-3.5 py-2 font-semibold text-white hover:bg-slate-800"
                      >
                        Guardar diagnóstico
                      </button>
                      {detail.incident.status === 'open' && (
                        <button
                          type="button"
                          disabled={saving || resolutionNotes.trim().length < 5}
                          onClick={handleManualResolve}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-3.5 py-2 font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> Resolver manualmente
                        </button>
                      )}
                    </div>
                  </form>
                )}

                {/* Línea cronológica */}
                <div>
                  <h3 className="mb-2 font-bold text-slate-800">Línea cronológica</h3>
                  {detail.events.length === 0 ? (
                    <p className="text-slate-500">Sin eventos registrados.</p>
                  ) : (
                    <ul className="space-y-2 border-l-2 border-slate-200 pl-4">
                      {detail.events.map((ev) => (
                        <li key={ev.id} className="relative">
                          <span className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full ${ev.actor_type === 'system' ? 'bg-slate-400' : 'bg-indigo-600'}`} />
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                            <span className="font-semibold text-slate-800">{ev.actor_name}</span>
                            <span>({ev.actor_type === 'system' ? 'Automático' : 'Usuario'})</span>
                            <span className="tabular-nums">{formatDateTime(ev.created_at)}</span>
                          </div>
                          <p className="mt-0.5 text-slate-700">{ev.message}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Añadir nota */}
                {canOperate && (
                  <form onSubmit={handleAddNote} className="flex gap-2">
                    <input
                      aria-label="Nueva nota de incidente"
                      value={noteText}
                      onChange={(e) => setNoteText(e.target.value)}
                      placeholder="Agregar nota operativa..."
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2"
                    />
                    <button
                      type="submit"
                      disabled={saving || !noteText.trim()}
                      className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <MessageSquare className="h-3.5 w-3.5" /> Agregar
                    </button>
                  </form>
                )}

                {/* Checks relacionados */}
                {detail.relatedChecks?.length > 0 && (
                  <div>
                    <h3 className="mb-2 font-bold text-slate-800">Revisiones relacionadas</h3>
                    <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200">
                      <table className="w-full text-left text-[11px]">
                        <tbody className="divide-y divide-slate-100">
                          {detail.relatedChecks.map((c) => (
                            <tr key={c.id}>
                              <td className="px-3 py-1.5 tabular-nums text-slate-500">{formatDateTime(c.checked_at)}</td>
                              <td className="px-3 py-1.5"><StatusBadge status={c.status} /></td>
                              <td className="px-3 py-1.5 font-mono">{c.status_code ?? '—'}</td>
                              <td className="px-3 py-1.5 font-mono tabular-nums">{c.response_time_ms ?? '—'} ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
