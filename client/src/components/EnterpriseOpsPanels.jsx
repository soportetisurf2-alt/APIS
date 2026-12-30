import React, { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  KeyRound,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Server,
  Trash2,
} from 'lucide-react';
import { api } from '../api.js';

export function WorkersPanel() {
  const [data, setData] = useState({ workers: [], healthAlerts: [], quorumSummary: { apis: [] } });
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ name: '', location: '', region: '' });
  const [oneTimeToken, setOneTimeToken] = useState(null);
  const [msg, setMsg] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getWorkers();
      setData(res);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleCreate(e) {
    e.preventDefault();
    setMsg(null);
    setOneTimeToken(null);
    try {
      const res = await api.createWorker(form);
      setOneTimeToken({ name: res.worker.name, token: res.token });
      setForm({ name: '', location: '', region: '' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleRotate(id, name) {
    setMsg(null);
    try {
      const res = await api.rotateWorkerToken(id);
      setOneTimeToken({ name, token: res.token });
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleDelete(id, name) {
    if (!window.confirm(`¿Eliminar worker "${name}"?`)) return;
    try {
      await api.deleteWorker(id);
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
            <Server className="h-4 w-4 text-indigo-600" />
            Monitoreo Multipunto (Workers y Quorum)
          </h2>
          <p className="text-xs text-slate-500">
            Un worker sin heartbeat pasa a estado desconocido (stale), nunca se contabiliza como caída de una API.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Actualizar
        </button>
      </div>

      {msg && (
        <div role={msg.ok ? 'status' : 'alert'} className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
          {msg.text}
        </div>
      )}

      {oneTimeToken && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950">
          <div className="font-bold">Token único para "{oneTimeToken.name}" (cópialo ahora, no volverá a mostrarse):</div>
          <code className="mt-1.5 block break-all rounded-lg bg-white px-3 py-2 font-mono text-[11px] text-slate-900">
            {oneTimeToken.token}
          </code>
        </div>
      )}

      {data.healthAlerts?.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          {data.healthAlerts.map((a) => (
            <div key={a.workerId} className="flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{a.message}</span>
            </div>
          ))}
        </div>
      )}

      <form onSubmit={handleCreate} className="grid grid-cols-1 gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:grid-cols-4">
        <input
          required
          placeholder="Nombre (ej. worker-mx)"
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
          className="rounded-xl border border-slate-300 px-3 py-2 text-xs"
        />
        <input
          required
          placeholder="Ubicación (ej. CDMX)"
          value={form.location}
          onChange={(e) => setForm({ ...form, location: e.target.value })}
          className="rounded-xl border border-slate-300 px-3 py-2 text-xs"
        />
        <input
          placeholder="Región (ej. mx-central)"
          value={form.region}
          onChange={(e) => setForm({ ...form, region: e.target.value })}
          className="rounded-xl border border-slate-300 px-3 py-2 text-xs"
        />
        <button
          type="submit"
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
        >
          <Plus className="h-3.5 w-3.5" />
          Registrar worker
        </button>
      </form>

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Worker</th>
              <th className="px-4 py-2.5">Ubicación</th>
              <th className="px-4 py-2.5">Estado</th>
              <th className="px-4 py-2.5">Último heartbeat</th>
              <th className="px-4 py-2.5 text-right">Acciones</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.workers.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                  No hay workers registrados todavía.
                </td>
              </tr>
            ) : (
              data.workers.map((w) => (
                <tr key={w.id}>
                  <td className="px-4 py-2.5 font-semibold text-slate-900">{w.name}</td>
                  <td className="px-4 py-2.5 text-slate-600">{w.location}{w.region ? ` (${w.region})` : ''}</td>
                  <td className="px-4 py-2.5">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      w.status === 'online'
                        ? 'bg-emerald-50 text-emerald-700'
                        : w.status === 'stale'
                          ? 'bg-amber-50 text-amber-800'
                          : 'bg-slate-100 text-slate-600'
                    }`}>
                      {w.status === 'online' ? 'En línea' : w.status === 'stale' ? 'Sin heartbeat (desconocido)' : 'Offline'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-slate-500">
                    {w.last_heartbeat_at ? new Date(w.last_heartbeat_at).toLocaleString() : 'Nunca'}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleRotate(w.id, w.name)}
                        title="Rotar token"
                        className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(w.id, w.name)}
                        title="Eliminar worker"
                        className="rounded-lg border border-rose-200 p-1.5 text-rose-600 hover:bg-rose-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Estado quorum por API */}
      {data.quorumSummary?.apis?.length > 0 && (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-4 py-3 text-xs font-bold text-slate-900">
            Evaluación de quorum multipunto por API
          </div>
          <div className="divide-y divide-slate-100">
            {data.quorumSummary.apis.map((entry) => (
              <div key={entry.apiId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                <div>
                  <span className="font-semibold text-slate-900">{entry.apiName}</span>
                  <span className="ml-2 text-[11px] text-slate-500">
                    Quorum requerido: {entry.quorumRequired} · Reportando: {entry.onlineReporting}
                  </span>
                </div>
                <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  entry.scope === 'global_outage'
                    ? 'bg-rose-100 text-rose-800'
                    : entry.scope === 'regional_issue'
                      ? 'bg-amber-100 text-amber-900'
                      : entry.scope === 'operational'
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-slate-100 text-slate-600'
                }`}>
                  {entry.label}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function TelemetryPanel() {
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    api.getSettings()
      .then((res) => setSettings(res.settings))
      .catch((err) => setMsg({ ok: false, text: err.message }))
      .finally(() => setLoading(false));
  }, []);

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const res = await api.saveSettings(settings);
      setSettings(res.settings);
      setMsg({ ok: true, text: 'Preferencias de correlación y telemetría guardadas.' });
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  if (loading || !settings) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
      <div>
        <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
          <Radio className="h-4 w-4 text-indigo-600" />
          Correlación y Telemetría (W3C / OpenTelemetry)
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          API Pulse propaga únicamente cabeceras W3C <code className="font-mono">traceparent</code> opcionales y correlaciona eventos locales. Sin instrumentación remota en las APIs destino, no existen trazas internas de terceros.
        </p>
      </div>

      {msg && (
        <div
          role={msg.ok ? 'status' : 'alert'}
          className={`rounded-xl border px-3.5 py-2 text-xs font-medium ${
            msg.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {msg.text}
        </div>
      )}

      <div className="space-y-3 text-xs">
        <label className="flex items-center gap-2 font-medium text-slate-700">
          <input
            type="checkbox"
            checked={Boolean(settings.otel_traceparent_propagate)}
            onChange={(e) => setSettings({ ...settings, otel_traceparent_propagate: e.target.checked })}
          />
          Propagar cabecera W3C <code className="font-mono">traceparent</code> en checks HTTP y journeys (apagado por defecto)
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block font-semibold text-slate-700">Nombre de servicio</label>
            <input
              value={settings.otel_service_name || 'api-pulse'}
              onChange={(e) => setSettings({ ...settings, otel_service_name: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
            />
          </div>
          <div>
            <label className="mb-1 block font-semibold text-slate-700">Ventana de correlación (min)</label>
            <input
              type="number"
              min={1}
              max={180}
              value={settings.correlation_window_minutes ?? 15}
              onChange={(e) => setSettings({ ...settings, correlation_window_minutes: Number(e.target.value) || 15 })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
            />
          </div>
          <div>
            <label className="mb-1 block font-semibold text-slate-700">Timeout heartbeat worker (seg)</label>
            <input
              type="number"
              min={15}
              max={3600}
              value={settings.worker_stale_seconds ?? 90}
              onChange={(e) => setSettings({ ...settings, worker_stale_seconds: Number(e.target.value) || 90 })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
            />
          </div>
        </div>
      </div>

      <button
        type="submit"
        disabled={saving}
        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
      >
        {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
        Guardar configuración
      </button>
    </form>
  );
}
