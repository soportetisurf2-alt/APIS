import crypto from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDb, getSetting, toPlain } from './db.js';
import { createRateLimiter } from './rateLimit.js';
import { recordAudit } from './audit.js';

export const ALLOWED_ROLES = new Set(['admin', 'operator', 'viewer']);

const SESSION_COOKIE = 'apipulse_session';
const CSRF_COOKIE = 'apipulse_csrf';
const SESSION_TTL_SECONDS = 24 * 60 * 60;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

const failedLoginByIdentity = new Map();
const IDENTITY_WINDOW_MS = 15 * 60 * 1000;
const IDENTITY_MAX_FAILURES = 6;

const loginIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Demasiados intentos de inicio de sesión desde esta dirección. Espera unos minutos antes de reintentar.',
});

export function resetAuthRateLimitersForTests() {
  loginIpLimiter.reset();
  failedLoginByIdentity.clear();
}

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET || getSetting('jwt_secret');
  if (!secret || String(secret).trim().length < 16) {
    throw new Error('JWT_SECRET no está configurado o es demasiado corto. Verifica el entorno o la base de datos.');
  }
  return String(secret);
}

export function validatePasswordStrength(password) {
  const pw = String(password || '');
  if (pw.length < 10) {
    return 'La contraseña debe tener al menos 10 caracteres.';
  }
  if (!/[a-z]/.test(pw)) {
    return 'La contraseña debe incluir al menos una letra minúscula.';
  }
  if (!/[A-Z]/.test(pw)) {
    return 'La contraseña debe incluir al menos una letra mayúscula.';
  }
  if (!/\d/.test(pw)) {
    return 'La contraseña debe incluir al menos un número.';
  }
  return null;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function isSecureCookie(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.secure || forwardedProto === 'https');
}

