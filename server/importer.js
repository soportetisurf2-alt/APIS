import { toPlain } from './db.js';
import { isSensitiveHeaderName } from './crypto.js';
import { isWriteMethod } from './monitor.js';

const MAX_SPEC_BYTES = 2 * 1024 * 1024;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

/**
 * Parser YAML seguro y determinista (sin eval) para un subconjunto limpio de OpenAPI 3.x.
 * Rechaza tags peligrosos como !!js/function.
 */
export function parseYamlSimple(yamlText) {
  if (/!!(?:js|python|ruby|perl|java|php)\b/i.test(yamlText)) {
    throw new Error('El archivo YAML contiene etiquetas ejecutables no permitidas.');
  }

  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const tokens = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*(#|$)/.test(raw)) continue;
    const indent = raw.match(/^ */)[0].length;
    const trimmed = stripInlineComment(raw.trim());
    if (!trimmed) continue;
    tokens.push({ indent, text: trimmed, lineNo: i + 1 });
  }
  if (tokens.length === 0) {
    throw new Error('El archivo YAML está vacío.');
  }

  let idx = 0;

  function parseScalar(val) {
    const v = val.trim();
    if (v === '' || v === 'null' || v === '~') return null;
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (v === '{}') return {};
    if (v === '[]') return [];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      return v.slice(1, -1);
    }
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if (v.startsWith('[') && v.endsWith(']')) {
      try {
        return JSON.parse(v.replace(/'/g, '"'));
      } catch {
        return v
          .slice(1, -1)
          .split(',')
          .map((item) => parseScalar(item));
      }
    }
    return v;
  }

  function parseNode(minIndent) {
    if (idx >= tokens.length) return null;
    const tok = tokens[idx];
    if (tok.text.startsWith('- ')) {
      return parseArray(tok.indent);
    }
    return parseObject(Math.max(minIndent, tok.indent));
  }

  function parseArray(arrIndent) {
    const arr = [];
    while (idx < tokens.length && tokens[idx].indent === arrIndent && tokens[idx].text.startsWith('- ')) {
      const rest = tokens[idx].text.slice(2).trim();
      idx += 1;
      if (!rest) {
        if (idx < tokens.length && tokens[idx].indent > arrIndent) {
          arr.push(parseNode(arrIndent + 1));
        } else {
          arr.push(null);
        }
      } else {
        const colonIdx = findKeyValueColon(rest);
        if (colonIdx !== -1) {
          const k = unquoteKey(rest.slice(0, colonIdx).trim());
          const vRaw = rest.slice(colonIdx + 1).trim();
          const obj = {};
          if (vRaw === '' && idx < tokens.length && tokens[idx].indent > arrIndent + 1) {
            obj[k] = parseNode(arrIndent + 2);
          } else {
            obj[k] = parseScalar(vRaw);
          }
          // Propiedades adicionales del mismo objeto dentro del item de lista
          while (idx < tokens.length && tokens[idx].indent > arrIndent && !tokens[idx].text.startsWith('- ')) {
            const subIndent = tokens[idx].indent;
            const subText = tokens[idx].text;
            const subColon = findKeyValueColon(subText);
            if (subColon === -1) break;
            idx += 1;
            const sk = unquoteKey(subText.slice(0, subColon).trim());
            const sv = subText.slice(subColon + 1).trim();
            if (sv === '' && idx < tokens.length && tokens[idx].indent > subIndent) {
              obj[sk] = parseNode(subIndent + 1);
            } else {
              obj[sk] = parseScalar(sv);
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseScalar(rest));
        }
      }
    }
    return arr;
  }

  function parseObject(objIndent) {
    const obj = {};
    while (idx < tokens.length && tokens[idx].indent === objIndent && !tokens[idx].text.startsWith('- ')) {
      const tok = tokens[idx];
      const colonIdx = findKeyValueColon(tok.text);
      if (colonIdx === -1) {
        throw new Error(`Sintaxis YAML inválida en línea ${tok.lineNo}: "${tok.text.slice(0, 60)}"`);
      }
      idx += 1;
      const key = unquoteKey(tok.text.slice(0, colonIdx).trim());
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const valRaw = tok.text.slice(colonIdx + 1).trim();
      if (valRaw === '' || valRaw === '|' || valRaw === '>') {
        if (idx < tokens.length && tokens[idx].indent > objIndent) {
          obj[key] = parseNode(tokens[idx].indent);
        } else {
          obj[key] = '';
        }
      } else {
        obj[key] = parseScalar(valRaw);
      }
    }
    return obj;
  }

  return parseNode(0);
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trim();
    }
  }
  return line;
}

