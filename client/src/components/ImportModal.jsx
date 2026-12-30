import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react';
import { api } from '../api.js';
import Modal from './Modal.jsx';
import { MethodBadge } from './StatusBadge.jsx';

export default function ImportModal({ onClose, onImported }) {
  const [format, setFormat] = useState('auto');
  const [content, setContent] = useState('');
  const [baseUrlOverride, setBaseUrlOverride] = useState('');
  const [dedupeMode, setDedupeMode] = useState('skip');
  const [environment, setEnvironment] = useState('Pruebas');
  const [preview, setPreview] = useState(null);
  const [selectedKeys, setSelectedKeys] = useState(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setContent(String(reader.result || ''));
      setPreview(null);
      setResult(null);
    };
    reader.readAsText(file);
  }

  async function handlePreview(e) {
    e.preventDefault();
    setError('');
    setResult(null);
    setLoading(true);
    try {
      const res = await api.previewImport({ format, content, baseUrlOverride });
      setPreview(res);
      const selectable = new Set(
        (res.endpoints || [])
          .filter((ep) => ep.unresolvedVars.length === 0)
          .map((ep) => ep.key)
      );
      setSelectedKeys(selectable);
    } catch (err) {
      setError(err.message || 'No se pudo analizar la especificación.');
    } finally {
      setLoading(false);
    }
  }

  function toggleKey(key) {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleCommit() {
    if (!preview) return;
    const selected = preview.endpoints.filter((ep) => selectedKeys.has(ep.key));
    if (selected.length === 0) {
      setError('Selecciona al menos un endpoint sin variables pendientes.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await api.commitImport({ endpoints: selected, dedupeMode, environment });
      setResult(res);
      if (onImported) onImported(res);
    } catch (err) {
      setError(err.message || 'No se pudo completar la importación.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal onClose={onClose} label="Importar OpenAPI y Postman">
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2">
            <FileUp className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-base font-bold text-slate-900">Importar OpenAPI / Postman</h2>
              <p className="text-[11px] text-slate-500">
                Sin ejecución automática de peticiones ni scripts. Los secretos en claro se omiten y los métodos de escritura se crean deshabilitados.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar importador"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
          {error && (
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
              {error}
            </div>
          )}

          {result && (
            <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900">
              <div className="flex items-center gap-1.5 font-bold">
                <CheckCircle2 className="h-4 w-4" />
                Importación completada sin ejecutar checks
              </div>
              <p className="mt-1">
                Creadas: <strong>{result.created}</strong> · Actualizadas: <strong>{result.updated}</strong> · Omitidas: <strong>{result.skipped}</strong>
                {result.errors?.length ? ` · Errores: ${result.errors.length}` : ''}
              </p>
            </div>
          )}

          <form onSubmit={handlePreview} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value)}
                className="rounded-xl border border-slate-300 px-3 py-2 text-xs"
              >
                <option value="auto">Auto-detectar</option>
                <option value="openapi-json">OpenAPI / Swagger (JSON)</option>
                <option value="openapi-yaml">OpenAPI (YAML)</option>
                <option value="postman">Postman Collection v2.x</option>
              </select>
              <input
                placeholder="URL base opcional (ej. https://api.midominio.com)"
                value={baseUrlOverride}
                onChange={(e) => setBaseUrlOverride(e.target.value)}
                className="rounded-xl border border-slate-300 px-3 py-2 text-xs sm:col-span-2"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="cursor-pointer rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">
                Cargar archivo .json / .yaml
                <input type="file" accept=".json,.yaml,.yml" onChange={handleFileUpload} className="hidden" />
              </label>
              <span className="text-[11px] text-slate-400">O pega el contenido directamente (máx. 2 MB):</span>
            </div>

            <textarea
              rows={6}
              required
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder='{"openapi": "3.0.0", "info": {"title": "Mi API"}, "paths": {...}}'
              className="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-[11px] outline-none focus:border-indigo-500"
            />

            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Analizar vista previa
            </button>
          </form>

          {preview && (
            <div className="space-y-3 border-t border-slate-100 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <strong>{preview.specTitle}</strong> · <span className="text-slate-500">{preview.detectedFormat}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={dedupeMode}
                    onChange={(e) => setDedupeMode(e.target.value)}
                    className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs"
                  >
                    <option value="skip">Duplicados: Omitir</option>
                    <option value="update">Duplicados: Actualizar metadatos</option>
                  </select>
                  <input
                    value={environment}
                    onChange={(e) => setEnvironment(e.target.value)}
                    placeholder="Ambiente"
                    className="w-28 rounded-lg border border-slate-300 px-2.5 py-1 text-xs"
                  />
                </div>
              </div>

              {preview.warnings?.length > 0 && (
                <div className="space-y-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900">
                  {preview.warnings.map((w, idx) => (
                    <div key={idx} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200">
                {preview.endpoints.map((ep) => (
                  <label
                    key={ep.key}
                    className="flex cursor-pointer items-start gap-2.5 p-2.5 text-xs hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      checked={selectedKeys.has(ep.key)}
                      onChange={() => toggleKey(ep.key)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <MethodBadge method={ep.method} />
                        <span className="font-semibold text-slate-900">{ep.name}</span>
                        {ep.isWriteMethod && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                            Escritura (deshabilitada)
                          </span>
                        )}
                        {ep.authPending && (
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                            Auth pendiente
                          </span>
                        )}
                        {ep.existingApiId && (
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                            Ya existe (#{ep.existingApiId})
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{ep.url}</div>
                      {ep.unresolvedVars?.length > 0 && (
                        <div className="text-[10px] text-rose-600">
                          Variables sin resolver: {ep.unresolvedVars.join(', ')}
                        </div>
                      )}
                    </div>
                  </label>
                ))}
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                >
                  Cerrar
                </button>
                <button
                  type="button"
                  disabled={loading || selectedKeys.size === 0}
                  onClick={handleCommit}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Importar seleccionados ({selectedKeys.size})
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
