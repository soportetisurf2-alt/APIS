import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api.js';
import { MethodBadge, StatusBadge, formatDateTime, formatRelativeTime } from './StatusBadge.jsx';

const ERROR_CATEGORY_LABELS = {
  none: 'Sin error',
  dns: 'DNS',
  connection: 'Conexión',
  tls: 'TLS / SSL',
  timeout: 'Timeout',
  http_status: 'HTTP inesperado',
  content: 'Contenido inválido',
  size_limit: 'Límite de tamaño',
  policy: 'Política SSRF / Método',
  internal: 'Error interno',
};

const CRITICALITY_LABELS = {
  critical: { label: 'Crítica', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  high: { label: 'Alta', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  medium: { label: 'Media', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  low: { label: 'Baja', cls: 'bg-slate-50 text-slate-600 border-slate-200' },
};

function TimingWaterfall({ timings, isHttps }) {
  if (!timings) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-xs text-slate-500">
        No disponible para esta ejecución (check histórico previo a la instrumentación o sin respuesta).
      </div>
    );
  }

  const rows = [
    { key: 'dnsMs', label: 'DNS', color: 'bg-sky-500', notApplicableLabel: 'No aplica (IP / mock local)' },
    { key: 'tcpMs', label: 'TCP', color: 'bg-indigo-500', notApplicableLabel: timings.reusedConnection ? 'Conexión reutilizada' : 'No disponible' },
    { key: 'tlsMs', label: 'TLS / SSL', color: 'bg-violet-500', notApplicableLabel: isHttps ? (timings.reusedConnection ? 'Conexión reutilizada' : 'No disponible') : 'No aplica (HTTP)' },
    { key: 'ttfbMs', label: 'Espera (TTFB)', color: 'bg-amber-500', notApplicableLabel: 'No disponible' },
    { key: 'downloadMs', label: 'Descarga', color: 'bg-emerald-500', notApplicableLabel: 'No disponible' },
  ];

  const maxTotal = Math.max(
    Number(timings.totalMs) || 0,
    rows.reduce((s, r) => s + (typeof timings[r.key] === 'number' ? timings[r.key] : 0), 0),
    1
  );

  let offsetPct = 0;

  return (
    <div className="space-y-2.5">
      {rows.map((r) => {
        const val = timings[r.key];
        const hasVal = typeof val === 'number' && Number.isFinite(val);
        const widthPct = hasVal ? Math.max(1.5, (val / maxTotal) * 100) : 0;
        const leftPct = offsetPct;
        if (hasVal) offsetPct = Math.min(98, offsetPct + (val / maxTotal) * 100);

        return (
          <div key={r.key} className="grid grid-cols-12 items-center gap-2 text-xs">
            <div className="col-span-3 font-medium text-slate-700">{r.label}</div>
            <div className="col-span-6">
              {hasVal ? (
                <div className="relative h-4 w-full overflow-hidden rounded bg-slate-100">
                  <div
                    className={`absolute top-0 bottom-0 rounded ${r.color}`}
                    style={{ left: `${Math.min(leftPct, 98.5)}%`, width: `${Math.min(widthPct, 100 - Math.min(leftPct, 98.5))}%` }}
                  />
                </div>
              ) : (
                <span className="text-[11px] text-slate-400">{r.notApplicableLabel}</span>
              )}
            </div>
            <div className="col-span-3 text-right font-mono text-[11px] text-slate-700 tabular-nums">
              {hasVal ? `${val.toFixed(1)} ms` : '—'}
            </div>
          </div>
        );
      })}
      <div className="grid grid-cols-12 items-center gap-2 border-t border-slate-200 pt-2 text-xs font-semibold">
        <div className="col-span-3 text-slate-900">Total medido</div>
        <div className="col-span-6 text-[11px] font-normal text-slate-500">
          {timings.reusedConnection ? 'Conexión reutilizada' : 'Conexión nueva'} • Solo fases instrumentadas
        </div>
        <div className="col-span-3 text-right font-mono text-slate-900 tabular-nums">
          {typeof timings.totalMs === 'number' ? `${timings.totalMs.toFixed(1)} ms` : '—'}
        </div>
      </div>
    </div>
  );
}

function TlsCard({ tls, isHttps, warnDays = 30, criticalDays = 7 }) {
  if (!isHttps || !tls || !tls.applicable) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
        <div className="font-bold text-slate-800">Certificado TLS / SSL</div>
        <p className="mt-1">No aplica (el endpoint utiliza HTTP sin cifrado TLS).</p>
      </div>
    );
  }

  const days = typeof tls.daysRemaining === 'number' ? tls.daysRemaining : null;
  const status = !tls.valid
    ? { label: 'Inválido', cls: 'border-rose-200 bg-rose-50 text-rose-800', icon: ShieldAlert }
    : days !== null && days <= criticalDays
      ? { label: `Crítico (${days} d)`, cls: 'border-rose-200 bg-rose-50 text-rose-800', icon: ShieldAlert }
      : days !== null && days <= warnDays
        ? { label: `Próximo a vencer (${days} d)`, cls: 'border-amber-200 bg-amber-50 text-amber-800', icon: AlertTriangle }
        : { label: days !== null ? `Válido (${days} d)` : 'Válido', cls: 'border-emerald-200 bg-emerald-50 text-emerald-800', icon: ShieldCheck };

  const Icon = status.icon;

  return (
    <div className={`rounded-xl border p-4 text-xs ${status.cls}`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-bold">
          <Icon className="h-4 w-4" />
          Certificado TLS / SSL
        </div>
        <span className="rounded-full border border-current/20 bg-white/70 px-2 py-0.5 text-[11px] font-semibold">
          {status.label}
        </span>
      </div>
      <dl className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        <div>
          <dt className="text-[11px] opacity-75">CN / Sujeto</dt>
          <dd className="font-mono font-medium">{tls.subjectCN || '—'}</dd>
        </div>
        <div>
          <dt className="text-[11px] opacity-75">Emisor</dt>
          <dd className="font-medium">{tls.issuer || '—'}</dd>
        </div>
        <div>
          <dt className="text-[11px] opacity-75">Expira el</dt>
          <dd className="tabular-nums">{tls.validTo ? formatDateTime(tls.validTo) : '—'}</dd>
        </div>
        <div>
          <dt className="text-[11px] opacity-75">Protocolo</dt>
          <dd className="font-mono">{tls.protocol || '—'}</dd>
        </div>
      </dl>
      {tls.error && <p className="mt-2 font-medium">Error TLS: {tls.error}</p>}
    </div>
  );
}

