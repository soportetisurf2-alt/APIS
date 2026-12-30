import nodemailer from 'nodemailer';
import { getDb, getSettings } from './db.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDurationEs(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function formatDateEs(iso) {
  try {
    return new Date(iso).toLocaleString('es-MX', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    });
  } catch {
    return iso;
  }
}

export function normalizeRecipients(raw) {
  return String(raw || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.includes('@'));
}

function buildEmailContent({ eventType, api, incident, check, portalTitle }) {
  const nowIso = new Date().toISOString();
  const title = portalTitle || 'API Pulse';

  if (eventType === 'down') {
    const subject = `[ALERTA] ${api.name} está caída (${check?.status_code ?? 'Sin respuesta'})`;
    const bodyHtml = `
      <div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
        <div style="background:#be123c;color:#ffffff;padding:22px 26px;">
          <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">${escapeHtml(title)} • Alerta de Caída</div>
          <h1 style="margin:6px 0 0;font-size:20px;">${escapeHtml(api.name)} no responde correctamente</h1>
        </div>
        <div style="padding:24px 26px;color:#1e293b;font-size:14px;line-height:1.55;">
          <p style="margin-top:0;">Se ha detectado una falla en la revisión automática del servicio:</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:13px;">
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;width:38%;">API / Servicio</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;font-weight:600;">${escapeHtml(api.name)}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Grupo / Ambiente</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(api.group_name || 'General')}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Endpoint</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${escapeHtml(api.method)} ${escapeHtml(api.url)}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Código HTTP</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#be123c;font-weight:600;">${escapeHtml(check?.status_code ?? 'Sin respuesta (Timeout / Red)')}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Tiempo de respuesta</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(check?.response_time_ms ?? 0)} ms</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">ID de incidente</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">#${escapeHtml(incident?.id ?? '-')}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Fecha y hora</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(formatDateEs(check?.checked_at || nowIso))}</td></tr>
          </table>
          <div style="background:#fff1f2;border:1px solid #fecdd3;border-radius:8px;padding:12px 14px;margin-top:14px;">
            <div style="font-size:12px;font-weight:700;color:#9f1239;margin-bottom:4px;">Detalle del error</div>
            <div style="color:#881337;font-size:13px;">${escapeHtml(check?.error_message || incident?.failure_reason || 'Error de verificación')}</div>
          </div>
          ${
            check?.response_snippet
              ? `<div style="margin-top:14px;">
                  <div style="font-size:12px;font-weight:600;color:#64748b;margin-bottom:4px;">Fragmento de respuesta</div>
                  <pre style="background:#0f172a;color:#e2e8f0;padding:10px 12px;border-radius:8px;font-size:12px;overflow:auto;margin:0;white-space:pre-wrap;word-break:break-word;">${escapeHtml(check.response_snippet)}</pre>
                </div>`
              : ''
          }
          <p style="margin:20px 0 0;font-size:12px;color:#64748b;">Este mensaje fue enviado automáticamente por ${escapeHtml(title)}.</p>
        </div>
      </div>
    `;
    const text = `ALERTA DE CAÍDA - ${api.name}\nEndpoint: ${api.method} ${api.url}\nHTTP: ${check?.status_code ?? 'Sin respuesta'}\nError: ${check?.error_message || ''}\nFecha: ${formatDateEs(check?.checked_at || nowIso)}`;
    return { subject, bodyHtml, text };
  }

  if (eventType === 'recovery') {
    const durationText = formatDurationEs(incident?.duration_seconds || 0);
    const subject = `[RECUPERADA] ${api.name} volvió a estar operativa (${durationText})`;
    const bodyHtml = `
      <div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
        <div style="background:#047857;color:#ffffff;padding:22px 26px;">
          <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">${escapeHtml(title)} • Recuperación</div>
          <h1 style="margin:6px 0 0;font-size:20px;">${escapeHtml(api.name)} está operativa nuevamente</h1>
        </div>
        <div style="padding:24px 26px;color:#1e293b;font-size:14px;line-height:1.55;">
          <p style="margin-top:0;">La verificación automática confirmó que el servicio volvió a responder con normalidad.</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:13px;">
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;width:38%;">API / Servicio</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;font-weight:600;">${escapeHtml(api.name)}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Endpoint</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${escapeHtml(api.method)} ${escapeHtml(api.url)}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Duración de la caída</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#047857;">${escapeHtml(durationText)}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Código HTTP actual</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(check?.status_code ?? '-')}</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Latencia actual</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(check?.response_time_ms ?? 0)} ms</td></tr>
            <tr><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">Recuperada el</td><td style="padding:8px 10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(formatDateEs(incident?.resolved_at || check?.checked_at || nowIso))}</td></tr>
          </table>
          <p style="margin:20px 0 0;font-size:12px;color:#64748b;">Este mensaje fue enviado automáticamente por ${escapeHtml(title)}.</p>
        </div>
      </div>
    `;
    const text = `RECUPERADA - ${api.name}\nEndpoint: ${api.method} ${api.url}\nDuración de caída: ${durationText}\nHTTP actual: ${check?.status_code ?? '-'}\nLatencia: ${check?.response_time_ms ?? 0} ms`;
    return { subject, bodyHtml, text };
  }

  const subject = `[PRUEBA] Correo de verificación — ${title}`;
  const bodyHtml = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
      <div style="background:#1d4ed8;color:#ffffff;padding:22px 26px;">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">${escapeHtml(title)} • Prueba de Configuración</div>
        <h1 style="margin:6px 0 0;font-size:20px;">Configuración de correo verificada</h1>
      </div>
      <div style="padding:24px 26px;color:#1e293b;font-size:14px;line-height:1.55;">
        <p style="margin-top:0;">¡Todo está listo! Este es un correo de prueba generado desde el panel de administración de <strong>${escapeHtml(title)}</strong>.</p>
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:12px 14px;margin:16px 0;font-size:13px;color:#1e40af;">
          Fecha de emisión: <strong>${escapeHtml(formatDateEs(nowIso))}</strong>
        </div>
        <p style="margin:16px 0 0;font-size:12px;color:#64748b;">Recibirás notificaciones con este formato cuando alguna API falle o se recupere.</p>
      </div>
    </div>
  `;
  const text = `Correo de prueba de ${title} enviado el ${formatDateEs(nowIso)}.`;
  return { subject, bodyHtml, text };
}

function logEmail({ apiId, incidentId, eventType, recipients, subject, status, bodyHtml, errorMessage }) {
  const result = getDb()
    .prepare(`
      INSERT INTO email_logs (api_id, incident_id, event_type, recipients, subject, status, preview_url, body_html, error_message, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)
    `)
    .run(
      apiId ?? null,
      incidentId ?? null,
      eventType,
      recipients,
      subject,
      status,
      bodyHtml || '',
      errorMessage || '',
      new Date().toISOString()
    );
  return Number(result.lastInsertRowid);
}

export async function sendAlertEmail({ eventType, api = null, incident = null, check = null, recipientsOverride = '', configOverride = null }) {
  const saved = getSettings();
  const cfg = configOverride ? { ...saved, ...configOverride } : saved;
  const portalTitle = cfg.portal_title || 'API Pulse';

  const rawRecipients = recipientsOverride || (api && api.alert_emails) || cfg.default_alert_emails || '';
  const recipientsList = normalizeRecipients(rawRecipients);
  const { subject, bodyHtml, text } = buildEmailContent({ eventType, api, incident, check, portalTitle });

  if (recipientsList.length === 0) {
    const errMsg = 'No hay correos destinatarios configurados.';
    const logId = logEmail({
      apiId: api?.id,
      incidentId: incident?.id,
      eventType,
      recipients: rawRecipients || '(sin configurar)',
      subject,
      status: 'failed',
      bodyHtml,
      errorMessage: errMsg,
    });
    return { ok: false, mode: cfg.smtp_mode || 'test', status: 'failed', error: errMsg, logId };
  }

  const recipientsStr = recipientsList.join(', ');
  const mode = cfg.smtp_mode || 'test';

  if (mode === 'test') {
    const logId = logEmail({
      apiId: api?.id,
      incidentId: incident?.id,
      eventType,
      recipients: recipientsStr,
      subject,
      status: 'simulated',
      bodyHtml,
      errorMessage: '',
    });
    return {
      ok: true,
      mode: 'test',
      status: 'simulated',
      message: `Alerta simulada y registrada en el historial para ${recipientsStr}.`,
      logId,
    };
  }

  // Modo SMTP real
  if (!cfg.smtp_host || !cfg.smtp_port) {
    const errMsg = 'Falta configurar el servidor SMTP (host y puerto).';
    const logId = logEmail({
      apiId: api?.id,
      incidentId: incident?.id,
      eventType,
      recipients: recipientsStr,
      subject,
      status: 'failed',
      bodyHtml,
      errorMessage: errMsg,
    });
    return { ok: false, mode: 'smtp', status: 'failed', error: errMsg, logId };
  }

  try {
    const pass = cfg.smtp_pass || saved.smtp_pass || '';
    const transporter = nodemailer.createTransport({
      host: cfg.smtp_host,
      port: Number(cfg.smtp_port) || 587,
      secure: String(cfg.smtp_secure) === 'true',
      auth: cfg.smtp_user ? { user: cfg.smtp_user, pass } : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });

    const fromName = cfg.smtp_from_name || 'API Pulse Monitor';
    const fromEmail = cfg.smtp_from_email || cfg.smtp_user || 'alertas@apipulse.local';

    await transporter.sendMail({
      from: `"${fromName.replace(/"/g, '')}" <${fromEmail}>`,
      to: recipientsStr,
      subject,
      text,
      html: bodyHtml,
    });

    const logId = logEmail({
      apiId: api?.id,
      incidentId: incident?.id,
      eventType,
      recipients: recipientsStr,
      subject,
      status: 'sent',
      bodyHtml,
      errorMessage: '',
    });

    return {
      ok: true,
      mode: 'smtp',
      status: 'sent',
      message: `Correo enviado correctamente a ${recipientsStr}.`,
      logId,
    };
  } catch (err) {
    const errMsg = err?.message || 'Error desconocido al enviar correo SMTP';
    const logId = logEmail({
      apiId: api?.id,
      incidentId: incident?.id,
      eventType,
      recipients: recipientsStr,
      subject,
      status: 'failed',
      bodyHtml,
      errorMessage: errMsg,
    });
    return {
      ok: false,
      mode: 'smtp',
      status: 'failed',
      error: errMsg,
      logId,
    };
  }
}

export async function sendTestEmail(toEmail, configOverride = null) {
  return sendAlertEmail({
    eventType: 'test',
    recipientsOverride: toEmail,
    configOverride,
  });
}