import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  FileUp,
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
import ImportModal from './ImportModal.jsx';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const EMPTY_FORM = {
  name: '',
  description: '',
  group_name: 'Producción',
  environment: 'Producción',
  criticality: 'medium',
  owner: '',
  tags: '',
  slo_target_pct: 99,
  url: '',
  method: 'GET',
  auth_type: 'none',
  auth_config: {
    token: '',
    keyName: 'X-API-Key',
    keyValue: '',
    username: '',
    password: '',
    has_token: false,
    has_keyValue: false,
    has_password: false,
  },
  clearFlags: {
    clear_token: false,
    clear_keyValue: false,
    clear_password: false,
  },
  headerRows: [],
  sensitiveHeaders: [],
  body: '',
  expected_status_codes: '200,201',
  expected_body_contains: '',
  timeout_ms: 10000,
  interval_seconds: 60,
  failure_threshold: 2,
  recovery_threshold: 1,
  quorum_required: 1,
  alert_emails: '',
  enabled: true,
  is_public: true,
  allow_write_method: false,
};

function apiToForm(item) {
  const headerEntries = Object.entries(item.headers || {}).map(([key, value]) => ({
    key,
    value: String(value),
  }));
  const sensitiveHeaders = (item.sensitive_headers || []).map((sh) => ({
    key: sh.key,
    has_value: Boolean(sh.has_value),
    value: '',
    action: 'keep',
  }));
  return {
    name: item.name || '',
    description: item.description || '',
    group_name: item.group_name || 'General',
    environment: item.environment || (item.is_demo ? 'Demo' : 'Producción'),
    criticality: item.criticality || 'medium',
    owner: item.owner || '',
    tags: Array.isArray(item.tags) ? item.tags.join(', ') : '',
    slo_target_pct: item.slo_target_pct ?? 99,
    url: item.url || '',
    method: item.method || 'GET',
    auth_type: item.auth_type || 'none',
    auth_config: {
      token: '',
      keyName: item.auth_config?.keyName || 'X-API-Key',
      keyValue: '',
      username: item.auth_config?.username || '',
      password: '',
      has_token: Boolean(item.auth_config?.has_token),
      has_keyValue: Boolean(item.auth_config?.has_keyValue),
      has_password: Boolean(item.auth_config?.has_password),
    },
    clearFlags: {
      clear_token: false,
      clear_keyValue: false,
      clear_password: false,
    },
    headerRows: headerEntries,
    sensitiveHeaders,
    body: item.body || '',
    expected_status_codes: item.expected_status_codes || '2xx',
    expected_body_contains: item.expected_body_contains || '',
    timeout_ms: item.timeout_ms || 10000,
    interval_seconds: item.interval_seconds || 60,
    failure_threshold: item.failure_threshold || 2,
    recovery_threshold: item.recovery_threshold || 1,
    quorum_required: item.quorum_required || 1,
    alert_emails: item.alert_emails || '',
    enabled: Boolean(item.enabled),
    is_public: item.is_public !== false,
    allow_write_method: Boolean(item.allow_write_method),
  };
}

