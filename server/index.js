import 'dotenv/config';
import { closeDb, initDb } from './db.js';
import { createApp } from './app.js';
import { startMonitorLoop, stopMonitorLoop } from './monitor.js';

const PORT = Number(process.env.PORT) || 3000;

initDb(PORT);
const app = createApp();

const server = app.listen(PORT, () => {
  console.log(`🚀 API Pulse ejecutándose en http://localhost:${PORT}`);
  if (process.env.DISABLE_MONITOR_LOOP !== 'true') {
    startMonitorLoop();
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] Recibida señal ${signal}, cerrando de forma segura...`);

  // Dejar de aceptar nuevas conexiones HTTP
  const closePromise = new Promise((resolve) => {
    server.close(() => resolve());
  });

  try {
    await stopMonitorLoop({ waitMs: 10_000 });
  } catch (err) {
    console.error('[Shutdown] Error deteniendo el monitor:', err.message);
  }

  await closePromise;
  closeDb();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
