import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb } from '../server/db.js';
import { resetKeyCacheForTests } from '../server/crypto.js';
import { evaluateLatencyAnomaly } from '../server/anomaly.js';
import { clipIncidentSeconds, computeErrorBudgetRemaining, computeStats } from '../server/stats.js';

function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apipulse-anom-'));
  process.env.DB_PATH = path.join(dir, 'anom.db');
  process.env.SECRETS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = 'StrongPassword1!';
  process.env.SEED_DEMO = 'false';
  resetKeyCacheForTests();
  initDb(3000);
  try {
    return fn(getDb());
  } finally {
    closeDb();
    resetKeyCacheForTests();
    delete process.env.DB_PATH;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SEED_DEMO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('anomaly detector: ignores insufficient history, single spikes, detects sustained shift, and resolves on recovery', () => {
  withTempDb((db) => {
    const nowMs = Date.now();
    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (name, group_name, url, method, is_demo, enabled, current_status, created_at, updated_at)
          VALUES ('Latency API', 'Core', 'https://api.example.com/v1', 'GET', 0, 1, 'up', ?, ?)
        `)
        .run(new Date(nowMs).toISOString(), new Date(nowMs).toISOString()).lastInsertRowid
    );
    const api = { id: apiId, is_demo: 0 };
    const settings = {
      anomaly_enabled: 'true',
      anomaly_window_hours: '24',
      anomaly_min_samples: '15',
      anomaly_z_threshold: '3.5',
      anomaly_min_delta_ms: '150',
      anomaly_consecutive_required: '3',
      anomaly_cooldown_minutes: '0',
    };

    const insertCheck = (latencyMs, offsetSec, status = 'up') => {
      const checkedAt = new Date(nowMs + offsetSec * 1000).toISOString();
      const id = Number(
        db
          .prepare(`
            INSERT INTO checks (api_id, status, status_code, response_time_ms, is_demo, checked_at)
            VALUES (?, ?, 200, ?, 0, ?)
          `)
          .run(apiId, status, latencyMs, checkedAt).lastInsertRowid
      );
      return { id, status, response_time_ms: latencyMs, checked_at: checkedAt };
    };

    // 1. Insuficientes muestras (5 < 15)
    for (let i = 0; i < 5; i++) insertCheck(50, -3000 + i * 60);
    const insufficient = evaluateLatencyAnomaly({
      db,
      api,
      check: insertCheck(500, -2500),
      settings,
    });
    assert.equal(insufficient.eligible, false);
    assert.equal(insufficient.reason, 'insufficient_samples');

    // Poblar 20 muestras estables (~50 ms)
    for (let i = 0; i < 20; i++) insertCheck(48 + (i % 5), -2000 + i * 60);

    // 2. Pico aislado NO abre anomalía (racha 1/3)
    const spike1 = evaluateLatencyAnomaly({ db, api, check: insertCheck(450, -100), settings });
    assert.equal(spike1.event, null);
    assert.equal(spike1.reason, 'below_streak');

    // Recuperación tras pico aislado
    insertCheck(50, -80);

    // 3. Tendencia sostenida (3 muestras altas consecutivas) SÍ abre UNA anomalía
    const s1 = evaluateLatencyAnomaly({ db, api, check: insertCheck(460, -60), settings });
    assert.equal(s1.event, null);
    const s2 = evaluateLatencyAnomaly({ db, api, check: insertCheck(470, -40), settings });
    assert.equal(s2.event, null);
    const s3 = evaluateLatencyAnomaly({ db, api, check: insertCheck(480, -20), settings });
    assert.equal(s3.event, 'detected');
    assert.ok(s3.anomaly.rule_explanation.includes('mediana'));

    // 4ta muestra alta actualiza (no duplica)
    const s4 = evaluateLatencyAnomaly({ db, api, check: insertCheck(490, -10), settings });
    assert.equal(s4.event, 'updated');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM anomaly_events WHERE api_id = ? AND status = 'open'").get(apiId).c), 1);

    // 4. Vuelve a latencia normal -> resuelve automáticamente
    const norm = evaluateLatencyAnomaly({ db, api, check: insertCheck(52, 0), settings });
    assert.equal(norm.event, 'resolved');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS c FROM anomaly_events WHERE api_id = ? AND status = 'open'").get(apiId).c), 0);
  });
});

test('SLO stats: clips incident intervals, excludes null latency, returns N/A nulls on empty, and computes error budget', () => {
  withTempDb((db) => {
    const now = new Date();
    const fromIso = new Date(now.getTime() - 10_000 * 1000).toISOString();
    const toIso = now.toISOString();

    // Clipping test: incidente inició antes del rango
    const clipped = clipIncidentSeconds(
      { started_at: new Date(now.getTime() - 20_000 * 1000).toISOString(), resolved_at: new Date(now.getTime() - 9_000 * 1000).toISOString() },
      new Date(fromIso).getTime(),
      new Date(toIso).getTime(),
      now.getTime()
    );
    assert.equal(clipped, 1000);

    // Error budget test
    assert.equal(computeErrorBudgetRemaining(99.5, 99.0), 50);
    assert.equal(computeErrorBudgetRemaining(98.0, 99.0), 0);

    const apiId = Number(
      db
        .prepare(`
          INSERT INTO apis (name, group_name, slo_target_pct, url, method, interval_seconds, enabled, current_status, created_at, updated_at)
          VALUES ('SLO API', 'Core', 99.0, 'https://example.com/health', 'GET', 60, 1, 'up', ?, ?)
        `)
        .run(fromIso, toIso).lastInsertRowid
    );

    // Insertar 0 checks primero -> N/A
    const emptyStats = computeStats({ range: 'custom', from: fromIso, to: toIso, apiId, isAuthenticated: true });
    assert.equal(emptyStats.summary.overallUptimePctNullable, null);
    assert.equal(emptyStats.summary.p50LatencyMs, null);
    assert.equal(emptyStats.byApi[0].slaStatus, 'sin_datos');

    // Insertar 4 checks con 1 latencia null
    const insert = db.prepare('INSERT INTO checks (api_id, status, status_code, response_time_ms, checked_at) VALUES (?, ?, ?, ?, ?)');
    insert.run(apiId, 'up', 200, 100, new Date(now.getTime() - 5000 * 1000).toISOString());
    insert.run(apiId, 'up', 200, 200, new Date(now.getTime() - 4000 * 1000).toISOString());
    insert.run(apiId, 'up', 200, 300, new Date(now.getTime() - 3000 * 1000).toISOString());
    insert.run(apiId, 'down', null, null, new Date(now.getTime() - 2000 * 1000).toISOString());

    const stats = computeStats({ range: 'custom', from: fromIso, to: toIso, apiId, isAuthenticated: true });
    assert.equal(stats.summary.totalChecks, 4);
    assert.equal(stats.summary.latencySampleCount, 3);
    assert.equal(stats.summary.p50LatencyMs, 200);
    assert.equal(stats.byApi[0].uptimePctNullable, 75);
    assert.equal(stats.byApi[0].errorBudgetRemainingPct, 0);
    assert.equal(stats.byApi[0].slaStatus, 'critico');
  });
});