function formToPayload(form, editingId = null) {
  const headers = {};
  (form.headerRows || []).forEach((row) => {
    if (row.key && row.key.trim()) {
      headers[row.key.trim()] = row.value ?? '';
    }
  });

  const sensitive_header_updates = (form.sensitiveHeaders || []).map((sh) => ({
    key: sh.key,
    action: sh.action === 'delete' ? 'delete' : sh.value ? 'set' : 'keep',
    value: sh.value || '',
  }));

  let auth_config = {};
  if (form.auth_type === 'bearer') {
    if (form.auth_config.token) auth_config = { token: form.auth_config.token };
  } else if (form.auth_type === 'api_key') {
    auth_config = { keyName: form.auth_config.keyName || 'X-API-Key' };
    if (form.auth_config.keyValue) auth_config.keyValue = form.auth_config.keyValue;
  } else if (form.auth_type === 'basic') {
    auth_config = { username: form.auth_config.username || '' };
    if (form.auth_config.password) auth_config.password = form.auth_config.password;
  }

  return {
    apiId: editingId || undefined,
    name: form.name.trim(),
    description: form.description.trim(),
    group_name: form.group_name.trim() || 'General',
    environment: form.environment?.trim() || 'Producción',
    criticality: form.criticality || 'medium',
    owner: form.owner?.trim() || '',
    tags: form.tags || '',
    slo_target_pct: Number(form.slo_target_pct) || 99,
    url: form.url.trim(),
    method: form.method,
    auth_type: form.auth_type,
    auth_config,
    clear_token: Boolean(form.clearFlags?.clear_token),
    clear_keyValue: Boolean(form.clearFlags?.clear_keyValue),
    clear_password: Boolean(form.clearFlags?.clear_password),
    headers,
    sensitive_header_updates,
    body: form.body,
    expected_status_codes: form.expected_status_codes.trim() || '2xx',
    expected_body_contains: form.expected_body_contains.trim(),
    timeout_ms: Number(form.timeout_ms) || 10000,
    interval_seconds: Number(form.interval_seconds) || 60,
    failure_threshold: Number(form.failure_threshold) || 2,
    recovery_threshold: Number(form.recovery_threshold) || 1,
    quorum_required: Number(form.quorum_required) || 1,
    alert_emails: form.alert_emails.trim(),
    enabled: form.enabled,
    is_public: form.is_public,
    allow_write_method: Boolean(form.allow_write_method),
    write_method_confirmed: Boolean(form.allow_write_method),
  };
}

