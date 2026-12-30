import React, { useState, useEffect, lazy, Suspense } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CalendarClock,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Network,
  Radio,
  Route,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import { api, setCsrfToken, setUnauthorizedHandler } from './api.js';
import StatusDashboard from './components/StatusDashboard.jsx';
const StatsReports = lazy(() => import('./components/StatsReports.jsx'));
const ApiInspector = lazy(() => import('./components/ApiInspector.jsx'));
const LiveMonitor = lazy(() => import('./components/LiveMonitor.jsx'));
const IncidentsCenter = lazy(() => import('./components/IncidentsCenter.jsx'));
const MaintenanceManager = lazy(() => import('./components/MaintenanceManager.jsx'));
const ServiceTopology = lazy(() => import('./components/ServiceTopology.jsx'));
const JourneysManager = lazy(() => import('./components/JourneysManager.jsx'));
import AdminApis from './components/AdminApis.jsx';
import AdminAlertsSmtp from './components/AdminAlertsSmtp.jsx';
import LoginModal from './components/LoginModal.jsx';
import Modal from './components/Modal.jsx';

function ForcePasswordChangeModal({ user, onChanged, onLogout }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await api.changePassword(currentPassword, newPassword);
      onChanged(res.user);
    } catch (err) {
      setError(err.message || 'No se pudo actualizar la contraseña.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal onClose={() => {}} label="Cambio obligatorio de contraseña">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-700">
              <KeyRound className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">Actualiza tu contraseña</h2>
              <p className="text-xs text-slate-500">
                Estás usando una credencial temporal ({user.email}).
              </p>
            </div>
          </div>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4 p-6">
          {error && (
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700">
              {error}
            </div>
          )}
          <div>
            <label htmlFor="force-current-pw" className="mb-1 block text-xs font-semibold text-slate-700">
              Contraseña temporal actual
            </label>
            <input
              id="force-current-pw"
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label htmlFor="force-new-pw" className="mb-1 block text-xs font-semibold text-slate-700">
              Nueva contraseña (mín. 10 caracteres, mayúscula, minúscula y número)
            </label>
            <input
              id="force-new-pw"
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
          </div>
          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={onLogout}
              className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            >
              Cerrar sesión
            </button>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Guardar contraseña
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState('status');
  const [adminUser, setAdminUser] = useState(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [selectedApiId, setSelectedApiId] = useState(null);
  const [inspectorReturnTab, setInspectorReturnTab] = useState('status');

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAdminUser(null);
      setSelectedApiId(null);
      setActiveTab((prev) =>
        ['admin-apis', 'admin-alerts', 'live', 'inspector', 'incidents', 'maintenance', 'topology', 'journeys'].includes(prev) ? 'status' : prev
      );
    });

    api
      .me()
      .then((res) => setAdminUser(res.user))
      .catch(() => setCsrfToken(''));
  }, []);

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Continuar limpieza local
    }
    setAdminUser(null);
    setSelectedApiId(null);
    if (['admin-apis', 'admin-alerts', 'live', 'inspector', 'incidents', 'maintenance', 'topology', 'journeys'].includes(activeTab)) {
      setActiveTab('status');
    }
  }

  const userRole = adminUser?.role || null;
  const isAuthenticatedActive = Boolean(adminUser && !adminUser.must_change_password);
  const canAccessAdmin = Boolean(isAuthenticatedActive && userRole === 'admin');
  const canViewOperations = isAuthenticatedActive;
  const canManageApis = Boolean(isAuthenticatedActive && (userRole === 'admin' || userRole === 'operator'));

  function handleInspectApi(apiId, fromTab = activeTab) {
    if (!canViewOperations) return;
    setSelectedApiId(apiId);
    setInspectorReturnTab(fromTab === 'inspector' ? 'status' : fromTab);
    setActiveTab('inspector');
  }

  function handleOpenAdmin() {
    if (canManageApis) {
      setActiveTab('admin-apis');
    } else if (!adminUser) {
      setLoginOpen(true);
    }
  }

  const tabs = [
    { id: 'status', label: 'Estado', icon: Activity },
    { id: 'stats', label: 'Reportes', icon: BarChart3 },
    ...(canViewOperations
      ? [
          { id: 'live', label: 'En vivo', icon: Radio },
          { id: 'incidents', label: 'Incidentes', icon: AlertTriangle },
          { id: 'maintenance', label: 'Mantenimiento', icon: CalendarClock },
          { id: 'topology', label: 'Topología', icon: Network },
          { id: 'journeys', label: 'Journeys', icon: Route },
        ]
      : []),
    ...(canManageApis ? [{ id: 'admin-apis', label: 'Monitores', icon: Settings }] : []),
    ...(canAccessAdmin ? [{ id: 'admin-alerts', label: 'Configuración', icon: Mail }] : []),
  ];

  return (
    <div className="app-shell min-h-screen text-slate-900">
      <a href="#main-content" className="skip-link">
        Saltar al contenido
      </a>
      {/* Navbar */}
      <header className="app-header no-print sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          {/* Logo */}
          <button
            type="button"
            onClick={() => setActiveTab('status')}
            className="brand-lockup flex items-center gap-2.5 text-left"
          >
            <div className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm">
              <Activity className="h-5 w-5" />
              <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-white bg-emerald-400" />
            </div>
            <div>
              <div className="text-sm font-extrabold tracking-tight text-slate-900">API Pulse</div>
              <div className="text-[11px] font-medium text-slate-500">Monitoreo & Alertas</div>
            </div>
          </button>

          {/* Tabs */}
          <nav
            aria-label="Navegación principal"
            className="order-3 flex w-full items-center gap-1 overflow-x-auto pb-0.5 md:order-2 md:w-auto md:pb-0"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  aria-current={isActive ? 'page' : undefined}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                    isActive
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {tab.label}
                </button>
              );
            })}
          </nav>

          {/* Auth Controls */}
          <div className="auth-controls order-2 flex items-center gap-2 md:order-3">
            {adminUser ? (
              <>
                <span className="hidden items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 sm:inline-flex">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {adminUser.name || 'Admin'}
                </span>
                <button
                  type="button"
                  aria-label="Cerrar sesión"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600 transition hover:bg-slate-100"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Salir</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setLoginOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-slate-800"
              >
                <Lock className="h-3.5 w-3.5" />
                Acceso Admin
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Content */}
      <main id="main-content" tabIndex={-1} className="app-main mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <Suspense fallback={<p role="status" className="p-8">Cargando vista…</p>}>
          {activeTab === 'status' && (
            <StatusDashboard
              isAdmin={canViewOperations}
              onGoToStats={() => setActiveTab('stats')}
              onOpenAdmin={handleOpenAdmin}
              onInspectApi={(id) => handleInspectApi(id, 'status')}
            />
          )}
          {activeTab === 'stats' && <StatsReports />}
          {activeTab === 'live' && canViewOperations && (
            <LiveMonitor onInspectApi={(id) => handleInspectApi(id, 'live')} />
          )}
          {activeTab === 'incidents' && canViewOperations && (
            <IncidentsCenter userRole={userRole} onInspectApi={(id) => handleInspectApi(id, 'incidents')} />
          )}
          {activeTab === 'maintenance' && canViewOperations && (
            <MaintenanceManager userRole={userRole} />
          )}
          {activeTab === 'topology' && canViewOperations && (
            <ServiceTopology userRole={userRole} onInspectApi={(id) => handleInspectApi(id, 'topology')} />
          )}
          {activeTab === 'journeys' && canViewOperations && (
            <JourneysManager userRole={userRole} />
          )}
          {activeTab === 'inspector' && canViewOperations && selectedApiId && (
            <ApiInspector
              apiId={selectedApiId}
              onBack={() => setActiveTab(inspectorReturnTab || 'status')}
            />
          )}
          {activeTab === 'admin-apis' && canManageApis && (
            <AdminApis userRole={userRole} onInspectApi={(id) => handleInspectApi(id, 'admin-apis')} />
          )}
          {activeTab === 'admin-alerts' && canAccessAdmin && <AdminAlertsSmtp />}
        </Suspense>
      </main>

      <footer className="no-print border-t border-slate-200 bg-white py-4 text-center text-[11px] text-slate-400">
        API Pulse — Portal de monitoreo sintético de disponibilidad, alertas y estadísticas de APIs.
      </footer>

      <LoginModal
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        onSuccess={(user) => {
          setAdminUser(user);
          if (!user.must_change_password) {
            setActiveTab('admin-apis');
          }
        }}
      />

      {adminUser?.must_change_password && (
        <ForcePasswordChangeModal
          user={adminUser}
          onChanged={(updatedUser) => {
            setAdminUser(updatedUser);
            setActiveTab('admin-apis');
          }}
          onLogout={handleLogout}
        />
      )}
    </div>
  );
}
