import { getServerPort, getSetting, toPlain } from './db.js';
import {
  decryptSecret,
  encryptSecret,
  isEncrypted,
  redactSecretsInText,
  sanitizeUrlSecrets,
} from './crypto.js';
import { executeSafeHttpRequest, SsrfPolicyError, validateTargetUrl } from './ssrf.js';

const SEVERITY_RANK = {
  minor: 1,
  major: 2,
  critical: 3,
};

export function severityRank(sev) {
  return SEVERITY_RANK[String(sev || 'minor').toLowerCase()] || 1;
}

export function encryptChannelConfig(channelType, rawConfig = {}, existingConfig = {}) {
  const type = String(channelType || 'webhook').toLowerCase();
  if (type === 'email') {
    return {
      recipients: String(rawConfig.recipients ?? existingConfig.recipients ?? '').trim(),
    };
  }

  const out = {
    url: String(rawConfig.url ?? existingConfig.url ?? '').trim(),
    authHeaderName: String(rawConfig.authHeaderName ?? existingConfig.authHeaderName ?? '').trim().slice(0, 120),
    authHeaderValue: existingConfig.authHeaderValue || '',
    secret: existingConfig.secret || '',
  };

  if (rawConfig.clear_auth_value === true) {
    out.authHeaderValue = '';
  } else if (typeof rawConfig.authHeaderValue === 'string' && rawConfig.authHeaderValue.length > 0 && rawConfig.authHeaderValue !== '••••••••') {
    out.authHeaderValue = encryptSecret(rawConfig.authHeaderValue.trim());
  }

  if (rawConfig.clear_secret === true) {
    out.secret = '';
  } else if (typeof rawConfig.secret === 'string' && rawConfig.secret.length > 0 && rawConfig.secret !== '••••••••') {
    out.secret = encryptSecret(rawConfig.secret.trim());
  }

  return out;
}

export function validateChannelConfig(channelType, config, { allowlist = '', localPort = 3000 } = {}) {
  const type = String(channelType || 'webhook').toLowerCase();
  if (type === 'email') {
    if (!config.recipients || !config.recipients.includes('@')) {
      return 'Debes indicar al menos un correo destinatario válido.';
    }
    return null;
  }
  if (type === 'webhook') {
    const check = validateTargetUrl(config.url, { allowlist, localPort });
    if (!check.ok) return check.error;
    return null;
  }
  return `Tipo de canal inválido: ${type}`;
}

export function maskChannelForAdmin(row) {
  const ch = toPlain(row);
  let cfg = {};
  try {
    cfg = JSON.parse(ch.config_json || '{}');
  } catch {
    cfg = {};
  }

  const maskedConfig =
    ch.channel_type === 'email'
      ? { recipients: cfg.recipients || '' }
      : {
          url: cfg.url || '',
          authHeaderName: cfg.authHeaderName || '',
          has_auth_value: Boolean(cfg.authHeaderValue),
          has_secret: Boolean(cfg.secret),
        };

  return {
    id: ch.id,
    name: ch.name,
    channel_type: ch.channel_type,
    delivery_mode: ch.delivery_mode,
    enabled: Boolean(ch.enabled),
    config: maskedConfig,
    created_at: ch.created_at,
    updated_at: ch.updated_at,
  };
}

function isWithinQuietHours(quietHoursJson, nowDate = new Date(), timeZone = 'America/Mexico_City') {
  if (!quietHoursJson) return false;
  let qh;
  try {
    qh = typeof quietHoursJson === 'string' ? JSON.parse(quietHoursJson) : quietHoursJson;
  } catch {
    return false;
  }
  if (!qh || !qh.enabled || !qh.start || !qh.end) return false;

  try {
    const hhmm = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: qh.timezone || timeZone,
    }).format(nowDate);
    if (qh.start <= qh.end) {
      return hhmm >= qh.start && hhmm < qh.end;
    }
    return hhmm >= qh.start || hhmm < qh.end;
  } catch {
    return false;
  }
}

