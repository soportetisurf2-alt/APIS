import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Download,
  Loader2,
  Printer,
  RefreshCw,
  Timer,
} from 'lucide-react';
import { api } from '../api.js';
import { MethodBadge, SlaBadge, formatDateTime, formatDuration } from './StatusBadge.jsx';

function toLocalInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export default function StatsReports() {
  const [range, setRange] = useState('7d');
  const [fromCustom, setFromCustom] = useState(() =>
    toLocalInputValue(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
  );
  const [toCustom, setToCustom] = useState(() => toLocalInputValue(new Date()));
  const [apiId, setApiId] = useState('all');
  const [group, setGroup] = useState('all');
  const [reportMode, setReportMode] = useState('executive');
  const [allApis, setAllApis] = useState([]);

  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  const [appliedParams, setAppliedParams] = useState(null);

  const buildParams = useCallback(() => {
    const params = { range, apiId, group };
    if (range === 'custom') {
      if (fromCustom) params.from = new Date(fromCustom).toISOString();
      if (toCustom) params.to = new Date(toCustom).toISOString();
    }
    return params;
  }, [range, fromCustom, toCustom, apiId, group]);

  const loadStats = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      if (range === 'custom' && (!fromCustom || !toCustom || new Date(fromCustom) >= new Date(toCustom))) throw new Error('Selecciona una fecha de inicio anterior a la fecha de fin.');
      const params = buildParams();
      const data = await api.getStats(params);
      if (id !== requestId.current) return;
      setStats(data);
      setAppliedParams(params);
    } catch (err) {
      if (id === requestId.current) setError(err.message || 'No se pudieron calcular las estadísticas.');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [buildParams, range, fromCustom, toCustom]);

  useEffect(() => {
    api
      .getOverview()
      .then((res) => setAllApis(res.apis || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (range !== 'custom') {
      loadStats();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, apiId, group]);



  function handleExportCsv() {
    const url = api.getStatsCsvUrl({ ...appliedParams, from: stats.period.from, to: stats.period.to, range: "custom" });
    window.open(url, '_blank', 'noopener');
  }

  function handlePrint() {
    window.print();
  }

  const presets = [
    { id: '24h', label: '24 horas' },
    { id: '7d', label: '7 días' },
    { id: '30d', label: '30 días' },
    { id: 'custom', label: 'Personalizado' },
  ];

  const selectedApiName =
    (appliedParams?.apiId || 'all') === 'all' ? 'Todas las APIs' : allApis.find((a) => String(a.id) === String(appliedParams?.apiId))?.name || `API #${appliedParams?.apiId}`;

  return (
    <div className="reports-page space-y-6">
      {/* Encabezado visible solo al imprimir/PDF */}
      <div className="print-only hidden border-b border-slate-300 pb-4">
        <h1 className="text-2xl font-extrabold text-slate-900">Reporte de Estadísticas y SLA — API Pulse</h1>
        <p className="mt-1 text-xs text-slate-600">
          Generado el {formatDateTime(new Date().toISOString())} • Filtro API: {selectedApiName} • Grupo:{' '}
          {!appliedParams?.group || appliedParams.group === 'all' ? 'Todos' : appliedParams.group}
        </p>
        {stats && (
          <p className="mt-0.5 text-xs text-slate-600">
            Periodo analizado: {formatDateTime(stats.period.from)} — {formatDateTime(stats.period.to)}
          </p>
        )}
      </div>

      {/* Barra generadora de estadísticas y reportes */}
      <div className="no-print rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5 text-indigo-600" />
              <h1 className="text-lg font-bold text-slate-900">Generador de Estadísticas y Reportes</h1>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Filtra por rango de fechas, API o grupo para analizar disponibilidad, latencia, tasa de errores e incidentes.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-xs">
              <button
                type="button"
                aria-pressed={reportMode === 'executive'}
                onClick={() => setReportMode('executive')}
                className={`rounded-lg px-3 py-1.5 font-semibold ${reportMode === 'executive' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
              >
                Ejecutivo
              </button>
              <button
                type="button"
                aria-pressed={reportMode === 'technical'}
                onClick={() => setReportMode('technical')}
                className={`rounded-lg px-3 py-1.5 font-semibold ${reportMode === 'technical' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
              >
                Técnico
              </button>
            </div>
            <button
              type="button"
              onClick={loadStats}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-60"
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Generar Estadísticas
            </button>
            <button
              type="button"
              disabled={loading || !stats || !!error} onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-100"
            >
              <Download className="h-3.5 w-3.5" />
              Exportar CSV (Excel)
            </button>
            <button
              type="button"
              disabled={loading || !stats || !!error} onClick={handlePrint}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              <Printer className="h-3.5 w-3.5" />
              Imprimir / PDF
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 md:grid-cols-12">
          <div className="md:col-span-5">
            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Rango de fechas
            </label>
            <div className="flex flex-wrap gap-1.5">
              {presets.map((p) => (
                <button
                  key={p.id} aria-pressed={range === p.id}
                  type="button"
                  onClick={() => setRange(p.id)}
                  className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                    range === p.id
                      ? 'bg-slate-900 text-white'
                      : 'border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="md:col-span-3">
            <label htmlFor="StatsReports-field-1" className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400">Grupo / Ambiente
            </label>
            <select id="StatsReports-field-1"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 outline-none focus:border-indigo-500"
            >
              <option value="all">Todos los grupos</option>
              {(stats?.groups || []).map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-4">
            <label htmlFor="StatsReports-field-2" className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              API específica
            </label>
            <select id="StatsReports-field-2"
              value={apiId}
              onChange={(e) => setApiId(e.target.value)}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 outline-none focus:border-indigo-500"
            >
              <option value="all">Todas las APIs</option>
              {allApis.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name} ({a.group_name})
                </option>
              ))}
            </select>
          </div>

          {range === 'custom' && (
            <>
              <div className="md:col-span-5">
                <label htmlFor="StatsReports-field-3" className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  Desde
                </label>
                <input id="StatsReports-field-3"
                  type="datetime-local"
                  value={fromCustom}
                  onChange={(e) => setFromCustom(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div className="md:col-span-5">
                <label htmlFor="StatsReports-field-4" className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  Hasta
                </label>
                <input id="StatsReports-field-4"
                  type="datetime-local"
                  value={toCustom}
                  onChange={(e) => setToCustom(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div className="flex items-end md:col-span-2">
                <button
                  type="button"
                  onClick={loadStats}
                  className="w-full rounded-xl bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  Aplicar
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{error}</div>
      )}

      {loading && !stats ? (
        <div className="flex min-h-[300px] items-center justify-center">
          <Loader2 className="h-7 w-7 animate-spin text-indigo-600" />
        </div>
      ) : stats && stats.summary.totalChecks === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
          <BarChart3 className="mx-auto h-10 w-10 text-slate-300" />
          <h3 className="mt-3 text-sm font-bold text-slate-700">Sin datos en el periodo seleccionado</h3>
          <p className="mt-1 text-xs text-slate-500">
            Prueba ampliando el rango de fechas o seleccionando otra API/grupo.
          </p>
        </div>
      ) : (
        stats && (
          <>
            {/* KPI Summary Cards */}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
              <div className="print-card rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Disponibilidad</span>
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                </div>
                <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {stats.summary.overallUptimePct.toFixed(2)}%
                </div>
                <div className="mt-1 text-[11px] text-slate-500">
                  {stats.summary.upChecks + stats.summary.degradedChecks} exitosas
                  {stats.summary.comparison?.uptimeDeltaPct != null && (
                    <span className={`ml-1 font-semibold ${stats.summary.comparison.uptimeDeltaPct >= 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                      ({stats.summary.comparison.uptimeDeltaPct >= 0 ? '+' : ''}{stats.summary.comparison.uptimeDeltaPct}% vs ant.)
                    </span>
                  )}
                </div>
              </div>

              <div className="print-card rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Revisiones</span>
                  <Activity className="h-4 w-4 text-indigo-600" />
                </div>
                <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {stats.summary.totalChecks.toLocaleString('es-MX')}
                </div>
                <div className="mt-1 text-[11px] text-slate-500">
                  En {stats.summary.totalApis} API(s)
                </div>
              </div>

              <div className="print-card rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Tasa de Error</span>
                  <AlertTriangle
                    className={`h-4 w-4 ${stats.summary.errorRatePct > 0 ? 'text-rose-500' : 'text-slate-400'}`}
                  />
                </div>
                <div
                  className={`mt-2 text-2xl font-extrabold tabular-nums ${
                    stats.summary.errorRatePct > 0 ? 'text-rose-600' : 'text-slate-900'
                  }`}
                >
                  {stats.summary.errorRatePct.toFixed(2)}%
                </div>
                <div className="mt-1 text-[11px] text-slate-500">
                  {stats.summary.downChecks} fallo(s) detectado(s)
                </div>
              </div>

              <div className="print-card rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Latencia Prom / P95</span>
                  <Timer className="h-4 w-4 text-amber-500" />
                </div>
                <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {stats.summary.avgLatencyMsNullable !== null ? (
                    <>
                      {stats.summary.avgLatencyMs}
                      <span className="ml-1 text-xs font-semibold text-slate-400">ms</span>
                    </>
                  ) : (
                    'N/A'
                  )}
                </div>
                <div className="mt-1 text-[11px] text-slate-500 tabular-nums">
                  P50: {stats.summary.p50LatencyMs != null ? `${stats.summary.p50LatencyMs} ms` : 'N/A'} • P95:{' '}
                  {stats.summary.p95LatencyMsNullable != null ? `${stats.summary.p95LatencyMs} ms` : 'N/A'} • P99:{' '}
                  {stats.summary.p99LatencyMsNullable != null ? `${stats.summary.p99LatencyMs} ms` : 'N/A'}
                </div>
              </div>

              <div className="print-card col-span-2 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs lg:col-span-1">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Incidentes / MTTR</span>
                  <AlertTriangle className="h-4 w-4 text-slate-400" />
                </div>
                <div className="mt-2 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {stats.summary.totalIncidents}
                </div>
                <div className="mt-1 text-[11px] text-slate-500">
                  MTTR: {stats.summary.mttrSeconds ? formatDuration(stats.summary.mttrSeconds) : 'N/A'} • Crít/May/Men:{' '}
                  {stats.summary.incidentsBySeverity
                    ? `${stats.summary.incidentsBySeverity.critical}/${stats.summary.incidentsBySeverity.major}/${stats.summary.incidentsBySeverity.minor}`
                    : '0/0/0'}
                </div>
                {(stats.summary.totalMaintenanceSeconds || 0) > 0 && (
                  <div className="mt-0.5 text-[10px] text-slate-400">
                    Mant. excluido: {formatDuration(stats.summary.totalMaintenanceSeconds)}
                  </div>
                )}
              </div>
            </div>

            {/* Gráfica 1: Disponibilidad y Tasa de Errores (en vista ejecutiva y técnica) */}
            <div className="print-card rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Disponibilidad (%) y Tasa de Errores (%) en el tiempo
                  </h2>
                  <p className="text-xs text-slate-500">
                    {formatDateTime(stats.period.from)} — {formatDateTime(stats.period.to)}
                  </p>
                </div>
              </div>
              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={stats.timeSeries} margin={{ top: 8, right: 16, left: -12, bottom: 0 }}>
                    <defs>
                      <linearGradient id="uptimeGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#10b981" stopOpacity={0.28} />
                        <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} />
                    <YAxis domain={[0, 100]} unit="%" tick={{ fontSize: 11, fill: '#64748b' }} />
                    <Tooltip
                      contentStyle={{
                        borderRadius: '12px',
                        borderColor: '#e2e8f0',
                        fontSize: '12px',
                        boxShadow: '0 10px 25px -5px rgba(15,23,42,0.1)',
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: '12px' }} />
                    <Area
                      type="monotone"
                      dataKey="uptimePct"
                      name="Disponibilidad (%)"
                      stroke="#10b981"
                      strokeWidth={2.5}
                      fill="url(#uptimeGrad)"
                    />
                    <Bar dataKey="errorRatePct" name="Tasa de error (%)" fill="#f43f5e" radius={[4, 4, 0, 0]} maxBarSize={24} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* Gráficas 2 y 3 (detalle técnico) */}
            {reportMode === 'technical' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
              <div className="print-card rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-2">
                <h2 className="mb-1 text-sm font-bold text-slate-900">Latencia Promedio y P95 (ms)</h2>
                <p className="mb-4 text-xs text-slate-500">Evolución del tiempo de respuesta de los endpoints</p>
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={stats.timeSeries} margin={{ top: 8, right: 16, left: -12, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} />
                      <YAxis unit="ms" tick={{ fontSize: 11, fill: '#64748b' }} />
                      <Tooltip
                        contentStyle={{
                          borderRadius: '12px',
                          borderColor: '#e2e8f0',
                          fontSize: '12px',
                        }}
                      />
                      <Legend wrapperStyle={{ fontSize: '12px' }} />
                      <Line
                        type="monotone"
                        dataKey="avgLatencyMs"
                        name="Promedio (ms)"
                        stroke="#4f46e5"
                        strokeWidth={2.5}
                        dot={false}
                      />
                      <Line
                        type="monotone"
                        dataKey="p95LatencyMs"
                        name="P95 (ms)"
                        stroke="#f59e0b"
                        strokeWidth={2}
                        strokeDasharray="5 5"
                        dot={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="print-card rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
                <h2 className="mb-1 text-sm font-bold text-slate-900">Códigos HTTP</h2>
                <p className="mb-4 text-xs text-slate-500">Distribución de respuestas recibidas</p>
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={stats.statusCodes}
                      layout="vertical"
                      margin={{ top: 4, right: 20, left: 10, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis type="number" tick={{ fontSize: 11, fill: '#64748b' }} />
                      <YAxis dataKey="code" type="category" width={88} tick={{ fontSize: 11, fill: '#334155' }} />
                      <Tooltip
                        contentStyle={{
                          borderRadius: '12px',
                          borderColor: '#e2e8f0',
                          fontSize: '12px',
                        }}
                      />
                      <Bar dataKey="count" name="Respuestas" fill="#0ea5e9" radius={[0, 6, 6, 0]} maxBarSize={28} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
            )}

            {/* Tabla SLA por API */}
            <div className="print-card overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
              <div className="border-b border-slate-100 px-5 py-4">
                <h2 className="text-sm font-bold text-slate-900">Desglose de SLA y Rendimiento por API</h2>
                <p className="text-xs text-slate-500">Cumple: ≥ 99% • Alerta: 95%–98.99% • Crítico: &lt; 95%</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-3">API</th>
                      <th className="px-4 py-3">Grupo / Amb.</th>
                      <th className="px-4 py-3 text-right">Uptime (SLO)</th>
                      <th className="px-4 py-3 text-right">Presup. error</th>
                      <th className="px-4 py-3 text-right">Cobertura</th>
                      <th className="px-4 py-3 text-right">P50 / P95</th>
                      <th className="px-4 py-3 text-right">Tiempo caído</th>
                      <th className="px-4 py-3 text-center">SLA</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {stats.byApi.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900">{row.name}</div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400">
                            <MethodBadge method={row.method} />
                            <span className="max-w-[230px] truncate font-mono">{row.url}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          <div>{row.group_name}</div>
                          <div className="text-[11px] text-slate-400">{row.environment}</div>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          <div className="font-bold text-slate-900">
                            {row.uptimePctNullable != null ? `${row.uptimePctNullable.toFixed(2)}%` : 'N/A'}
                          </div>
                          <div className="text-[11px] text-slate-400">Obj. {row.sloTargetPct ?? 99}%</div>
                        </td>
                        <td className="px-4 py-3 text-right text-slate-700 tabular-nums">
                          {row.errorBudgetRemainingPct != null ? `${row.errorBudgetRemainingPct.toFixed(1)}%` : 'N/A'}
                        </td>
                        <td className="px-4 py-3 text-right text-slate-700 tabular-nums">
                          <div>{row.coveragePct != null ? `${row.coveragePct.toFixed(1)}%` : 'N/A'}</div>
                          <div className="text-[11px] text-slate-400">{row.totalChecks} rev.</div>
                        </td>
                        <td className="px-4 py-3 text-right text-slate-700 tabular-nums">
                          {row.p50LatencyMs != null ? row.p50LatencyMs : 'N/A'} /{' '}
                          {row.p95LatencyMs != null ? `${row.p95LatencyMs} ms` : 'N/A'}
                        </td>
                        <td className="px-4 py-3 text-right text-slate-600 tabular-nums">
                          {row.downtimeSeconds > 0 ? formatDuration(row.downtimeSeconds) : '0s'}
                        </td>
                        <td className="px-4 py-3 text-center">
                          <SlaBadge status={row.slaStatus} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Tabla de Incidentes del Periodo */}
            <div className="print-card overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
              <div className="border-b border-slate-100 px-5 py-4">
                <h2 className="text-sm font-bold text-slate-900">Incidentes en el Periodo</h2>
                <p className="text-xs text-slate-500">{stats.incidents.length} incidente(s) encontrado(s)</p>
              </div>
              {stats.incidents.length === 0 ? (
                <div className="px-5 py-8 text-center text-xs text-slate-500">
                  No hubo incidentes registrados en este periodo.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      <tr>
                        <th className="px-4 py-3">ID</th>
                        <th className="px-4 py-3">API</th>
                        <th className="px-4 py-3">Estado</th>
                        <th className="px-4 py-3">Inicio</th>
                        <th className="px-4 py-3">Resolución</th>
                        <th className="px-4 py-3">Duración</th>
                        <th className="px-4 py-3">Motivo</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {stats.incidents.map((inc) => (
                        <tr key={inc.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3 font-mono text-slate-500">#{inc.id}</td>
                          <td className="px-4 py-3 font-semibold text-slate-900">{inc.api_name}</td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                inc.status === 'open'
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-emerald-100 text-emerald-700'
                              }`}
                            >
                              {inc.status === 'open' ? 'Abierto' : 'Resuelto'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-slate-600 tabular-nums">{formatDateTime(inc.started_at)}</td>
                          <td className="px-4 py-3 text-slate-600 tabular-nums">
                            {inc.resolved_at ? formatDateTime(inc.resolved_at) : 'En curso'}
                          </td>
                          <td className="px-4 py-3 font-semibold text-slate-700 tabular-nums">
                            {inc.status === 'open' ? '—' : formatDuration(inc.duration_seconds)}
                          </td>
                          <td className="max-w-xs px-4 py-3 text-slate-600">{inc.failure_reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )
      )}
    </div>
  );
}
