import express from 'express';
import { requireAdmin } from '../auth.js';

let notificationsFail = false;

export function createMockRouter() {
  const router = express.Router();

  router.get('/payments', (req, res) => {
    const delay = 25 + Math.floor(Math.random() * 35);
    setTimeout(() => {
      res.json({
        status: 'ok',
        service: 'payments',
        currency: 'MXN',
        latencySim: delay,
        timestamp: new Date().toISOString(),
      });
    }, delay);
  });

  router.get('/inventory', (req, res) => {
    const delay = 90 + Math.floor(Math.random() * 110);
    setTimeout(() => {
      res.json({
        status: 'ok',
        service: 'inventory',
        items: 142,
        warehouses: 3,
        timestamp: new Date().toISOString(),
      });
    }, delay);
  });

  const handleNotifications = (req, res) => {
    if (notificationsFail) {
      return res.status(503).json({
        status: 'error',
        error: 'Falla simulada: SMTP gateway upstream timeout',
        timestamp: new Date().toISOString(),
      });
    }
    return res.status(200).json({
      status: 'ok',
      service: 'notifications',
      queued: 0,
      timestamp: new Date().toISOString(),
    });
  };

  router.get('/notifications', handleNotifications);
  router.post('/notifications', handleNotifications);

  router.get('/notifications/state', (req, res) => {
    res.json({ failing: notificationsFail });
  });

  router.post('/notifications/toggle', requireAdmin, (req, res) => {
    if (typeof req.body?.failing === 'boolean') {
      notificationsFail = req.body.failing;
    } else {
      notificationsFail = !notificationsFail;
    }
    res.json({
      failing: notificationsFail,
      message: notificationsFail
        ? 'API de Notificaciones (Demo) configurada para FALLAR (HTTP 503).'
        : 'API de Notificaciones (Demo) restaurada (HTTP 200).',
    });
  });

  return router;
}
