import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Maximize2,
  Minimize2,
  Radio,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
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

const CRITICALITY_LABELS = {
  critical: 'Crítica',
  high: 'Alta',
  medium: 'Media',
  low: 'Baja',
};

function HeartbeatBar({ checks }) {
  const slots = 30;
  const padded = [];
  const list = Array.isArray(checks) ? checks : [];
  const padCount = Math.max(0, slots - list.length);
  for (let i = 0; i < padCount; i++) padded.push(null);
  list.slice(-slots).forEach((c) => padded.push(c));

  return (
    <div
      className="mt-3 flex items-center gap-[3px]"
      role="group"
      aria-label="Historial reciente de revisiones. Usa las flechas para consultar cada revisión."
    >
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
          <button
            type="button"
            tabIndex={idx === padded.length - 1 ? 0 : -1}
            onKeyDown={(event) => {
              const steps = { ArrowLeft: -1, ArrowRight: 1, Home: -30, End: 30 };
              if (!(event.key in steps)) return;
              event.preventDefault();
              const buttons = [...event.currentTarget.parentElement.querySelectorAll('button')];
              const next = Math.max(0, Math.min(buttons.length - 1, buttons.indexOf(event.currentTarget) + steps[event.key]));
              buttons.forEach((button, index) => (button.tabIndex = index === next ? 0 : -1));
              buttons[next]?.focus();
            }}
            aria-label={`${formatDateTime(item.checked_at)}: ${
              item.status === 'up' ? 'Operativa' : item.status === 'degraded' ? 'Degradada' : 'Caída'
            }, HTTP ${item.status_code || 'sin respuesta'}, ${item.response_time_ms ?? 0} ms${
              item.error_message ? `, ${item.error_message}` : ''
            }`}
            key={`${item.checked_at}-${idx}`}
            className="heartbeat-check group relative flex-1"
          >
            <div className={`h-7 w-full rounded-[3px] transition-transform hover:scale-y-110 ${color}`} />
            <div className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 hidden w-48 -translate-x-1/2 rounded-lg bg-slate-900 px-2.5 py-2 text-[11px] text-white shadow-xl group-hover:block group-focus:block">
              <div className="flex items-center justify-between font-semibold">
                <span>
                  {item.status === 'up' ? 'Operativa' : item.status === 'degraded' ? 'Degradada' : 'Caída'}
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

export default function StatusDashboard({ isAdmin = false, onGoToStats, onOpenAdmin, onInspectApi }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [envFilter, setEnvFilter] = useState('all');
  const [critFilter, setCritFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [nocMode, setNocMode] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [clockText, setClockText] = useState('');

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

  // Actualización inmediata por SSE cuando admin está autenticado (fallback 15s siempre activo)
  useEffect(() => {
    if (!isAdmin) {
      setSseConnected(false);
      return undefined;
    }
    let source;
    try {
      source = new EventSource('/api/admin/events', { withCredentials: true });
    } catch {
      return undefined;
    }
    source.onopen = () => setSseConnected(true);
    source.onerror = () => setSseConnected(false);

    const onUpdate = () => fetchOverview(false);
    ['check.completed', 'monitor.status_changed', 'incident.opened', 'incident.resolved', 'anomaly.detected', 'anomaly.resolved'].forEach((ev) => {
      source.addEventListener(ev, onUpdate);
    });

    return () => {
      source.close();
      setSseConnected(false);
    };
  }, [isAdmin, fetchOverview]);

  // Reloj en vivo para Modo NOC
  useEffect(() => {
    if (!nocMode) return undefined;
    const tz = data?.timezone || 'America/Mexico_City';
    const updateClock = () => {
      try {
        setClockText(
          new Date().toLocaleString('es-MX', {
            dateStyle: 'short',
            timeStyle: 'medium',
            timeZone: tz,
          })
        );
      } catch {
        setClockText(new Date().toLocaleTimeString('es-MX'));
      }
    };
    updateClock();
    const t = setInterval(updateClock, 1000);
    return () => clearInterval(t);
  }, [nocMode, data?.timezone]);

  useEffect(() => {
    if (!nocMode) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setNocMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nocMode]);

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

  const {
    globalStatus,
    kpis,
    groups,
    availabilityByGroup = [],
    apis,
    recentIncidents,
    openAnomalies = [],
    generatedAt,
    smtpMode,
    schedulerStale,
    timezone,
  } = data;

  const environments = Array.from(new Set(apis.map((a) => a.environment).filter(Boolean))).sort();
  const sslWarnings = apis.filter(
    (a) => a.last_tls?.applicable && ['warning', 'critical', 'invalid'].includes(a.last_tls.status)
  );
  const criticalAffected = apis.filter(
    (a) => a.enabled && a.criticality === 'critical' && (a.current_status === 'down' || a.current_status === 'degraded')
  );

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
          : globalStatus === 'stale'
            ? {
                cls: 'border-amber-300 bg-amber-50 text-amber-900',
                icon: <AlertTriangle className="h-7 w-7 text-amber-600" />,
                title: 'Datos posiblemente desactualizados',
                subtitle: 'No se han recibido comprobaciones recientes del monitor automático.',
              }
            : globalStatus === 'pending'
              ? {
                  cls: 'border-indigo-200 bg-indigo-50 text-indigo-900',
                  icon: <Clock className="h-7 w-7 text-indigo-600" />,
                  title: 'Monitores pendientes de primera revisión',
                  subtitle: `${kpis.pendingCount} API(s) aún sin resultados registrados.`,
                }
              : {
                  cls: 'border-slate-200 bg-white text-slate-800',
                  icon: <Server className="h-7 w-7 text-slate-400" />,
                  title: 'Aún no hay APIs registradas',
                  subtitle: 'Inicia sesión como administrador para agregar tu primera API.',
                };

  const filteredApis = apis.filter((a) => {
    if (groupFilter !== 'all' && a.group_name !== groupFilter) return false;
    if (envFilter !== 'all' && a.environment !== envFilter) return false;
    if (critFilter !== 'all' && a.criticality !== critFilter) return false;
    if (statusFilter !== 'all') {
      if (statusFilter === 'paused' && a.enabled) return false;
      if (statusFilter === 'stale' && !a.isStaleData) return false;
      if (statusFilter !== 'paused' && statusFilter !== 'stale' && (!a.enabled || a.current_status !== statusFilter)) {
        return false;
      }
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        a.name.toLowerCase().includes(q) ||
        a.url.toLowerCase().includes(q) ||
        (a.group_name || '').toLowerCase().includes(q) ||
        (a.environment || '').toLowerCase().includes(q) ||
        (a.owner || '').toLowerCase().includes(q) ||
        (a.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const hasFilters =
    search || groupFilter !== 'all' || envFilter !== 'all' || critFilter !== 'all' || statusFilter !== 'all';

  const containerCls = nocMode
    ? 'fixed inset-0 z-50 overflow-y-auto bg-slate-950 p-6 text-slate-100'
    : 'status-dashboard space-y-6';

  return (
    <div className={containerCls}>
      {/* Cabecera */}
      <div className={nocMode ? 'mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4' : 'page-heading'}>
        <div>
          <h1 className={nocMode ? 'text-2xl font-bold tracking-tight text-white' : ''}>
            {nocMode ? 'API Pulse — Modo NOC' : 'Panel de Estado'}
          </h1>
          <p className={nocMode ? 'mt-0.5 text-xs text-slate-400' : ''}>
            {nocMode
              ? `Vista de operación en alto contraste • Zona horaria: ${timezone || 'America/Mexico_City'}`
              : 'Disponibilidad, tiempos de respuesta e incidentes de tus APIs.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {nocMode && (
            <span className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-200 tabular-nums">
              {clockText}
            </span>
          )}
          <span className={nocMode ? 'inline-flex items-center gap-1.5 text-xs text-slate-300' : 'refresh-note'}>
            {sseConnected ? (
              <>
                <Radio className="h-3.5 w-3.5 text-emerald-500" />
                En vivo (SSE) + respaldo 15 s
              </>
            ) : (
              <>
                <span />
                Actualización cada 15 s
              </>
            )}
          </span>
          <button
            type="button"
            onClick={() => setNocMode((m) => !m)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
              nocMode
                ? 'border-slate-700 bg-slate-800 text-white hover:bg-slate-700'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {nocMode ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            {nocMode ? 'Salir NOC' : 'Modo NOC'}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          No se pudo actualizar el panel. Se muestran los últimos datos recibidos.{' '}
          <button type="button" className="font-semibold underline" onClick={() => fetchOverview(true)} disabled={refreshing}>
            Reintentar
          </button>
        </div>
      )}

      {(schedulerStale || kpis.staleApisCount > 0) && (
        <div role="alert" className="mb-4 flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            {schedulerStale
              ? 'El monitor automático no reporta actividad reciente. Los estados mostrados pueden estar desactualizados.'
              : `${kpis.staleApisCount} API(s) no registran comprobaciones recientes (Sin datos recientes).`}
          </span>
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
      <div className={nocMode ? 'my-6 grid grid-cols-2 gap-4 lg:grid-cols-4' : 'metrics-grid grid grid-cols-2 gap-4 lg:grid-cols-4'}>
        <div className={nocMode ? 'rounded-xl border border-slate-800 bg-slate-900 p-4' : 'rounded-2xl border border-slate-200 bg-white p-4 shadow-xs'}>
          <div className="flex items-center justify-between text-xs font-semibold opacity-75">
            <span>APIs Operativas</span>
            <Server className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className={nocMode ? 'text-2xl font-extrabold text-white' : 'text-2xl font-extrabold text-slate-900'}>{kpis.upCount}</span>
            <span className="text-sm font-medium opacity-60">/ {kpis.activeApis} activas</span>
          </div>
          <div className="mt-1 text-xs opacity-70">
            {kpis.pausedCount > 0 ? `${kpis.pausedCount} pausada(s)` : `${kpis.totalApis} totales monitoreadas`}
          </div>
        </div>

        <div className={nocMode ? 'rounded-xl border border-slate-800 bg-slate-900 p-4' : 'rounded-2xl border border-slate-200 bg-white p-4 shadow-xs'}>
          <div className="flex items-center justify-between text-xs font-semibold opacity-75">
            <span>Disponibilidad (24h)</span>
            <Activity className="h-4 w-4 text-indigo-400" />
          </div>
          <div className={nocMode ? 'mt-2 text-2xl font-extrabold text-white tabular-nums' : 'mt-2 text-2xl font-extrabold text-slate-900 tabular-nums'}>
            {kpis.uptime24h !== null ? `${kpis.uptime24h.toFixed(2)}%` : 'N/A'}
          </div>
          <div className="mt-1 text-xs opacity-70">Basado en checks sintéticos</div>
        </div>

        <div className={nocMode ? 'rounded-xl border border-slate-800 bg-slate-900 p-4' : 'rounded-2xl border border-slate-200 bg-white p-4 shadow-xs'}>
          <div className="flex items-center justify-between text-xs font-semibold opacity-75">
            <span>Latencia Promedio</span>
            <Zap className="h-4 w-4 text-amber-400" />
          </div>
          <div className={nocMode ? 'mt-2 text-2xl font-extrabold text-white tabular-nums' : 'mt-2 text-2xl font-extrabold text-slate-900 tabular-nums'}>
            {kpis.avgLatency24h !== null ? (
              <>
                {kpis.avgLatency24h} <span className="text-sm font-semibold opacity-60">ms</span>
              </>
            ) : (
              'N/A'
            )}
          </div>
          <div className="mt-1 text-xs opacity-70">Últimas 24 horas</div>
        </div>

        <div className={nocMode ? 'rounded-xl border border-slate-800 bg-slate-900 p-4' : 'rounded-2xl border border-slate-200 bg-white p-4 shadow-xs'}>
          <div className="flex items-center justify-between text-xs font-semibold opacity-75">
            <span>Incidentes / Anomalías</span>
            <AlertTriangle className={`h-4 w-4 ${kpis.openIncidents > 0 || kpis.activeAnomalyCount > 0 ? 'text-rose-500' : 'opacity-50'}`} />
          </div>
          <div className={`mt-2 text-2xl font-extrabold tabular-nums ${kpis.openIncidents > 0 ? 'text-rose-500' : nocMode ? 'text-white' : 'text-slate-900'}`}>
            {kpis.openIncidents}
          </div>
          <div className="mt-1 text-xs opacity-70">
            {kpis.activeAnomalyCount > 0
              ? `${kpis.activeAnomalyCount} anomalía(s) de latencia`
              : kpis.openIncidents > 0
                ? 'Requieren atención'
                : 'Sin interrupciones abiertas'}
          </div>
        </div>
      </div>

      {/* Bloques operativos NOC: críticos, grupos y SSL */}
      {nocMode && (
        <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 text-xs">
            <h3 className="font-bold text-slate-200">Servicios críticos afectados</h3>
            {criticalAffected.length === 0 ? (
              <p className="mt-2 text-emerald-400">Ningún servicio crítico afectado.</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {criticalAffected.map((a) => (
                  <li key={a.id} className="flex items-center justify-between text-rose-300">
                    <span>{a.name}</span>
                    <span className="font-mono uppercase">{a.current_status}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 text-xs">
            <h3 className="font-bold text-slate-200">Disponibilidad por grupo (24h)</h3>
            <ul className="mt-2 space-y-1.5">
              {availabilityByGroup.map((g) => (
                <li key={g.group} className="flex items-center justify-between">
                  <span className="text-slate-300">{g.group}</span>
                  <span className="font-mono font-semibold text-white tabular-nums">
                    {g.uptime24h !== null ? `${g.uptime24h.toFixed(2)}%` : 'N/A'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 text-xs">
            <h3 className="font-bold text-slate-200">Certificados TLS por revisar</h3>
            {sslWarnings.length === 0 ? (
              <p className="mt-2 flex items-center gap-1.5 text-emerald-400">
                <ShieldCheck className="h-4 w-4" /> Sin alertas de vencimiento SSL.
              </p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {sslWarnings.map((a) => (
                  <li key={a.id} className="flex items-center justify-between text-amber-300">
                    <span>{a.name}</span>
                    <span className="font-mono">
                      {a.last_tls.valid ? `${a.last_tls.daysRemaining} d` : 'Inválido'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Anomalías activas */}
      {openAnomalies.length > 0 && (
        <div className={`mb-4 rounded-xl border p-4 text-xs ${nocMode ? 'border-amber-700 bg-amber-950/60 text-amber-200' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
          <div className="mb-1.5 flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4" />
            Anomalías estadísticas de latencia detectadas ({openAnomalies.length})
          </div>
          <ul className="space-y-1">
            {openAnomalies.map((an) => (
              <li key={an.id} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong>{an.api_name}:</strong> {an.rule_explanation}
                </span>
                {isAdmin && onInspectApi && (
                  <button
                    type="button"
                    onClick={() => { setNocMode(false); onInspectApi(an.api_id); }}
                    className="font-semibold underline"
                  >
                    Inspeccionar
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!nocMode && (
        <>
          <div className="services-heading">
            <div>
              <h2>Servicios monitoreados</h2>
              <p>
                {filteredApis.length} de {apis.length} APIs
              </p>
            </div>
            <div className="heartbeat-legend">
              <span><i className="bg-emerald-500" />Operativa</span>
              <span><i className="bg-amber-400" />Degradada</span>
              <span><i className="bg-rose-500" />Caída</span>
            </div>
          </div>

          {/* Filtros extendidos */}
          <div className="service-filters flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="relative flex-1 md:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                aria-label="Buscar APIs por nombre, URL, grupo, propietario o etiqueta"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar API, grupo, ambiente o etiqueta..."
                className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-sm outline-none transition focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filtrar por grupo"
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
              >
                <option value="all">Todos los grupos</option>
                {groups.map((g) => (
                  <option key={g} value={g}>{g}</option>
                ))}
              </select>

              {environments.length > 1 && (
                <select
                  aria-label="Filtrar por ambiente"
                  value={envFilter}
                  onChange={(e) => setEnvFilter(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
                >
                  <option value="all">Todos los ambientes</option>
                  {environments.map((env) => (
                    <option key={env} value={env}>{env}</option>
                  ))}
                </select>
              )}

              <select
                aria-label="Filtrar por criticidad"
                value={critFilter}
                onChange={(e) => setCritFilter(e.target.value)}
                className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
              >
                <option value="all">Todas las criticidades</option>
                <option value="critical">Crítica</option>
                <option value="high">Alta</option>
                <option value="medium">Media</option>
                <option value="low">Baja</option>
              </select>

              <select
                aria-label="Filtrar por estado"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
              >
                <option value="all">Todos los estados</option>
                <option value="up">Operativas</option>
                <option value="degraded">Degradadas</option>
                <option value="down">Caídas</option>
                <option value="stale">Sin datos recientes</option>
                <option value="pending">Sin revisar</option>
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

          {hasFilters && (
            <button
              type="button"
              className="text-sm font-semibold text-indigo-700 underline"
              onClick={() => {
                setSearch('');
                setGroupFilter('all');
                setEnvFilter('all');
                setCritFilter('all');
                setStatusFilter('all');
              }}
            >
              Limpiar filtros
            </button>
          )}
        </>
      )}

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
        <div className={nocMode ? 'grid grid-cols-1 gap-4 md:grid-cols-2' : 'service-list space-y-4'}>
          {filteredApis.map((item) => (
            <div
              key={item.id}
              className={
                nocMode
                  ? 'rounded-xl border border-slate-800 bg-slate-900 p-4'
                  : 'service-row rounded-2xl border border-slate-200 bg-white p-5 transition hover:border-slate-300'
              }
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className={nocMode ? 'text-base font-bold text-white' : 'text-base font-bold text-slate-900'}>
                      {item.name}
                    </h3>
                    <span className={nocMode ? 'rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300' : 'rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600'}>
                      {item.group_name || 'General'}
                    </span>
                    {item.criticality === 'critical' && (
                      <span className="rounded-md bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                        {CRITICALITY_LABELS.critical}
                      </span>
                    )}
                    {item.is_demo && (
                      <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                        Demo
                      </span>
                    )}
                    <StatusBadge status={item.enabled ? item.current_status : 'paused'} pulse />
                    {item.isStaleData && (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                        Sin datos recientes
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <MethodBadge method={item.method} />
                    <span className={`truncate font-mono ${nocMode ? 'text-slate-300' : 'text-slate-600'}`}>{item.url}</span>
                    {item.last_tls?.applicable && item.last_tls.status !== 'not_applicable' && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          item.last_tls.status === 'ok'
                            ? 'bg-emerald-50 text-emerald-700'
                            : item.last_tls.status === 'warning'
                              ? 'bg-amber-50 text-amber-800'
                              : 'bg-rose-50 text-rose-700'
                        }`}
                      >
                        SSL {item.last_tls.valid ? `${item.last_tls.daysRemaining ?? '?'}d` : 'inválido'}
                      </span>
                    )}
                  </div>
                  {item.description && !nocMode && <p className="mt-1.5 text-xs text-slate-500">{item.description}</p>}
                </div>

                <div className="flex flex-col items-start gap-2 sm:items-end">
                  <div className="grid grid-cols-3 gap-4 text-left sm:text-right">
                    <div>
                      <div className="text-[11px] font-medium opacity-60">Uptime 24h</div>
                      <div className={`text-sm font-bold tabular-nums ${nocMode ? 'text-white' : 'text-slate-900'}`}>
                        {item.uptime24h !== null ? `${item.uptime24h.toFixed(2)}%` : 'N/A'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium opacity-60">Latencia</div>
                      <div className={`text-sm font-bold tabular-nums ${nocMode ? 'text-white' : 'text-slate-900'}`}>
                        {item.last_response_time_ms != null ? `${item.last_response_time_ms} ms` : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium opacity-60">Último HTTP</div>
                      <div className={`font-mono text-sm font-bold tabular-nums ${nocMode ? 'text-white' : 'text-slate-900'}`}>
                        {item.last_status_code ?? '—'}
                      </div>
                    </div>
                  </div>
                  {isAdmin && onInspectApi && !nocMode && (
                    <button
                      type="button"
                      onClick={() => onInspectApi(item.id)}
                      className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                    >
                      Inspeccionar
                    </button>
                  )}
                </div>
              </div>

              <HeartbeatBar checks={item.recentChecks} />

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] opacity-60">
                <span>Últimas 30 revisiones (cada {item.interval_seconds}s).</span>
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
      {!nocMode && (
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
      )}
    </div>
  );
}