export default function ApiInspector({ apiId, onBack }) {
  const [detail, setDetail] = useState(null);
  const [diagnostics, setDiagnostics] = useState(null);
  const [diagRange, setDiagRange] = useState('24h');
  const [checksData, setChecksData] = useState({ checks: [], total: 0, limit: 20, offset: 0 });
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [selectedCheck, setSelectedCheck] = useState(null);

  // Filtros de historial
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [codeFilter, setCodeFilter] = useState('');
  const [originFilter, setOriginFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = 20;

  const loadAll = useCallback(async () => {
    try {
      const [det, diag, chk] = await Promise.all([
        api.getApiDetail(apiId),
        api.getApiDiagnostics(apiId, diagRange),
        api.getApiChecks(apiId, {
          limit,
          offset,
          status: statusFilter,
          errorCategory: categoryFilter,
          statusCode: codeFilter,
          origin: originFilter,
        }),
      ]);
      setDetail(det);
      setDiagnostics(diag);
      setChecksData(chk);
      setError('');
    } catch (err) {
      setError(err.message || 'No se pudo cargar el inspector de la API.');
    } finally {
      setLoading(false);
    }
  }, [apiId, diagRange, offset, statusFilter, categoryFilter, codeFilter, originFilter]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleCheckNow() {
    setChecking(true);
    try {
      await api.checkApiNow(apiId);
      await loadAll();
    } catch (err) {
      setError(err.message);
    } finally {
      setChecking(false);
    }
  }

  if (loading) {
    return (
      <div role="status" className="flex min-h-[300px] items-center justify-center gap-2 text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
        Cargando diagnóstico de la API...
      </div>
    );
  }

  if (error && !detail) {
    return (
      <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-rose-900">
        <p className="font-semibold">No se pudo cargar el Inspector</p>
        <p className="mt-1 text-sm">{error}</p>
        <button
          type="button"
          onClick={onBack}
          className="mt-4 rounded-xl border border-rose-300 bg-white px-4 py-2 text-xs font-semibold text-rose-800"
        >
          Volver
        </button>
      </div>
    );
  }

  const item = detail.api;
  const isHttps = String(item.url || '').toLowerCase().startsWith('https://');
  const crit = CRITICALITY_LABELS[item.criticality] || CRITICALITY_LABELS.medium;
  const latestMeasuredCheck = (checksData.checks || []).find((c) => c.timings);
  const slo = diagnostics?.slo;

  return (
    <div className="space-y-6">
      {/* Navegación superior */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <ArrowLeft className="h-4 w-4" />
          Volver
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Actualizar
          </button>
          {!item.archived_at && (
            <button
              type="button"
              onClick={handleCheckNow}
              disabled={checking}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
              Probar ahora
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          {error}
        </div>
      )}

      {/* Encabezado de la API */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-slate-900">{item.name}</h1>
              <StatusBadge status={item.enabled && !item.archived_at ? item.current_status : 'paused'} pulse />
              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${crit.cls}`}>
                Criticidad: {crit.label}
              </span>
              {item.is_demo && (
                <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                  Demo
                </span>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-600">
              <MethodBadge method={item.method} />
              <span className="break-all font-mono">{item.url}</span>
            </div>
            {item.description && <p className="mt-1.5 text-xs text-slate-500">{item.description}</p>}
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
            <div>
              <div className="text-slate-400">Grupo / Ambiente</div>
              <div className="font-semibold text-slate-800">{item.group_name} / {item.environment}</div>
            </div>
            <div>
              <div className="text-slate-400">Propietario</div>
              <div className="font-semibold text-slate-800">{item.owner || 'Sin asignar'}</div>
            </div>
            <div>
              <div className="text-slate-400">Frecuencia / Timeout</div>
              <div className="font-semibold text-slate-800 tabular-nums">{item.interval_seconds}s / {item.timeout_ms} ms</div>
            </div>
            <div>
              <div className="text-slate-400">Última revisión</div>
              <div className="font-medium text-slate-700">{formatRelativeTime(item.last_checked_at)}</div>
            </div>
            <div>
              <div className="text-slate-400">Próxima revisión</div>
              <div className="font-medium text-slate-700">
                {item.next_check_at ? formatDateTime(item.next_check_at) : '—'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Validación esperada</div>
              <div className="font-mono text-slate-700">HTTP {item.expected_status_codes}</div>
            </div>
          </div>
        </div>
        {Array.isArray(item.tags) && item.tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {item.tags.map((t) => (
              <span key={t} className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                #{t}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Anomalía activa */}
      {detail.activeAnomaly && (
        <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            Anomalía estadística de latencia activa ({detail.activeAnomaly.severity === 'critical' ? 'Crítica' : 'Advertencia'})
          </div>
          <p className="mt-1">{detail.activeAnomaly.rule_explanation}</p>
        </div>
      )}

      {/* Métricas SLO y Resumen Técnico */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold text-slate-900">Diagnóstico técnico y SLO</h2>
        <div className="flex gap-1">
          {['24h', '7d', '30d'].map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={diagRange === r}
              onClick={() => setDiagRange(r)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                diagRange === r ? 'bg-indigo-600 text-white' : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Disponibilidad (checks)</div>
          <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {slo?.uptimePctNullable != null ? `${slo.uptimePctNullable.toFixed(2)}%` : 'N/A'}
          </div>
          <div className="text-[11px] text-slate-500">SLO objetivo: {slo?.sloTargetPct ?? item.slo_target_pct}%</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Presupuesto error rest.</div>
          <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {slo?.errorBudgetRemainingPct != null ? `${slo.errorBudgetRemainingPct.toFixed(1)}%` : 'N/A'}
          </div>
          <div className="text-[11px] text-slate-500">Disp. por tiempo: {slo?.timeBasedAvailabilityPct ?? 100}%</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Latencia P50 / P95</div>
          <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {slo?.p50LatencyMs != null ? `${slo.p50LatencyMs}` : 'N/A'}
            <span className="text-sm font-medium text-slate-400"> / {slo?.p95LatencyMs != null ? `${slo.p95LatencyMs} ms` : 'N/A'}</span>
          </div>
          <div className="text-[11px] text-slate-500">P99: {slo?.p99LatencyMs != null ? `${slo.p99LatencyMs} ms` : 'N/A'} ({slo?.latencySampleCount ?? 0} m.)</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Cobertura</div>
          <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {slo?.coveragePct != null ? `${slo.coveragePct.toFixed(1)}%` : 'N/A'}
          </div>
          <div className="text-[11px] text-slate-500">{slo?.totalChecks ?? 0} revisiones en {diagRange}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Errores (fallos)</div>
          <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">{slo?.downChecks ?? 0}</div>
          <div className="text-[11px] text-slate-500">
            {diagnostics?.errorCategories?.length
              ? diagnostics.errorCategories.map((e) => `${ERROR_CATEGORY_LABELS[e.error_category] || e.error_category}: ${e.count}`).join(' • ')
              : 'Sin fallos en ventana'}
          </div>
        </div>
      </div>

      {/* Waterfall última medición + TLS */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Desglose de última solicitud medida</h3>
              <p className="text-xs text-slate-500">
                {latestMeasuredCheck ? formatDateTime(latestMeasuredCheck.checked_at) : 'Sin mediciones instrumentadas'}
              </p>
            </div>
            {latestMeasuredCheck?.http_version && (
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                HTTP/{latestMeasuredCheck.http_version}
              </span>
            )}
          </div>
          <TimingWaterfall timings={latestMeasuredCheck?.timings || null} isHttps={isHttps} />
        </div>

        <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5">
          <h3 className="text-sm font-bold text-slate-900">Seguridad TLS y fases medidas ({diagRange})</h3>
          <TlsCard
            tls={diagnostics?.tls}
            isHttps={isHttps}
            warnDays={item.ssl_warn_days}
            criticalDays={item.ssl_critical_days}
          />
          {diagnostics?.timingSamples > 0 && (
            <div className="grid grid-cols-3 gap-2 text-xs">
              {['dnsMs', 'tcpMs', 'tlsMs', 'ttfbMs', 'downloadMs', 'totalMs'].map((k) => {
                const label = { dnsMs: 'DNS', tcpMs: 'TCP', tlsMs: 'TLS', ttfbMs: 'TTFB', downloadMs: 'Descarga', totalMs: 'Total' }[k];
                const data = diagnostics.timingSummary?.[k];
                return (
                  <div key={k} className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                    <div className="text-[11px] text-slate-500">{label}</div>
                    <div className="mt-0.5 font-mono font-semibold text-slate-800 tabular-nums">
                      {data ? `P95 ${data.p95Ms} ms` : 'N/A'}
                    </div>
                    {data && <div className="text-[10px] text-slate-400">Prom {data.avgMs} ms ({data.samples})</div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Historial paginado de checks */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <div className="flex flex-col gap-3 border-b border-slate-100 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Historial detallado de ejecuciones</h2>
            <p className="text-xs text-slate-500">{checksData.total.toLocaleString('es-MX')} registro(s) encontrado(s)</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filtrar por estado"
              value={statusFilter}
              onChange={(e) => { setStatusFilter(e.target.value); setOffset(0); }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="">Todos los estados</option>
              <option value="up">Operativa</option>
              <option value="degraded">Degradada</option>
              <option value="down">Caída</option>
            </select>
            <select
              aria-label="Filtrar por categoría de error"
              value={categoryFilter}
              onChange={(e) => { setCategoryFilter(e.target.value); setOffset(0); }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="">Todas las categorías</option>
              {Object.entries(ERROR_CATEGORY_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
            <select
              aria-label="Filtrar por origen"
              value={originFilter}
              onChange={(e) => { setOriginFilter(e.target.value); setOffset(0); }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="">Todos los orígenes</option>
              <option value="scheduler">Monitor automático</option>
              <option value="manual">Check manual</option>
              <option value="demo">Demo</option>
            </select>
            <input
              type="number"
              aria-label="Filtrar por código HTTP"
              placeholder="HTTP ej. 503"
              value={codeFilter}
              onChange={(e) => { setCodeFilter(e.target.value); setOffset(0); }}
              className="w-28 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Fecha</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">HTTP</th>
                <th className="px-4 py-3">Latencia</th>
                <th className="px-4 py-3">Categoría</th>
                <th className="px-4 py-3">Origen</th>
                <th className="px-4 py-3 text-right">Detalle</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {checksData.checks.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    Sin registros para los filtros seleccionados.
                  </td>
                </tr>
              ) : (
                checksData.checks.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50/70">
                    <td className="whitespace-nowrap px-4 py-2.5 text-slate-600 tabular-nums">{formatDateTime(c.checked_at)}</td>
                    <td className="px-4 py-2.5"><StatusBadge status={c.status} /></td>
                    <td className="px-4 py-2.5 font-mono text-slate-800">{c.status_code ?? '—'}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-700 tabular-nums">{c.response_time_ms != null ? `${c.response_time_ms} ms` : '—'}</td>
                    <td className="px-4 py-2.5 text-slate-600">{ERROR_CATEGORY_LABELS[c.error_category] || c.error_category}</td>
                    <td className="px-4 py-2.5 text-slate-500">{c.origin}</td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedCheck(c)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Ver
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-xs text-slate-600">
          <span className="tabular-nums">
            Mostrando {checksData.total === 0 ? 0 : offset + 1}–{Math.min(offset + limit, checksData.total)} de {checksData.total}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - limit))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Anterior
            </button>
            <button
              type="button"
              disabled={offset + limit >= checksData.total}
              onClick={() => setOffset(offset + limit)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold disabled:opacity-40"
            >
              Siguiente <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Modal detalle de ejecución */}
      {selectedCheck && (
        <Modal onClose={() => setSelectedCheck(null)} label="Detalle de ejecución">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Ejecución #{selectedCheck.id}</h3>
                <p className="text-xs text-slate-500">{formatDateTime(selectedCheck.checked_at)} • Origen: {selectedCheck.origin}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedCheck(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X aria-label="Cerrar ventana" className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-4 overflow-y-auto p-6 text-xs">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-400">Estado</div>
                  <div className="mt-1"><StatusBadge status={selectedCheck.status} /></div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-400">Código HTTP</div>
                  <div className="mt-1 font-mono font-bold text-slate-900">{selectedCheck.status_code ?? 'Sin respuesta'}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-400">Tamaño</div>
                  <div className="mt-1 font-mono text-slate-800">{selectedCheck.response_bytes ?? '—'} bytes</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-400">Redirecciones</div>
                  <div className="mt-1 font-mono text-slate-800">{selectedCheck.redirect_count ?? 0}</div>
                </div>
              </div>
              {selectedCheck.error_message && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800">
                  <div className="font-semibold">{ERROR_CATEGORY_LABELS[selectedCheck.error_category] || selectedCheck.error_category}</div>
                  <p className="mt-0.5">{selectedCheck.error_message}</p>
                </div>
              )}
              <div>
                <h4 className="mb-2 font-bold text-slate-800">Desglose de tiempos</h4>
                <TimingWaterfall timings={selectedCheck.timings} isHttps={isHttps} />
              </div>
              <TlsCard tls={selectedCheck.tls} isHttps={isHttps} warnDays={item.ssl_warn_days} criticalDays={item.ssl_critical_days} />
              {selectedCheck.response_snippet && (
                <div>
                  <h4 className="mb-1 font-bold text-slate-800">Fragmento sanitizado</h4>
                  <pre className="max-h-36 overflow-auto rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-100">
                    {selectedCheck.response_snippet}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
