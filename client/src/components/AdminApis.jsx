import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  CheckCircle2,
  FlaskConical,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../api.js';
import { MethodBadge, StatusBadge, formatRelativeTime } from './StatusBadge.jsx';

const EMPTY_FORM = {
  name: '',
  description: '',
  group_name: 'Producción',
  url: '',
  method: 'GET',
  auth_type: 'none',
  auth_config: { token: '', keyName: 'X-API-Key', keyValue: '', username: '', password: '' },
  headerRows: [],
  body: '',
  expected_status_codes: '200,201',
  expected_body_contains: '',
  timeout_ms: 10000,
  interval_seconds: 60,
  failure_threshold: 2,
  alert_emails: '',
  enabled: true,
};

function apiToForm(item) {
  const headerEntries = Object.entries(item.headers || {}).map(([key, value]) => ({ key, value: String(value) }));
  return {
    name: item.name || '',
    description: item.description || '',
    group_name: item.group_name || 'General',
    url: item.url || '',
    method: item.method || 'GET',
    auth_type: item.auth_type || 'none',
    auth_config: {
      token: item.auth_config?.token || '',
      keyName: item.auth_config?.keyName || 'X-API-Key',
      keyValue: item.auth_config?.keyValue || '',
      username: item.auth_config?.username || '',
      password: item.auth_config?.password || '',
    },
    headerRows: headerEntries,
    body: item.body || '',
    expected_status_codes: item.expected_status_codes || '2xx',
    expected_body_contains: item.expected_body_contains || '',
    timeout_ms: item.timeout_ms || 10000,
    interval_seconds: item.interval_seconds || 60,
    failure_threshold: item.failure_threshold || 2,
    alert_emails: item.alert_emails || '',
    enabled: Boolean(item.enabled),
  };
}

function formToPayload(form) {
  const headers = {};
  (form.headerRows || []).forEach((row) => {
    if (row.key && row.key.trim()) {
      headers[row.key.trim()] = row.value ?? '';
    }
  });

  let auth_config = {};
  if (form.auth_type === 'bearer') {
    auth_config = { token: form.auth_config.token || '' };
  } else if (form.auth_type === 'api_key') {
    auth_config = { keyName: form.auth_config.keyName || 'X-API-Key', keyValue: form.auth_config.keyValue || '' };
  } else if (form.auth_type === 'basic') {
    auth_config = { username: form.auth_config.username || '', password: form.auth_config.password || '' };
  }

  return {
    name: form.name.trim(),
    description: form.description.trim(),
    group_name: form.group_name.trim() || 'General',
    url: form.url.trim(),
    method: form.method,
    auth_type: form.auth_type,
    auth_config,
    headers,
    body: form.body,
    expected_status_codes: form.expected_status_codes.trim() || '2xx',
    expected_body_contains: form.expected_body_contains.trim(),
    timeout_ms: Number(form.timeout_ms) || 10000,
    interval_seconds: Number(form.interval_seconds) || 60,
    failure_threshold: Number(form.failure_threshold) || 2,
    alert_emails: form.alert_emails.trim(),
    enabled: form.enabled,
  };
}

