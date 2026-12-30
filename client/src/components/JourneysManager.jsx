import React, { useState, useEffect, useCallback } from 'react';
import {
  CheckCircle2,
  Loader2,
  Play,
  Plus,
  Route,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../api.js';

const EMPTY_STEP = () => ({
  name: '',
  url: '',
  method: 'GET',
  allow_write_method: false,
  body: '',
  expected_status_codes: '2xx',
  expected_body_contains: '',
  expected_json_path: '',
  expected_json_value: '',
  timeout_ms: 10000,
  abort_on_failure: true,
  extract_vars: [],
});

export default function JourneysManager({ userRole = 'viewer' }) {
  const isAdmin = userRole === 'admin';
  const canRun = userRole === 'admin' || userRole === 'operator';
  const [journeys, setJourneys] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [runningId, setRunningId] = useState(null);
  const [msg, setMsg] = useState(null);
  const [creating, setCreating] = useState(false);

  const [form, setForm] = useState({
    name: '',
    description: '',
    environment: 'Pruebas',
    timeout_ms: 30000,
    abort_on_failure: true,
    steps: [EMPTY_STEP()],
  });

  const loadJourneys = useCallback(async () => {
    try {
      const res = await api.getJourneys();
      setJourneys(res.journeys || []);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRuns = useCallback(async (id) => {
    if (!id) {
      setRuns([]);
      return;
    }
    try {
      const res = await api.getJourneyRuns(id, 15);
      setRuns(res.runs || []);
    } catch {
      setRuns([]);
    }
  }, []);

  useEffect(() => {
    loadJourneys();
  }, [loadJourneys]);

  useEffect(() => {
    if (selectedId) loadRuns(selectedId);
  }, [selectedId, loadRuns]);

  async function handleRun(id) {
    setRunningId(id);
    setMsg(null);
    try {
      const res = await api.runJourney(id);
      setSelectedId(id);
      setMsg({
        ok: res.run.status === 'passed',
        text: `Ejecución #${res.run.id}: ${res.run.status} (${res.run.passed_steps}/${res.run.total_steps} pasos en ${res.run.duration_ms} ms).`,
      });
      await Promise.all([loadJourneys(), loadRuns(id)]);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setRunningId(null);
    }
  }

  async function handleCreate(e) {
    e.preventDefault();
    setMsg(null);
    try {
      const res = await api.createJourney(form);
      setCreating(false);
      setForm({
        name: '',
        description: '',
        environment: 'Pruebas',
        timeout_ms: 30000,
        abort_on_failure: true,
        steps: [EMPTY_STEP()],
      });
      setSelectedId(res.journey.id);
      setMsg({ ok: true, text: `Journey "${res.journey.name}" creado.` });
      await loadJourneys();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleDelete(id, name) {
    if (!window.confirm(`¿Eliminar el journey "${name}" y su historial?`)) return;
    try {
      await api.deleteJourney(id);
      if (selectedId === id) {
        setSelectedId(null);
        setRuns([]);
      }
      await loadJourneys();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  function updateStep(idx, patch) {
    setForm((prev) => ({
      ...prev,
      steps: prev.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
    }));
  }

  if (loading) {
    return (
      <div className="flex min-h-[260px] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Route className="h-5 w-5 text-indigo-600" />
            <h1 className="text-lg font-bold text-slate-900">Synthetic Journeys</h1>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Flujos HTTP encadenados con sustitución declarativa <code className="font-mono">{'{{var}}'}</code>. Los tokens y variables sensibles se mantienen solo en memoria durante la ejecución y nunca se guardan en logs.
          </p>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-3.5 w-3.5" />
            {creating ? 'Cerrar editor' : 'Nuevo Journey'}
          </button>
        )}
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

      {isAdmin && creating && (
        <form onSubmit={handleCreate} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 className="text-sm font-bold text-slate-900">Crear flujo encadenado</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              required
              placeholder="Nombre del journey"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
            <input
              placeholder="Ambiente (ej. Pruebas)"
              value={form.environment}
              onChange={(e) => setForm({ ...form, environment: e.target.value })}
              className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
            <input
              type="number"
              min={1000}
              max={180000}
              value={form.timeout_ms}
              onChange={(e) => setForm({ ...form, timeout_ms: Number(e.target.value) || 30000 })}
              className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
              aria-label="Timeout total en milisegundos"
            />
          </div>

          <div className="space-y-3">
            {form.steps.map((step, idx) => (
              <div key={idx} className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700">Paso {idx + 1}</span>
                  {form.steps.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setForm((p) => ({ ...p, steps: p.steps.filter((_, i) => i !== idx) }))}
                      className="text-xs text-rose-600 hover:underline"
                    >
                      Quitar
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <input
                    required
                    placeholder="Nombre del paso"
                    value={step.name}
                    onChange={(e) => updateStep(idx, { name: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                  <select
                    value={step.method}
                    onChange={(e) => updateStep(idx, { method: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  >
                    {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                  <input
                    required
                    placeholder="https://api.ejemplo.com/paso"
                    value={step.url}
                    onChange={(e) => updateStep(idx, { url: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs sm:col-span-2"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <input
                    placeholder="Códigos HTTP (ej. 2xx)"
                    value={step.expected_status_codes}
                    onChange={(e) => updateStep(idx, { expected_status_codes: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                  <input
                    placeholder="JSON path esperado (ej. data.status)"
                    value={step.expected_json_path}
                    onChange={(e) => updateStep(idx, { expected_json_path: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                  <input
                    placeholder="Valor JSON esperado"
                    value={step.expected_json_value}
                    onChange={(e) => updateStep(idx, { expected_json_value: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                {['POST', 'PUT', 'PATCH', 'DELETE'].includes(step.method) && (
                  <label className="flex items-center gap-2 text-xs text-amber-800">
                    <input
                      type="checkbox"
                      checked={step.allow_write_method}
                      onChange={(e) => updateStep(idx, { allow_write_method: e.target.checked })}
                    />
                    Autorizo explícitamente ejecutar el método de escritura {step.method} en este paso de pruebas.
                  </label>
                )}
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setForm((p) => ({ ...p, steps: [...p.steps, EMPTY_STEP()] }))}
              className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              + Añadir paso
            </button>
            <button
              type="submit"
              className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Guardar Journey
            </button>
          </div>
        </form>
      )}

      {/* Lista de journeys */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <h2 className="mb-3 text-sm font-bold text-slate-900">Flujos configurados</h2>
          {journeys.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">Aún no hay journeys creados.</p>
          ) : (
            <div className="space-y-2.5">
              {journeys.map((j) => (
                <div
                  key={j.id}
                  onClick={() => setSelectedId(j.id)}
                  className={`cursor-pointer rounded-xl border p-3.5 transition ${
                    selectedId === j.id ? 'border-indigo-300 bg-indigo-50/40' : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-bold text-slate-900">{j.name}</div>
                      <div className="text-[11px] text-slate-500">
                        {j.environment} · {j.step_count} paso(s) · Último estado: <strong>{j.last_status}</strong>
                        {j.last_duration_ms ? ` (${j.last_duration_ms} ms)` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      {canRun && (
                        <button
                          type="button"
                          disabled={runningId === j.id}
                          onClick={() => handleRun(j.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          {runningId === j.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Play className="h-3 w-3" />
                          )}
                          Ejecutar
                        </button>
                      )}
                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() => handleDelete(j.id, j.name)}
                          aria-label={`Eliminar journey ${j.name}`}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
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

        {/* Historial de ejecuciones */}
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <h2 className="mb-3 text-sm font-bold text-slate-900">Historial de ejecuciones</h2>
          {!selectedId ? (
            <p className="py-6 text-center text-xs text-slate-500">Selecciona un journey para revisar sus ejecuciones.</p>
          ) : runs.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">Sin ejecuciones registradas todavía.</p>
          ) : (
            <div className="space-y-3">
              {runs.map((run) => (
                <div key={run.id} className="rounded-xl border border-slate-200 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
                      {run.status === 'passed' ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                      ) : (
                        <XCircle className="h-4 w-4 text-rose-600" />
                      )}
                      Ejecución #{run.id} · {run.status}
                    </span>
                    <span className="text-[11px] text-slate-500 tabular-nums">
                      {run.passed_steps}/{run.total_steps} · {run.duration_ms} ms
                    </span>
                  </div>
                  <div className="mt-2 space-y-1">
                    {run.steps.map((st) => (
                      <div
                        key={st.id || st.step_order}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]"
                      >
                        <span className="font-medium text-slate-800">
                          {st.step_order}. {st.step_name}
                        </span>
                        <span className={st.status === 'passed' ? 'text-emerald-700' : st.status === 'skipped' ? 'text-slate-500' : 'text-rose-700'}>
                          {st.status}
                          {st.status_code ? ` (HTTP ${st.status_code})` : ''} · {st.duration_ms} ms
                        </span>
                        {st.error_message && (
                          <div className="w-full text-[11px] text-rose-700">{st.error_message}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
