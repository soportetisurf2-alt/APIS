import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthRouter } from './auth.js';
import { redactSecretsInText } from './crypto.js';
import { getDb } from './db.js';
import { getMonitorHealth } from './monitor.js';
import { createMockRouter } from './routes/mock.js';
import { createPublicRouter, createStatsRouter } from './routes/public.js';
import { createAdminRouter } from './routes/admin.js';
import { createWorkerIngestRouter } from './routes/enterprise.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Cabeceras básicas de seguridad
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // Liveness y readiness públicos (sin exponer detalles internos)
  app.get('/api/health/live', (_req, res) => {
    res.json({ ok: true, status: 'alive' });
  });

  app.get('/api/health/ready', (_req, res) => {
    try {
      getDb().prepare('SELECT 1 AS ok').get();
      const health = getMonitorHealth();
      if (health.draining) {
        return res.status(503).json({ ok: false, status: 'draining' });
      }
      return res.json({
        ok: true,
        status: health.stale ? 'degraded' : 'ready',
      });
    } catch {
      return res.status(503).json({ ok: false, status: 'unavailable' });
    }
  });

  app.use('/api/auth', createAuthRouter());
  app.use('/api/mock', createMockRouter());
  app.use('/api/public', createPublicRouter());
  app.use('/api/stats', createStatsRouter());
  app.use('/api/workers', createWorkerIngestRouter());
  app.use('/api/admin', createAdminRouter());

  // Servir frontend compilado si existe
  const distDir = path.resolve(__dirname, '..', 'client', 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'Ruta API no encontrada.' });
      }
      return res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.send('<h1>API Pulse Backend activo</h1><p>Ejecuta <code>npm run build</code> para compilar el panel web.</p>');
    });
  }

  // Manejador de errores (sin filtrar secretos ni stack traces)
  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'JSON inválido en la solicitud.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'La solicitud excede el tamaño máximo permitido.' });
    }
    console.error('[Server Error]', redactSecretsInText(err?.message || String(err)));
    return res.status(500).json({ error: 'Error interno del servidor.' });
  });

  return app;
}