function findKeyValueColon(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble && (i === str.length - 1 || str[i + 1] === ' ')) {
      return i;
    }
  }
  return -1;
}

function unquoteKey(k) {
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1);
  }
  return k;
}

function findRemoteRefs(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) findRemoteRefs(item, found);
    return found;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
      found.push(v.trim());
    } else if (v && typeof v === 'object') {
      findRemoteRefs(v, found);
    }
  }
  return found;
}

function extractTemplateVars(str) {
  const vars = new Set();
  const s = String(str || '');
  let m;
  const reDouble = /\{\{([^}]+)\}\}/g;
  while ((m = reDouble.exec(s)) !== null) vars.add(m[1].trim());
  const reSingle = /(?<!\{)\{([a-zA-Z0-9_.-]+)\}(?!\})/g;
  while ((m = reSingle.exec(s)) !== null) vars.add(m[1].trim());
  return [...vars];
}

function normalizeDedupeKey(method, url) {
  return `${String(method || 'GET').toUpperCase()}::${String(url || '').trim().replace(/\/+$/, '')}`;
}

/**
 * Vista previa de OpenAPI 3.x / Swagger 2.0 (JSON o YAML) y Postman Collection v2.x.
 * Garantías: CERO peticiones HTTP, CERO ejecución de scripts, CERO resolución de $ref remotos, CERO secretos en claro.
 */