export default function AdminApis({ userRole = 'admin', onInspectApi }) {
  const isAdmin = userRole === 'admin';
  const [apis, setApis] = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [checkingId, setCheckingId] = useState(null);
  const [toast, setToast] = useState(null);
  const [mockFailing, setMockFailing] = useState(false);
  const [togglingMock, setTogglingMock] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [testingConfig, setTestingConfig] = useState(false);
  const [testResult, setTestResult] = useState(null);

  // Modal de eliminación definitiva
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);

  const showToast = (type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 5000);
  };

  const loadData = useCallback(async () => {
    try {
      const [apisRes, mockRes] = await Promise.all([
        api.getAdminApis(showArchived),
        api.getMockState().catch(() => ({ failing: false })),
      ]);
      setApis(apisRes.apis || []);
      setMockFailing(Boolean(mockRes.failing));
    } catch (err) {
      showToast('error', err.message || 'Error al cargar APIs.');
    } finally {
      setLoading(false);
    }
  }, [showArchived]);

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
      const payload = formToPayload(form, editingId);
      if (editingId) {
        await api.updateApi(editingId, payload);
        showToast('success', 'API actualizada correctamente.');
      } else {
        const res = await api.createApi(payload);
        showToast(
          'success',
          res.initialCheckSkipped
            ? 'API guardada sin ejecutar petición inicial (método de escritura sin autorización).'
            : 'API agregada correctamente.'
        );
      }
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err.message || 'Error al guardar la API.');
    } finally {
      setSaving(false);
    }
  }

  async function handleTestRequest() {
    setTestingConfig(true);
    setTestResult(null);
    try {
      const payload = formToPayload(form, editingId);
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
        ? ` • Alerta (${res.alertResult.status}) registrada.`
        : res.alertResult?.error
          ? ` • Error enviando alerta: ${res.alertResult.error}`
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

  async function handleArchive(item) {
    if (!window.confirm(`¿Archivar "${item.name}"? Se detendrán las revisiones pero se conservarán incidentes y reportes históricos.`)) {
      return;
    }
    try {
      await api.archiveApi(item.id);
      showToast('success', `API "${item.name}" archivada. Su histórico permanece intacto.`);
      await loadData();
    } catch (err) {
      showToast('error', err.message);
    }
  }

  async function handleRestore(item) {
    try {
      await api.restoreApi(item.id);
      showToast('success', `API "${item.name}" restaurada (pausada hasta que la reanudes).`);
      await loadData();
    } catch (err) {
      showToast('error', err.message);
    }
  }

  async function handleConfirmDelete(e) {
    e.preventDefault();
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteApi(deleteTarget.id, deleteConfirmText.trim());
      showToast('success', `API "${deleteTarget.name}" eliminada definitivamente.`);
      setDeleteTarget(null);
      setDeleteConfirmText('');
      await loadData();
    } catch (err) {
      showToast('error', err.message);
    } finally {
      setDeleting(false);
    }
  }

  async function handleToggleMock() {
    setTogglingMock(true);
    try {
      const res = await api.toggleMockFail();
      setMockFailing(Boolean(res.failing));
      showToast(res.failing ? 'error' : 'success', res.message);

      const demoNotif = apis.find((a) => !a.archived_at && a.url.includes('/api/mock/notifications'));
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

  function updateSensitiveHeader(idx, patch) {
    setForm((prev) => ({
      ...prev,
      sensitiveHeaders: prev.sensitiveHeaders.map((sh, i) => (i === idx ? { ...sh, ...patch } : sh)),
    }));
  }

  const isCurrentWriteMethod = WRITE_METHODS.has(form.method);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-900">Administración de APIs</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Agrega, edita, pausa, archiva o prueba manualmente los endpoints que revisa el monitor automático.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="rounded border-slate-300 text-indigo-600"
            />
            Mostrar archivadas
          </label>

          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => setImportOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
              >
                <FileUp className="h-3.5 w-3.5" />
                Importar
              </button>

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
            </>
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div
          role="status"
          className={`flex items-center justify-between rounded-xl border px-4 py-3 text-xs font-medium shadow-xs ${
            toast.type === 'error'
              ? 'border-rose-200 bg-rose-50 text-rose-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          <span>{toast.message}</span>
          <button onClick={() => setToast(null)} className="ml-4 opacity-70 hover:opacity-100">
            <X aria-label="Cerrar notificación" className="h-4 w-4" />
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
                  <th className="px-4 py-3">Grupo / Visibilidad</th>
                  <th className="px-4 py-3">Frecuencia</th>
                  <th className="px-4 py-3">Validación</th>
                  <th className="px-4 py-3">Última revisión</th>
                  <th className="px-4 py-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {apis.map((item) => {
                  const isArchived = Boolean(item.archived_at);
                  return (
                    <tr key={item.id} className={`hover:bg-slate-50/70 ${isArchived ? 'bg-slate-50/60 opacity-75' : ''}`}>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-900">{item.name}</span>
                          {item.is_demo && (
                            <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                              Demo
                            </span>
                          )}
                          {isArchived && (
                            <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                              Archivada
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                          <MethodBadge method={item.method} />
                          <span className="max-w-[260px] truncate font-mono">{item.url}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge status={item.enabled && !isArchived ? item.current_status : 'paused'} pulse />
                        {item.last_response_time_ms != null && (
                          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
                            {item.last_status_code ? `HTTP ${item.last_status_code}` : 'Sin resp.'} •{' '}
                            {item.last_response_time_ms} ms
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div>{item.group_name}</div>
                        <div className="text-[11px] text-slate-400">
                          {item.is_public ? 'Pública' : 'Solo admin'}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-600 tabular-nums">
                        Cada {item.interval_seconds}s
                        <div className="text-[11px] text-slate-400">
                          Fallo: {item.failure_threshold} • Recup: {item.recovery_threshold || 1}
                        </div>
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
                          {!isArchived ? (
                            <>
                              <button
                                type="button"
                                onClick={() => onInspectApi && onInspectApi(item.id)}
                                title="Inspeccionar diagnóstico"
                                aria-label={`Inspeccionar ${item.name}`}
                                className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50"
                              >
                                <Activity className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCheckNow(item)}
                                disabled={checkingId === item.id}
                                title="Probar ahora"
                                aria-label={`Probar ahora ${item.name}`}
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
                                aria-label={`${item.enabled ? 'Pausar' : 'Reanudar'} ${item.name}`}
                                className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50"
                              >
                                {item.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                              </button>
                              {isAdmin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => openEdit(item)}
                                    title="Editar API"
                                    aria-label={`Editar ${item.name}`}
                                    className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleArchive(item)}
                                    title="Archivar (conserva histórico y reportes)"
                                    aria-label={`Archivar ${item.name}`}
                                    className="rounded-lg border border-amber-200 bg-amber-50 p-1.5 text-amber-700 transition hover:bg-amber-100"
                                  >
                                    <Archive className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                            </>
                          ) : isAdmin ? (
                            <button
                              type="button"
                              onClick={() => handleRestore(item)}
                              title="Restaurar API"
                              aria-label={`Restaurar ${item.name}`}
                              className="rounded-lg border border-emerald-200 bg-emerald-50 p-1.5 text-emerald-700 transition hover:bg-emerald-100"
                            >
                              <ArchiveRestore className="h-3.5 w-3.5" />
                            </button>
                          ) : null}
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteTarget(item);
                                setDeleteConfirmText('');
                              }}
                              title="Eliminar definitivamente"
                              aria-label={`Eliminar definitivamente ${item.name}`}
                              className="rounded-lg border border-rose-200 bg-rose-50 p-1.5 text-rose-600 transition hover:bg-rose-100"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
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
                  Configura el endpoint, autenticación cifrada, validaciones y política de monitoreo.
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
                <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700">
                  {formError}
                </div>
              )}

              {/* General */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="AdminApis-field-1" className="mb-1 block text-xs font-semibold text-slate-700">
                    Nombre de la API *
                  </label>
                  <input
                    id="AdminApis-field-1"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Ej. API Facturación Producción"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-2" className="mb-1 block text-xs font-semibold text-slate-700">
                    Grupo / Ambiente
                  </label>
                  <input
                    id="AdminApis-field-2"
                    value={form.group_name}
                    onChange={(e) => setForm({ ...form, group_name: e.target.value })}
                    placeholder="Ej. Producción, QA, Pagos"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-3" className="mb-1 block text-xs font-semibold text-slate-700">
                    Descripción
                  </label>
                  <input
                    id="AdminApis-field-3"
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder="Breve descripción del servicio que atiende este endpoint"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-env" className="mb-1 block text-xs font-semibold text-slate-700">
                    Ambiente
                  </label>
                  <input
                    id="AdminApis-env"
                    value={form.environment}
                    onChange={(e) => setForm({ ...form, environment: e.target.value })}
                    placeholder="Producción, QA, Staging..."
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="AdminApis-crit" className="mb-1 block text-xs font-semibold text-slate-700">
                      Criticidad
                    </label>
                    <select
                      id="AdminApis-crit"
                      value={form.criticality}
                      onChange={(e) => setForm({ ...form, criticality: e.target.value })}
                      className="w-full rounded-xl border border-slate-300 bg-slate-50 px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                    >
                      <option value="critical">Crítica</option>
                      <option value="high">Alta</option>
                      <option value="medium">Media</option>
                      <option value="low">Baja</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="AdminApis-slo" className="mb-1 block text-xs font-semibold text-slate-700">
                      SLO (%)
                    </label>
                    <input
                      id="AdminApis-slo"
                      type="number"
                      step="0.1"
                      min={50}
                      max={100}
                      value={form.slo_target_pct}
                      onChange={(e) => setForm({ ...form, slo_target_pct: e.target.value })}
                      className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="AdminApis-owner" className="mb-1 block text-xs font-semibold text-slate-700">
                    Propietario / Equipo
                  </label>
                  <input
                    id="AdminApis-owner"
                    value={form.owner}
                    onChange={(e) => setForm({ ...form, owner: e.target.value })}
                    placeholder="Ej. Equipo Pagos"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-tags" className="mb-1 block text-xs font-semibold text-slate-700">
                    Etiquetas (comas)
                  </label>
                  <input
                    id="AdminApis-tags"
                    value={form.tags}
                    onChange={(e) => setForm({ ...form, tags: e.target.value })}
                    placeholder="core, pagos, v2"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-4" className="mb-1 block text-xs font-semibold text-slate-700">
                    Método HTTP y URL *
                  </label>
                  <div className="flex gap-2">
                    <select
                      id="AdminApis-field-4"
                      value={form.method}
                      onChange={(e) => setForm({ ...form, method: e.target.value })}
                      className="rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-xs font-bold text-slate-800 outline-none focus:border-indigo-500"
                    >
                      {['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <input
                      required
                      type="url"
                      aria-label="URL de la API"
                      value={form.url}
                      onChange={(e) => setForm({ ...form, url: e.target.value })}
                      placeholder="https://api.tudominio.com/v1/health"
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>
                </div>
              </div>

              {/* Aviso para métodos de escritura */}
              {isCurrentWriteMethod && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <div className="space-y-2">
                      <p className="font-semibold">
                        Método {form.method}: puede modificar datos en el servicio destino.
                      </p>
                      <p>
                        Recomendamos usar <code>GET</code> o <code>HEAD</code> para monitoreo. Si este endpoint es seguro o idempotente, confirma explícitamente su ejecución:
                      </p>
                      <label className="inline-flex cursor-pointer items-center gap-2 font-semibold">
                        <input
                          type="checkbox"
                          checked={Boolean(form.allow_write_method)}
                          onChange={(e) => setForm({ ...form, allow_write_method: e.target.checked })}
                          className="rounded border-amber-400 text-indigo-600"
                        />
                        Autorizo ejecutar solicitudes {form.method} en este endpoint (prueba y monitoreo automático)
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {/* Autenticación (secretos cifrados y enmascarados) */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">
                      Autenticación (almacenamiento cifrado)
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Los secretos guardados no se muestran en claro. Deja vacío para conservar el valor actual.
                    </p>
                  </div>
                  <select
                    aria-label="Tipo de autenticación"
                    value={form.auth_type}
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
                  <div className="flex gap-2">
                    <input
                      type="password"
                      aria-label="Bearer token"
                      value={form.auth_config.token}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          auth_config: { ...form.auth_config, token: e.target.value },
                          clearFlags: { ...form.clearFlags, clear_token: false },
                        })
                      }
                      placeholder={
                        form.auth_config.has_token && !form.clearFlags.clear_token
                          ? '•••••••• (guardado — deja vacío para conservar)'
                          : 'Token JWT o Bearer Token'
                      }
                      className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                    />
                    {form.auth_config.has_token && (
                      <button
                        type="button"
                        onClick={() =>
                          setForm({
                            ...form,
                            auth_config: { ...form.auth_config, token: '' },
                            clearFlags: { ...form.clearFlags, clear_token: !form.clearFlags.clear_token },
                          })
                        }
                        className={`rounded-lg border px-3 py-2 text-[11px] font-semibold ${
                          form.clearFlags.clear_token
                            ? 'border-rose-300 bg-rose-50 text-rose-700'
                            : 'border-slate-300 bg-white text-slate-600'
                        }`}
                      >
                        {form.clearFlags.clear_token ? 'Se borrará' : 'Borrar'}
                      </button>
                    )}
                  </div>
                )}

                {form.auth_type === 'api_key' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      aria-label="Nombre de API key"
                      value={form.auth_config.keyName}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, keyName: e.target.value } })
                      }
                      placeholder="Nombre del header (ej. X-API-Key)"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                    />
                    <div className="flex gap-2">
                      <input
                        type="password"
                        aria-label="Valor de API key"
                        value={form.auth_config.keyValue}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            auth_config: { ...form.auth_config, keyValue: e.target.value },
                            clearFlags: { ...form.clearFlags, clear_keyValue: false },
                          })
                        }
                        placeholder={
                          form.auth_config.has_keyValue && !form.clearFlags.clear_keyValue
                            ? '•••••••• (guardado — deja vacío)'
                            : 'Valor de la API Key'
                        }
                        className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                      />
                      {form.auth_config.has_keyValue && (
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              auth_config: { ...form.auth_config, keyValue: '' },
                              clearFlags: { ...form.clearFlags, clear_keyValue: !form.clearFlags.clear_keyValue },
                            })
                          }
                          className={`rounded-lg border px-2.5 py-2 text-[11px] font-semibold ${
                            form.clearFlags.clear_keyValue
                              ? 'border-rose-300 bg-rose-50 text-rose-700'
                              : 'border-slate-300 bg-white text-slate-600'
                          }`}
                        >
                          {form.clearFlags.clear_keyValue ? 'Se borrará' : 'Borrar'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {form.auth_type === 'basic' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      aria-label="Usuario"
                      value={form.auth_config.username}
                      onChange={(e) =>
                        setForm({ ...form, auth_config: { ...form.auth_config, username: e.target.value } })
                      }
                      placeholder="Usuario"
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                    />
                    <div className="flex gap-2">
                      <input
                        type="password"
                        aria-label="Contraseña"
                        value={form.auth_config.password}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            auth_config: { ...form.auth_config, password: e.target.value },
                            clearFlags: { ...form.clearFlags, clear_password: false },
                          })
                        }
                        placeholder={
                          form.auth_config.has_password && !form.clearFlags.clear_password
                            ? '•••••••• (guardada — deja vacío)'
                            : 'Contraseña'
                        }
                        className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-500"
                      />
                      {form.auth_config.has_password && (
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              auth_config: { ...form.auth_config, password: '' },
                              clearFlags: { ...form.clearFlags, clear_password: !form.clearFlags.clear_password },
                            })
                          }
                          className={`rounded-lg border px-2.5 py-2 text-[11px] font-semibold ${
                            form.clearFlags.clear_password
                              ? 'border-rose-300 bg-rose-50 text-rose-700'
                              : 'border-slate-300 bg-white text-slate-600'
                          }`}
                        >
                          {form.clearFlags.clear_password ? 'Se borrará' : 'Borrar'}
                        </button>
                      )}
                    </div>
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

                {form.sensitiveHeaders.length > 0 && (
                  <div className="mb-3 space-y-2 border-b border-slate-200 pb-3">
                    <p className="text-[11px] font-semibold text-slate-500">
                      Headers sensibles guardados (cifrados):
                    </p>
                    {form.sensitiveHeaders.map((sh, idx) => (
                      <div key={sh.key} className="flex items-center gap-2">
                        <span className="w-2/5 rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1.5 font-mono text-xs text-slate-700">
                          {sh.key}
                        </span>
                        <input
                          type="password"
                          disabled={sh.action === 'delete'}
                          aria-label={`Nuevo valor para ${sh.key}`}
                          value={sh.value}
                          onChange={(e) =>
                            updateSensitiveHeader(idx, {
                              value: e.target.value,
                              action: e.target.value ? 'set' : 'keep',
                            })
                          }
                          placeholder={
                            sh.action === 'delete'
                              ? 'Se eliminará al guardar'
                              : '•••••••• (deja vacío para conservar)'
                          }
                          className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500 disabled:bg-rose-50"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            updateSensitiveHeader(idx, {
                              action: sh.action === 'delete' ? 'keep' : 'delete',
                              value: '',
                            })
                          }
                          className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold ${
                            sh.action === 'delete'
                              ? 'border-rose-300 bg-rose-50 text-rose-700'
                              : 'border-slate-300 bg-white text-slate-600'
                          }`}
                        >
                          {sh.action === 'delete' ? 'Cancelar' : 'Borrar'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {form.headerRows.length === 0 ? (
                  <p className="text-xs text-slate-500">Sin headers adicionales visibles.</p>
                ) : (
                  <div className="space-y-2">
                    {form.headerRows.map((row, idx) => (
                      <div key={idx} className="flex gap-2">
                        <input
                          aria-label="Nombre del encabezado"
                          value={row.key}
                          onChange={(e) => updateHeaderRow(idx, 'key', e.target.value)}
                          placeholder="Header (ej. Accept)"
                          className="w-2/5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500"
                        />
                        <input
                          aria-label="Valor del encabezado"
                          value={row.value}
                          onChange={(e) => updateHeaderRow(idx, 'value', e.target.value)}
                          placeholder="Valor (ej. application/json)"
                          className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500"
                        />
                        <button
                          type="button"
                          onClick={() => removeHeaderRow(idx)}
                          aria-label="Eliminar header"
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
                  <textarea
                    id="AdminApis-field-5"
                    rows={3}
                    value={form.body}
                    onChange={(e) => setForm({ ...form, body: e.target.value })}
                    placeholder='{"ping": true}'
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* Validación y frecuencia */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label htmlFor="AdminApis-field-6" className="mb-1 block text-xs font-semibold text-slate-700">
                    Códigos HTTP esperados
                  </label>
                  <input
                    id="AdminApis-field-6"
                    value={form.expected_status_codes}
                    onChange={(e) => setForm({ ...form, expected_status_codes: e.target.value })}
                    placeholder="2xx o 200,201"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label htmlFor="AdminApis-field-7" className="mb-1 block text-xs font-semibold text-slate-700">
                    Validación de respuesta (opcional)
                  </label>
                  <input
                    id="AdminApis-field-7"
                    value={form.expected_body_contains}
                    onChange={(e) => setForm({ ...form, expected_body_contains: e.target.value })}
                    placeholder="Texto esperado o json:status=ok"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-8" className="mb-1 block text-xs font-semibold text-slate-700">
                    Timeout (ms)
                  </label>
                  <input
                    id="AdminApis-field-8"
                    type="number"
                    min={1000}
                    max={60000}
                    value={form.timeout_ms}
                    onChange={(e) => setForm({ ...form, timeout_ms: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-9" className="mb-1 block text-xs font-semibold text-slate-700">
                    Intervalo (segundos)
                  </label>
                  <input
                    id="AdminApis-field-9"
                    type="number"
                    min={10}
                    max={86400}
                    value={form.interval_seconds}
                    onChange={(e) => setForm({ ...form, interval_seconds: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-10" className="mb-1 block text-xs font-semibold text-slate-700">
                    Fallos p/ alertar
                  </label>
                  <input
                    id="AdminApis-field-10"
                    type="number"
                    min={1}
                    max={20}
                    value={form.failure_threshold}
                    onChange={(e) => setForm({ ...form, failure_threshold: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-recovery" className="mb-1 block text-xs font-semibold text-slate-700">
                    Éxitos p/ recuperar
                  </label>
                  <input
                    id="AdminApis-field-recovery"
                    type="number"
                    min={1}
                    max={20}
                    value={form.recovery_threshold}
                    onChange={(e) => setForm({ ...form, recovery_threshold: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="AdminApis-field-quorum" className="mb-1 block text-xs font-semibold text-slate-700">
                    Quorum multipunto
                  </label>
                  <input
                    id="AdminApis-field-quorum"
                    type="number"
                    min={1}
                    max={20}
                    value={form.quorum_required}
                    onChange={(e) => setForm({ ...form, quorum_required: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Correos específicos y visibilidad */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label htmlFor="AdminApis-field-11" className="mb-1 block text-xs font-semibold text-slate-700">
                    Correos de alerta para esta API (opcional)
                  </label>
                  <input
                    id="AdminApis-field-11"
                    value={form.alert_emails}
                    onChange={(e) => setForm({ ...form, alert_emails: e.target.value })}
                    placeholder="Dejar vacío para usar destinatarios globales (separados por comas)"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="flex items-end pb-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
                    <input
                      type="checkbox"
                      checked={Boolean(form.is_public)}
                      onChange={(e) => setForm({ ...form, is_public: e.target.checked })}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    Visible en panel público
                  </label>
                </div>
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
                      {testResult.status === 'down' ? 'Prueba fallida' : 'Solicitud exitosa'} — HTTP{' '}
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
                <div>
                  <button
                    type="button"
                    onClick={handleTestRequest}
                    disabled={testingConfig || !form.url || (isCurrentWriteMethod && !form.allow_write_method)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50"
                  >
                    {testingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                    Probar solicitud
                  </button>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Envía una solicitud HTTP real sin guardar cambios en API Pulse.
                  </p>
                </div>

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

      {/* Modal de confirmación de eliminación definitiva */}
      {deleteTarget && (
        <Modal onClose={() => setDeleteTarget(null)} label="Confirmar eliminación definitiva">
          <form
            onSubmit={handleConfirmDelete}
            className="w-full max-w-md space-y-4 rounded-2xl border border-rose-200 bg-white p-6 shadow-2xl"
          >
            <h2 className="text-base font-bold text-rose-900">Eliminar definitivamente</h2>
            <p className="text-xs text-slate-600">
              Esta acción borrará <strong>{deleteTarget.name}</strong> junto con todo su historial de revisiones e incidentes. Si deseas conservar reportes, usa <strong>Archivar</strong> en su lugar.
            </p>
            <div>
              <label htmlFor="delete-confirm-name" className="mb-1 block text-xs font-semibold text-slate-700">
                Escribe <code className="rounded bg-slate-100 px-1 py-0.5 font-mono">{deleteTarget.name}</code> para confirmar:
              </label>
              <input
                id="delete-confirm-name"
                required
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-rose-500"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={deleting || deleteConfirmText.trim() !== deleteTarget.name}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {deleting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Eliminar definitivamente
              </button>
            </div>
          </form>
        </Modal>
      )}

      {importOpen && (
        <ImportModal
          onClose={() => setImportOpen(false)}
          onImported={(res) => {
            showToast('success', `Importación lista: ${res.created} creadas, ${res.updated} actualizadas, ${res.skipped} omitidas.`);
            loadData();
          }}
        />
      )}
    </div>
  );
}