function buildCookieString(name, value, { maxAge = SESSION_TTL_SECONDS, httpOnly = true, secure = false } = {}) {
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (httpOnly) attrs.push('HttpOnly');
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function setAuthCookies(req, res, sessionToken, csrfToken) {
  const secure = isSecureCookie(req);
  res.setHeader('Set-Cookie', [
    buildCookieString(SESSION_COOKIE, sessionToken, { maxAge: SESSION_TTL_SECONDS, httpOnly: true, secure }),
    buildCookieString(CSRF_COOKIE, csrfToken, { maxAge: SESSION_TTL_SECONDS, httpOnly: false, secure }),
  ]);
}

function clearAuthCookies(req, res) {
  const secure = isSecureCookie(req);
  res.setHeader('Set-Cookie', [
    buildCookieString(SESSION_COOKIE, '', { maxAge: 0, httpOnly: true, secure }),
    buildCookieString(CSRF_COOKIE, '', { maxAge: 0, httpOnly: false, secure }),
  ]);
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createSessionForUser(req, user) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  const sessionId = crypto.randomUUID();
  const csrfToken = crypto.randomBytes(24).toString('hex');

  const tokenPayload = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    sid: sessionId,
    tv: Number(user.token_version ?? 1),
  };

  const token = jwt.sign(tokenPayload, getJwtSecret(), { expiresIn: SESSION_TTL_SECONDS });
  const tokenHash = hashToken(token);
  const ipAddress = String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 250);

  getDb()
    .prepare(`
      INSERT INTO user_sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, created_at, expires_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(sessionId, user.id, tokenHash, csrfToken, ipAddress, userAgent, now.toISOString(), expiresAt.toISOString(), now.toISOString());

  return { token, csrfToken, sessionId, expiresAt: expiresAt.toISOString() };
}

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, source: 'bearer' };
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) {
    return { token: cookies[SESSION_COOKIE], source: 'cookie', cookies };
  }
  return { token: '', source: 'none', cookies };
}

function resolveAuthenticatedContext(req) {
  const { token, source, cookies } = extractToken(req);
  if (!token) return null;

  let payload;
  try {
    payload = jwt.verify(token, getJwtSecret());
  } catch {
    return null;
  }

  if (!payload || !payload.id || !payload.sid) return null;

  const db = getDb();
  const sessionRow = db
    .prepare('SELECT * FROM user_sessions WHERE id = ? AND user_id = ?')
    .get(String(payload.sid), Number(payload.id));
  if (!sessionRow) return null;
  const session = toPlain(sessionRow);

  if (session.revoked_at) return null;
  if (new Date(session.expires_at).getTime() <= Date.now()) return null;
  if (!timingSafeMatch(session.token_hash, hashToken(token))) return null;

  const userRow = db
    .prepare('SELECT id, email, name, role, is_active, must_change_password, token_version, created_at, last_login_at FROM users WHERE id = ?')
    .get(Number(payload.id));
  if (!userRow) return null;
  const user = toPlain(userRow);

  if (!user.is_active) return null;
  if (Number(user.token_version ?? 1) !== Number(payload.tv ?? 1)) return null;

  const nowMs = Date.now();
  const lastSeenMs = session.last_seen_at ? new Date(session.last_seen_at).getTime() : 0;
  if (nowMs - lastSeenMs > 60_000) {
    try {
      db.prepare('UPDATE user_sessions SET last_seen_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), session.id);
    } catch {
      // No interrumpir solicitud por métrica de actividad
    }
  }

  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      is_active: Boolean(user.is_active),
      must_change_password: Boolean(user.must_change_password),
      created_at: user.created_at,
      last_login_at: user.last_login_at,
    },
    sessionId: session.id,
    csrfToken: session.csrf_token,
    authSource: source,
    cookies: cookies || parseCookies(req),
  };
}

export function attachOptionalUser(req, _res, next) {
  try {
    const ctx = resolveAuthenticatedContext(req);
    if (ctx) {
      req.user = ctx.user;
      req.sessionId = ctx.sessionId;
      req.authSource = ctx.authSource;
    }
  } catch {
    // Tratar como anónimo en endpoints públicos
  }
  return next();
}

export function requireAuth(req, res, next) {
  let ctx = null;
  try {
    ctx = resolveAuthenticatedContext(req);
  } catch {
    return res.status(401).json({ error: 'Sesión inválida o expirada. Inicia sesión nuevamente.' });
  }

  if (!ctx) {
    return res.status(401).json({ error: 'Acceso no autorizado. Inicia sesión para continuar.' });
  }

  // Protección CSRF para sesiones basadas en cookies en métodos de escritura
  if (ctx.authSource === 'cookie' && MUTATING_METHODS.has(req.method.toUpperCase())) {
    const headerCsrf = String(req.headers['x-csrf-token'] || '');
    const cookieCsrf = String(ctx.cookies?.[CSRF_COOKIE] || '');
    if (
      !headerCsrf ||
      !cookieCsrf ||
      !timingSafeMatch(headerCsrf, cookieCsrf) ||
      !timingSafeMatch(headerCsrf, ctx.csrfToken)
    ) {
      return res.status(403).json({ error: 'Token CSRF inválido o ausente. Recarga la página e intenta de nuevo.' });
    }
  }

  req.user = ctx.user;
  req.sessionId = ctx.sessionId;
  req.authSource = ctx.authSource;
  req.csrfToken = ctx.csrfToken;
  return next();
}

export function requireRole(...allowedRoles) {
  const allowed = new Set(allowedRoles);
  return (req, res, next) => {
    return requireAuth(req, res, () => {
      if (req.user.must_change_password) {
        return res.status(403).json({
          error: 'Debes cambiar tu contraseña temporal antes de continuar.',
          code: 'PASSWORD_CHANGE_REQUIRED',
        });
      }
      if (!allowed.has(req.user.role)) {
        recordAudit({
          req,
          action: 'rbac.denied',
          entityType: 'route',
          entityId: `${req.method} ${req.originalUrl || req.url}`,
          result: 'denied',
          after: { requiredRoles: Array.from(allowed), userRole: req.user.role },
        });
        return res.status(403).json({ error: 'Permisos insuficientes para realizar esta acción.' });
      }
      return next();
    });
  };
}

export const requireAdmin = requireRole('admin');
export const requireOperator = requireRole('admin', 'operator');
export const requireViewer = requireRole('admin', 'operator', 'viewer');

function getIdentityKey(req, cleanEmail) {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  return `${ip}::${cleanEmail}`;
}

function checkIdentityLock(key) {
  const entry = failedLoginByIdentity.get(key);
  if (!entry) return null;
  if (entry.resetAt <= Date.now()) {
    failedLoginByIdentity.delete(key);
    return null;
  }
  if (entry.count >= IDENTITY_MAX_FAILURES) {
    return Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
  }
  return null;
}

function recordIdentityFailure(key) {
  const now = Date.now();
  const entry = failedLoginByIdentity.get(key);
  if (!entry || entry.resetAt <= now) {
    failedLoginByIdentity.set(key, { count: 1, resetAt: now + IDENTITY_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function createAuthRouter() {
  const router = express.Router();

  router.post('/login', loginIpLimiter, (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Debes ingresar correo y contraseña.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const idKey = getIdentityKey(req, cleanEmail);
    const retryAfter = checkIdentityLock(idKey);
    if (retryAfter !== null) {
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'Demasiados intentos fallidos para esta cuenta. Intenta nuevamente más tarde.',
        retryAfterSeconds: retryAfter,
      });
    }

    const row = getDb().prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
    const user = row ? toPlain(row) : null;

    // Siempre ejecutar bcrypt.compareSync para mitigar enumeración por tiempo
    const hashToCompare = user ? user.password_hash : DUMMY_PASSWORD_HASH;
    const valid = bcrypt.compareSync(String(password), hashToCompare);

    if (!user || !valid || !user.is_active) {
      recordIdentityFailure(idKey);
      return res.status(401).json({ error: 'Credenciales incorrectas.' });
    }

    failedLoginByIdentity.delete(idKey);
    const nowIso = new Date().toISOString();
    getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso, user.id);

    const session = createSessionForUser(req, user);
    setAuthCookies(req, res, session.token, session.csrfToken);

    return res.json({
      token: session.token,
      csrfToken: session.csrfToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        must_change_password: Boolean(user.must_change_password),
      },
    });
  });

  router.get('/me', requireAuth, (req, res) => {
    return res.json({
      user: req.user,
      csrfToken: req.csrfToken,
    });
  });

  router.post('/logout', requireAuth, (req, res) => {
    const nowIso = new Date().toISOString();
    getDb()
      .prepare('UPDATE user_sessions SET revoked_at = ? WHERE id = ?')
      .run(nowIso, req.sessionId);
    clearAuthCookies(req, res);
    return res.json({ ok: true, message: 'Sesión cerrada correctamente.' });
  });

  router.post('/logout-all', requireAuth, (req, res) => {
    const nowIso = new Date().toISOString();
    const db = getDb();
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(req.user.id);
    db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
      nowIso,
      req.user.id
    );
    clearAuthCookies(req, res);
    return res.json({ ok: true, message: 'Se cerraron todas las sesiones activas.' });
  });

  router.post('/change-password', requireAuth, (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Ingresa la contraseña actual y la nueva.' });
    }
    const strengthErr = validatePasswordStrength(newPassword);
    if (strengthErr) {
      return res.status(400).json({ error: strengthErr });
    }
    if (String(currentPassword) === String(newPassword)) {
      return res.status(400).json({ error: 'La nueva contraseña debe ser diferente a la actual.' });
    }

    const db = getDb();
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!row) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }
    const user = toPlain(row);
    if (!bcrypt.compareSync(String(currentPassword), user.password_hash)) {
      return res.status(400).json({ error: 'La contraseña actual no es correcta.' });
    }

    const nowIso = new Date().toISOString();
    const newHash = bcrypt.hashSync(String(newPassword), 10);
    const nextTokenVersion = Number(user.token_version ?? 1) + 1;

    db.prepare(`
      UPDATE users
      SET password_hash = ?,
          must_change_password = 0,
          token_version = ?,
          password_changed_at = ?
      WHERE id = ?
    `).run(newHash, nextTokenVersion, nowIso, user.id);

    // Revocar todas las sesiones previas y emitir una nueva para este cliente
    db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
      nowIso,
      user.id
    );

    const updatedUser = { ...user, token_version: nextTokenVersion, must_change_password: 0 };
    const newSession = createSessionForUser(req, updatedUser);
    setAuthCookies(req, res, newSession.token, newSession.csrfToken);

    return res.json({
      ok: true,
      message: 'Contraseña actualizada correctamente. Las demás sesiones fueron cerradas.',
      token: newSession.token,
      csrfToken: newSession.csrfToken,
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        role: updatedUser.role,
        must_change_password: false,
      },
    });
  });

  return router;
}