export function resolveMatchingAlertPolicies(db, { api, eventType, severity = 'major', nowDate = new Date() }) {
  const rows = db
    .prepare(`
      SELECT p.*, c.channel_type, c.enabled AS channel_enabled
      FROM alert_policies p
      JOIN notification_channels c ON c.id = p.channel_id
      WHERE p.enabled = 1 AND c.enabled = 1
    `)
    .all()
    .map(toPlain);

  const timeZone = getSetting('timezone', 'America/Mexico_City') || 'America/Mexico_City';
  const matched = [];
  const seenChannelIds = new Set();

  for (const p of rows) {
    if (p.scope_type === 'api' && Number(p.api_id) !== Number(api.id)) continue;
    if (p.scope_type === 'group' && p.group_name !== api.group_name) continue;
    if (severityRank(severity) < severityRank(p.min_severity)) continue;

    let events = [];
    try {
      events = JSON.parse(p.events_json || '[]');
    } catch {
      events = [];
    }
    if (!Array.isArray(events) || !events.includes(eventType)) continue;
    if (isWithinQuietHours(p.quiet_hours_json, nowDate, timeZone)) continue;

    if (!seenChannelIds.has(p.channel_id)) {
      seenChannelIds.add(p.channel_id);
      matched.push(p);
    }
  }
  return matched;
}

export async function deliverWebhookChannel({
  channel,
  eventType,
  api,
  incident,
  check,
  globalTestMode = false,
}) {
  const isSimulated = globalTestMode || channel.delivery_mode === 'simulated';
  const payload = {
    source: 'api-pulse',
    eventType,
    timestamp: new Date().toISOString(),
    api: {
      id: api?.id ?? null,
      name: api?.name || 'Sistema',
      group: api?.group_name || '',
      environment: api?.environment || '',
      url: sanitizeUrlSecrets(api?.url || ''),
      method: api?.method || 'GET',
    },
    incident: incident
      ? {
          id: incident.id,
          status: incident.status,
          severity: incident.severity || 'major',
          resolutionType: incident.resolution_type || null,
          durationSeconds: incident.duration_seconds ?? null,
          failureReason: redactSecretsInText(incident.failure_reason || ''),
        }
      : null,
    check: check
      ? {
          status: check.status,
          statusCode: check.status_code ?? null,
          responseTimeMs: check.response_time_ms ?? null,
          errorCategory: check.error_category || 'none',
        }
      : null,
  };

  if (isSimulated) {
    return {
      ok: true,
      mode: 'simulated',
      status: 'simulated',
      message: `Webhook simulado para canal "${channel.name}".`,
      payload,
    };
  }

  let cfg = {};
  try {
    cfg = JSON.parse(channel.config_json || '{}');
  } catch {
    return { ok: false, mode: 'webhook', status: 'failed', error: 'Configuración de webhook inválida.' };
  }

  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'API-Pulse-Webhook/1.3' };
  const sensitiveHeaderNames = [];
  const knownSecrets = [];

  try {
    if (cfg.authHeaderName && cfg.authHeaderValue) {
      const val = isEncrypted(cfg.authHeaderValue) ? decryptSecret(cfg.authHeaderValue) : cfg.authHeaderValue;
      headers[cfg.authHeaderName] = val;
      sensitiveHeaderNames.push(cfg.authHeaderName);
      knownSecrets.push(val);
    }
    if (cfg.secret) {
      const sec = isEncrypted(cfg.secret) ? decryptSecret(cfg.secret) : cfg.secret;
      headers['X-API-Pulse-Secret'] = sec;
      sensitiveHeaderNames.push('X-API-Pulse-Secret');
      knownSecrets.push(sec);
    }
  } catch {
    return { ok: false, mode: 'webhook', status: 'failed', error: 'No se pudieron descifrar las credenciales del webhook.' };
  }

  try {
    const res = await executeSafeHttpRequest({
      url: cfg.url,
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      timeoutMs: 8000,
      maxResponseBytes: 65536,
      maxRedirects: 2,
      allowlist: getSetting('ssrf_allowlist', ''),
      localPort: getServerPort(),
      sensitiveHeaderNames,
    });

    if (res.statusCode >= 200 && res.statusCode < 300) {
      return {
        ok: true,
        mode: 'webhook',
        status: 'sent',
        statusCode: res.statusCode,
        message: `Webhook enviado (HTTP ${res.statusCode}) a "${channel.name}".`,
      };
    }
    return {
      ok: false,
      mode: 'webhook',
      status: 'failed',
      statusCode: res.statusCode,
      error: `Webhook respondió HTTP ${res.statusCode}.`,
    };
  } catch (err) {
    const isPolicy = err instanceof SsrfPolicyError || err?.code === 'SSRF_POLICY_BLOCKED';
    return {
      ok: false,
      mode: 'webhook',
      status: 'failed',
      error: redactSecretsInText(isPolicy ? `Bloqueado por SSRF: ${err.message}` : err.message, knownSecrets),
    };
  }
}
