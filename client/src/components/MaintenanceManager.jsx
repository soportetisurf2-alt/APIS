import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import { CalendarClock, Loader2, Plus, X } from 'lucide-react';
import { api } from '../api.js';
import { formatDateTime } from './StatusBadge.jsx';

const STATUS_BADGE = {
  scheduled: { label: 'Programada', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  active: { label: 'Activa', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  completed: { label: 'Completada', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  cancelled: { label: 'Cancelada', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
};

function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function MaintenanceManager({ userRole = 'viewer' }) {
  const canOperate = userRole === 'admin' || userRole === 'operator';
  const [windows, setWindows] = useState([]);
  const [apis, setApis] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const [form, setForm] = useState(() => ({
    title: '',
    reason: '',
    scope_type: 'api',
    api_id: '',
    group_name: '',
    starts_at: toLocalInput(new Date(Date.now() + 5 * 60_000)),
    ends_at: toLocalInput(new Date(Date.now() + 65 * 60_000)),
    timezone: 'America/Mexico_City',
    mode: 'mute_alerts',
    exclude_from_slo: false,
  }));

  const loadAll = useCallback(async () => {
    try {
      const [wRes, aRes] = await Promise.all([api.getMaintenance(), api.getAdminApis(false)]);
      setWindows(wRes.windows || []);
      setApis(aRes.apis || []);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleCreate(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      await api.createMaintenance({
        ...form,
        starts_at: new Date(form.starts_at).toISOString(),
        ends_at: new Date(form.ends_at).toISOString(),
      });
      setOpen(false);
      setForm((f) => ({ ...f, title: '', reason: '' }));
      await loadAll();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleCancel(id) {
    if (!window.confirm('¿Cancelar esta ventana de mantenimiento?')) return;
    try {
      await api.updateMaintenance(id, { status: 'cancelled' });
      await loadAll();
    } catch (err) {
      setError(err.message);
    }
  }

  const groups = Array.from(new Set(apis.map((a) => a.group_name).filter(Boolean))).sort();

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <CalendarClock className="h-5 w-5 text-indigo-600" />
          <div>
            <h1 className="text-lg font-bold text-slate-900">Ventanas de Mantenimiento</h1>
            <p className="text-xs text-slate-500">
              Silencia alertas (manteniendo checks) o suspende revisiones temporalmente con exclusión opcional del SLO.
            </p>
          </div>
        </div>
        {canOperate && (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            Programar mantenimiento
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-800">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {loading ? (
          <div className="flex min-h-[160px] items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
          </div>
        ) : windows.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">No hay ventanas de mantenimiento registradas.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Título / Motivo</th>
                  <th className="px-4 py-3">Alcance</th>
                  <th className="px-4 py-3">Horario</th>
                  <th className="px-4 py-3">Política</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3 text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {windows.map((w) => {
                  const st = STATUS_BADGE[w.status] || STATUS_BADGE.scheduled;
                  return (
                    <tr key={w.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{w.title}</div>
                        <div className="text-[11px] text-slate-500">{w.reason || w.owner}</div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {w.scope_type === 'all' ? 'Global' : w.scope_type === 'group' ? `Grupo: ${w.group_name}` : w.api_name || `API #${w.api_id}`}
                      </td>
                      <td className="px-4 py-3 text-slate-600 tabular-nums">
                        <div>{formatDateTime(w.starts_at)}</div>
                        <div className="text-[11px] text-slate-400">→ {formatDateTime(w.ends_at)} ({w.timezone})</div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div>{w.mode === 'suspend_checks' ? 'Suspender checks' : 'Silenciar alertas'}</div>
                        <div className="text-[11px] text-slate-400">{w.exclude_from_slo ? 'Excluida de SLO' : 'Incluida en SLO'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${st.cls}`}>
                          {st.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {canOperate && ['scheduled', 'active'].includes(w.status) && (
                          <button
                            type="button"
                            onClick={() => handleCancel(w.id)}
                            className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                          >
                            Cancelar
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {open && (
        <Modal onClose={() => setOpen(false)} label="Programar mantenimiento">
          <form onSubmit={handleCreate} className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Programar mantenimiento</h2>
              <button type="button" onClick={() => setOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-100">
                <X aria-label="Cerrar ventana" className="h-5 w-5" />
              </button>
            </div>
            <div>
              <label htmlFor="mw-title" className="mb-1 block font-semibold text-slate-700">Título *</label>
              <input id="mw-title" required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Actualización de servidor" className="w-full rounded-xl border border-slate-300 px-3 py-2" />
            </div>
            <div>
              <label htmlFor="mw-reason" className="mb-1 block font-semibold text-slate-700">Motivo</label>
              <input id="mw-reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Despliegue programado v2.4" className="w-full rounded-xl border border-slate-300 px-3 py-2" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="mw-scope" className="mb-1 block font-semibold text-slate-700">Alcance</label>
                <select id="mw-scope" value={form.scope_type} onChange={(e) => setForm({ ...form, scope_type: e.target.value })} className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2">
                  <option value="api">API específica</option>
                  <option value="group">Grupo completo</option>
                  <option value="all">Todas las APIs</option>
                </select>
              </div>
              {form.scope_type === 'api' && (
                <div>
                  <label htmlFor="mw-api" className="mb-1 block font-semibold text-slate-700">API *</label>
                  <select id="mw-api" required value={form.api_id} onChange={(e) => setForm({ ...form, api_id: e.target.value })} className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2">
                    <option value="">Selecciona...</option>
                    {apis.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
              )}
              {form.scope_type === 'group' && (
                <div>
                  <label htmlFor="mw-grp" className="mb-1 block font-semibold text-slate-700">Grupo *</label>
                  <select id="mw-grp" required value={form.group_name} onChange={(e) => setForm({ ...form, group_name: e.target.value })} className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2">
                    <option value="">Selecciona...</option>
                    {groups.map((g) => <option key={g} value={g}>{g}</option>)}
                  </select>
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="mw-start" className="mb-1 block font-semibold text-slate-700">Inicio</label>
                <input id="mw-start" type="datetime-local" required value={form.starts_at} onChange={(e) => setForm({ ...form, starts_at: e.target.value })} className="w-full rounded-xl border border-slate-300 px-3 py-2" />
              </div>
              <div>
                <label htmlFor="mw-end" className="mb-1 block font-semibold text-slate-700">Fin</label>
                <input id="mw-end" type="datetime-local" required value={form.ends_at} onChange={(e) => setForm({ ...form, ends_at: e.target.value })} className="w-full rounded-xl border border-slate-300 px-3 py-2" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="mw-mode" className="mb-1 block font-semibold text-slate-700">Modo</label>
                <select id="mw-mode" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })} className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2">
                  <option value="mute_alerts">Silenciar alertas (mantener checks)</option>
                  <option value="suspend_checks">Suspender checks</option>
                </select>
              </div>
              <div className="flex items-end pb-2">
                <label className="inline-flex cursor-pointer items-center gap-2 font-semibold text-slate-700">
                  <input type="checkbox" checked={form.exclude_from_slo} onChange={(e) => setForm({ ...form, exclude_from_slo: e.target.checked })} className="rounded border-slate-300 text-indigo-600" />
                  Excluir tiempo del SLO
                </label>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setOpen(false)} className="rounded-xl border border-slate-200 px-4 py-2 font-semibold text-slate-600">Cancelar</button>
              <button type="submit" disabled={saving} className="rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">
                Guardar ventana
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
