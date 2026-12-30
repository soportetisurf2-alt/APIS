import express from 'express';
import { getDb, getSettings, setSettings, toPlain } from '../db.js';
import { requireAdmin } from '../auth.js';
import { executeHttpCheck, runApiCheck } from '../monitor.js';
import { sendTestEmail } from '../mailer.js';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ALLOWED_AUTH = new Set(['none', 'bearer', 'api_key', 'basic']);

function normalizeJsonString(value, fallback = '{}') {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return fallback;
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function validateApiPayload(body) {
  const name = String(body.name || '').trim();
  const url = String(body.url || '').trim();
  const method = String(body.method || 'GET').toUpperCase();
  const authType = String(body.auth_type || 'none').toLowerCase();

  if (!name) return { error: 'El nombre de la API es obligatorio.' };
  if (!url || !/^https?:\/\//i.test(url)) {
    return { error: 'La URL debe ser válida e iniciar con http:// o https://.' };
  }
  if (!ALLOWED_METHODS.has(method)) {
    return { error: `Método HTTP inválido: ${method}.` };
  }
  if (!ALLOWED_AUTH.has(authType)) {
    return { error: `Tipo de autenticación inválido: ${authType}.` };
  }

  return {
    data: {
      name,
      description: String(body.description || '').trim(),
      group_name: String(body.group_name || 'General').trim() || 'General',
      url,
      method,
      headers_json: normalizeJsonString(body.headers ?? body.headers_json, '{}'),
      auth_type: authType,
      auth_config_json: normalizeJsonString(body.auth_config ?? body.auth_config_json, '{}'),
      body: String(body.body || ''),
      expected_status_codes: String(body.expected_status_codes || '2xx').trim() || '2xx',
      expected_body_contains: String(body.expected_body_contains || '').trim(),
      timeout_ms: Math.min(60000, Math.max(1000, Number(body.timeout_ms) || 10000)),
      interval_seconds: Math.min(86400, Math.max(10, Number(body.interval_seconds) || 60)),
      failure_threshold: Math.min(20, Math.max(1, Number(body.failure_threshold) || 2)),
      alert_emails: String(body.alert_emails || '').trim(),
      enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
    },
  };
}

function formatAdminApiRow(row) {
  const api = toPlain(row);
  let headers = {};
  let auth_config = {};
  try {
    headers = JSON.parse(api.headers_json || '{}');
  } catch {
    headers = {};
  }
  try {
    auth_config = JSON.parse(api.auth_config_json || '{}');
  } catch {
    auth_config = {};
  }
  return {
    ...api,
    enabled: Boolean(api.enabled),
    headers,
    auth_config,
  };
}

export function createAdminRouter() {
  const router = express.Router();
  router.use(requireAdmin);

  // Listar todas las APIs con configuración completa
  router.get('/apis', (req, res) => {
    const rows = getDb().prepare('SELECT * FROM apis ORDER BY group_name ASC, name ASC').all();
    res.json({ apis: rows.map(formatAdminApiRow) });
  });

  // Prueba en seco sin guardar en BD
  router.post('/apis/test', async (req, res) => {
    const b = req.body || {};
    const config = {
      url: b.url,
      method: b.method || 'GET',
      headers_json: normalizeJsonString(b.headers ?? b.headers_json, '{}'),
      auth_type: b.auth_type || 'none',
      auth_config_json: normalizeJsonString(b.auth_config ?? b.auth_config_json, '{}'),
      body: b.body || '',
      expected_status_codes: b.expected_status_codes || '2xx',
      expected_body_contains: b.expected_body_contains || '',
      timeout_ms: b.timeout_ms || 10000,
    };
    const result = await executeHttpCheck(config);
    res.json({ result });
  });

  // Crear API
  router.post('/apis', async (req, res) => {
    const parsed = validateApiPayload(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const d = parsed.data;
    const nowIso = new Date().toISOString();
    const initialStatus = d.enabled ? 'pending' : 'paused';

    const insertRes = getDb()
      .prepare(`
        INSERT INTO apis (
          name, description, group_name, url, method, headers_json, auth_type, auth_config_json,
          body, expected_status_codes, expected_body_contains, timeout_ms, interval_seconds,
          failure_threshold, alert_emails, enabled, current_status, consecutive_failures,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `)
      .run(
        d.name,
        d.description,
        d.group_name,
        d.url,
        d.method,
        d.headers_json,
        d.auth_type,
        d.auth_config_json,
        d.body,
        d.expected_status_codes,
        d.expected_body_contains,
        d.timeout_ms,
        d.interval_seconds,
        d.failure_threshold,
        d.alert_emails,
        d.enabled,
        initialStatus,
        nowIso,
        nowIso
      );

    const newId = Number(insertRes.lastInsertRowid);

    // Ejecutar una primera revisión inmediata si está habilitada y se solicita
    if (d.enabled && req.body?.runInitialCheck !== false) {
      await runApiCheck(newId).catch(() => null);
    }

    const row = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(newId);
    res.status(201).json({ api: formatAdminApiRow(row) });
  });

  // Actualizar API
  router.put('/apis/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const parsed = validateApiPayload(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const d = parsed.data;
    const nowIso = new Date().toISOString();
    const nextStatus = !d.enabled
      ? 'paused'
      : existing.current_status === 'paused'
        ? 'pending'
        : existing.current_status;

    getDb()
      .prepare(`
        UPDATE apis
        SET name = ?, description = ?, group_name = ?, url = ?, method = ?,
            headers_json = ?, auth_type = ?, auth_config_json = ?, body = ?,
            expected_status_codes = ?, expected_body_contains = ?, timeout_ms = ?,
            interval_seconds = ?, failure_threshold = ?, alert_emails = ?,
            enabled = ?, current_status = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        d.name,
        d.description,
        d.group_name,
        d.url,
        d.method,
        d.headers_json,
        d.auth_type,
        d.auth_config_json,
        d.body,
        d.expected_status_codes,
        d.expected_body_contains,
        d.timeout_ms,
        d.interval_seconds,
        d.failure_threshold,
        d.alert_emails,
        d.enabled,
        nextStatus,
        nowIso,
        id
      );

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ api: formatAdminApiRow(updated) });
  });

  // Pausar / Reanudar API
  router.patch('/apis/:id/toggle', (req, res) => {
    const id = Number(req.params.id);
    const existing = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const nextEnabled = existing.enabled ? 0 : 1;
    const nextStatus = nextEnabled ? 'pending' : 'paused';
    getDb()
      .prepare('UPDATE apis SET enabled = ?, current_status = ?, updated_at = ? WHERE id = ?')
      .run(nextEnabled, nextStatus, new Date().toISOString(), id);

    const updated = getDb().prepare('SELECT * FROM apis WHERE id = ?').get(id);
    res.json({ api: formatAdminApiRow(updated) });
  });

  // Eliminar API
  router.delete('/apis/:id', (req, res) => {
    const id = Number(req.params.id);
    const result = getDb().prepare('DELETE FROM apis WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: 'API no encontrada.' });
    res.json({ ok: true });
  });

  // Ejecutar revisión manual inmediata
  router.post('/apis/:id/check', async (req, res) => {
    const id = Number(req.params.id);
    const existing = getDb().prepare('SELECT id FROM apis WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'API no encontrada.' });

    const outcome = await runApiCheck(id);
    if (!outcome) {
      return res.status(409).json({ error: 'Ya hay una revisión en curso para esta API.' });
    }
    res.json({
      check: outcome.check,
      api: formatAdminApiRow(outcome.api),
      incidentEvent: outcome.incidentEvent,
      alertResult: outcome.alertResult,
    });
  });

  // Obtener configuración (sin exponer contraseña SMTP en texto plano)
  router.get('/settings', (req, res) => {
    const s = getSettings();
    res.json({
      settings: {
        smtp_mode: s.smtp_mode || 'test',
        smtp_host: s.smtp_host || '',
        smtp_port: s.smtp_port || '587',
        smtp_secure: s.smtp_secure === 'true',
        smtp_user: s.smtp_user || '',
        has_smtp_pass: Boolean(s.smtp_pass),
        smtp_from_name: s.smtp_from_name || 'API Pulse Monitor',
        smtp_from_email: s.smtp_from_email || '',
        default_alert_emails: s.default_alert_emails || '',
        notify_on_recovery: s.notify_on_recovery !== 'false',
        alert_cooldown_minutes: Number(s.alert_cooldown_minutes ?? 15),
        portal_title: s.portal_title || 'API Pulse',
        degraded_threshold_ms: Number(s.degraded_threshold_ms ?? 1500),
      },
    });
  });

  // Guardar configuración
  router.put('/settings', (req, res) => {
    const b = req.body || {};
    const existing = getSettings();
    const updates = {
      smtp_mode: b.smtp_mode === 'smtp' ? 'smtp' : 'test',
      smtp_host: String(b.smtp_host ?? existing.smtp_host ?? '').trim(),
      smtp_port: String(Number(b.smtp_port) || 587),
      smtp_secure: b.smtp_secure === true || b.smtp_secure === 'true' ? 'true' : 'false',
      smtp_user: String(b.smtp_user ?? existing.smtp_user ?? '').trim(),
      smtp_from_name: String(b.smtp_from_name ?? existing.smtp_from_name ?? 'API Pulse Monitor').trim(),
      smtp_from_email: String(b.smtp_from_email ?? existing.smtp_from_email ?? '').trim(),
      default_alert_emails: String(b.default_alert_emails ?? existing.default_alert_emails ?? '').trim(),
      notify_on_recovery: b.notify_on_recovery === false || b.notify_on_recovery === 'false' ? 'false' : 'true',
      alert_cooldown_minutes: String(Math.max(0, Number(b.alert_cooldown_minutes ?? 15))),
      portal_title: String(b.portal_title ?? existing.portal_title ?? 'API Pulse').trim() || 'API Pulse',
      degraded_threshold_ms: String(Math.max(200, Number(b.degraded_threshold_ms ?? 1500))),
    };

    if (b.clear_smtp_pass === true) {
      updates.smtp_pass = '';
    } else if (typeof b.smtp_pass === 'string' && b.smtp_pass.length > 0) {
      updates.smtp_pass = b.smtp_pass;
    }

    setSettings(updates);
    const saved = getSettings();
    res.json({
      ok: true,
      message: 'Configuración guardada correctamente.',
      settings: {
        smtp_mode: saved.smtp_mode,
        smtp_host: saved.smtp_host,
        smtp_port: saved.smtp_port,
        smtp_secure: saved.smtp_secure === 'true',
        smtp_user: saved.smtp_user,
        has_smtp_pass: Boolean(saved.smtp_pass),
        smtp_from_name: saved.smtp_from_name,
        smtp_from_email: saved.smtp_from_email,
        default_alert_emails: saved.default_alert_emails,
        notify_on_recovery: saved.notify_on_recovery !== 'false',
        alert_cooldown_minutes: Number(saved.alert_cooldown_minutes ?? 15),
        portal_title: saved.portal_title,
        degraded_threshold_ms: Number(saved.degraded_threshold_ms ?? 1500),
      },
    });
  });

  // Enviar correo de prueba
  router.post('/settings/test-email', async (req, res) => {
    const { to, config } = req.body || {};
    const target = String(to || '').trim();
    if (!target || !target.includes('@')) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido para la prueba.' });
    }
    const result = await sendTestEmail(target, config || null);
    if (!result.ok) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Historial de correos / alertas
  router.get('/emails', (req, res) => {
    const rows = getDb()
      .prepare(`
        SELECT e.*, a.name AS api_name
        FROM email_logs e
        LEFT JOIN apis a ON a.id = e.api_id
        ORDER BY e.sent_at DESC
        LIMIT 100
      `)
      .all()
      .map(toPlain);

    res.json({ emails: rows });
  });

  return router;
}