export default function AdminApis() {
  const [apis, setApis] = useState([]);
  const [loading, setLoading] = useState(true);
  const [checkingId, setCheckingId] = useState(null);
  const [toast, setToast] = useState(null);
  const [mockFailing, setMockFailing] = useState(false);
  const [togglingMock, setTogglingMock] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [testingConfig, setTestingConfig] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const showToast = (type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 5000);
  };

  const loadData = useCallback(async () => {
    try {
      const [apisRes, mockRes] = await Promise.all([api.getAdminApis(), api.getMockState().catch(() => ({ failing: false }))]);
      setApis(apisRes.apis || []);
      setMockFailing(Boolean(mockRes.failing));
    } catch (err) {
      showToast('error', err.message || 'Error al cargar APIs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function openCreate() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError('');
    setTestResult(null);
    setModalOpen(true);
  }

  function openEdit(item) {
    setEditingId(item.id);
    setForm(apiToForm(item));
    setFormError('');
    setTestResult(null);
    setModalOpen(true);
  }

  async function handleSave(e) {
    e.preventDefault();
    setFormError('');
    setSaving(true);
    try {
      const payload = formToPayload(form);
      if (editingId) {
        await api.updateApi(editingId, payload);
        showToast('success', 'API actualizada correctamente.');
      } else {
        await api.createApi(payload);
        showToast('success', 'API agregada y verificada.');
      }
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err.message || 'Error al guardar la API.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDryRun() {
    setTestingConfig(true);
    setTestResult(null);
    try {
      const payload = formToPayload(form);
      const res = await api.testApiConfig(payload);
      setTestResult(res.result);
    } catch (err) {
      setTestResult({
        status: 'down',
        status_code: null,
        response_time_ms: 0,
        error_message: err.message,
      });
    } finally {
      setTestingConfig(false);
    }
  }

  async function handleCheckNow(item) {
    setCheckingId(item.id);
    try {
      const res = await api.checkApiNow(item.id);
      const statusTxt =
        res.check.status === 'up'
          ? `Operativa (HTTP ${res.check.status_code}, ${res.check.response_time_ms} ms)`
          : res.check.status === 'degraded'
            ? `Degradada (${res.check.response_time_ms} ms)`
            : `Caída: ${res.check.error_message}`;
      const extra = res.alertResult?.ok
        ? ` • Correo de alerta (${res.alertResult.status}) registrado.`
        : '';
      showToast(res.check.status === 'down' ? 'error' : 'success', `${item.name}: ${statusTxt}${extra}`);
      await loadData();
    } catch (err) {
      showToast('error', err.message || 'No se pudo ejecutar la revisión.');
    } finally {
      setCheckingId(null);
    }
  }

  async function handleToggle(item) {
    try {
      await api.toggleApi(item.id);
      showToast('success', item.enabled ? `API "${item.name}" pausada.` : `API "${item.name}" reanudada.`);
      await loadData();
    } catch (err) {
      showToast('error', err.message);
    }
  }

  async function handleDelete(item) {
    if (!window.confirm(`¿Eliminar "${item.name}" y todo su historial de revisiones e incidentes?`)) return;
    try {
      await api.deleteApi(item.id);
      showToast('success', `API "${item.name}" eliminada.`);
      await loadData();
    } catch (err) {
      showToast('error', err.message);
    }
  }

  async function handleToggleMock() {
    setTogglingMock(true);
    try {
      const res = await api.toggleMockFail();
      setMockFailing(Boolean(res.failing));
      showToast(res.failing ? 'error' : 'success', res.message);

      // Si existe la API de Notificaciones (Demo), probarla de inmediato para mostrar la alerta en vivo
      const demoNotif = apis.find((a) => a.url.includes('/api/mock/notifications'));
      if (demoNotif) {
        setTimeout(() => handleCheckNow(demoNotif), 250);
      }
    } catch (err) {
      showToast('error', err.message);
    } finally {
      setTogglingMock(false);
    }
  }

  function addHeaderRow() {
    setForm((prev) => ({
      ...prev,
      headerRows: [...prev.headerRows, { key: '', value: '' }],
    }));
  }

  function updateHeaderRow(idx, field, val) {
    setForm((prev) => ({
      ...prev,
      headerRows: prev.headerRows.map((row, i) => (i === idx ? { ...row, [field]: val } : row)),
    }));
  }

  function removeHeaderRow(idx) {
    setForm((prev) => ({
      ...prev,
      headerRows: prev.headerRows.filter((_, i) => i !== idx),
    }));
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-900">Administración de APIs</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Agrega, edita, pausa o prueba manualmente los endpoints que revisa el monitor automático.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleToggleMock}
            disabled={togglingMock}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
              mockFailing
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
            }`}
            title="Alterna el endpoint demo /api/mock/notifications entre HTTP 200 y HTTP 503 para probar alertas"
          >
            <FlaskConical className="h-3.5 w-3.5" />
            {mockFailing ? 'Restaurar API Demo' : 'Simular Caída Demo'}
          </button>

          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            Agregar API
          </button>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-3 text-xs font-medium shadow-xs ${
            toast.type === 'error'
              ? 'border-rose-200 bg-rose-50 text-rose-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          <span>{toast.message}</span>
          <button onClick={() => setToast(null)} className="ml-4 opacity-70 hover:opacity-100">
            <X aria-label="Cerrar ventana" className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Tabla de APIs */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        {loading ? (
          <div className="flex min-h-[240px] items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
          </div>
        ) : apis.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No tienes APIs registradas. Haz clic en <strong>«Agregar API»</strong> para comenzar.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">API</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3">Grupo</th>
                  <th className="px-4 py-3">Frecuencia</th>
                  <th className="px-4 py-3">Validación</th>
                  <th className="px-4 py-3">Última revisión</th>
                  <th className="px-4 py-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {apis.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-bold text-slate-900">{item.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                        <MethodBadge method={item.method} />
                        <span className="max-w-[260px] truncate font-mono">{item.url}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={item.enabled ? item.current_status : 'paused'} pulse />
                      {item.last_response_time_ms != null && (
                        <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
                          {item.last_status_code ? `HTTP ${item.last_status_code}` : 'Sin resp.'} •{' '}
                          {item.last_response_time_ms} ms
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{item.group_name}</td>
                    <td className="px-4 py-3 text-slate-600 tabular-nums">
                      Cada {item.interval_seconds}s
                      <div className="text-[11px] text-slate-400">Alerta tras {item.failure_threshold} fallo(s)</div>
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      <div className="font-mono text-[11px]">HTTP {item.expected_status_codes}</div>
                      {item.expected_body_contains && (
                        <div className="max-w-[160px] truncate text-[11px] text-slate-400">
                          {item.expected_body_contains}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-500">{formatRelativeTime(item.last_checked_at)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleCheckNow(item)}
                          disabled={checkingId === item.id}
                          title="Probar ahora"
                          className="rounded-lg border border-indigo-200 bg-indigo-50 p-1.5 text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50"
                        >
                          {checkingId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Zap className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggle(item)}
                          title={item.enabled ? 'Pausar monitoreo' : 'Reanudar monitoreo'}
                          className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50"
                        >
                          {item.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(item)}
                          title="Editar API"
                          className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(item)}
                          title="Eliminar API"
                          className="rounded-lg border border-rose-200 bg-rose-50 p-1.5 text-rose-600 transition hover:bg-rose-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal Agregar / Editar API */}
      {modalOpen && (
        <Modal onClose={() => setModalOpen(false)} label="Configurar API">
          <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  {editingId ? 'Editar API' : 'Agregar Nueva API'}
                </h2>
                <p className="text-xs text-slate-500">
                  Configura el endpoint, autenticación, reglas de validación y alertas por correo.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X aria-label="Cerrar ventana" className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSave} className="flex-1 space-y-5 overflow-y-auto p-6">
              {formError && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700">
                  {formError}
                </div>
              )}

              {/* General */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="AdminApis-field-1" className="mb-1 block text-xs font-semibold text-slate-700">Nombre de la API *</label>
                  <input id="AdminApis-field-1"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Ej. API Facturación Producción"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-2" className="mb-1 block text-xs font-semibold text-slate-700">Grupo / Ambiente</label>
                  <input id="AdminApis-field-2"
                    value={form.group_name}
                    onChange={(e) => setForm({ ...form, group_name: e.target.value })}
                    placeholder="Ej. Producción, QA, Pagos"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-3" className="mb-1 block text-xs font-semibold text-slate-700">Descripción</label>
                  <input id="AdminApis-field-3"
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder="Breve descripción del servicio que atiende este endpoint"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-4" className="mb-1 block text-xs font-semibold text-slate-700">Método HTTP y URL *</label>
                  <div className="flex gap-2">
                    <select id="AdminApis-field-4"
                      value={form.method}
                      onChange={(e) => setForm({ ...form, method: e.target.value })}
                      className="rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-xs font-bold text-slate-800 outline-none focus:border-indigo-500"
                    >
                      {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <input
                      required
                      type="url"
                      aria-label="URL de la API" value={form.url}
                      onChange={(e) => setForm({ ...form, url: e.target.value })}
                      placeholder="https://api.tudominio.com/v1/health"
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>
                </div>
              </div>

              {/* Autenticación */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">Autenticación</h3>
                  <select
                    aria-label="Tipo de autenticación" value={form.auth_type}
                    onChange={(e) => setForm({ ...form, auth_type: e.target.value })}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 outline-none focus:border-indigo-500"
                  >
                    <option value="none">Ninguna</option>
                    <option value="bearer">Bearer Token</option>
                    <option value="api_key">API Key (Header)</option>
                    <option value="basic">Basic Auth</option>
                  </select>
                </div>

                {form.auth_type === 'bearer' && (
                  <input
                    aria-label="Bearer token" value={form.auth_config.token}
                    onChange={(e) =>
                      setForm({ ...form, auth_config: { ...form.auth_config, token: e.target.value } })
                    }
                    placeholder="Token JWT o Bearer Token"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                )}

                {form.auth_type === 'api_key' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      aria-label="Nombre de API key" value={form.auth_config.keyName}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, keyName: e.target.value } })
                      }
                      placeholder="Nombre del header (ej. X-API-Key)"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                    />
                    <input
                      aria-label="Valor de API key" value={form.auth_config.keyValue}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, keyValue: e.target.value } })
                      }
                      placeholder="Valor de la API Key"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                    />
                  </div>
                )}

                {form.auth_type === 'basic' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      aria-label="Usuario" value={form.auth_config.username}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, username: e.target.value } })
                      }
                      placeholder="Usuario"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                    />
                    <input
                      type="password"
                      aria-label="Contraseña" value={form.auth_config.password}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, password: e.target.value } })
                      }
                      placeholder="Contraseña"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                    />
                  </div>
                )}

                {form.auth_type === 'none' && (
                  <p className="text-xs text-slate-500">La petición se enviará sin encabezado de autenticación.</p>
                )}
              </div>

              {/* Headers personalizados */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">Headers personalizados</h3>
                  <button
                    type="button"
                    onClick={addHeaderRow}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-3 w-3" /> Añadir header
                  </button>
                </div>
                {form.headerRows.length === 0 ? (
                  <p className="text-xs text-slate-500">Sin headers adicionales.</p>
                ) : (
                  <div className="space-y-2">
                    {form.headerRows.map((row, idx) => (
                      <div key={idx} className="flex gap-2">
                        <input
                          aria-label="Nombre del encabezado" value={row.key}
                          onChange={(e) => updateHeaderRow(idx, 'key', e.target.value)}
                          placeholder="Header (ej. Accept)"
                          className="w-2/5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500"
                        />
                        <input
                          aria-label="Valor del encabezado" value={row.value}
                          onChange={(e) => updateHeaderRow(idx, 'value', e.target.value)}
                          placeholder="Valor (ej. application/json)"
                          className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500"
                        />
                        <button
                          type="button"
                          onClick={() => removeHeaderRow(idx)}
                          className="rounded-lg border border-rose-200 bg-white p-1.5 text-rose-500 hover:bg-rose-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Body JSON para POST/PUT/PATCH */}
              {['POST', 'PUT', 'PATCH'].includes(form.method) && (
                <div>
                  <label htmlFor="AdminApis-field-5" className="mb-1 block text-xs font-semibold text-slate-700">
                    Cuerpo de la petición (JSON / texto)
                  </label>
                  <textarea id="AdminApis-field-5"
                    rows={3}
                    value={form.body}
                    onChange={(e) => setForm({ ...form, body: e.target.value })}
                    placeholder='{"ping": true}'
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* Validación y frecuencia */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label htmlFor="AdminApis-field-6" className="mb-1 block text-xs font-semibold text-slate-700">Códigos HTTP esperados</label>
                  <input id="AdminApis-field-6"
                    value={form.expected_status_codes}
                    onChange={(e) => setForm({ ...form, expected_status_codes: e.target.value })}
                    placeholder="2xx o 200,201"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-7" className="mb-1 block text-xs font-semibold text-slate-700">
                    Validación de respuesta (opcional)
                  </label>
                  <input id="AdminApis-field-7"
                    value={form.expected_body_contains}
                    onChange={(e) => setForm({ ...form, expected_body_contains: e.target.value })}
                    placeholder='Texto esperado o json:status=ok'
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-8" className="mb-1 block text-xs font-semibold text-slate-700">Timeout (ms)</label>
                  <input id="AdminApis-field-8"
                    type="number"
                    min={1000}
                    max={60000}
                    value={form.timeout_ms}
                    onChange={(e) => setForm({ ...form, timeout_ms: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-9" className="mb-1 block text-xs font-semibold text-slate-700">Intervalo (segundos)</label>
                  <input id="AdminApis-field-9"
                    type="number"
                    min={10}
                    max={86400}
                    value={form.interval_seconds}
                    onChange={(e) => setForm({ ...form, interval_seconds: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-10" className="mb-1 block text-xs font-semibold text-slate-700">Fallos antes de alertar</label>
                  <input id="AdminApis-field-10"
                    type="number"
                    min={1}
                    max={20}
                    value={form.failure_threshold}
                    onChange={(e) => setForm({ ...form, failure_threshold: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Correos específicos */}
              <div>
                <label htmlFor="AdminApis-field-11" className="mb-1 block text-xs font-semibold text-slate-700">
                  Correos de alerta para esta API (opcional)
                </label>
                <input id="AdminApis-field-11"
                  value={form.alert_emails}
                  onChange={(e) => setForm({ ...form, alert_emails: e.target.value })}
                  placeholder="Dejar vacío para usar los destinatarios globales (separa múltiples con comas)"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>

              {/* Resultado de prueba en vivo */}
              {testResult && (
                <div
                  className={`rounded-xl border p-3.5 text-xs ${
                    testResult.status === 'down'
                      ? 'border-rose-200 bg-rose-50 text-rose-800'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  }`}
                >
                  <div className="flex items-center gap-2 font-bold">
                    {testResult.status === 'down' ? (
                      <XCircle className="h-4 w-4 shrink-0" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                    )}
                    <span>
                      {testResult.status === 'down' ? 'Prueba fallida' : 'Conexión exitosa'} — HTTP{' '}
                      {testResult.status_code ?? 'Sin respuesta'} • {testResult.response_time_ms} ms
                    </span>
                  </div>
                  {testResult.error_message && <p className="mt-1">{testResult.error_message}</p>}
                  {testResult.response_snippet && (
                    <pre className="mt-2 max-h-24 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[11px] text-slate-100">
                      {testResult.response_snippet}
                    </pre>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                <button
                  type="button"
                  onClick={handleDryRun}
                  disabled={testingConfig || !form.url}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50"
                >
                  {testingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                  Probar conexión
                </button>

                <div className="flex items-center gap-2">
                  <label className="mr-2 inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-600">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    Habilitada
                  </label>
                  <button
                    type="button"
                    onClick={() => setModalOpen(false)}
                    className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60"
                  >
                    {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {editingId ? 'Guardar cambios' : 'Crear API'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </Modal>
      )}
    </div>
  );
}