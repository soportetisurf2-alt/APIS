import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import {
  decryptAuthConfig,
  decryptHeadersMap,
  decryptSecret,
  encryptAuthConfig,
  encryptHeadersMap,
  encryptSecret,
  initSecretsKey,
  isEncrypted,
  isSensitiveHeaderName,
} from './crypto.js';
import { isPrivateOrReservedIp, normalizeIp } from './ssrf.js';
import net from 'node:net';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', 'data', 'monitor.db');

let db = null;
let activeDbPath = null;
let activePort = 3000;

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

export function getDbPath() {
  return activeDbPath || (process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : DEFAULT_DB_PATH);
}

export function getServerPort() {
  return activePort;
}

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      // Ignorar si ya está cerrada
    }
    db = null;
  }
  activeDbPath = null;
}

export function withTransaction(fn, mode = 'IMMEDIATE') {
  const conn = getDb();
  const beginSql = mode === 'DEFERRED' ? 'BEGIN' : 'BEGIN IMMEDIATE';
  conn.exec(beginSql);
  try {
    const result = fn(conn);
    conn.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // Si ya se revirtió
    }
    throw err;
  }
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
  withTransaction(() => {
    for (const [key, value] of Object.entries(obj)) {
      stmt.run(key, value === null || value === undefined ? '' : String(value));
    }
  });
}

function hasColumn(conn, tableName, columnName) {
  const rows = conn.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((r) => r.name === columnName);
}

