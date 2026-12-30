import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDb, getSetting, toPlain } from './db.js';

export function getJwtSecret() {
  return process.env.JWT_SECRET || getSetting('jwt_secret') || 'apipulse-fallback-secret';
}

export function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Acceso no autorizado. Inicia sesión como administrador.' });
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: 'Token de autenticación ausente.' });
  }
  try {
    const payload = jwt.verify(token, getJwtSecret());
    req.user = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Sesión expirada o token inválido. Inicia sesión nuevamente.' });
  }
}

export function createAuthRouter() {
  const router = express.Router();

  router.post('/login', (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Debes ingresar correo y contraseña.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const row = getDb().prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
    if (!row) {
      return res.status(401).json({ error: 'Credenciales incorrectas.' });
    }
    const user = toPlain(row);
    const valid = bcrypt.compareSync(String(password), user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Credenciales incorrectas.' });
    }

    const tokenPayload = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    const token = jwt.sign(tokenPayload, getJwtSecret(), { expiresIn: '24h' });

    return res.json({ token, user: tokenPayload });
  });

  router.get('/me', requireAdmin, (req, res) => {
    const row = getDb()
      .prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?')
      .get(req.user.id);
    if (!row) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }
    return res.json({ user: toPlain(row) });
  });

  router.post('/change-password', requireAdmin, (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Ingresa la contraseña actual y la nueva.' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' });
    }

    const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!row) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }
    const user = toPlain(row);
    if (!bcrypt.compareSync(String(currentPassword), user.password_hash)) {
      return res.status(400).json({ error: 'La contraseña actual no es correcta.' });
    }

    const newHash = bcrypt.hashSync(String(newPassword), 10);
    getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, user.id);

    return res.json({ ok: true, message: 'Contraseña actualizada correctamente.' });
  });

  return router;
}