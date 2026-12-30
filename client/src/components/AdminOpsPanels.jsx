import React, { useState, useEffect, useCallback } from 'react';
import {
  Bell,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Users,
  Webhook,
} from 'lucide-react';
import { api } from '../api.js';
import { formatDateTime } from './StatusBadge.jsx';

export function ChannelsPoliciesPanel() {
  const [channels, setChannels] = useState([]);
  const [policies, setPolicies] = useState([]);
  const [apis, setApis] = useState([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState(null);

  const [chForm, setChForm] = useState({
    name: '',
    channel_type: 'webhook',
    delivery_mode: 'simulated',
    url: '',
    authHeaderName: '',
    authHeaderValue: '',
    recipients: '',
  });
  const [polForm, setPolForm] = useState({
    name: '',
    scope_type: 'all',
    api_id: '',
    group_name: '',
    min_severity: 'minor',
    channel_id: '',
    cooldown_minutes: 15,
  });

  const loadAll = useCallback(async () => {
    try {
      const [cRes, pRes, aRes] = await Promise.all([
        api.getChannels(),
        api.getAlertPolicies(),
        api.getAdminApis(false),
      ]);
      setChannels(cRes.channels || []);
      setPolicies(pRes.policies || []);
      setApis(aRes.apis || []);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleAddChannel(e) {
    e.preventDefault();
    setMsg(null);
    try {
      const config =
        chForm.channel_type === 'email'
          ? { recipients: chForm.recipients }
          : {
              url: chForm.url,
              authHeaderName: chForm.authHeaderName,
              authHeaderValue: chForm.authHeaderValue,
            };
      await api.createChannel({
        name: chForm.name,
        channel_type: chForm.channel_type,
        delivery_mode: chForm.delivery_mode,
        config,
      });
      setChForm({ name: '', channel_type: 'webhook', delivery_mode: 'simulated', url: '', authHeaderName: '', authHeaderValue: '', recipients: '' });
      setMsg({ ok: true, text: 'Canal creado correctamente.' });
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleTestChannel(id) {
    setMsg(null);
    try {
      const res = await api.testChannel(id);
      setMsg({ ok: true, text: res.message || 'Prueba ejecutada.' });
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleDeleteChannel(id) {
    if (!window.confirm('¿Eliminar este canal y sus políticas asociadas?')) return;
    try {
      await api.deleteChannel(id);
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleAddPolicy(e) {
    e.preventDefault();
    setMsg(null);
    try {
      await api.createAlertPolicy({
        ...polForm,
        events: ['down', 'partial_recovery', 'recovery'],
      });
      setPolForm({ name: '', scope_type: 'all', api_id: '', group_name: '', min_severity: 'minor', channel_id: '', cooldown_minutes: 15 });
      setMsg({ ok: true, text: 'Política de alerta creada.' });
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleDeletePolicy(id) {
    try {
      await api.deleteAlertPolicy(id);
      await loadAll();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  if (loading) return <div className="flex justify-center p-10"><Loader2 className="h-6 w-6 animate-spin text-indigo-600" /></div>;

  return (
    <div className="space-y-6 text-xs">
      {msg && (
        <div role="status" className={`rounded-xl border px-4 py-2.5 font-medium ${msg.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
          {msg.text}
        </div>
      )}

      {/* Canales */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Webhook className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-bold text-slate-900">Canales de notificación</h2>
        </div>

        <form onSubmit={handleAddChannel} className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-4">
          <input required placeholder="Nombre del canal" value={chForm.name} onChange={(e) => setChForm({ ...chForm, name: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
          <select value={chForm.channel_type} onChange={(e) => setChForm({ ...chForm, channel_type: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
            <option value="webhook">Webhook HTTP</option>
            <option value="email">Correo adicional</option>
          </select>
          <select value={chForm.delivery_mode} onChange={(e) => setChForm({ ...chForm, delivery_mode: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
            <option value="simulated">Simulado (no envía)</option>
            <option value="live">Activo (SSRF validado)</option>
          </select>
          <button type="submit" className="inline-flex items-center justify-center gap-1 rounded-lg bg-indigo-600 px-3 py-2 font-semibold text-white hover:bg-indigo-700">
            <Plus className="h-3.5 w-3.5" /> Agregar canal
          </button>

          {chForm.channel_type === 'webhook' ? (
            <>
              <input required type="url" placeholder="https://webhook.empresa.com/apipulse" value={chForm.url} onChange={(e) => setChForm({ ...chForm, url: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono sm:col-span-2" />
              <input placeholder="Header auth (opcional)" value={chForm.authHeaderName} onChange={(e) => setChForm({ ...chForm, authHeaderName: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono" />
              <input type="password" placeholder="Valor secreto (cifrado)" value={chForm.authHeaderValue} onChange={(e) => setChForm({ ...chForm, authHeaderValue: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
            </>
          ) : (
            <input required placeholder="Destinatarios separados por comas" value={chForm.recipients} onChange={(e) => setChForm({ ...chForm, recipients: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2 sm:col-span-4" />
          )}
        </form>

        {channels.length === 0 ? (
          <p className="text-slate-500">Aún no hay canales adicionales configurados.</p>
        ) : (
          <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {channels.map((ch) => (
              <div key={ch.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div>
                  <span className="font-semibold text-slate-900">{ch.name}</span>
                  <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-600">{ch.channel_type}</span>
                  <span className={`ml-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ${ch.delivery_mode === 'live' ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-700'}`}>
                    {ch.delivery_mode === 'live' ? 'Activo' : 'Simulado'}
                  </span>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                    {ch.channel_type === 'webhook' ? ch.config.url : ch.config.recipients}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => handleTestChannel(ch.id)} className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50">Probar</button>
                  <button type="button" onClick={() => handleDeleteChannel(ch.id)} aria-label={`Eliminar ${ch.name}`} className="rounded-lg border border-rose-200 bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100"><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Políticas */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Bell className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-bold text-slate-900">Políticas de enrutamiento de alertas</h2>
        </div>

        <form onSubmit={handleAddPolicy} className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-4">
          <input required placeholder="Nombre de política" value={polForm.name} onChange={(e) => setPolForm({ ...polForm, name: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
          <select required value={polForm.channel_id} onChange={(e) => setPolForm({ ...polForm, channel_id: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
            <option value="">Canal destino...</option>
            {channels.map((ch) => <option key={ch.id} value={ch.id}>{ch.name}</option>)}
          </select>
          <select value={polForm.min_severity} onChange={(e) => setPolForm({ ...polForm, min_severity: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
            <option value="minor">Severidad ≥ Menor</option>
            <option value="major">Severidad ≥ Mayor</option>
            <option value="critical">Solo Crítico</option>
          </select>
          <button type="submit" disabled={channels.length === 0} className="rounded-lg bg-slate-900 px-3 py-2 font-semibold text-white hover:bg-slate-800 disabled:opacity-50">
            Crear política
          </button>
          <select value={polForm.scope_type} onChange={(e) => setPolForm({ ...polForm, scope_type: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
            <option value="all">Todas las APIs</option>
            <option value="api">API específica</option>
            <option value="group">Grupo específico</option>
          </select>
          {polForm.scope_type === 'api' && (
            <select required value={polForm.api_id} onChange={(e) => setPolForm({ ...polForm, api_id: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2 sm:col-span-2">
              <option value="">Selecciona API...</option>
              {apis.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
          {polForm.scope_type === 'group' && (
            <input required placeholder="Nombre del grupo" value={polForm.group_name} onChange={(e) => setPolForm({ ...polForm, group_name: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2 sm:col-span-2" />
          )}
        </form>

        {policies.length === 0 ? (
          <p className="text-slate-500">Sin políticas adicionales (el SMTP global sigue aplicando).</p>
        ) : (
          <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {policies.map((p) => (
              <div key={p.id} className="flex items-center justify-between px-4 py-3">
                <div>
                  <span className="font-semibold text-slate-900">{p.name}</span>
                  <div className="text-[11px] text-slate-500">
                    Canal: {p.channel_name} • Alcance: {p.scope_type === 'all' ? 'Global' : p.scope_type === 'api' ? p.api_name : p.group_name} • Min: {p.min_severity}
                  </div>
                </div>
                <button type="button" onClick={() => handleDeletePolicy(p.id)} aria-label={`Eliminar política ${p.name}`} className="rounded-lg border border-rose-200 bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function UsersPanel() {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState(null);
  const [form, setForm] = useState({ name: '', email: '', role: 'viewer', password: '' });

  const loadUsers = useCallback(async () => {
    try {
      const res = await api.getUsers();
      setUsers(res.users || []);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  async function handleCreate(e) {
    e.preventDefault();
    setMsg(null);
    try {
      await api.createUser(form);
      setForm({ name: '', email: '', role: 'viewer', password: '' });
      setMsg({ ok: true, text: 'Usuario creado correctamente.' });
      await loadUsers();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleToggleActive(u) {
    try {
      await api.updateUser(u.id, { is_active: !u.is_active });
      await loadUsers();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleRoleChange(u, role) {
    try {
      await api.updateUser(u.id, { role });
      await loadUsers();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  async function handleRevoke(u) {
    try {
      const res = await api.revokeUserSessions(u.id);
      setMsg({ ok: true, text: `Sesiones revocadas para ${u.email}: ${res.revokedCount}.` });
      await loadUsers();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  }

  if (loading) return <div className="flex justify-center p-10"><Loader2 className="h-6 w-6 animate-spin text-indigo-600" /></div>;

  return (
    <div className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 text-xs">
      <div className="flex items-center gap-2">
        <Users className="h-4 w-4 text-indigo-600" />
        <h2 className="text-sm font-bold text-slate-900">Usuarios, roles y sesiones</h2>
      </div>
      {msg && (
        <div role="status" className={`rounded-xl border px-4 py-2.5 font-medium ${msg.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
          {msg.text}
        </div>
      )}

      <form onSubmit={handleCreate} className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-5">
        <input required placeholder="Nombre" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
        <input required type="email" placeholder="correo@empresa.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
        <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2">
          <option value="viewer">Lector (viewer)</option>
          <option value="operator">Operador (operator)</option>
          <option value="admin">Administrador (admin)</option>
        </select>
        <input required type="password" minLength={10} placeholder="Contraseña (mín. 10)" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
        <button type="submit" className="rounded-lg bg-indigo-600 px-3 py-2 font-semibold text-white hover:bg-indigo-700">Crear usuario</button>
      </form>

      <div className="overflow-x-auto rounded-xl border border-slate-200">
        <table className="w-full text-left">
          <thead className="border-b border-slate-100 bg-slate-50 text-[11px] uppercase text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Usuario</th>
              <th className="px-4 py-2.5">Rol</th>
              <th className="px-4 py-2.5">Estado</th>
              <th className="px-4 py-2.5">Sesiones</th>
              <th className="px-4 py-2.5 text-right">Acciones</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {users.map((u) => (
              <tr key={u.id}>
                <td className="px-4 py-2.5">
                  <div className="font-semibold text-slate-900">{u.name}</div>
                  <div className="text-[11px] text-slate-500">{u.email}</div>
                </td>
                <td className="px-4 py-2.5">
                  <select aria-label={`Rol de ${u.email}`} value={u.role} onChange={(e) => handleRoleChange(u, e.target.value)} className="rounded-lg border border-slate-200 bg-white px-2 py-1">
                    <option value="admin">admin</option>
                    <option value="operator">operator</option>
                    <option value="viewer">viewer</option>
                  </select>
                </td>
                <td className="px-4 py-2.5">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${u.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                    {u.is_active ? 'Activo' : 'Desactivado'}
                  </span>
                </td>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">{u.active_sessions}</td>
                <td className="px-4 py-2.5 text-right space-x-1.5">
                  <button type="button" onClick={() => handleRevoke(u)} className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-600 hover:bg-slate-50">
                    Revocar sesiones
                  </button>
                  <button type="button" onClick={() => handleToggleActive(u)} className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50">
                    {u.is_active ? 'Desactivar' : 'Activar'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function AuditPanel() {
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [actionFilter, setActionFilter] = useState('');

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getAuditLogs({ action: actionFilter, limit: 100 });
      setLogs(res.logs || []);
      setTotal(res.total || 0);
    } finally {
      setLoading(false);
    }
  }, [actionFilter]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  return (
    <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-bold text-slate-900">Registro de auditoría ({total})</h2>
        </div>
        <div className="flex gap-2">
          <input placeholder="Filtrar acción (ej. api.update)" value={actionFilter} onChange={(e) => setActionFilter(e.target.value)} className="rounded-lg border border-slate-200 px-3 py-1.5" />
          <button type="button" onClick={loadLogs} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700">
            <RefreshCw className="h-3.5 w-3.5" /> Refrescar
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin text-indigo-600" /></div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200">
          <table className="w-full text-left">
            <thead className="border-b border-slate-100 bg-slate-50 text-[11px] uppercase text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Fecha</th>
                <th className="px-4 py-2.5">Actor</th>
                <th className="px-4 py-2.5">Acción</th>
                <th className="px-4 py-2.5">Entidad</th>
                <th className="px-4 py-2.5">Resultado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.length === 0 ? (
                <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-500">Sin registros de auditoría.</td></tr>
              ) : (
                logs.map((l) => (
                  <tr key={l.id}>
                    <td className="whitespace-nowrap px-4 py-2 tabular-nums text-slate-500">{formatDateTime(l.created_at)}</td>
                    <td className="px-4 py-2 text-slate-700">{l.actor_email || 'Sistema'} <span className="text-slate-400">({l.actor_role})</span></td>
                    <td className="px-4 py-2 font-mono font-medium text-slate-900">{l.action}</td>
                    <td className="px-4 py-2 text-slate-600">{l.entity_type} {l.entity_id ? `#${l.entity_id}` : ''}</td>
                    <td className="px-4 py-2">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${l.result === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                        {l.result}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
