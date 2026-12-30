const LEGACY_TOKEN_KEY = 'apipulse_token';
const CSRF_COOKIE_NAME = 'apipulse_csrf';
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Limpieza única del token legado en localStorage (ahora se usa cookie HttpOnly)
try {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(LEGACY_TOKEN_KEY);
  }
} catch {
  // Ignorar si localStorage no está disponible
}

let memoryCsrfToken = '';

export function setCsrfToken(token) {
  memoryCsrfToken = token ? String(token) : '';
}

function readCookie(name) {
  if (typeof document === 'undefined' || !document.cookie) return '';
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return '';
}

export function getCsrfToken() {
  return readCookie(CSRF_COOKIE_NAME) || memoryCsrfToken || '';
}

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

async function request(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = {
    ...(options.headers || {}),
  };
  let body = options.body;
  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  if (MUTATING_METHODS.has(method)) {
    const csrf = getCsrfToken();
    if (csrf && !headers['X-CSRF-Token']) {
      headers['X-CSRF-Token'] = csrf;
    }
  }

  const res = await fetch(url, {
    ...options,
    method,
    headers,
    body,
    credentials: 'same-origin',
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();

  if (!res.ok) {
    if (
      res.status === 401 &&
      onUnauthorized &&
      !url.includes('/api/auth/login') &&
      !url.includes('/api/auth/me')
    ) {
      setCsrfToken('');
      onUnauthorized();
    }
    const err = new Error((data && data.error) || `Error HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  // Público
  getOverview: () => request('/api/public/overview'),
  getStats: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/stats?${qs.toString()}`);
  },
  getStatsCsvUrl: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return `/api/stats/export.csv?${qs.toString()}`;
  },

  // Mock state
  getMockState: () => request('/api/mock/notifications/state'),
  toggleMockFail: (failing) =>
    request('/api/mock/notifications/toggle', {
      method: 'POST',
      body: failing === undefined ? {} : { failing },
    }),

  // Auth (sesión con cookies HttpOnly + CSRF)
  login: async (email, password) => {
    const data = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    return data;
  },
  logout: async () => {
    try {
      return await request('/api/auth/logout', { method: 'POST' });
    } finally {
      setCsrfToken('');
    }
  },
  me: async () => {
    const data = await request('/api/auth/me');
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    return data;
  },
  changePassword: async (currentPassword, newPassword) => {
    const data = await request('/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    });
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    return data;
  },

  // Admin APIs
  getAdminApis: (includeArchived = false) =>
    request(`/api/admin/apis${includeArchived ? '?includeArchived=true' : ''}`),
  createApi: (payload) => request('/api/admin/apis', { method: 'POST', body: payload }),
  updateApi: (id, payload) => request(`/api/admin/apis/${id}`, { method: 'PUT', body: payload }),
  toggleApi: (id) => request(`/api/admin/apis/${id}/toggle`, { method: 'PATCH' }),
  archiveApi: (id) => request(`/api/admin/apis/${id}/archive`, { method: 'POST' }),
  restoreApi: (id) => request(`/api/admin/apis/${id}/restore`, { method: 'POST' }),
  deleteApi: (id, confirmName) =>
    request(`/api/admin/apis/${id}`, { method: 'DELETE', body: { confirmName } }),
  checkApiNow: (id) => request(`/api/admin/apis/${id}/check`, { method: 'POST' }),
  testApiConfig: (payload) => request('/api/admin/apis/test', { method: 'POST', body: payload }),

  // Admin Settings, Emails, Health, Outbox & Backup
  getSettings: () => request('/api/admin/settings'),
  saveSettings: (payload) => request('/api/admin/settings', { method: 'PUT', body: payload }),
  sendTestEmail: (to, config) =>
    request('/api/admin/settings/test-email', { method: 'POST', body: { to, config } }),
  getEmails: (limit = 100, offset = 0) =>
    request(`/api/admin/emails?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`),
  getAdminHealth: () => request('/api/admin/health'),
  getOutbox: (limit = 50) => request(`/api/admin/outbox?limit=${encodeURIComponent(limit)}`),
  retryOutbox: (id) => request(`/api/admin/outbox/${id}/retry`, { method: 'POST' }),
  createBackup: () => request('/api/admin/backup', { method: 'POST' }),

  // Fase 2: API Inspector & Anomalías
  getApiDetail: (id) => request(`/api/admin/apis/${id}`),
  getApiChecks: (id, params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/admin/apis/${id}/checks?${qs.toString()}`);
  },
  getApiDiagnostics: (id, range = '24h') =>
    request(`/api/admin/apis/${id}/diagnostics?range=${encodeURIComponent(range)}`),
  getAnomalies: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/admin/anomalies?${qs.toString()}`);
  },

  // Fase 3: Incidentes, Mantenimiento, Canales, Políticas, Usuarios y Auditoría
  getIncidents: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/admin/incidents?${qs.toString()}`);
  },
  getIncidentDetail: (id) => request(`/api/admin/incidents/${id}`),
  updateIncident: (id, payload) => request(`/api/admin/incidents/${id}`, { method: 'PATCH', body: payload }),
  addIncidentNote: (id, message) => request(`/api/admin/incidents/${id}/notes`, { method: 'POST', body: { message } }),

  getMaintenance: () => request('/api/admin/maintenance'),
  createMaintenance: (payload) => request('/api/admin/maintenance', { method: 'POST', body: payload }),
  updateMaintenance: (id, payload) => request(`/api/admin/maintenance/${id}`, { method: 'PATCH', body: payload }),

  getChannels: () => request('/api/admin/channels'),
  createChannel: (payload) => request('/api/admin/channels', { method: 'POST', body: payload }),
  updateChannel: (id, payload) => request(`/api/admin/channels/${id}`, { method: 'PUT', body: payload }),
  deleteChannel: (id) => request(`/api/admin/channels/${id}`, { method: 'DELETE' }),
  testChannel: (id) => request(`/api/admin/channels/${id}/test`, { method: 'POST' }),

  getAlertPolicies: () => request('/api/admin/alert-policies'),
  createAlertPolicy: (payload) => request('/api/admin/alert-policies', { method: 'POST', body: payload }),
  updateAlertPolicy: (id, payload) => request(`/api/admin/alert-policies/${id}`, { method: 'PATCH', body: payload }),
  deleteAlertPolicy: (id) => request(`/api/admin/alert-policies/${id}`, { method: 'DELETE' }),

  getUsers: () => request('/api/admin/users'),
  createUser: (payload) => request('/api/admin/users', { method: 'POST', body: payload }),
  updateUser: (id, payload) => request(`/api/admin/users/${id}`, { method: 'PATCH', body: payload }),
  revokeUserSessions: (id) => request(`/api/admin/users/${id}/revoke-sessions`, { method: 'POST' }),

  getAuditLogs: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/admin/audit?${qs.toString()}`);
  },

  // Fase 4: Enterprise (Topología, Journeys, Multipunto, Importador, Correlación)
  getTopology: () => request('/api/admin/topology'),
  createService: (payload) => request('/api/admin/services', { method: 'POST', body: payload }),
  updateService: (id, payload) => request(`/api/admin/services/${id}`, { method: 'PATCH', body: payload }),
  deleteService: (id) => request(`/api/admin/services/${id}`, { method: 'DELETE' }),
  createDependency: (payload) => request('/api/admin/dependencies', { method: 'POST', body: payload }),
  updateDependency: (id, payload) => request(`/api/admin/dependencies/${id}`, { method: 'PATCH', body: payload }),
  deleteDependency: (id) => request(`/api/admin/dependencies/${id}`, { method: 'DELETE' }),

  getJourneys: () => request('/api/admin/journeys'),
  getJourneyDetail: (id) => request(`/api/admin/journeys/${id}`),
  createJourney: (payload) => request('/api/admin/journeys', { method: 'POST', body: payload }),
  updateJourney: (id, payload) => request(`/api/admin/journeys/${id}`, { method: 'PATCH', body: payload }),
  deleteJourney: (id) => request(`/api/admin/journeys/${id}`, { method: 'DELETE' }),
  runJourney: (id) => request(`/api/admin/journeys/${id}/run`, { method: 'POST' }),
  getJourneyRuns: (id, limit = 15) => request(`/api/admin/journeys/${id}/runs?limit=${encodeURIComponent(limit)}`),

  getWorkers: () => request('/api/admin/workers'),
  createWorker: (payload) => request('/api/admin/workers', { method: 'POST', body: payload }),
  updateWorker: (id, payload) => request(`/api/admin/workers/${id}`, { method: 'PATCH', body: payload }),
  rotateWorkerToken: (id) => request(`/api/admin/workers/${id}/rotate-token`, { method: 'POST' }),
  deleteWorker: (id) => request(`/api/admin/workers/${id}`, { method: 'DELETE' }),
  getMultipointSummary: (apiId) =>
    request(`/api/admin/multipoint/summary${apiId ? `?apiId=${encodeURIComponent(apiId)}` : ''}`),

  previewImport: (payload) => request('/api/admin/import/preview', { method: 'POST', body: payload }),
  commitImport: (payload) => request('/api/admin/import/commit', { method: 'POST', body: payload }),

  getCorrelations: (params) => {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    });
    return request(`/api/admin/correlations?${qs.toString()}`);
  },
  getTelemetryConfig: () => request('/api/admin/telemetry'),
};
