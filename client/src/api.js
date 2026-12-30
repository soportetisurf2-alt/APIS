const TOKEN_KEY = 'apipulse_token';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

async function request(url, options = {}) {
  const headers = {
    ...(options.headers || {}),
  };
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const token = getToken();
  if (token && !headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(url, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();

  if (!res.ok) {
    if (res.status === 401 && token && onUnauthorized && !url.includes('/api/auth/login')) {
      setToken('');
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
    request('/api/mock/notifications/toggle', { method: 'POST', body: failing === undefined ? {} : { failing } }),

  // Auth
  login: (email, password) => request('/api/auth/login', { method: 'POST', body: { email, password } }),
  me: () => request('/api/auth/me'),
  changePassword: (currentPassword, newPassword) =>
    request('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } }),

  // Admin APIs
  getAdminApis: () => request('/api/admin/apis'),
  createApi: (payload) => request('/api/admin/apis', { method: 'POST', body: payload }),
  updateApi: (id, payload) => request(`/api/admin/apis/${id}`, { method: 'PUT', body: payload }),
  toggleApi: (id) => request(`/api/admin/apis/${id}/toggle`, { method: 'PATCH' }),
  deleteApi: (id) => request(`/api/admin/apis/${id}`, { method: 'DELETE' }),
  checkApiNow: (id) => request(`/api/admin/apis/${id}/check`, { method: 'POST' }),
  testApiConfig: (payload) => request('/api/admin/apis/test', { method: 'POST', body: payload }),

  // Admin Settings & Emails
  getSettings: () => request('/api/admin/settings'),
  saveSettings: (payload) => request('/api/admin/settings', { method: 'PUT', body: payload }),
  sendTestEmail: (to, config) =>
    request('/api/admin/settings/test-email', { method: 'POST', body: { to, config } }),
  getEmails: () => request('/api/admin/emails'),
};