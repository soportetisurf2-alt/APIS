import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../api.js';
import {
  MethodBadge,
  StatusBadge,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
} from './StatusBadge.jsx';

function HeartbeatBar({ checks }) {
  const slots = 30;
  const padded = [];
  const list = Array.isArray(checks) ? checks : [];
  const padCount = Math.max(0, slots - list.length);
  for (let i = 0; i < padCount; i++) padded.push(null);
  list.slice(-slots).forEach((c) => padded.push(c));

  return (
    <div className="mt-3 flex items-center gap-[3px]" role="group" aria-label="Historial reciente de revisiones. Usa las flechas para consultar cada revisión.">
      {padded.map((item, idx) => {
        if (!item) {
          return (
            <div
              key={`empty-${idx}`}
              className="h-7 flex-1 rounded-[3px] bg-slate-100"
              title="Sin revisión registrada"
            />
          );
        }
        const color =
          item.status === 'up'
            ? 'bg-emerald-500 hover:bg-emerald-600'
            : item.status === 'degraded'
              ? 'bg-amber-400 hover:bg-amber-500'
              : 'bg-rose-500 hover:bg-rose-600';
        return (
          <button type="button" tabIndex={idx === padded.length - 1 ? 0 : -1} onKeyDown={event => { const steps = { ArrowLeft: -1, ArrowRight: 1, Home: -30, End: 30 }; if (!(event.key in steps)) return; event.preventDefault(); const buttons = [...event.currentTarget.parentElement.querySelectorAll("button")]; const next = Math.max(0, Math.min(buttons.length - 1, buttons.indexOf(event.currentTarget) + steps[event.key])); buttons.forEach((button, index) => button.tabIndex = index === next ? 0 : -1); buttons[next]?.focus(); }} aria-label={`${formatDateTime(item.checked_at)}: ${item.status === "up" ? "Operativa" : item.status === "degraded" ? "Degradada" : "Caída"}, HTTP ${item.status_code || "sin respuesta"}, ${item.response_time_ms ?? 0} ms${item.error_message ? `, ${item.error_message}` : ""}`} key={`${item.checked_at}-${idx}`} className="heartbeat-check group relative flex-1">
            <div className={`h-7 w-full rounded-[3px] transition-transform hover:scale-y-110 ${color}`} />
            <div className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 hidden w-48 -translate-x-1/2 rounded-lg bg-slate-900 px-2.5 py-2 text-[11px] text-white shadow-xl group-hover:block group-focus:block">
              <div className="flex items-center justify-between font-semibold">
                <span>
                  {item.status === 'up'
                    ? 'Operativa'
                    : item.status === 'degraded'
                      ? 'Degradada'
                      : 'Caída'}
                </span>
                <span className="font-mono text-slate-300">
                  {item.status_code ? `HTTP ${item.status_code}` : 'Sin resp.'}
                </span>
              </div>
              <div className="mt-0.5 text-slate-300 tabular-nums">{item.response_time_ms ?? 0} ms</div>
              <div className="mt-0.5 text-[10px] text-slate-300">{formatDateTime(item.checked_at)}</div>
              {item.error_message && (
                <div className="mt-1 line-clamp-2 border-t border-slate-700 pt-1 text-rose-300">
                  {item.error_message}
                </div>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export default function StatusDashboard({ onGoToStats, onOpenAdmin }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const fetchOverview = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await api.getOverview();
      setData(res);
      setError('');
    } catch (err) {
      setError(err.message || 'Error al cargar el estado de las APIs.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchOverview(false);
    const interval = setInterval(() => fetchOverview(false), 15000);
    return () => clearInterval(interval);
  }, [fetchOverview]);

  if (loading) {
    return (
      <div role="status" className="flex min-h-[380px] items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-slate-500">
          <RefreshCw className="h-7 w-7 animate-spin text-indigo-600" />
          <span className="text-sm font-medium">Cargando panel de estado...</span>
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-rose-800">
        <div className="flex items-center gap-2 font-semibold">
          <XCircle className="h-5 w-5" />
          No se pudo conectar con el servidor
        </div>
        <p className="mt-1 text-sm">{error}</p>
        <button
          onClick={() => fetchOverview(true)}
          className="mt-4 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700"
        >
          Reintentar
        </button>
      </div>
    );
  }

  const { globalStatus, kpis, groups, apis, recentIncidents, generatedAt, smtpMode, schedulerStale } = data;

  const bannerConfig =
    globalStatus === 'operational'
      ? {
          cls: 'border-emerald-200 bg-emerald-50 text-emerald-900',
          icon: <CheckCircle2 className="h-7 w-7 text-emerald-600" />,
          title: 'Todos los sistemas están operativos',
          subtitle: `${kpis.upCount} de ${kpis.activeApis} APIs activas responden normalmente.`,
        }
      : globalStatus === 'degraded'
        ? {
            cls: 'border-amber-200 bg-amber-50 text-amber-900',
            icon: <AlertTriangle className="h-7 w-7 text-amber-600" />,
            title: 'Rendimiento degradado detectado',
            subtitle: `${kpis.degradedCount} API(s) presentan latencia elevada.`,
          }
        : globalStatus === 'outage'
          ? {
              cls: 'border-rose-200 bg-rose-50 text-rose-900',
              icon: <ShieldAlert className="h-7 w-7 text-rose-600" />,
              title: 'Se detectan interrupciones en uno o más servicios',
              subtitle: `${kpis.downCount} API(s) caída(s) • ${kpis.openIncidents} incidente(s) activo(s).`,
            }
          : {
              cls: 'border-slate-200 bg-white text-slate-800',
              icon: <Server className="h-7 w-7 text-slate-400" />,
              title: 'Aún no hay APIs registradas',
              subtitle: 'Inicia sesión como administrador para agregar tu primera API.',
            };

  const filteredApis = apis.filter((a) => {
    if (groupFilter !== 'all' && a.group_name !== groupFilter) return false;
    if (statusFilter !== 'all') {
      if (statusFilter === 'paused' && a.enabled) return false;
      if (statusFilter !== 'paused' && (!a.enabled || a.current_status !== statusFilter)) return false;
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        a.name.toLowerCase().includes(q) ||
        a.url.toLowerCase().includes(q) ||
        (a.group_name || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="status-dashboard space-y-6">
      <div className="page-heading"><div><h1>Panel de Estado</h1><p>Disponibilidad, tiempos de respuesta e incidentes de tus APIs.</p></div><span className="refresh-note"><span />Actualización automática cada 15 s</span></div>
      {error && <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">No se pudo actualizar el panel. Se muestran los últimos datos recibidos. <button type="button" className="font-semibold underline" onClick={() => fetchOverview(true)} disabled={refreshing}>Reintentar</button></div>}
      {schedulerStale && (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>El monitor automático no reporta actividad reciente. Los estados mostrados pueden estar desactualizados.</span>
        </div>
      )}
      {/* Banner de estado global */}
      <div className={`status-banner flex flex-col gap-4 rounded-2xl border p-5 sm:flex-row sm:items-center sm:justify-between ${bannerConfig.cls}`}>
        <div className="flex items-start gap-3.5 sm:items-center">
          <div className="shrink-0">{bannerConfig.icon}</div>
          <div>
            <h2 className="text-lg font-bold sm:text-xl">{bannerConfig.title}</h2>
            <p className="mt-0.5 text-sm opacity-85">{bannerConfig.subtitle}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {smtpMode === 'test' && (
            <span className="rounded-full border border-current/20 bg-white/70 px-3 py-1 text-xs font-medium">
              Alertas en modo prueba
            </span>
          )}
          <span className="text-xs opacity-75">Actualizado: {formatRelativeTime(generatedAt)}</span>
          <button
            type="button"
            onClick={() => fetchOverview(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300/70 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 shadow-xs transition hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Actualizar
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="metrics-grid grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>APIs Operativas</span>
            <Server className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-extrabold text-slate-900">{kpis.upCount}</span>
            <span className="text-sm font-medium text-slate-400">/ {kpis.activeApis} activas</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {kpis.pausedCount > 0 ? `${kpis.pausedCount} pausada(s)` : `${kpis.totalApis} totales monitoreadas`}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Disponibilidad (24h)</span>
            <Activity className="h-4 w-4 text-indigo-600" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
            {kpis.uptime24h.toFixed(2)}%
          </div>
          <div className="mt-1 text-xs text-slate-500">Promedio de todas las APIs</div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Latencia Promedio</span>
            <Zap className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
            {kpis.avgLatency24h} <span className="text-sm font-semibold text-slate-400">ms</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">Últimas 24 horas</div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Incidentes Activos</span>
            <AlertTriangle className={`h-4 w-4 ${kpis.openIncidents > 0 ? 'text-rose-600' : 'text-slate-400'}`} />
          </div>
          <div
            className={`mt-2 text-2xl font-extrabold tabular-nums ${
              kpis.openIncidents > 0 ? 'text-rose-600' : 'text-slate-900'
            }`}
          >
            {kpis.openIncidents}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {kpis.openIncidents > 0 ? 'Requieren atención inmediata' : 'Sin interrupciones abiertas'}
          </div>
        </div>
      </div>

      <div className="services-heading"><div><h2>Servicios monitoreados</h2><p>{filteredApis.length} de {apis.length} APIs</p></div><div className="heartbeat-legend"><span><i className="bg-emerald-500" />Operativa</span><span><i className="bg-amber-400" />Degradada</span><span><i className="bg-rose-500" />Caída</span></div></div>
      {/* Filtros y búsqueda */}
      <div className="service-filters flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="relative flex-1 md:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            aria-label="Buscar APIs por nombre, URL o grupo"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar API por nombre, URL o grupo..."
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-sm outline-none transition focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filtrar por grupo"
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 outline-none focus:border-indigo-500"
          >
            <option value="all">Todos los grupos</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>

          <select
            aria-label="Filtrar por estado"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 outline-none focus:border-indigo-500"
          >
            <option value="all">Todos los estados</option>
            <option value="up">Operativas</option>
            <option value="degraded">Degradadas</option>
            <option value="down">Caídas</option>
            <option value="paused">Pausadas</option>
          </select>

          <button
            type="button"
            onClick={onGoToStats}
            className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
          >
            Ver reportes
          </button>
        </div>
      </div>

      {(search || groupFilter !== 'all' || statusFilter !== 'all') && <button type="button" className="text-sm font-semibold text-indigo-700 underline" onClick={() => { setSearch(''); setGroupFilter('all'); setStatusFilter('all'); }}>Limpiar filtros</button>}
      {/* Lista de APIs */}
      {filteredApis.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <Server className="mx-auto h-9 w-9 text-slate-300" />
          <h3 className="mt-3 text-sm font-semibold text-slate-700">No se encontraron APIs</h3>
          <p className="mt-1 text-xs text-slate-500">
            Ajusta los filtros de búsqueda o agrega una nueva API desde el panel Administrador.
          </p>
          {apis.length === 0 && onOpenAdmin && (
            <button
              onClick={onOpenAdmin}
              className="mt-4 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              Ir a Administración
            </button>
          )}
        </div>
      ) : (
        <div className="service-list space-y-4">
          {filteredApis.map((item) => (
            <div
              key={item.id}
              className="service-row rounded-2xl border border-slate-200 bg-white p-5 transition hover:border-slate-300"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-bold text-slate-900">{item.name}</h3>
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                      {item.group_name || 'General'}
                    </span>
                    {item.is_demo && (
                      <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                        Demo
                      </span>
                    )}
                    <StatusBadge status={item.enabled ? item.current_status : 'paused'} pulse />
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <MethodBadge method={item.method} />
                    <span className="truncate font-mono text-slate-600">{item.url}</span>
                  </div>
                  {item.description && <p className="mt-1.5 text-xs text-slate-500">{item.description}</p>}
                </div>

                <div className="grid grid-cols-3 gap-4 border-t border-slate-100 pt-3 text-left sm:border-t-0 sm:pt-0 sm:text-right">
                  <div>
                    <div className="text-[11px] font-medium text-slate-400">Uptime 24h</div>
                    <div className="text-sm font-bold text-slate-900 tabular-nums">
                      {item.uptime24h !== null ? `${item.uptime24h.toFixed(2)}%` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-slate-400">Latencia</div>
                    <div className="text-sm font-bold text-slate-900 tabular-nums">
                      {item.last_response_time_ms != null ? `${item.last_response_time_ms} ms` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-slate-400">Último HTTP</div>
                    <div className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                      {item.last_status_code ?? '—'}
                    </div>
                  </div>
                </div>
              </div>

              <HeartbeatBar checks={item.recentChecks} />

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <span>Últimas 30 revisiones (cada {item.interval_seconds}s). Navega con las flechas.</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  Última revisión: {formatRelativeTime(item.last_checked_at)}
                </span>
              </div>

              {item.enabled && item.last_error && (item.current_status === 'down' || item.current_status === 'degraded') && (
                <div
                  className={`mt-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                    item.current_status === 'down'
                      ? 'border-rose-200 bg-rose-50 text-rose-800'
                      : 'border-amber-200 bg-amber-50 text-amber-800'
                  }`}
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{item.last_error}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Incidentes recientes */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Historial de Incidentes Recientes</h2>
            <p className="text-xs text-slate-500">Últimas interrupciones detectadas y resueltas</p>
          </div>
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-600 tabular-nums">
            {recentIncidents.length}
          </span>
        </div>

        {recentIncidents.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-slate-500">
            No se han registrado incidentes en el historial reciente.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {recentIncidents.map((inc) => (
              <div key={inc.id} className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        inc.status === 'open'
                          ? 'bg-rose-100 text-rose-700'
                          : inc.resolution_type === 'partial_degraded'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-emerald-100 text-emerald-700'
                      }`}
                    >
                      {inc.status === 'open'
                        ? 'En curso'
                        : inc.resolution_type === 'partial_degraded'
                          ? 'Recup. parcial'
                          : 'Resuelto'}
                    </span>
                    <span className="text-sm font-semibold text-slate-900">{inc.api_name}</span>
                    <span className="text-xs text-slate-400">• {inc.group_name}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-600">{inc.failure_reason || 'Error de respuesta'}</p>
                </div>
                <div className="shrink-0 text-left text-xs text-slate-500 sm:text-right">
                  <div className="tabular-nums">{formatDateTime(inc.started_at)}</div>
                  <div className="mt-0.5 font-medium text-slate-700">
                    {inc.status === 'open'
                      ? 'Abierto actualmente'
                      : `Duración: ${formatDuration(inc.duration_seconds)}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