export function parseSpecPreview(db, { format = 'auto', content, baseUrlOverride = '' }) {
  const raw = String(content || '');
  if (!raw.trim()) {
    throw new Error('El contenido del archivo o especificación está vacío.');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SPEC_BYTES) {
    throw new Error('El archivo excede el tamaño máximo permitido (2 MB).');
  }

  let spec;
  let parsedAs = 'json';
  const reqFormat = String(format || 'auto').toLowerCase();

  if (reqFormat === 'openapi-yaml') {
    spec = parseYamlSimple(raw);
    parsedAs = 'yaml';
  } else {
    try {
      spec = JSON.parse(raw);
      parsedAs = 'json';
    } catch (jsonErr) {
      if (reqFormat === 'openapi-json' || reqFormat === 'postman') {
        throw new Error(`JSON inválido: ${jsonErr.message}`);
      }
      try {
        spec = parseYamlSimple(raw);
        parsedAs = 'yaml';
      } catch (yamlErr) {
        throw new Error(`No se pudo leer la especificación como JSON ni YAML: ${yamlErr.message}`);
      }
    }
  }

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('La especificación debe ser un objeto JSON/YAML válido.');
  }

  const warnings = [];
  const remoteRefs = findRemoteRefs(spec);
  if (remoteRefs.length > 0) {
    warnings.push(
      `Se detectaron ${remoteRefs.length} referencia(s) $ref remota(s) y fueron bloqueadas por política de seguridad (no se realizan descargas remotas).`
    );
  }

  // Cargar APIs activas existentes para deduplicación
  const existingRows = db
    .prepare('SELECT id, name, method, url FROM apis WHERE archived_at IS NULL')
    .all()
    .map(toPlain);
  const existingMap = new Map();
  for (const r of existingRows) {
    existingMap.set(normalizeDedupeKey(r.method, r.url), r);
  }

  const endpoints = [];
  let detectedFormat = '';
  let specTitle = '';
  let baseUrl = String(baseUrlOverride || '').trim().replace(/\/+$/, '');

  const isOpenApi = Boolean(spec.openapi || spec.swagger);
  const isPostman = Boolean(spec.info && Array.isArray(spec.item));

  if (isOpenApi && (reqFormat === 'auto' || reqFormat.startsWith('openapi'))) {
    detectedFormat = spec.openapi ? `openapi-3 (${parsedAs})` : `swagger-2 (${parsedAs})`;
    specTitle = String(spec.info?.title || 'Especificación OpenAPI');

    if (!baseUrl) {
      if (Array.isArray(spec.servers) && spec.servers[0]?.url) {
        baseUrl = String(spec.servers[0].url).trim().replace(/\/+$/, '');
      } else if (spec.host) {
        const scheme = Array.isArray(spec.schemes) && spec.schemes[0] ? spec.schemes[0] : 'https';
        const basePath = spec.basePath ? String(spec.basePath).replace(/\/+$/, '') : '';
        baseUrl = `${scheme}://${spec.host}${basePath}`;
      }
    }

    const globalHasAuth = Array.isArray(spec.security) && spec.security.length > 0;
    const paths = spec.paths && typeof spec.paths === 'object' ? spec.paths : null;
    if (!paths) {
      throw new Error('La especificación OpenAPI no contiene el bloque "paths".');
    }

    for (const [routePath, pathObj] of Object.entries(paths)) {
      if (!pathObj || typeof pathObj !== 'object') continue;
      for (const [rawMethod, op] of Object.entries(pathObj)) {
        const method = rawMethod.toUpperCase();
        if (!ALLOWED_HTTP_METHODS.has(method) || !op || typeof op !== 'object') continue;

        const cleanPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
        const fullUrl = baseUrl ? `${baseUrl}${cleanPath}` : cleanPath;
        const unresolvedVars = extractTemplateVars(fullUrl);
        const opHasAuth =
          (Array.isArray(op.security) && op.security.length > 0) ||
          (globalHasAuth && op.security === undefined);
        const isWrite = isWriteMethod(method);
        const existing = existingMap.get(normalizeDedupeKey(method, fullUrl));

        endpoints.push({
          key: `${method} ${cleanPath}`,
          name: String(op.summary || op.operationId || `${method} ${cleanPath}`).slice(0, 140),
          description: String(op.description || '').slice(0, 400),
          group_name: String((Array.isArray(op.tags) && op.tags[0]) || specTitle || 'Importadas').slice(0, 80),
          method,
          url: fullUrl,
          headers: {},
          unresolvedVars,
          authPending: opHasAuth,
          authHint: opHasAuth ? 'Requiere autenticación (configurar manualmente tras importar)' : '',
          isWriteMethod: isWrite,
          disabledByDefault: isWrite,
          warning: isWrite ? 'Método de escritura: se importará deshabilitado hasta autorización explícita' : '',
          existingApiId: existing ? Number(existing.id) : null,
          existingApiName: existing ? existing.name : null,
        });
      }
    }
  } else if (isPostman && (reqFormat === 'auto' || reqFormat === 'postman')) {
    detectedFormat = 'postman-v2';
    specTitle = String(spec.info?.name || 'Colección Postman');
    let scriptsSkipped = 0;
    let secretsStripped = 0;

    if (Array.isArray(spec.event) && spec.event.length > 0) {
      scriptsSkipped += spec.event.length;
    }

    function walkPostmanItems(items, folderName) {
      for (const item of items || []) {
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item.event) && item.event.length > 0) {
          scriptsSkipped += item.event.length;
        }
        if (Array.isArray(item.item)) {
          walkPostmanItems(item.item, String(item.name || folderName || 'Importadas'));
          continue;
        }
        const req = item.request;
        if (!req || typeof req !== 'object') continue;

        const method = String(req.method || 'GET').toUpperCase();
        if (!ALLOWED_HTTP_METHODS.has(method)) continue;

        let rawUrl = '';
        if (typeof req.url === 'string') {
          rawUrl = req.url.trim();
        } else if (req.url && typeof req.url === 'object') {
          rawUrl = String(req.url.raw || '').trim();
          if (!rawUrl && req.url.host) {
            const proto = req.url.protocol || 'https';
            const host = Array.isArray(req.url.host) ? req.url.host.join('.') : String(req.url.host);
            const pathPart = Array.isArray(req.url.path) ? `/${req.url.path.join('/')}` : '';
            rawUrl = `${proto}://${host}${pathPart}`;
          }
        }
        if (!rawUrl) continue;
        if (baseUrlOverride && !/^https?:\/\//i.test(rawUrl)) {
          rawUrl = `${baseUrl}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
        }

        // Filtrar cabeceras sensibles (NUNCA importar tokens en claro)
        const safeHeaders = {};
        let authPending = Boolean(req.auth && req.auth.type && req.auth.type !== 'noauth');
        let authHint = authPending ? `Auth "${req.auth.type}" detectada (sin importar secreto)` : '';
        if (authPending) secretsStripped += 1;

        if (Array.isArray(req.header)) {
          for (const h of req.header) {
            if (!h || h.disabled) continue;
            const hk = String(h.key || '').trim();
            if (!hk) continue;
            if (isSensitiveHeaderName(hk)) {
              authPending = true;
              secretsStripped += 1;
              if (!authHint) authHint = `Cabecera sensible "${hk}" omitida (configurar tras importar)`;
            } else {
              safeHeaders[hk] = String(h.value || '').slice(0, 500);
            }
          }
        }

        const unresolvedVars = extractTemplateVars(rawUrl);
        const isWrite = isWriteMethod(method);
        const existing = existingMap.get(normalizeDedupeKey(method, rawUrl));

        endpoints.push({
          key: `${method} ${rawUrl}`,
          name: String(item.name || `${method} ${rawUrl}`).slice(0, 140),
          description: String(req.description || '').slice(0, 400),
          group_name: String(folderName || specTitle || 'Importadas').slice(0, 80),
          method,
          url: rawUrl,
          headers: safeHeaders,
          unresolvedVars,
          authPending,
          authHint,
          isWriteMethod: isWrite,
          disabledByDefault: isWrite,
          warning: isWrite ? 'Método de escritura: se importará deshabilitado hasta autorización explícita' : '',
          existingApiId: existing ? Number(existing.id) : null,
          existingApiName: existing ? existing.name : null,
        });
      }
    }

    walkPostmanItems(spec.item, specTitle);

    if (scriptsSkipped > 0) {
      warnings.push(
        `Se omitieron ${scriptsSkipped} script(s) de Postman (pre-request/test) por política de seguridad.`
      );
    }
    if (secretsStripped > 0) {
      warnings.push(
        `Se removieron ${secretsStripped} credencial(es)/cabecera(s) sensible(s) para no almacenar secretos en claro.`
      );
    }
  } else {
    throw new Error(
      'Formato no reconocido. Se admite OpenAPI 3.x / Swagger 2.0 (JSON/YAML) o Postman Collection v2.x (JSON).'
    );
  }

  return {
    detectedFormat,
    specTitle,
    baseUrl,
    warnings,
    endpoints,
    summary: {
      total: endpoints.length,
      writeMethods: endpoints.filter((e) => e.isWriteMethod).length,
      duplicates: endpoints.filter((e) => Boolean(e.existingApiId)).length,
      authPending: endpoints.filter((e) => e.authPending).length,
      withUnresolvedVars: endpoints.filter((e) => e.unresolvedVars.length > 0).length,
    },
  };
}

/**
 * Persiste los endpoints seleccionados sin ejecutar ninguna petición HTTP.
 * Métodos de escritura quedan siempre deshabilitados (enabled=0, allow_write_method=0).
 */
export function commitImportedEndpoints(db, { endpoints, dedupeMode = 'skip', environment = 'Pruebas' }) {
  const list = Array.isArray(endpoints) ? endpoints.slice(0, 100) : [];
  if (list.length === 0) {
    throw new Error('Selecciona al menos un endpoint para importar.');
  }

  const mode = dedupeMode === 'update' ? 'update' : 'skip';
  const env = String(environment || 'Pruebas').trim().slice(0, 60) || 'Pruebas';
  const nowIso = new Date().toISOString();

  const existingRows = db
    .prepare('SELECT id, name, method, url FROM apis WHERE archived_at IS NULL')
    .all()
    .map(toPlain);
  const existingMap = new Map();
  for (const r of existingRows) {
    existingMap.set(normalizeDedupeKey(r.method, r.url), r);
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];
  const createdIds = [];
  const updatedIds = [];

  for (const ep of list) {
    const method = String(ep?.method || 'GET').toUpperCase();
    const url = String(ep?.url || '').trim();
    const name = String(ep?.name || `${method} ${url}`).trim().slice(0, 140);
    const description = String(ep?.description || '').trim().slice(0, 500);
    const groupName = String(ep?.group_name || 'Importadas').trim().slice(0, 80) || 'Importadas';

    if (!ALLOWED_HTTP_METHODS.has(method)) {
      errors.push({ url, error: `Método no permitido: ${method}` });
      continue;
    }
    if (/\{\{[^}]+\}\}/.test(url) || /\{[a-zA-Z0-9_.-]+\}/.test(url)) {
      errors.push({ url, error: 'Contiene variables sin resolver en la URL.' });
      continue;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('protocolo');
      }
    } catch {
      errors.push({ url, error: 'URL inválida (se requiere http:// o https://).' });
      continue;
    }

    // Filtrar cabeceras sensibles nuevamente en commit
    const safeHeaders = {};
    if (ep?.headers && typeof ep.headers === 'object' && !Array.isArray(ep.headers)) {
      for (const [hk, hv] of Object.entries(ep.headers)) {
        if (!isSensitiveHeaderName(hk) && !/[\r\n]/.test(hk) && !/[\r\n]/.test(String(hv ?? ''))) {
          safeHeaders[String(hk).trim().slice(0, 120)] = String(hv ?? '').slice(0, 500);
        }
      }
    }

    const key = normalizeDedupeKey(method, url);
    const existing = existingMap.get(key);
    const isWrite = isWriteMethod(method);

    if (existing) {
      if (mode === 'update') {
        db.prepare(`
          UPDATE apis
          SET name = ?, description = ?, group_name = ?, updated_at = ?
          WHERE id = ?
        `).run(name, description, groupName, nowIso, existing.id);
        updated += 1;
        updatedIds.push(Number(existing.id));
      } else {
        skipped += 1;
      }
      continue;
    }

    const enabled = isWrite ? 0 : 1;
    const status = enabled ? 'pending' : 'paused';
    const ins = db
      .prepare(`
        INSERT INTO apis (
          name, description, group_name, environment, criticality, url, method,
          headers_json, auth_type, auth_config_json, body, expected_status_codes,
          timeout_ms, interval_seconds, failure_threshold, recovery_threshold,
          enabled, is_public, is_demo, allow_write_method, current_status,
          consecutive_failures, consecutive_successes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'medium', ?, ?, ?, 'none', '{}', '', '2xx', 10000, 60, 2, 1, ?, 0, 0, 0, ?, 0, 0, ?, ?)
      `)
      .run(
        name,
        description,
        groupName,
        env,
        url,
        method,
        JSON.stringify(safeHeaders),
        enabled,
        status,
        nowIso,
        nowIso
      );
    const newId = Number(ins.lastInsertRowid);
    created += 1;
    createdIds.push(newId);
    existingMap.set(key, { id: newId, name, method, url });
  }

  return { created, updated, skipped, errors, createdIds, updatedIds };
}
