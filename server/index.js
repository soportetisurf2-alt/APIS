import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from './db.js';
import { createAuthRouter } from './auth.js';
import { createMockRouter } from './routes/mock.js';
import { createPublicRouter, createStatsRouter } from './routes/public.js';
import { createAdminRouter } from './routes/admin.js';
import { startMonitorLoop, stopMonitorLoop } from './monitor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

initDb(PORT);

const app = express();
app.use(express.json({ limit: '1mb' }));

app.use('/api/auth', createAuthRouter());
app.use('/api/mock', createMockRouter());
app.use('/api/public', createPublicRouter());
app.use('/api/stats', createStatsRouter());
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
  app.get('/', (req, res) => {
    res.send('<h1>API Pulse Backend activo</h1><p>Ejecuta <code>npm run build</code> para compilar el panel web.</p>');
  });
}

// Manejador de errores genérico
app.use((err, req, res, _next) => {
  console.error('[Server Error]', err);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

const server = app.listen(PORT, () => {
  console.log(`🚀 API Pulse ejecutándose en http://localhost:${PORT}`);
  if (process.env.DISABLE_MONITOR_LOOP !== 'true') {
    startMonitorLoop();
  }
});

function shutdown() {
  stopMonitorLoop();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);