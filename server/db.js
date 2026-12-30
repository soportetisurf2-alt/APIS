import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', 'data', 'monitor.db');

let db = null;

export function toPlain(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = typeof v === 'bigint' ? Number(v) : v;
    }
    return out;
  }
  return value;
}

export function getDb() {
  if (!db) {
    throw new Error('La base de datos aún no ha sido inicializada. Llama a initDb() primero.');
  }
  return db;
}

export function getSetting(key, fallback = '') {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function getSettings() {
  const rows = getDb().prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

export function setSettings(obj) {
  const stmt = getDb().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  getDb().exec('BEGIN');
  try {
    for (const [key, value] of Object.entries(obj)) {
      stmt.run(key, value === null || value === undefined ? '' : String(value));
    }
    getDb().exec('COMMIT');
  } catch (err) {
    getDb().exec('ROLLBACK');
    throw err;
  }
}

export function initDb(port = 3000) {
  const dbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : DEFAULT_DB_PATH;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS apis (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      group_name TEXT DEFAULT 'General',
      url TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'GET',
      headers_json TEXT DEFAULT '{}',
      auth_type TEXT DEFAULT 'none',
      auth_config_json TEXT DEFAULT '{}',
      body TEXT DEFAULT '',
      expected_status_codes TEXT DEFAULT '2xx',
      expected_body_contains TEXT DEFAULT '',
      timeout_ms INTEGER DEFAULT 10000,
      interval_seconds INTEGER DEFAULT 60,
      failure_threshold INTEGER DEFAULT 2,
      alert_emails TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      current_status TEXT DEFAULT 'pending',
      consecutive_failures INTEGER DEFAULT 0,
      last_checked_at TEXT,
      last_status_code INTEGER,
      last_response_time_ms INTEGER,
      last_error TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      api_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      status_code INTEGER,
      response_time_ms INTEGER,
      error_message TEXT DEFAULT '',
      response_snippet TEXT DEFAULT '',
      checked_at TEXT NOT NULL,
      FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_checks_api_time ON checks(api_id, checked_at);
    CREATE INDEX IF NOT EXISTS idx_checks_time ON checks(checked_at);

    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      api_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      started_at TEXT NOT NULL,
      resolved_at TEXT,
      duration_seconds INTEGER,
      failure_reason TEXT DEFAULT '',
      last_status_code INTEGER,
      alert_sent INTEGER DEFAULT 0,
      recovery_sent INTEGER DEFAULT 0,
      FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_incidents_api_started ON incidents(api_id, started_at);

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      api_id INTEGER,
      incident_id INTEGER,
      event_type TEXT NOT NULL,
      recipients TEXT NOT NULL,
      subject TEXT NOT NULL,
      status TEXT NOT NULL,
      preview_url TEXT DEFAULT '',
      body_html TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      sent_at TEXT NOT NULL,
      FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE SET NULL,
      FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `);

  seedDefaults(port);
  return db;
}

function seedDefaults(port) {
  const now = new Date();
  const nowIso = now.toISOString();

  // 1. Default settings
  const settingsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM settings').get().cnt);
  if (settingsCount === 0) {
    const defaults = {
      smtp_mode: 'test',
      smtp_host: '',
      smtp_port: '587',
      smtp_secure: 'false',
      smtp_user: '',
      smtp_pass: '',
      smtp_from_name: 'API Pulse Monitor',
      smtp_from_email: 'alertas@apipulse.local',
      default_alert_emails: 'equipo@empresa.com',
      notify_on_recovery: 'true',
      alert_cooldown_minutes: '15',
      portal_title: 'API Pulse',
      degraded_threshold_ms: '1500',
      jwt_secret: crypto.randomBytes(32).toString('hex'),
    };
    setSettings(defaults);
  } else if (!getSetting('jwt_secret')) {
    setSettings({ jwt_secret: crypto.randomBytes(32).toString('hex') });
  }

  // 2. Default admin user
  const usersCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt);
  if (usersCount === 0) {
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@apipulse.local').trim().toLowerCase();
    const adminPass = process.env.ADMIN_PASSWORD || 'Admin123!';
    const hash = bcrypt.hashSync(adminPass, 10);
    db.prepare(
      'INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(adminEmail, 'Administrador', hash, 'admin', nowIso);
  }

  // 3. Demo APIs and 7-day realistic historical checks
  const apisCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM apis').get().cnt);
  if (apisCount === 0) {
    const insertApi = db.prepare(`
      INSERT INTO apis (
        name, description, group_name, url, method, headers_json, auth_type, auth_config_json,
        body, expected_status_codes, expected_body_contains, timeout_ms, interval_seconds,
        failure_threshold, alert_emails, enabled, current_status, consecutive_failures,
        last_checked_at, last_status_code, last_response_time_ms, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const demoApis = [
      {
        name: 'API de Pagos (Demo)',
        description: 'Endpoint de demostración para procesamiento de pagos y salud de pasarela.',
        group_name: 'Demo',
        url: `http://127.0.0.1:${port}/api/mock/payments`,
        method: 'GET',
        headers_json: JSON.stringify({ Accept: 'application/json' }),
        body: '',
        expected_status_codes: '200',
        expected_body_contains: 'json:status=ok',
        interval_seconds: 30,
        failure_threshold: 2,
        baseLatency: 45,
        jitter: 25,
      },
      {
        name: 'API de Inventario (Demo)',
        description: 'Endpoint de demostración que consulta disponibilidad de catálogo.',
        group_name: 'Demo',
        url: `http://127.0.0.1:${port}/api/mock/inventory`,
        method: 'GET',
        headers_json: JSON.stringify({ Accept: 'application/json' }),
        body: '',
        expected_status_codes: '200',
        expected_body_contains: '',
        interval_seconds: 45,
        failure_threshold: 2,
        baseLatency: 170,
        jitter: 65,
      },
      {
        name: 'API de Notificaciones (Demo)',
        description: 'Endpoint POST simulado. Puedes provocar una caída desde el panel Admin para probar alertas.',
        group_name: 'Demo',
        url: `http://127.0.0.1:${port}/api/mock/notifications`,
        method: 'POST',
        headers_json: JSON.stringify({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ping: true }),
        expected_status_codes: '200,201',
        expected_body_contains: '',
        interval_seconds: 30,
        failure_threshold: 1,
        baseLatency: 85,
        jitter: 40,
      },
    ];

    const insertCheck = db.prepare(`
      INSERT INTO checks (api_id, status, status_code, response_time_ms, error_message, response_snippet, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const insertIncident = db.prepare(`
      INSERT INTO incidents (api_id, status, started_at, resolved_at, duration_seconds, failure_reason, last_status_code, alert_sent, recovery_sent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateApiLast = db.prepare(`
      UPDATE apis
      SET current_status = ?, last_checked_at = ?, last_status_code = ?, last_response_time_ms = ?, last_error = ?
      WHERE id = ?
    `);

    const totalPoints = 72; // ~7 días con muestras espaciadas cada ~2.3h
    const spanMs = 7 * 24 * 60 * 60 * 1000;
    const stepMs = Math.floor(spanMs / totalPoints);

    db.exec('BEGIN');
    try {
      demoApis.forEach((item, apiIdx) => {
        const res = insertApi.run(
          item.name,
          item.description,
          item.group_name,
          item.url,
          item.method,
          item.headers_json,
          'none',
          '{}',
          item.body,
          item.expected_status_codes,
          item.expected_body_contains,
          10000,
          item.interval_seconds,
          item.failure_threshold,
          '',
          1,
          'up',
          0,
          nowIso,
          200,
          item.baseLatency,
          '',
          nowIso,
          nowIso
        );
        const apiId = Number(res.lastInsertRowid);

        let lastStatus = 'up';
        let lastCode = 200;
        let lastTime = item.baseLatency;
        let lastTs = nowIso;

        for (let i = 0; i < totalPoints; i++) {
          const ts = new Date(now.getTime() - spanMs + i * stepMs + 60_000);
          const tsIso = ts.toISOString();
          let status = 'up';
          let code = 200;
          let latency = Math.max(
            18,
            Math.round(item.baseLatency + Math.sin(i * 0.65 + apiIdx) * item.jitter + ((i * 17) % 19) - 9)
          );
          let errMsg = '';
          let snippet = '{"status":"ok"}';

          // Dos incidentes históricos resueltos para enriquecer gráficas y reportes
          if (apiIdx === 1 && i >= 22 && i <= 23) {
            status = 'down';
            code = 503;
            latency = 420;
            errMsg = 'Código HTTP 503 no coincide con lo esperado (200)';
            snippet = '{"error":"Service temporarily unavailable"}';
          } else if (apiIdx === 1 && i === 24) {
            status = 'degraded';
            code = 200;
            latency = 1780;
            errMsg = 'Latencia elevada (1780 ms)';
            snippet = '{"status":"ok","items":142}';
          } else if (apiIdx === 2 && i >= 51 && i <= 52) {
            status = 'down';
            code = 504;
            latency = 3100;
            errMsg = 'Código HTTP 504 no coincide con lo esperado (200,201)';
            snippet = '{"error":"Gateway timeout"}';
          } else if (apiIdx === 0 && i === 39) {
            status = 'degraded';
            code = 200;
            latency = 1610;
            errMsg = 'Latencia elevada (1610 ms)';
            snippet = '{"status":"ok","service":"payments"}';
          }

          insertCheck.run(apiId, status, code, latency, errMsg, snippet, tsIso);
          lastStatus = status;
          lastCode = code;
          lastTime = latency;
          lastTs = tsIso;
        }

        updateApiLast.run(lastStatus, lastTs, lastCode, lastTime, '', apiId);

        if (apiIdx === 1) {
          const startedAt = new Date(now.getTime() - spanMs + 22 * stepMs + 60_000);
          const resolvedAt = new Date(now.getTime() - spanMs + 24 * stepMs + 60_000);
          insertIncident.run(
            apiId,
            'resolved',
            startedAt.toISOString(),
            resolvedAt.toISOString(),
            Math.round((resolvedAt.getTime() - startedAt.getTime()) / 1000),
            'Código HTTP 503 no coincide con lo esperado (200)',
            503,
            1,
            1
          );
        }

        if (apiIdx === 2) {
          const startedAt = new Date(now.getTime() - spanMs + 51 * stepMs + 60_000);
          const resolvedAt = new Date(now.getTime() - spanMs + 53 * stepMs + 60_000);
          insertIncident.run(
            apiId,
            'resolved',
            startedAt.toISOString(),
            resolvedAt.toISOString(),
            Math.round((resolvedAt.getTime() - startedAt.getTime()) / 1000),
            'Código HTTP 504 no coincide con lo esperado (200,201)',
            504,
            1,
            1
          );
        }
      });

      // Log de ejemplo en historial de correos
      db.prepare(`
        INSERT INTO email_logs (api_id, incident_id, event_type, recipients, subject, status, preview_url, body_html, error_message, sent_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        null,
        null,
        'test',
        'equipo@empresa.com',
        '[API Pulse] Bienvenida — Modo prueba activo',
        'simulated',
        '',
        `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <div style="background:#1e3a8a;color:#fff;padding:20px 24px;">
            <h2 style="margin:0;font-size:18px;">API Pulse — Sistema de Alertas Activo</h2>
          </div>
          <div style="padding:20px 24px;color:#334155;font-size:14px;line-height:1.6;">
            <p>El portal está operando en <strong>Modo Prueba</strong>. Todos los correos de alerta por caída y recuperación se registrarán aquí para que puedas inspeccionarlos sin necesidad de credenciales SMTP.</p>
            <p>Cuando quieras enviar correos reales, ingresa a <strong>Alertas y Correo</strong> en el panel Admin y configura Gmail, Outlook/Office 365 o tu servidor corporativo.</p>
          </div>
        </div>`,
        '',
        nowIso
      );

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}