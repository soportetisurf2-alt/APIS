import { toPlain } from './db.js';

export function refreshMaintenanceStatuses(db, nowIso = new Date().toISOString()) {
  try {
    db.prepare(`
      UPDATE maintenance_windows
      SET status = 'active', updated_at = ?
      WHERE status = 'scheduled' AND starts_at <= ? AND ends_at > ?
    `).run(nowIso, nowIso, nowIso);

    db.prepare(`
      UPDATE maintenance_windows
      SET status = 'completed', updated_at = ?
      WHERE status IN ('scheduled', 'active') AND ends_at <= ?
    `).run(nowIso, nowIso);
  } catch {
    // Ignorar si la tabla aún no existe en entornos parciales
  }
}

function windowMatchesApi(win, api) {
  if (!win || !api) return false;
  if (win.scope_type === 'all') return true;
  if (win.scope_type === 'api') return Number(win.api_id) === Number(api.id);
  if (win.scope_type === 'group') {
    return String(win.group_name || '').trim() !== '' && win.group_name === api.group_name;
  }
  return false;
}

export function getActiveMaintenanceForApi(db, api, atIso = new Date().toISOString()) {
  refreshMaintenanceStatuses(db, atIso);
  const rows = db
    .prepare(`
      SELECT * FROM maintenance_windows
      WHERE status != 'cancelled'
        AND starts_at <= ?
        AND ends_at > ?
      ORDER BY mode = 'suspend_checks' DESC, exclude_from_slo DESC, id ASC
    `)
    .all(atIso, atIso)
    .map(toPlain);

  for (const win of rows) {
    if (windowMatchesApi(win, api)) return win;
  }
  return null;
}

function mergeIntervals(intervals) {
  if (intervals.length <= 1) return intervals;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

export function computeMaintenanceOverlapSeconds(db, api, fromIso, toIso, { onlySloExcluded = true } = {}) {
  const fromMs = new Date(fromIso).getTime();
  const toMs = new Date(toIso).getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;

  let sql = `
    SELECT * FROM maintenance_windows
    WHERE status != 'cancelled'
      AND starts_at < ?
      AND ends_at > ?
  `;
  if (onlySloExcluded) {
    sql += ' AND exclude_from_slo = 1';
  }
  const rows = db.prepare(sql).all(toIso, fromIso).map(toPlain);
  const intervals = [];

  for (const win of rows) {
    if (!windowMatchesApi(win, api)) continue;
    const s = Math.max(fromMs, new Date(win.starts_at).getTime());
    const e = Math.min(toMs, new Date(win.ends_at).getTime());
    if (e > s) intervals.push([s, e]);
  }

  const merged = mergeIntervals(intervals);
  const totalMs = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
  return Math.round(totalMs / 1000);
}
