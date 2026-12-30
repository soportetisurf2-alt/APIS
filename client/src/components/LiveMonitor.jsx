import React, { useState, useEffect, useRef } from 'react';
import {
  Activity,
  Pause,
  Play,
  Radio,
  Search,
  Trash2,
  WifiOff,
} from 'lucide-react';
import { formatDateTime } from './StatusBadge.jsx';

const EVENT_TYPES = [
  { id: 'check.completed', label: 'Check completado', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  { id: 'monitor.status_changed', label: 'Cambio de estado', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  { id: 'incident.opened', label: 'Incidente abierto', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  { id: 'incident.resolved', label: 'Incidente resuelto', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  { id: 'anomaly.detected', label: 'Anomalía detectada', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  { id: 'anomaly.resolved', label: 'Anomalía resuelta', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  { id: 'alert.updated', label: 'Alerta actualizada', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  { id: 'scheduler.health', label: 'Salud del motor', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
];

const EVENT_MAP = Object.fromEntries(EVENT_TYPES.map((e) => [e.id, e]));

export default function LiveMonitor({ onInspectApi }) {
  const [events, setEvents] = useState([]);
  const [connectionState, setConnectionState] = useState('connecting');
  const [paused, setPaused] = useState(false);
  const [typeFilter, setTypeFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [schedulerHealth, setSchedulerHealth] = useState(null);

  const seenIdsRef = useRef(new Set());
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  useEffect(() => {
    let source;
    try {
      source = new EventSource('/api/admin/events', { withCredentials: true });
    } catch {
      setConnectionState('error');
      return undefined;
    }

    source.onopen = () => {
      setConnectionState('connected');
    };

    source.onerror = () => {
      setConnectionState(source.readyState === EventSource.CONNECTING ? 'reconnecting' : 'error');
    };

    const handleEvent = (e) => {
      try {
        const parsed = JSON.parse(e.data);
        if (parsed.type === 'scheduler.health') {
          setSchedulerHealth(parsed.data);
        }
        if (parsed.id && parsed.id > 0) {
          if (seenIdsRef.current.has(parsed.id)) return;
          seenIdsRef.current.add(parsed.id);
          if (seenIdsRef.current.size > 400) {
            const first = seenIdsRef.current.values().next().value;
            seenIdsRef.current.delete(first);
          }
        }
        if (pausedRef.current) return;
        setEvents((prev) => [parsed, ...prev].slice(0, 150));
      } catch {
        // Ignorar payload inválido
      }
    };

    EVENT_TYPES.forEach((t) => {
      source.addEventListener(t.id, handleEvent);
    });

    return () => {
      source.close();
    };
  }, []);

  const filtered = events.filter((ev) => {
    if (typeFilter !== 'all' && ev.type !== typeFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const hay = `${ev.type} ${JSON.stringify(ev.data || {})}`.toLowerCase();
      return hay.includes(q);
    }
    return true;
  });

  const connBadge =
    connectionState === 'connected'
      ? { label: 'En vivo (SSE conectado)', cls: 'border-emerald-200 bg-emerald-50 text-emerald-700', icon: Radio }
      : connectionState === 'connecting' || connectionState === 'reconnecting'
        ? { label: 'Reconectando SSE…', cls: 'border-amber-200 bg-amber-50 text-amber-800', icon: Activity }
        : { label: 'Sin conexión SSE (usa Panel de Estado con fallback 15s)', cls: 'border-rose-200 bg-rose-50 text-rose-700', icon: WifiOff };
  const ConnIcon = connBadge.icon;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-900">Monitoreo en Vivo</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Flujo de eventos en tiempo real vía SSE autenticado. Pausar la vista no detiene el motor de monitoreo.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold ${connBadge.cls}`}>
            <ConnIcon className="h-3.5 w-3.5" />
            {connBadge.label}
          </span>
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {paused ? 'Reanudar vista' : 'Pausar vista'}
          </button>
          <button
            type="button"
            onClick={() => { setEvents([]); seenIdsRef.current.clear(); }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Limpiar
          </button>
        </div>
      </div>

      {schedulerHealth && (
        <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="text-slate-500">Planificador</div>
            <div className={`mt-0.5 font-bold ${schedulerHealth.stale ? 'text-amber-700' : schedulerHealth.loopActive ? 'text-emerald-700' : 'text-slate-600'}`}>
              {schedulerHealth.stale ? 'Atrasado' : schedulerHealth.loopActive ? 'Activo' : 'Detenido'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="text-slate-500">Checks en curso</div>
            <div className="mt-0.5 font-bold text-slate-900 tabular-nums">{schedulerHealth.inFlightCount} / {schedulerHealth.maxConcurrent}</div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="text-slate-500">Cola de espera</div>
            <div className="mt-0.5 font-bold text-slate-900 tabular-nums">{schedulerHealth.queueDepth}</div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="text-slate-500">Outbox pendiente</div>
            <div className="mt-0.5 font-bold text-slate-900 tabular-nums">{schedulerHealth.outboxPending} ({schedulerHealth.outboxFailed} err.)</div>
          </div>
        </div>
      )}

      {/* Filtros */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            aria-label="Buscar eventos en vivo"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por API, estado, error..."
            className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs outline-none focus:border-indigo-500"
          />
        </div>
        <select
          aria-label="Filtrar por tipo de evento"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
        >
          <option value="all">Todos los eventos</option>
          {EVENT_TYPES.map((t) => (
            <option key={t.id} value={t.id}>{t.label}</option>
          ))}
        </select>
      </div>

      {/* Lista de eventos */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            {paused ? 'Vista pausada. Reanuda para seguir recibiendo eventos.' : 'Esperando eventos del motor de monitoreo...'}
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filtered.map((ev, idx) => {
              const meta = EVENT_MAP[ev.type] || { label: ev.type, cls: 'bg-slate-100 text-slate-700 border-slate-200' };
              const d = ev.data || {};
              return (
                <div key={`${ev.id}-${ev.timestamp}-${idx}`} className="flex flex-col gap-2 px-5 py-3 text-xs sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${meta.cls}`}>
                        {meta.label}
                      </span>
                      {d.apiName && <span className="font-semibold text-slate-900">{d.apiName}</span>}
                      {d.status && <span className="font-mono text-slate-600">{d.status}</span>}
                      {d.statusCode && <span className="font-mono text-slate-500">HTTP {d.statusCode}</span>}
                      {typeof d.responseTimeMs === 'number' && (
                        <span className="font-mono text-slate-500 tabular-nums">{d.responseTimeMs} ms</span>
                      )}
                    </div>
                    {(d.errorMessage || d.failureReason || d.explanation) && (
                      <p className="mt-1 text-slate-600">{d.errorMessage || d.failureReason || d.explanation}</p>
                    )}
                    {ev.type === 'monitor.status_changed' && (
                      <p className="mt-0.5 text-slate-500">
                        Transición: <span className="font-mono">{d.previousStatus}</span> → <span className="font-mono font-semibold">{d.currentStatus}</span>
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-slate-500">
                    <span className="tabular-nums">{formatDateTime(ev.timestamp)}</span>
                    {d.apiId && onInspectApi && (
                      <button
                        type="button"
                        onClick={() => onInspectApi(d.apiId)}
                        className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                      >
                        Inspeccionar
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