function addColumnIfMissing(conn, tableName, columnName, columnDefSql) {
  if (!hasColumn(conn, tableName, columnName)) {
    conn.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefSql};`);
  }
}

function detectPrivateHostsFromApis(conn) {
  const rows = conn.prepare('SELECT url FROM apis').all();
  const hosts = new Set();
  for (const row of rows) {
    const raw = String(row.url || '').trim();
    if (!raw || raw.includes('/api/mock/')) continue;
    try {
      const parsed = new URL(raw);
      const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const norm = normalizeIp(cleanHost);
      if (net.isIP(norm) && isPrivateOrReservedIp(norm)) {
        // Excluir metadatos siempre
        if (norm !== '169.254.169.254' && norm !== '169.254.170.2' && norm !== 'fd00:ec2::254') {
          hosts.add(norm);
        }
      } else if (cleanHost === 'localhost' || cleanHost.endsWith('.local') || cleanHost.endsWith('.internal')) {
        hosts.add(cleanHost);
      }
    } catch {
      // Ignorar URL inválida
    }
  }
  return Array.from(hosts).sort();
}

const MIGRATIONS = [
  {
    version: 1,
    name: '001_phase1_security_reliability',
    up(conn) {
      // users
      addColumnIfMissing(conn, 'users', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(conn, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(conn, 'users', 'token_version', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(conn, 'users', 'password_changed_at', 'TEXT');
      addColumnIfMissing(conn, 'users', 'last_login_at', 'TEXT');

      // apis
      addColumnIfMissing(conn, 'apis', 'is_public', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(conn, 'apis', 'is_demo', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(conn, 'apis', 'allow_write_method', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(conn, 'apis', 'recovery_threshold', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(conn, 'apis', 'archived_at', 'TEXT');
      addColumnIfMissing(conn, 'apis', 'degraded_threshold_ms', 'INTEGER');
      addColumnIfMissing(conn, 'apis', 'consecutive_successes', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(conn, 'apis', 'first_failure_at', 'TEXT');

      // checks
      addColumnIfMissing(conn, 'checks', 'origin', "TEXT NOT NULL DEFAULT 'scheduler'");
      addColumnIfMissing(conn, 'checks', 'scheduled_at', 'TEXT');
      addColumnIfMissing(conn, 'checks', 'started_at', 'TEXT');
      addColumnIfMissing(conn, 'checks', 'finished_at', 'TEXT');
      addColumnIfMissing(conn, 'checks', 'error_category', "TEXT NOT NULL DEFAULT 'none'");
      addColumnIfMissing(conn, 'checks', 'response_bytes', 'INTEGER');
      addColumnIfMissing(conn, 'checks', 'is_demo', 'INTEGER NOT NULL DEFAULT 0');

      // incidents
      addColumnIfMissing(conn, 'incidents', 'incident_type', "TEXT NOT NULL DEFAULT 'outage'");
      addColumnIfMissing(conn, 'incidents', 'first_failure_at', 'TEXT');
      addColumnIfMissing(conn, 'incidents', 'confirmed_at', 'TEXT');
      addColumnIfMissing(conn, 'incidents', 'resolution_type', 'TEXT');

      // Backfill timestamps de incidentes previos
      conn.exec(`
        UPDATE incidents SET first_failure_at = started_at WHERE first_failure_at IS NULL;
        UPDATE incidents SET confirmed_at = started_at WHERE confirmed_at IS NULL;
        UPDATE incidents SET resolution_type = 'full' WHERE status = 'resolved' AND resolution_type IS NULL;
      `);

      // Deduplicar posibles incidentes abiertos duplicados antes de crear índice único
      const dupes = conn
        .prepare(`
          SELECT id, api_id, incident_type
          FROM incidents
          WHERE status = 'open'
          ORDER BY api_id ASC, incident_type ASC, started_at DESC, id DESC
        `)
        .all();
      const seenOpen = new Set();
      const nowIso = new Date().toISOString();
      const closeDupeStmt = conn.prepare(`
        UPDATE incidents
        SET status = 'resolved',
            resolved_at = ?,
            duration_seconds = COALESCE(duration_seconds, 1),
            resolution_type = 'deduplicated_migration'
        WHERE id = ?
      `);
      for (const row of dupes) {
        const key = `${Number(row.api_id)}:${row.incident_type || 'outage'}`;
        if (seenOpen.has(key)) {
          closeDupeStmt.run(nowIso, Number(row.id));
        } else {
          seenOpen.add(key);
        }
      }

      conn.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_one_open_per_api_type
          ON incidents(api_id, incident_type) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_apis_archived_enabled
          ON apis(archived_at, enabled);
        CREATE INDEX IF NOT EXISTS idx_checks_api_origin_time
          ON checks(api_id, origin, checked_at);
      `);

      // Nuevas tablas de Fase 1
      conn.exec(`
        CREATE TABLE IF NOT EXISTS user_sessions (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          token_hash TEXT NOT NULL,
          csrf_token TEXT NOT NULL,
          ip_address TEXT DEFAULT '',
          user_agent TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          revoked_at TEXT,
          last_seen_at TEXT,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user_active
          ON user_sessions(user_id, revoked_at, expires_at);

        CREATE TABLE IF NOT EXISTS notification_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dedupe_key TEXT UNIQUE NOT NULL,
          api_id INTEGER,
          incident_id INTEGER,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          next_attempt_at TEXT NOT NULL,
          last_error TEXT DEFAULT '',
          email_log_id INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          sent_at TEXT,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE,
          FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE SET NULL,
          FOREIGN KEY (email_log_id) REFERENCES email_logs(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_status_next
          ON notification_outbox(status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_outbox_incident
          ON notification_outbox(incident_id, event_type);

        CREATE TABLE IF NOT EXISTS check_rollups (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          api_id INTEGER NOT NULL,
          bucket_start TEXT NOT NULL,
          is_demo INTEGER NOT NULL DEFAULT 0,
          total_checks INTEGER NOT NULL DEFAULT 0,
          up_checks INTEGER NOT NULL DEFAULT 0,
          degraded_checks INTEGER NOT NULL DEFAULT 0,
          down_checks INTEGER NOT NULL DEFAULT 0,
          latency_count INTEGER NOT NULL DEFAULT 0,
          latency_sum INTEGER NOT NULL DEFAULT 0,
          latency_min INTEGER,
          latency_max INTEGER,
          latency_hist_json TEXT NOT NULL DEFAULT '{}',
          UNIQUE(api_id, bucket_start, is_demo),
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_rollups_api_bucket
          ON check_rollups(api_id, bucket_start);
      `);

      // Marcar APIs mock existentes como demo con permiso de escritura (solo demos locales)
      conn.exec(`
        UPDATE apis
        SET is_demo = 1, allow_write_method = 1
        WHERE url LIKE '%/api/mock/%';
      `);

      // Nuevos settings con INSERT OR IGNORE
      const insertIgnore = conn.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      const newSettings = {
        retention_days: '90',
        max_concurrent_checks: '5',
        max_response_bytes: '1048576',
        capture_response_snippets: 'false',
        public_hide_private_urls: 'true',
        timezone: 'America/Mexico_City',
      };
      for (const [k, v] of Object.entries(newSettings)) {
        insertIgnore.run(k, v);
      }

      // Auto-detectar hosts privados existentes para no romper monitoreo v1.0 (ej. 172.16.2.20)
      const hasAllowlist = conn.prepare('SELECT 1 FROM settings WHERE key = ?').get('ssrf_allowlist');
      if (!hasAllowlist) {
        const detectedHosts = detectPrivateHostsFromApis(conn);
        insertIgnore.run('ssrf_allowlist', detectedHosts.join(','));
      }

      // Si ya había datos en la BD antes de migrar, marcar demo_seeded=true para nunca regenerar demos
      const hasApis = Number(conn.prepare('SELECT COUNT(*) AS cnt FROM apis').get().cnt) > 0;
      const hasChecks = Number(conn.prepare('SELECT COUNT(*) AS cnt FROM checks').get().cnt) > 0;
      const hasIncidents = Number(conn.prepare('SELECT COUNT(*) AS cnt FROM incidents').get().cnt) > 0;
      if (hasApis || hasChecks || hasIncidents) {
        insertIgnore.run('demo_seeded', 'true');
      }
    },
  },
  {
    version: 2,
    name: '002_encrypt_existing_secrets',
    up(conn) {
      // 1. Cifrar smtp_pass si existe en claro
      const smtpRow = conn.prepare("SELECT value FROM settings WHERE key = 'smtp_pass'").get();
      if (smtpRow && smtpRow.value && !isEncrypted(smtpRow.value)) {
        const plain = String(smtpRow.value);
        const encrypted = encryptSecret(plain);
        if (decryptSecret(encrypted) !== plain) {
          throw new Error('Verificación de cifrado fallida para smtp_pass.');
        }
        conn.prepare("UPDATE settings SET value = ? WHERE key = 'smtp_pass'").run(encrypted);
      }

      // 2. Cifrar auth_config_json y headers sensibles en apis
      const apiRows = conn.prepare('SELECT id, auth_config_json, headers_json FROM apis').all();
      const updateApi = conn.prepare('UPDATE apis SET auth_config_json = ?, headers_json = ? WHERE id = ?');

      for (const row of apiRows) {
        const id = Number(row.id);
        let nextAuth = row.auth_config_json || '{}';
        if (nextAuth && nextAuth !== '{}' && !isEncrypted(nextAuth)) {
          let parsedAuth;
          try {
            parsedAuth = JSON.parse(nextAuth);
          } catch {
            parsedAuth = {};
          }
          if (parsedAuth && typeof parsedAuth === 'object' && Object.keys(parsedAuth).length > 0) {
            const encryptedAuth = encryptAuthConfig(parsedAuth);
            const verifiedAuth = decryptAuthConfig(encryptedAuth);
            if (JSON.stringify(verifiedAuth) !== JSON.stringify(parsedAuth)) {
              throw new Error(`Verificación de cifrado fallida para auth_config de API #${id}.`);
            }
            nextAuth = encryptedAuth;
          }
        }

        let nextHeadersRaw = row.headers_json || '{}';
        try {
          const parsedHeaders = JSON.parse(nextHeadersRaw || '{}');
          if (parsedHeaders && typeof parsedHeaders === 'object' && !Array.isArray(parsedHeaders)) {
            const hasPlainSensitive = Object.entries(parsedHeaders).some(
              ([k, v]) => isSensitiveHeaderName(k) && v && !isEncrypted(String(v))
            );
            if (hasPlainSensitive) {
              const encryptedMap = encryptHeadersMap(parsedHeaders);
              const verifiedMap = decryptHeadersMap(encryptedMap);
              if (JSON.stringify(verifiedMap) !== JSON.stringify(parsedHeaders)) {
                throw new Error(`Verificación de cifrado fallida para headers sensibles de API #${id}.`);
              }
              nextHeadersRaw = JSON.stringify(encryptedMap);
            }
          }
        } catch (err) {
          if (err.message.includes('Verificación de cifrado fallida')) throw err;
        }

        if (nextAuth !== row.auth_config_json || nextHeadersRaw !== row.headers_json) {
          updateApi.run(nextAuth, nextHeadersRaw, id);
        }
      }
    },
  },
  {
    version: 3,
    name: '003_phase2_observability',
    up(conn) {
      // apis: metadatos de observabilidad, SLO y TLS
      addColumnIfMissing(conn, 'apis', 'environment', "TEXT NOT NULL DEFAULT 'Producción'");
      addColumnIfMissing(conn, 'apis', 'criticality', "TEXT NOT NULL DEFAULT 'medium'");
      addColumnIfMissing(conn, 'apis', 'owner', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(conn, 'apis', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing(conn, 'apis', 'slo_target_pct', 'REAL NOT NULL DEFAULT 99.0');
      addColumnIfMissing(conn, 'apis', 'slo_latency_ms', 'INTEGER');
      addColumnIfMissing(conn, 'apis', 'ssl_warn_days', 'INTEGER NOT NULL DEFAULT 30');
      addColumnIfMissing(conn, 'apis', 'ssl_critical_days', 'INTEGER NOT NULL DEFAULT 7');
      addColumnIfMissing(conn, 'apis', 'last_tls_json', "TEXT DEFAULT ''");

      // checks: tiempos medidos, TLS, versión HTTP y redirecciones
      addColumnIfMissing(conn, 'checks', 'timings_json', "TEXT DEFAULT ''");
      addColumnIfMissing(conn, 'checks', 'tls_json', "TEXT DEFAULT ''");
      addColumnIfMissing(conn, 'checks', 'http_version', "TEXT DEFAULT ''");
      addColumnIfMissing(conn, 'checks', 'redirect_count', 'INTEGER NOT NULL DEFAULT 0');

      // Tabla de anomalías estadísticas locales (mediana + MAD)
      conn.exec(`
        CREATE TABLE IF NOT EXISTS anomaly_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          api_id INTEGER NOT NULL,
          metric TEXT NOT NULL DEFAULT 'latency_ms',
          status TEXT NOT NULL DEFAULT 'open',
          severity TEXT NOT NULL DEFAULT 'warning',
          baseline_median_ms REAL NOT NULL,
          baseline_mad_ms REAL NOT NULL,
          observed_ms REAL NOT NULL,
          deviation_score REAL NOT NULL,
          sample_count INTEGER NOT NULL,
          window_hours INTEGER NOT NULL DEFAULT 24,
          rule_explanation TEXT NOT NULL DEFAULT '',
          consecutive_hits INTEGER NOT NULL DEFAULT 1,
          started_at TEXT NOT NULL,
          resolved_at TEXT,
          last_observed_at TEXT NOT NULL,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_anomaly_api_status
          ON anomaly_events(api_id, status, started_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_anomaly_one_open_per_api_metric
          ON anomaly_events(api_id, metric) WHERE status = 'open';
      `);

      // Marcar ambiente Demo en APIs demo existentes
      conn.exec(`
        UPDATE apis
        SET environment = 'Demo'
        WHERE is_demo = 1 AND (environment = 'Producción' OR environment = '');
      `);

      // Settings de anomalías y frescura
      const insertIgnore = conn.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      const phase2Settings = {
        anomaly_enabled: 'true',
        anomaly_window_hours: '24',
        anomaly_min_samples: '15',
        anomaly_z_threshold: '3.5',
        anomaly_min_delta_ms: '150',
        anomaly_consecutive_required: '3',
        anomaly_cooldown_minutes: '30',
        stale_check_multiplier: '3',
      };
      for (const [k, v] of Object.entries(phase2Settings)) {
        insertIgnore.run(k, v);
      }
    },
  },
  {
    version: 4,
    name: '004_phase3_operations',
    up(conn) {
      // incidents: centro de incidentes
      addColumnIfMissing(conn, 'incidents', 'severity', "TEXT NOT NULL DEFAULT 'major'");
      addColumnIfMissing(conn, 'incidents', 'acknowledged_at', 'TEXT');
      addColumnIfMissing(conn, 'incidents', 'acknowledged_by', 'TEXT');
      addColumnIfMissing(conn, 'incidents', 'assigned_to', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(conn, 'incidents', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing(conn, 'incidents', 'cause_confidence', "TEXT NOT NULL DEFAULT 'unknown'");
      addColumnIfMissing(conn, 'incidents', 'cause_summary', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(conn, 'incidents', 'resolution_notes', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(conn, 'incidents', 'postmortem', "TEXT NOT NULL DEFAULT ''");

      // checks: indicador de mantenimiento activo
      addColumnIfMissing(conn, 'checks', 'in_maintenance', 'INTEGER NOT NULL DEFAULT 0');

      // notification_outbox: soporte multicanal
      addColumnIfMissing(conn, 'notification_outbox', 'channel_id', 'INTEGER');
      addColumnIfMissing(conn, 'notification_outbox', 'channel_type', "TEXT NOT NULL DEFAULT 'email'");

      conn.exec(`
        CREATE TABLE IF NOT EXISTS incident_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          incident_id INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          actor_type TEXT NOT NULL DEFAULT 'system',
          actor_user_id INTEGER,
          actor_name TEXT DEFAULT 'Sistema',
          message TEXT NOT NULL DEFAULT '',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE,
          FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_incident_events_inc
          ON incident_events(incident_id, created_at);

        CREATE TABLE IF NOT EXISTS maintenance_windows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          reason TEXT DEFAULT '',
          owner TEXT DEFAULT '',
          scope_type TEXT NOT NULL DEFAULT 'api',
          api_id INTEGER,
          group_name TEXT DEFAULT '',
          starts_at TEXT NOT NULL,
          ends_at TEXT NOT NULL,
          timezone TEXT NOT NULL DEFAULT 'America/Mexico_City',
          mode TEXT NOT NULL DEFAULT 'mute_alerts',
          exclude_from_slo INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'scheduled',
          created_by TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_maint_window_time
          ON maintenance_windows(status, starts_at, ends_at);

        CREATE TABLE IF NOT EXISTS notification_channels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          channel_type TEXT NOT NULL DEFAULT 'webhook',
          config_json TEXT NOT NULL DEFAULT '{}',
          delivery_mode TEXT NOT NULL DEFAULT 'simulated',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS alert_policies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          scope_type TEXT NOT NULL DEFAULT 'all',
          api_id INTEGER,
          group_name TEXT DEFAULT '',
          min_severity TEXT NOT NULL DEFAULT 'minor',
          events_json TEXT NOT NULL DEFAULT '["down","recovery","partial_recovery"]',
          channel_id INTEGER NOT NULL,
          cooldown_minutes INTEGER NOT NULL DEFAULT 15,
          quiet_hours_json TEXT NOT NULL DEFAULT '{}',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE,
          FOREIGN KEY (channel_id) REFERENCES notification_channels(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_alert_policies_enabled
          ON alert_policies(enabled, scope_type);

        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor_user_id INTEGER,
          actor_email TEXT DEFAULT '',
          actor_role TEXT DEFAULT '',
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT DEFAULT '',
          result TEXT NOT NULL DEFAULT 'ok',
          ip_address TEXT DEFAULT '',
          before_json TEXT DEFAULT '',
          after_json TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_logs_time
          ON audit_logs(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_entity
          ON audit_logs(actor_user_id, entity_type, created_at DESC);
      `);
    },
  },
  {
    version: 5,
    name: '005_phase4_enterprise',
    up(conn) {
      // apis: configuración multipunto / quorum
      addColumnIfMissing(conn, 'apis', 'quorum_required', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(conn, 'apis', 'multi_point_status', "TEXT NOT NULL DEFAULT ''");

      // checks: origen worker, ubicación y correlation_id
      addColumnIfMissing(conn, 'checks', 'worker_id', 'INTEGER');
      addColumnIfMissing(conn, 'checks', 'location', "TEXT NOT NULL DEFAULT 'local'");
      addColumnIfMissing(conn, 'checks', 'correlation_id', "TEXT NOT NULL DEFAULT ''");

      conn.exec(`
        CREATE TABLE IF NOT EXISTS services (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          owner TEXT DEFAULT '',
          criticality TEXT NOT NULL DEFAULT 'medium',
          environment TEXT NOT NULL DEFAULT 'Producción',
          api_id INTEGER,
          source TEXT NOT NULL DEFAULT 'declared',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS service_dependencies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          service_id INTEGER NOT NULL,
          depends_on_service_id INTEGER NOT NULL,
          relation_type TEXT NOT NULL DEFAULT 'hard',
          source TEXT NOT NULL DEFAULT 'declared',
          notes TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          UNIQUE(service_id, depends_on_service_id),
          CHECK(service_id != depends_on_service_id),
          FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
          FOREIGN KEY (depends_on_service_id) REFERENCES services(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_service_deps_target
          ON service_dependencies(depends_on_service_id);

        CREATE TABLE IF NOT EXISTS journeys (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          environment TEXT NOT NULL DEFAULT 'Pruebas',
          enabled INTEGER NOT NULL DEFAULT 1,
          timeout_ms INTEGER NOT NULL DEFAULT 30000,
          abort_on_failure INTEGER NOT NULL DEFAULT 1,
          last_status TEXT DEFAULT 'pending',
          last_run_at TEXT,
          last_duration_ms INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS journey_steps (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          journey_id INTEGER NOT NULL,
          step_order INTEGER NOT NULL,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          method TEXT NOT NULL DEFAULT 'GET',
          allow_write_method INTEGER NOT NULL DEFAULT 0,
          headers_json TEXT NOT NULL DEFAULT '{}',
          body TEXT DEFAULT '',
          expected_status_codes TEXT NOT NULL DEFAULT '2xx',
          expected_body_contains TEXT DEFAULT '',
          expected_json_path TEXT DEFAULT '',
          expected_json_value TEXT DEFAULT '',
          extract_vars_json TEXT NOT NULL DEFAULT '[]',
          timeout_ms INTEGER NOT NULL DEFAULT 10000,
          abort_on_failure INTEGER NOT NULL DEFAULT 1,
          FOREIGN KEY (journey_id) REFERENCES journeys(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_journey_steps_order
          ON journey_steps(journey_id, step_order);

        CREATE TABLE IF NOT EXISTS journey_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          journey_id INTEGER NOT NULL,
          status TEXT NOT NULL,
          trigger_source TEXT NOT NULL DEFAULT 'manual',
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          passed_steps INTEGER NOT NULL DEFAULT 0,
          total_steps INTEGER NOT NULL DEFAULT 0,
          error_summary TEXT DEFAULT '',
          correlation_id TEXT DEFAULT '',
          FOREIGN KEY (journey_id) REFERENCES journeys(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_journey_runs_time
          ON journey_runs(journey_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS journey_step_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id INTEGER NOT NULL,
          step_id INTEGER,
          step_order INTEGER NOT NULL,
          step_name TEXT NOT NULL,
          status TEXT NOT NULL,
          status_code INTEGER,
          duration_ms INTEGER,
          error_category TEXT DEFAULT '',
          error_message TEXT DEFAULT '',
          evidence_json TEXT NOT NULL DEFAULT '{}',
          executed_at TEXT NOT NULL,
          FOREIGN KEY (run_id) REFERENCES journey_runs(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS monitor_workers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE NOT NULL,
          location TEXT NOT NULL,
          region TEXT DEFAULT '',
          token_hash TEXT NOT NULL,
          assigned_api_ids_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'offline',
          enabled INTEGER NOT NULL DEFAULT 1,
          heartbeat_interval_seconds INTEGER NOT NULL DEFAULT 30,
          last_heartbeat_at TEXT,
          last_metadata_json TEXT NOT NULL DEFAULT '{}',
          alerted_offline INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS worker_check_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          worker_id INTEGER NOT NULL,
          api_id INTEGER NOT NULL,
          submission_id TEXT UNIQUE NOT NULL,
          location TEXT NOT NULL,
          status TEXT NOT NULL,
          status_code INTEGER,
          response_time_ms INTEGER,
          error_category TEXT DEFAULT '',
          error_message TEXT DEFAULT '',
          checked_at TEXT NOT NULL,
          received_at TEXT NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          FOREIGN KEY (worker_id) REFERENCES monitor_workers(id) ON DELETE CASCADE,
          FOREIGN KEY (api_id) REFERENCES apis(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_worker_results_api_time
          ON worker_check_results(api_id, checked_at DESC);
        CREATE INDEX IF NOT EXISTS idx_worker_results_worker_time
          ON worker_check_results(worker_id, checked_at DESC);
      `);

      const insertIgnore = conn.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      const phase4Settings = {
        otel_enabled: 'false',
        otel_traceparent_propagate: 'false',
        otel_service_name: 'api-pulse',
        correlation_window_minutes: '15',
        worker_stale_seconds: '90',
      };
      for (const [k, v] of Object.entries(phase4Settings)) {
        insertIgnore.run(k, v);
      }
    },
  },
];

function runMigrations(conn) {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = conn.prepare('SELECT version FROM schema_migrations').all();
  const applied = new Set(appliedRows.map((r) => Number(r.version)));

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    withTransaction((tx) => {
      migration.up(tx);
      tx.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
      ).run(migration.version, migration.name, new Date().toISOString());
    });
  }

  // Verificar integridad referencial y estructura
  const fkErrors = conn.prepare('PRAGMA foreign_key_check').all();
  if (fkErrors.length > 0) {
    throw new Error(`Verificación de claves foráneas fallida tras migrar (${fkErrors.length} error(es)).`);
  }
  const quickCheck = conn.prepare('PRAGMA quick_check').all();
  if (!quickCheck.every((r) => String(r.quick_check) === 'ok')) {
    throw new Error('Verificación quick_check de SQLite fallida tras migrar.');
  }
}

export function initDb(port = 3000) {
  activePort = Number(port) || 3000;
  const dbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : DEFAULT_DB_PATH;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  initSecretsKey(dbPath);

  if (db) {
    closeDb();
  }

  db = new DatabaseSync(dbPath);
  activeDbPath = dbPath;
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  // Esquema base v1.0 (idempotente)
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

  runMigrations(db);
  seedDefaults(activePort);
  return db;
}

function seedDefaults(port) {
  const now = new Date();
  const nowIso = now.toISOString();

  // 1. Default settings (solo añadir claves faltantes con INSERT OR IGNORE)
  const insertIgnore = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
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
    retention_days: '90',
    max_concurrent_checks: '5',
    max_response_bytes: '1048576',
    capture_response_snippets: 'false',
    public_hide_private_urls: 'true',
    timezone: 'America/Mexico_City',
    ssrf_allowlist: '',
    anomaly_enabled: 'true',
    anomaly_window_hours: '24',
    anomaly_min_samples: '15',
    anomaly_z_threshold: '3.5',
    anomaly_min_delta_ms: '150',
    anomaly_consecutive_required: '3',
    anomaly_cooldown_minutes: '30',
    stale_check_multiplier: '3',
    otel_enabled: 'false',
    otel_traceparent_propagate: 'false',
    otel_service_name: 'api-pulse',
    correlation_window_minutes: '15',
    worker_stale_seconds: '90',
    jwt_secret: crypto.randomBytes(32).toString('hex'),
  };
  withTransaction(() => {
    for (const [k, v] of Object.entries(defaults)) {
      insertIgnore.run(k, v);
    }
  });
  if (!getSetting('jwt_secret')) {
    setSettings({ jwt_secret: crypto.randomBytes(32).toString('hex') });
  }

  // 2. Bootstrap seguro del usuario administrador inicial
  const usersCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt);
  if (usersCount === 0) {
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@apipulse.local').trim().toLowerCase();
    const envPass = process.env.ADMIN_PASSWORD ? String(process.env.ADMIN_PASSWORD) : '';
    const isTemporary = !envPass;
    const adminPass = envPass || crypto.randomBytes(12).toString('base64url');
    const hash = bcrypt.hashSync(adminPass, 10);

    db.prepare(`
      INSERT INTO users (email, name, password_hash, role, is_active, must_change_password, token_version, created_at)
      VALUES (?, ?, ?, 'admin', 1, ?, 1, ?)
    `).run(adminEmail, 'Administrador', hash, isTemporary ? 1 : 0, nowIso);

    if (isTemporary) {
      console.warn('====================================================================');
      console.warn('[Seguridad] Se creó un administrador inicial con contraseña temporal:');
      console.warn(`  Correo:     ${adminEmail}`);
      console.warn(`  Contraseña: ${adminPass}`);
      console.warn('  Deberás cambiar esta contraseña al iniciar sesión por primera vez.');
      console.warn('====================================================================');
    }
  }

  // 3. Demo APIs únicamente en inicialización explícita (nunca regenerar tras borrar/archivar)
  const demoSeeded = getSetting('demo_seeded', '') === 'true';
  const seedDemoAllowed = String(process.env.SEED_DEMO || 'true').toLowerCase() !== 'false';
  const apisCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM apis').get().cnt);

  if (!demoSeeded && seedDemoAllowed && apisCount === 0) {
    const insertApi = db.prepare(`
      INSERT INTO apis (
        name, description, group_name, url, method, headers_json, auth_type, auth_config_json,
        body, expected_status_codes, expected_body_contains, timeout_ms, interval_seconds,
        failure_threshold, recovery_threshold, alert_emails, enabled, is_public, is_demo,
        allow_write_method, current_status, consecutive_failures, consecutive_successes,
        last_checked_at, last_status_code, last_response_time_ms, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, 1, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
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
        allow_write_method: 0,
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
        allow_write_method: 0,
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
        allow_write_method: 1,
        baseLatency: 85,
        jitter: 40,
      },
    ];

    const insertCheck = db.prepare(`
      INSERT INTO checks (
        api_id, status, status_code, response_time_ms, error_message, response_snippet,
        origin, error_category, is_demo, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'demo', ?, 1, ?)
    `);

    const insertIncident = db.prepare(`
      INSERT INTO incidents (
        api_id, incident_type, status, started_at, first_failure_at, confirmed_at,
        resolved_at, duration_seconds, failure_reason, last_status_code, alert_sent,
        recovery_sent, resolution_type
      ) VALUES (?, 'outage', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'full')
    `);

    const updateApiLast = db.prepare(`
      UPDATE apis
      SET current_status = ?, last_checked_at = ?, last_status_code = ?, last_response_time_ms = ?, last_error = ?
      WHERE id = ?
    `);

    const totalPoints = 72;
    const spanMs = 7 * 24 * 60 * 60 * 1000;
    const stepMs = Math.floor(spanMs / totalPoints);

    withTransaction(() => {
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
          item.allow_write_method,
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
          let errCategory = 'none';
          let snippet = '';

          if (apiIdx === 1 && i >= 22 && i <= 23) {
            status = 'down';
            code = 503;
            latency = 420;
            errMsg = 'Código HTTP 503 no coincide con lo esperado (200)';
            errCategory = 'http_status';
          } else if (apiIdx === 1 && i === 24) {
            status = 'degraded';
            code = 200;
            latency = 1780;
            errMsg = 'Latencia elevada (1780 ms)';
            errCategory = 'none';
          } else if (apiIdx === 2 && i >= 51 && i <= 52) {
            status = 'down';
            code = 504;
            latency = 3100;
            errMsg = 'Código HTTP 504 no coincide con lo esperado (200,201)';
            errCategory = 'http_status';
          } else if (apiIdx === 0 && i === 39) {
            status = 'degraded';
            code = 200;
            latency = 1610;
            errMsg = 'Latencia elevada (1610 ms)';
            errCategory = 'none';
          }

          insertCheck.run(apiId, status, code, latency, errMsg, snippet, errCategory, tsIso);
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
            startedAt.toISOString(),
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
            startedAt.toISOString(),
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

      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
        'demo_seeded',
        'true'
      );
    });
  }
}
