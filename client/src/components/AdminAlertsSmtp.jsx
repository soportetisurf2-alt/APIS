import Modal from './Modal.jsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  CheckCircle2,
  Database,
  Eye,
  KeyRound,
  Loader2,
  Mail,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Shield,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api.js';
import { formatDateTime } from './StatusBadge.jsx';
import { AuditPanel, ChannelsPoliciesPanel, UsersPanel } from './AdminOpsPanels.jsx';
import { TelemetryPanel, WorkersPanel } from './EnterpriseOpsPanels.jsx';

export default function AdminAlertsSmtp() {
  const [subTab, setSubTab] = useState('smtp');
  const [settings, setSettings] = useState(null);
  const [smtpPassInput, setSmtpPassInput] = useState('');
  const [clearPass, setClearPass] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState(null);

  const [testEmailTo, setTestEmailTo] = useState('');
  const [sendingTest, setSendingTest] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const [emails, setEmails] = useState([]);
  const [previewEmail, setPreviewEmail] = useState(null);

  const [outbox, setOutbox] = useState([]);
  const [retryingId, setRetryingId] = useState(null);
  const [health, setHealth] = useState(null);
  const [backingUp, setBackingUp] = useState(false);
  const [backupMsg, setBackupMsg] = useState(null);

  // Cambio de contraseña
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [pwStatus, setPwStatus] = useState(null);
  const [changingPw, setChangingPw] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [sRes, eRes, oRes, hRes] = await Promise.all([
        api.getSettings(),
        api.getEmails(100, 0),
        api.getOutbox(50).catch(() => ({ items: [] })),
        api.getAdminHealth().catch(() => null),
      ]);
      setSettings(sRes.settings);
      setEmails(eRes.emails || []);
      setOutbox(oRes.items || []);
      setHealth(hRes);
      if (!testEmailTo && sRes.settings.default_alert_emails) {
        setTestEmailTo(sRes.settings.default_alert_emails.split(',')[0].trim());
      }
    } catch (err) {
      setSaveMsg({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  }, [testEmailTo]);

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function applyPreset(preset) {
    if (preset === 'gmail') {
      setSettings((s) => ({
        ...s,
        smtp_mode: 'smtp',
        smtp_host: 'smtp.gmail.com',
        smtp_port: '587',
        smtp_secure: false,
      }));
    } else if (preset === 'outlook') {
      setSettings((s) => ({
        ...s,
        smtp_mode: 'smtp',
        smtp_host: 'smtp.office365.com',
        smtp_port: '587',
        smtp_secure: false,
      }));
    } else {
      setSettings((s) => ({
        ...s,
        smtp_mode: 'smtp',
        smtp_host: s.smtp_host || '',
        smtp_port: s.smtp_port || '587',
        smtp_secure: Boolean(s.smtp_secure),
      }));
    }
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    setSaving(true);
    setSaveMsg(null);
    try {
      const payload = {
        ...settings,
        smtp_pass: smtpPassInput || undefined,
        clear_smtp_pass: clearPass,
      };
      const res = await api.saveSettings(payload);
      setSettings(res.settings);
      setSmtpPassInput('');
      setClearPass(false);
      setSaveMsg({ type: 'success', text: res.message });
    } catch (err) {
      setSaveMsg({ type: 'error', text: err.message || 'No se pudo guardar la configuración.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleSendTestEmail() {
    if (!testEmailTo.trim()) return;
    setSendingTest(true);
    setTestResult(null);
    try {
      const cfgOverride = {
        ...settings,
        ...(smtpPassInput ? { smtp_pass: smtpPassInput } : {}),
      };
      const res = await api.sendTestEmail(testEmailTo.trim(), cfgOverride);
      setTestResult({ ok: true, text: res.message });
      const eRes = await api.getEmails(100, 0);
      setEmails(eRes.emails || []);
    } catch (err) {
      setTestResult({ ok: false, text: err.data?.error || err.message });
      const eRes = await api.getEmails(100, 0).catch(() => null);
      if (eRes) setEmails(eRes.emails || []);
    } finally {
      setSendingTest(false);
    }
  }

  async function handleRetryOutbox(id) {
    setRetryingId(id);
    try {
      await api.retryOutbox(id);
      await loadAll();
    } catch (err) {
      setSaveMsg({ type: 'error', text: err.message });
    } finally {
      setRetryingId(null);
    }
  }

  async function handleBackup() {
    setBackingUp(true);
    setBackupMsg(null);
    try {
      const res = await api.createBackup();
      setBackupMsg({
        ok: true,
        text: `Respaldo verificado creado: ${res.backup.fileName} (${Math.round(res.backup.sizeBytes / 1024)} KB, ${res.backup.tablesCount} tablas).`,
      });
    } catch (err) {
      setBackupMsg({ ok: false, text: err.message });
    } finally {
      setBackingUp(false);
    }
  }

  async function handleChangePassword(e) {
    e.preventDefault();
    setChangingPw(true);
    setPwStatus(null);
    try {
      const res = await api.changePassword(currentPassword, newPassword);
      setPwStatus({ ok: true, text: res.message });
      setCurrentPassword('');
      setNewPassword('');
    } catch (err) {
      setPwStatus({ ok: false, text: err.message });
    } finally {
      setChangingPw(false);
    }
  }

  if (!loading && !settings) {
    return (
      <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-rose-900">
        <h1>No se pudo cargar la configuración</h1>
        <p>{saveMsg?.text}</p>
        <button
          type="button"
          className="mt-4 rounded-xl border px-4 py-2"
          onClick={() => {
            setLoading(true);
            loadAll();
          }}
        >
          Reintentar
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[300px] items-center justify-center">
        <Loader2 className="h-7 w-7 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-1.5 border-b border-slate-200 pb-3">
        {[
          { id: 'smtp', label: 'Correo y Políticas' },
          { id: 'channels', label: 'Canales y Reglas' },
          { id: 'workers', label: 'Multipunto' },
          { id: 'telemetry', label: 'Telemetría' },
          { id: 'users', label: 'Usuarios y Roles' },
          { id: 'audit', label: 'Auditoría' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            aria-current={subTab === t.id ? 'true' : undefined}
            onClick={() => setSubTab(t.id)}
            className={`rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
              subTab === t.id ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {subTab === 'channels' && <ChannelsPoliciesPanel />}
      {subTab === 'workers' && <WorkersPanel />}
      {subTab === 'telemetry' && <TelemetryPanel />}
      {subTab === 'users' && <UsersPanel />}
      {subTab === 'audit' && <AuditPanel />}

      {subTab === 'smtp' && (
      <>
      {/* Configuración de Correo y Seguridad */}
      <form onSubmit={handleSaveSettings} className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex flex-col gap-3 border-b border-slate-100 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Mail className="h-5 w-5 text-indigo-600" />
              <h1 className="text-lg font-bold text-slate-900">Alertas, Correo (SMTP) y Políticas</h1>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              Configura notificaciones por correo, retención histórica, concurrencia y seguridad de destinos.
            </p>
          </div>

          <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => setSettings({ ...settings, smtp_mode: 'test' })}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition ${
                settings.smtp_mode === 'test'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Modo Prueba
            </button>
            <button
              type="button"
              onClick={() => setSettings({ ...settings, smtp_mode: 'smtp' })}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition ${
                settings.smtp_mode === 'smtp'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              SMTP Real
            </button>
          </div>
        </div>

        {saveMsg && (
          <div
            role="status"
            className={`mt-4 flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-medium ${
              saveMsg.type === 'error'
                ? 'border-rose-200 bg-rose-50 text-rose-700'
                : 'border-emerald-200 bg-emerald-50 text-emerald-700'
            }`}
          >
            {saveMsg.type === 'error' ? <XCircle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
            <span>{saveMsg.text}</span>
          </div>
        )}

        {settings.smtp_mode === 'test' ? (
          <div className="mt-4 rounded-xl border border-indigo-100 bg-indigo-50/70 p-4 text-xs text-indigo-900">
            <strong>Modo Prueba activo:</strong> No se requieren credenciales SMTP. Todas las alertas de caída, recuperación parcial y recuperación total se guardarán en el historial para previsualización.
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-slate-500">Plantillas rápidas:</span>
              <button
                type="button"
                onClick={() => applyPreset('gmail')}
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                Gmail
              </button>
              <button
                type="button"
                onClick={() => applyPreset('outlook')}
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                Outlook / Office 365
              </button>
              <button
                type="button"
                onClick={() => applyPreset('custom')}
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                Servidor propio
              </button>
            </div>

            {settings.smtp_host === 'smtp.gmail.com' && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                <strong>Tip para Gmail:</strong> usa una <em>Contraseña de aplicación</em> de 16 caracteres.
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              <div className="sm:col-span-2">
                <label htmlFor="AdminAlertsSmtp-field-1" className="mb-1 block text-xs font-semibold text-slate-700">
                  Servidor SMTP (Host)
                </label>
                <input
                  id="AdminAlertsSmtp-field-1"
                  value={settings.smtp_host}
                  onChange={(e) => setSettings({ ...settings, smtp_host: e.target.value })}
                  placeholder="smtp.gmail.com"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label htmlFor="AdminAlertsSmtp-field-2" className="mb-1 block text-xs font-semibold text-slate-700">
                  Puerto
                </label>
                <input
                  id="AdminAlertsSmtp-field-2"
                  type="number"
                  value={settings.smtp_port}
                  onChange={(e) => setSettings({ ...settings, smtp_port: e.target.value })}
                  placeholder="587"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div className="flex items-end pb-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
                  <input
                    type="checkbox"
                    checked={Boolean(settings.smtp_secure)}
                    onChange={(e) => setSettings({ ...settings, smtp_secure: e.target.checked })}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  SSL/TLS (puerto 465)
                </label>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="AdminAlertsSmtp-user" className="mb-1 block text-xs font-semibold text-slate-700">
                  Usuario SMTP
                </label>
                <input
                  id="AdminAlertsSmtp-user"
                  value={settings.smtp_user}
                  onChange={(e) => setSettings({ ...settings, smtp_user: e.target.value })}
                  placeholder="alertas@tudominio.com"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="AdminAlertsSmtp-field-3" className="mb-1 block text-xs font-semibold text-slate-700">
                  Contraseña SMTP (cifrada){' '}
                  {settings.has_smtp_pass && !clearPass && <span className="text-emerald-600">(guardada)</span>}
                </label>
                <div className="flex gap-2">
                  <input
                    id="AdminAlertsSmtp-field-3"
                    type="password"
                    value={smtpPassInput}
                    onChange={(e) => {
                      setSmtpPassInput(e.target.value);
                      setClearPass(false);
                    }}
                    placeholder={
                      settings.has_smtp_pass && !clearPass
                        ? '•••••••• (deja vacío para conservar)'
                        : 'Contraseña o App Password'
                    }
                    className="flex-1 rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
                  />
                  {settings.has_smtp_pass && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearPass(true);
                        setSmtpPassInput('');
                      }}
                      className="rounded-xl border border-slate-200 px-3 py-2 text-[11px] font-semibold text-slate-500 hover:bg-slate-50"
                    >
                      Limpiar
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Opciones generales */}
        <div className="mt-5 grid grid-cols-1 gap-4 border-t border-slate-100 pt-5 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label htmlFor="AdminAlertsSmtp-field-4" className="mb-1 block text-xs font-semibold text-slate-700">
              Nombre del remitente
            </label>
            <input
              id="AdminAlertsSmtp-field-4"
              value={settings.smtp_from_name}
              onChange={(e) => setSettings({ ...settings, smtp_from_name: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-field-5" className="mb-1 block text-xs font-semibold text-slate-700">
              Correo remitente
            </label>
            <input
              id="AdminAlertsSmtp-field-5"
              type="email"
              value={settings.smtp_from_email}
              onChange={(e) => setSettings({ ...settings, smtp_from_email: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-field-6" className="mb-1 block text-xs font-semibold text-slate-700">
              Título del portal
            </label>
            <input
              id="AdminAlertsSmtp-field-6"
              value={settings.portal_title}
              onChange={(e) => setSettings({ ...settings, portal_title: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="AdminAlertsSmtp-field-7" className="mb-1 block text-xs font-semibold text-slate-700">
              Destinatarios globales por defecto (separados por comas)
            </label>
            <input
              id="AdminAlertsSmtp-field-7"
              value={settings.default_alert_emails}
              onChange={(e) => setSettings({ ...settings, default_alert_emails: e.target.value })}
              placeholder="sistemas@empresa.com, soporte@empresa.com"
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-field-8" className="mb-1 block text-xs font-semibold text-slate-700">
              Cooldown entre alertas (min)
            </label>
            <input
              id="AdminAlertsSmtp-field-8"
              type="number"
              min={0}
              max={1440}
              value={settings.alert_cooldown_minutes}
              onChange={(e) => setSettings({ ...settings, alert_cooldown_minutes: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-field-9" className="mb-1 block text-xs font-semibold text-slate-700">
              Umbral latencia degradada (ms)
            </label>
            <input
              id="AdminAlertsSmtp-field-9"
              type="number"
              min={200}
              max={30000}
              value={settings.degraded_threshold_ms}
              onChange={(e) => setSettings({ ...settings, degraded_threshold_ms: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-retention" className="mb-1 block text-xs font-semibold text-slate-700">
              Retención de checks (días)
            </label>
            <input
              id="AdminAlertsSmtp-retention"
              type="number"
              min={1}
              max={3650}
              value={settings.retention_days ?? 90}
              onChange={(e) => setSettings({ ...settings, retention_days: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="AdminAlertsSmtp-conc" className="mb-1 block text-xs font-semibold text-slate-700">
              Checks simultáneos máx.
            </label>
            <input
              id="AdminAlertsSmtp-conc"
              type="number"
              min={1}
              max={50}
              value={settings.max_concurrent_checks ?? 5}
              onChange={(e) => setSettings({ ...settings, max_concurrent_checks: e.target.value })}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        {/* Políticas de seguridad y privacidad */}
        <div className="mt-5 space-y-4 border-t border-slate-100 pt-5">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-slate-600">
            <Shield className="h-4 w-4 text-indigo-600" />
            Seguridad SSRF y privacidad pública
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label htmlFor="AdminAlertsSmtp-ssrf" className="mb-1 block text-xs font-semibold text-slate-700">
                Lista blanca de hosts/IPs privados (SSRF allowlist, separados por comas)
              </label>
              <input
                id="AdminAlertsSmtp-ssrf"
                value={settings.ssrf_allowlist || ''}
                onChange={(e) => setSettings({ ...settings, ssrf_allowlist: e.target.value })}
                placeholder="Ej. 172.16.2.20, 10.0.1.0/24, intranet.empresa.local"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label htmlFor="AdminAlertsSmtp-tz" className="mb-1 block text-xs font-semibold text-slate-700">
                Zona horaria
              </label>
              <input
                id="AdminAlertsSmtp-tz"
                value={settings.timezone || 'America/Mexico_City'}
                onChange={(e) => setSettings({ ...settings, timezone: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-indigo-500"
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-6">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={Boolean(settings.notify_on_recovery)}
                onChange={(e) => setSettings({ ...settings, notify_on_recovery: e.target.checked })}
                className="rounded border-slate-300 text-indigo-600"
              />
              Enviar correo al recuperarse una API caída
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={Boolean(settings.public_hide_private_urls)}
                onChange={(e) => setSettings({ ...settings, public_hide_private_urls: e.target.checked })}
                className="rounded border-slate-300 text-indigo-600"
              />
              Ocultar URLs privadas en panel público
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={Boolean(settings.capture_response_snippets)}
                onChange={(e) => setSettings({ ...settings, capture_response_snippets: e.target.checked })}
                className="rounded border-slate-300 text-indigo-600"
              />
              Guardar fragmentos sanitizados de respuesta en checks
            </label>
          </div>
        </div>

        {/* Detección de anomalías local */}
        <div className="mt-5 space-y-4 border-t border-slate-100 pt-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-slate-600">
              <Activity className="h-4 w-4 text-indigo-600" />
              Detección local de anomalías (Mediana + MAD)
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={settings.anomaly_enabled !== false}
                onChange={(e) => setSettings({ ...settings, anomaly_enabled: e.target.checked })}
                className="rounded border-slate-300 text-indigo-600"
              />
              Activar detector
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div>
              <label htmlFor="anom-win" className="mb-1 block text-xs font-semibold text-slate-700">Ventana (h)</label>
              <input
                id="anom-win"
                type="number"
                min={1}
                max={168}
                value={settings.anomaly_window_hours ?? 24}
                onChange={(e) => setSettings({ ...settings, anomaly_window_hours: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label htmlFor="anom-min" className="mb-1 block text-xs font-semibold text-slate-700">Mín. muestras</label>
              <input
                id="anom-min"
                type="number"
                min={5}
                max={500}
                value={settings.anomaly_min_samples ?? 15}
                onChange={(e) => setSettings({ ...settings, anomaly_min_samples: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label htmlFor="anom-z" className="mb-1 block text-xs font-semibold text-slate-700">Sensibilidad (σ)</label>
              <input
                id="anom-z"
                type="number"
                step="0.5"
                min={1.5}
                max={10}
                value={settings.anomaly_z_threshold ?? 3.5}
                onChange={(e) => setSettings({ ...settings, anomaly_z_threshold: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label htmlFor="anom-delta" className="mb-1 block text-xs font-semibold text-slate-700">Delta mín. (ms)</label>
              <input
                id="anom-delta"
                type="number"
                min={10}
                max={10000}
                value={settings.anomaly_min_delta_ms ?? 150}
                onChange={(e) => setSettings({ ...settings, anomaly_min_delta_ms: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label htmlFor="anom-streak" className="mb-1 block text-xs font-semibold text-slate-700">Racha consec.</label>
              <input
                id="anom-streak"
                type="number"
                min={1}
                max={10}
                value={settings.anomaly_consecutive_required ?? 3}
                onChange={(e) => setSettings({ ...settings, anomaly_consecutive_required: e.target.value })}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
          </div>
        </div>

        {/* Acciones de guardado y correo de prueba */}
        <div className="mt-6 flex flex-col gap-4 border-t border-slate-100 pt-5 lg:flex-row lg:items-center lg:justify-between">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-60"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Guardar configuración
          </button>

          <div className="flex flex-1 flex-wrap items-center gap-2 lg:max-w-lg lg:justify-end">
            <input
              type="email"
              aria-label="Enviar prueba a"
              value={testEmailTo}
              onChange={(e) => setTestEmailTo(e.target.value)}
              placeholder="tu-correo@empresa.com"
              className="min-w-[200px] flex-1 rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />
            <button
              type="button"
              onClick={handleSendTestEmail}
              disabled={sendingTest || !testEmailTo.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {sendingTest ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              Enviar correo de prueba
            </button>
          </div>
        </div>

        {testResult && (
          <div
            className={`mt-3 rounded-xl border px-4 py-2.5 text-xs font-medium ${
              testResult.ok
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {testResult.text}
          </div>
        )}
      </form>

      {/* Salud del motor y respaldo SQLite */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <Activity className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-sm font-bold text-slate-900">Salud del Motor y Respaldo SQLite</h2>
              <p className="text-xs text-slate-500">
                Estado interno del planificador, cola de notificaciones y respaldos consistentes (WAL).
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleBackup}
            disabled={backingUp}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {backingUp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Database className="h-3.5 w-3.5" />}
            Crear respaldo SQLite
          </button>
        </div>

        {health && (
          <div className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4 lg:grid-cols-6">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">Planificador</div>
              <div className={`mt-1 font-bold ${health.monitor.stale ? 'text-amber-700' : health.monitor.loopActive ? 'text-emerald-700' : 'text-slate-600'}`}>
                {health.monitor.stale ? 'Atrasado' : health.monitor.loopActive ? 'Activo' : 'Detenido'}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">En curso / Cola</div>
              <div className="mt-1 font-bold text-slate-900 tabular-nums">
                {health.monitor.inFlightCount} / {health.monitor.queueDepth}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">Retraso prom.</div>
              <div className="mt-1 font-bold text-slate-900 tabular-nums">{health.monitor.avgScheduleLagMs} ms</div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">Outbox pend.</div>
              <div className="mt-1 font-bold text-slate-900 tabular-nums">
                {health.monitor.outboxPending} ({health.monitor.outboxFailed + health.monitor.outboxDead} err.)
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">Checks totales</div>
              <div className="mt-1 font-bold text-slate-900 tabular-nums">
                {health.database.totalChecks.toLocaleString('es-MX')}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-slate-500">Rollups hist.</div>
              <div className="mt-1 font-bold text-slate-900 tabular-nums">
                {health.database.totalRollups.toLocaleString('es-MX')}
              </div>
            </div>
          </div>
        )}

        {backupMsg && (
          <div
            role="status"
            className={`mt-3 rounded-xl border px-4 py-2.5 text-xs font-medium ${
              backupMsg.ok
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {backupMsg.text}
          </div>
        )}
      </div>

      {/* Cola de notificaciones (Outbox) */}
      {outbox.length > 0 && (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Cola de Alertas (Outbox)</h2>
              <p className="text-xs text-slate-500">Envíos transaccionales con deduplicación y reintentos</p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Fecha</th>
                  <th className="px-4 py-3">Evento</th>
                  <th className="px-4 py-3">API</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3">Intentos</th>
                  <th className="px-4 py-3 text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {outbox.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="whitespace-nowrap px-4 py-3 text-slate-500 tabular-nums">
                      {formatDateTime(item.created_at)}
                    </td>
                    <td className="px-4 py-3 font-medium text-slate-800">
                      {item.event_type === 'down'
                        ? 'Caída'
                        : item.event_type === 'partial_recovery'
                          ? 'Recup. parcial'
                          : 'Recuperación'}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{item.api_name || `#${item.api_id}`}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          item.status === 'sent' || item.status === 'simulated'
                            ? 'bg-emerald-100 text-emerald-700'
                            : item.status === 'pending'
                              ? 'bg-indigo-100 text-indigo-700'
                              : item.status === 'cancelled'
                                ? 'bg-slate-100 text-slate-600'
                                : 'bg-rose-100 text-rose-700'
                        }`}
                      >
                        {item.status}
                      </span>
                      {item.last_error && (
                        <div className="mt-0.5 max-w-[200px] truncate text-[10px] text-rose-600" title={item.last_error}>
                          {item.last_error}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600 tabular-nums">
                      {item.attempts} / {item.max_attempts}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {['failed', 'dead', 'pending'].includes(item.status) && (
                        <button
                          type="button"
                          onClick={() => handleRetryOutbox(item.id)}
                          disabled={retryingId === item.id}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Reintentar
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Historial de Correos */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Historial de Correos y Alertas</h2>
            <p className="text-xs text-slate-500">Últimos 100 eventos de notificación (reales o simulados)</p>
          </div>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refrescar
          </button>
        </div>

        {emails.length === 0 ? (
          <div className="px-5 py-10 text-center text-xs text-slate-500">
            Aún no se han generado alertas ni correos de prueba.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-100 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Fecha</th>
                  <th className="px-4 py-3">Tipo</th>
                  <th className="px-4 py-3">API</th>
                  <th className="px-4 py-3">Destinatarios</th>
                  <th className="px-4 py-3">Asunto</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3 text-right">Vista previa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {emails.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70">
                    <td className="whitespace-nowrap px-4 py-3 text-slate-500 tabular-nums">
                      {formatDateTime(log.sent_at)}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          log.event_type === 'down'
                            ? 'bg-rose-100 text-rose-700'
                            : log.event_type === 'partial_recovery'
                              ? 'bg-amber-100 text-amber-800'
                              : log.event_type === 'recovery'
                                ? 'bg-emerald-100 text-emerald-700'
                                : 'bg-sky-100 text-sky-700'
                        }`}
                      >
                        {log.event_type === 'down'
                          ? 'Caída'
                          : log.event_type === 'partial_recovery'
                            ? 'Recup. parcial'
                            : log.event_type === 'recovery'
                              ? 'Recuperación'
                              : 'Prueba'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{log.api_name || 'Sistema'}</td>
                    <td className="max-w-[180px] truncate px-4 py-3 text-slate-600">{log.recipients}</td>
                    <td className="max-w-[260px] truncate px-4 py-3 font-medium text-slate-900">{log.subject}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          log.status === 'sent'
                            ? 'bg-emerald-100 text-emerald-700'
                            : log.status === 'simulated'
                              ? 'bg-indigo-100 text-indigo-700'
                              : 'bg-rose-100 text-rose-700'
                        }`}
                      >
                        {log.status === 'sent'
                          ? 'Enviado'
                          : log.status === 'simulated'
                            ? 'Simulado'
                            : 'Error'}
                      </span>
                      {log.error_message && (
                        <div className="mt-0.5 max-w-[160px] truncate text-[10px] text-rose-600" title={log.error_message}>
                          {log.error_message}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => setPreviewEmail(log)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Ver
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Cambio de contraseña */}
      <form onSubmit={handleChangePassword} className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex items-center gap-2">
          <KeyRound className="h-5 w-5 text-slate-600" />
          <h2 className="text-sm font-bold text-slate-900">Cambiar contraseña de Administrador</h2>
        </div>
        <p className="mt-1 text-xs text-slate-500">
          Requisitos: mínimo 10 caracteres, una mayúscula, una minúscula y un número. Al cambiarla se cerrarán las demás sesiones.
        </p>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <input
            type="password"
            required
            aria-label="Contraseña actual"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder="Contraseña actual"
            className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
          />
          <input
            type="password"
            required
            minLength={10}
            aria-label="Nueva contraseña"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Nueva contraseña (mín. 10 caracteres)"
            className="rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-indigo-500"
          />
          <button
            type="submit"
            disabled={changingPw}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {changingPw && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Actualizar contraseña
          </button>
        </div>
        {pwStatus && (
          <p className={`mt-2 text-xs font-medium ${pwStatus.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
            {pwStatus.text}
          </p>
        )}
      </form>
      </>
      )}

      {/* Modal Vista Previa Correo */}
      {previewEmail && (
        <Modal onClose={() => setPreviewEmail(null)} label="Vista previa del correo">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-100 px-6 py-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900">{previewEmail.subject}</h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Para: {previewEmail.recipients} • {formatDateTime(previewEmail.sent_at)}
                </p>
              </div>
              <button
                onClick={() => setPreviewEmail(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X aria-label="Cerrar ventana" className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto bg-slate-100 p-4">
              <iframe
                title="Vista previa de correo"
                sandbox=""
                srcDoc={previewEmail.body_html || '<p>Sin contenido HTML</p>'}
                className="h-[460px] w-full rounded-xl border border-slate-200 bg-white"
              />
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
