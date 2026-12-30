import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { isSensitiveHeaderName, sanitizeUrlSecrets } from './crypto.js';

const ALWAYS_BLOCKED_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

const ALWAYS_BLOCKED_IPS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'fd00:ec2::254',
]);

const PRIVATE_IPV4_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

export class SsrfPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SsrfPolicyError';
    this.code = 'SSRF_POLICY_BLOCKED';
    this.errorCategory = 'policy';
  }
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function matchesIpv4Cidr(ip, baseIp, prefixLen) {
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(baseIp);
  if (ipInt === null || baseInt === null) return false;
  if (prefixLen <= 0) return true;
  if (prefixLen >= 32) return ipInt === baseInt;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function stripBrackets(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) return h.slice(1, -1);
  return h;
}

export function normalizeIp(rawIp) {
  const ip = stripBrackets(rawIp);
  if (!ip) return '';

  // ::ffff:127.0.0.1
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (mappedDotted && net.isIP(mappedDotted[1]) === 4) {
    return mappedDotted[1];
  }

  // ::ffff:7f00:0001
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }

  return ip.toLowerCase();
}

export function isAlwaysBlockedIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return ALWAYS_BLOCKED_IPS.has(ip);
}

function expandIpv6(rawIp) {
  const ip = normalizeIp(rawIp);
  if (net.isIP(ip) !== 6) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g || '0', 16));
}

export function isPrivateOrReservedIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return true;
  if (ALWAYS_BLOCKED_IPS.has(ip)) return true;

  const ver = net.isIP(ip);
  if (ver === 4) {
    return PRIVATE_IPV4_CIDRS.some(([base, prefix]) => matchesIpv4Cidr(ip, base, prefix));
  }
  if (ver === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    // ::/128 o ::1/128
    const allZeroPrefix = g.slice(0, 7).every((x) => x === 0);
    if (allZeroPrefix && (g[7] === 0 || g[7] === 1)) return true;
    // fc00::/7 (ULA)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export function parseAllowlist(rawList = '') {
  const sources = [];
  if (Array.isArray(rawList)) {
    sources.push(...rawList);
  } else if (typeof rawList === 'string') {
    sources.push(...rawList.split(/[\s,;]+/));
  }

  const envRaw = process.env.ALLOWED_PRIVATE_HOSTS || '';
  if (envRaw) {
    sources.push(...envRaw.split(/[\s,;]+/));
  }

  const seen = new Set();
  const entries = [];
  for (const raw of sources) {
    const item = String(raw || '').trim().toLowerCase();
    if (!item || seen.has(item)) continue;
    seen.add(item);

    // IPv4 CIDR
    if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(item)) {
      const [base, prefixStr] = item.split('/');
      const prefix = Number(prefixStr);
      if (net.isIP(base) === 4 && prefix >= 0 && prefix <= 32) {
        entries.push({ type: 'cidr4', base, prefix, raw: item });
      }
      continue;
    }

    // [ipv6]:port
    const ipv6Port = /^\[([^\]]+)\]:(\d{1,5})$/.exec(item);
    if (ipv6Port && net.isIP(ipv6Port[1]) === 6) {
      entries.push({ type: 'ip_port', ip: normalizeIp(ipv6Port[1]), port: Number(ipv6Port[2]), raw: item });
      continue;
    }

    // IPv4 o host con puerto
    const hostPort = /^([^:]+):(\d{1,5})$/.exec(item);
    if (hostPort) {
      const host = normalizeIp(hostPort[1]);
      const port = Number(hostPort[2]);
      if (net.isIP(host)) {
        entries.push({ type: 'ip_port', ip: host, port, raw: item });
      } else {
        entries.push({ type: 'host_port', host, port, raw: item });
      }
      continue;
    }

    // IP exacta
    const clean = normalizeIp(item);
    if (net.isIP(clean)) {
      entries.push({ type: 'ip', ip: clean, raw: item });
    } else {
      entries.push({ type: 'host', host: clean, raw: item });
    }
  }
  return entries;
}

function isAllowedByList(hostname, ip, port, allowlistEntries) {
  const normHost = stripBrackets(hostname);
  const normIp = ip ? normalizeIp(ip) : '';
  const portNum = Number(port);

  for (const entry of allowlistEntries) {
    if (entry.type === 'cidr4' && normIp && net.isIP(normIp) === 4) {
      if (matchesIpv4Cidr(normIp, entry.base, entry.prefix)) return true;
    } else if (entry.type === 'ip' && normIp && normIp === entry.ip) {
      return true;
    } else if (entry.type === 'ip_port' && normIp && normIp === entry.ip && portNum === entry.port) {
      return true;
    } else if (entry.type === 'host' && normHost === entry.host) {
      return true;
    } else if (entry.type === 'host_port' && normHost === entry.host && portNum === entry.port) {
      return true;
    }
  }
  return false;
}

export function isLocalMockAllowed(parsedUrl, localPort) {
  if (process.env.ALLOW_LOCAL_MOCKS === 'false') return false;
  const host = stripBrackets(parsedUrl.hostname);
  const isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopbackHost) return false;

  const expectedPort = Number(localPort || process.env.PORT || 3000);
  const urlPort = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'https:' ? 443 : 80;
  if (urlPort !== expectedPort) return false;

  // Rechazar traversal o rutas administrativas
  const rawPath = parsedUrl.pathname || '';
  if (rawPath.includes('..') || rawPath.includes('%2e') || rawPath.includes('%2E')) return false;
  const normalized = path.posix.normalize(rawPath);
  if (!normalized.startsWith('/api/mock/')) return false;

  return true;
}

export function effectivePort(parsedUrl) {
  if (parsedUrl.port) return Number(parsedUrl.port);
  return parsedUrl.protocol === 'https:' ? 443 : 80;
}

export function validateTargetUrl(rawUrl, options = {}) {
  const { allowlist = '', localPort = 3000 } = options;
  const urlStr = String(rawUrl || '').trim();
  if (!urlStr) {
    return { ok: false, error: 'La URL es obligatoria.' };
  }

  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, error: 'La URL no tiene un formato válido.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Solo se permiten esquemas HTTP y HTTPS.' };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: 'No se permiten credenciales incrustadas en la URL; usa la sección de Autenticación.',
    };
  }

  const host = stripBrackets(parsed.hostname);
  if (!host) {
    return { ok: false, error: 'La URL no incluye un host válido.' };
  }

  if (ALWAYS_BLOCKED_HOSTS.has(host)) {
    return { ok: false, error: 'Destino bloqueado por política de seguridad.' };
  }

  const isMock = isLocalMockAllowed(parsed, localPort);
  if (isMock) {
    return { ok: true, parsed, isMock: true, port: effectivePort(parsed) };
  }

  const port = effectivePort(parsed);
  if (port < 1 || port > 65535) {
    return { ok: false, error: 'Puerto inválido en la URL.' };
  }

  const entries = Array.isArray(allowlist) ? allowlist : parseAllowlist(allowlist);

  // Si es IP literal, validarla de inmediato
  const normHost = normalizeIp(host);
  if (net.isIP(normHost)) {
    if (isAlwaysBlockedIp(normHost)) {
      return { ok: false, error: 'Destino de metadatos/enlace local bloqueado por política de seguridad.' };
    }
    if (isPrivateOrReservedIp(normHost) && !isAllowedByList(host, normHost, port, entries)) {
      return {
        ok: false,
        error: `Destino privado no autorizado (${normHost}). Agrégalo a la lista blanca SSRF si es un servicio interno aprobado.`,
      };
    }
  } else if ((host === 'localhost' || host.endsWith('.localhost')) && !isAllowedByList(host, null, port, entries)) {
    return {
      ok: false,
      error: 'Destino localhost bloqueado por política de seguridad.',
    };
  }

  return { ok: true, parsed, isMock: false, port };
}

export async function resolveAndValidateTarget(rawUrl, options = {}) {
  const { allowlist = '', localPort = 3000 } = options;
  const entries = Array.isArray(allowlist) ? allowlist : parseAllowlist(allowlist);
  const syncCheck = validateTargetUrl(rawUrl, { allowlist: entries, localPort });
  if (!syncCheck.ok) {
    throw new SsrfPolicyError(syncCheck.error);
  }

  const { parsed, isMock, port } = syncCheck;
  const host = stripBrackets(parsed.hostname);

  if (isMock) {
    return {
      parsed,
      isMock: true,
      port,
      address: host === '::1' ? '::1' : '127.0.0.1',
      family: host === '::1' ? 6 : 4,
      dnsMs: null,
    };
  }

  const literal = normalizeIp(host);
  if (net.isIP(literal)) {
    return {
      parsed,
      isMock: false,
      port,
      address: literal,
      family: net.isIP(literal),
      dnsMs: null,
    };
  }

  let addresses;
  const dnsStart = performance.now();
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const e = new Error(`No se pudo resolver DNS para "${host}": ${err.code || err.message}`);
    e.errorCategory = 'dns';
    throw e;
  }
  const dnsMs = Math.round((performance.now() - dnsStart) * 100) / 100;

  if (!addresses || addresses.length === 0) {
    const e = new Error(`La resolución DNS para "${host}" no devolvió direcciones.`);
    e.errorCategory = 'dns';
    throw e;
  }

  for (const addr of addresses) {
    const norm = normalizeIp(addr.address);
    if (isAlwaysBlockedIp(norm)) {
      throw new SsrfPolicyError('Destino resuelto a una dirección de metadatos bloqueada.');
    }
    if (isPrivateOrReservedIp(norm) && !isAllowedByList(host, norm, port, entries)) {
      throw new SsrfPolicyError(
        `El host "${host}" resolvió a una dirección privada no autorizada (${norm}).`
      );
    }
  }

  return {
    parsed,
    isMock: false,
    port,
    address: normalizeIp(addresses[0].address),
    family: addresses[0].family || net.isIP(normalizeIp(addresses[0].address)) || 4,
    dnsMs,
  };
}

export function isPrivateUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const host = stripBrackets(parsed.hostname);
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return true;
    }
    const norm = normalizeIp(host);
    if (net.isIP(norm)) {
      return isPrivateOrReservedIp(norm);
    }
    // Hostname corto sin punto suele ser interno
    if (!host.includes('.')) return true;
    return false;
  } catch {
    return false;
  }
}

export function sanitizePublicUrl(rawUrl, hidePrivateUrls = true) {
  const str = String(rawUrl || '').trim();
  if (!str) return '';
  if (hidePrivateUrls && isPrivateUrl(str)) {
    return 'Endpoint interno (protegido)';
  }
  return sanitizeUrlSecrets(str);
}

function classifyNetworkError(err) {
  if (!err) return 'internal';
  if (err.errorCategory) return err.errorCategory;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '');

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') return 'dns';
  if (
    code.startsWith('CERT_') ||
    code.includes('TLS') ||
    code.includes('SSL') ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN'
  ) {
    return 'tls';
  }
  if (code === 'ABORT_ERR' || code === 'ETIMEDOUT' || err.name === 'AbortError' || /timeout/i.test(msg)) {
    return 'timeout';
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EPIPE') {
    return 'connection';
  }
  return 'connection';
}

function stripSensitiveHeadersForRedirect(headers, sensitiveHeaderNames = []) {
  const extraSet = new Set(sensitiveHeaderNames.map((n) => String(n).toLowerCase()));
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower === 'proxy-authorization' ||
      lower === 'host' ||
      extraSet.has(lower) ||
      isSensitiveHeaderName(lower)
    ) {
      continue;
    }
    next[k] = v;
  }
  return next;
}

function extractTlsCertificate(socket) {
  try {
    if (!socket || typeof socket.getPeerCertificate !== 'function') {
      return { applicable: true, valid: Boolean(socket?.authorized), error: 'No se pudo inspeccionar el certificado.' };
    }
    const cert = socket.getPeerCertificate(false);
    if (!cert || Object.keys(cert).length === 0) {
      return {
        applicable: true,
        valid: Boolean(socket.authorized),
        error: socket.authorizationError ? String(socket.authorizationError) : 'Certificado no disponible.',
      };
    }
    const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
    const validFrom = cert.valid_from ? new Date(cert.valid_from) : null;
    const daysRemaining =
      validTo && !Number.isNaN(validTo.getTime())
        ? Math.floor((validTo.getTime() - Date.now()) / 86_400_000)
        : null;

    return {
      applicable: true,
      valid: Boolean(socket.authorized),
      subjectCN: cert.subject?.CN || '',
      issuer: cert.issuer?.CN || cert.issuer?.O || '',
      validFrom: validFrom && !Number.isNaN(validFrom.getTime()) ? validFrom.toISOString() : null,
      validTo: validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null,
      daysRemaining,
      protocol: typeof socket.getProtocol === 'function' ? socket.getProtocol() || '' : '',
      error: socket.authorized ? null : socket.authorizationError ? String(socket.authorizationError) : null,
    };
  } catch (err) {
    return { applicable: true, valid: false, error: err?.message || 'Error leyendo certificado TLS.' };
  }
}

function roundMs(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  return Math.max(0, Math.round(val * 100) / 100);
}

function performSingleHop({ target, method, headers, body, timeoutMs, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const { parsed, address, family, port } = target;
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rawHost = stripBrackets(parsed.hostname);
    const isLiteralIp = net.isIP(rawHost) !== 0;

    let settled = false;
    let totalBytes = 0;
    const chunks = [];
    const reqHeaders = { ...headers };

    const hopStart = performance.now();
    let socketStart = hopStart;
    let connectAt = null;
    let secureConnectAt = null;
    let responseAt = null;
    let reusedConnection = false;
    let tlsInfo = isHttps ? { applicable: true, valid: false, error: null } : { applicable: false };

    const bodyBuffer =
      body !== undefined && body !== null && body !== '' && !['GET', 'HEAD'].includes(method)
        ? Buffer.isBuffer(body)
          ? body
          : Buffer.from(String(body), 'utf8')
        : null;

    if (bodyBuffer) {
      const hasCL = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length');
      if (!hasCL) reqHeaders['Content-Length'] = String(bodyBuffer.length);
    }

    const reqOptions = {
      protocol: parsed.protocol,
      hostname: rawHost,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders,
      agent: false,
      lookup: (_hostname, _opts, cb) => {
        if (_opts && _opts.all) {
          cb(null, [{ address, family }]);
        } else {
          cb(null, address, family);
        }
      },
    };

    if (isHttps) {
      reqOptions.rejectUnauthorized = true;
      if (!isLiteralIp) {
        reqOptions.servername = rawHost;
      }
    }

    const done = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        if (isHttps && classifyNetworkError(err) === 'tls' && !err.tlsInfo) {
          err.tlsInfo = { applicable: true, valid: false, error: err.message };
        }
        reject(err);
      } else {
        resolve(result);
      }
    };

    const buildTimings = (endAt) => {
      const tcpMs = reusedConnection ? 0 : connectAt !== null ? roundMs(connectAt - socketStart) : null;
      const tlsMs = isHttps
        ? reusedConnection
          ? 0
          : secureConnectAt !== null && connectAt !== null
            ? roundMs(secureConnectAt - connectAt)
            : null
        : null;
      const handshakeEnd = reusedConnection ? socketStart : secureConnectAt ?? connectAt ?? socketStart;
      const ttfbMs = responseAt !== null ? roundMs(responseAt - handshakeEnd) : null;
      const downloadMs = responseAt !== null ? roundMs(endAt - responseAt) : null;
      return {
        dnsMs: target.dnsMs !== undefined ? roundMs(target.dnsMs) : null,
        tcpMs,
        tlsMs,
        ttfbMs,
        downloadMs,
        totalMs: roundMs(endAt - hopStart),
        reusedConnection,
      };
    };

    const req = transport.request(reqOptions, (res) => {
      responseAt = performance.now();
      const statusCode = res.statusCode || 0;
      const responseHeaders = res.headers || {};
      const httpVersion = res.httpVersion || '';

      if (isHttps && reusedConnection && res.socket) {
        tlsInfo = extractTlsCertificate(res.socket);
      }

      if (method === 'HEAD') {
        res.resume();
        res.on('end', () => {
          const endAt = performance.now();
          done(null, {
            statusCode,
            headers: responseHeaders,
            bodyText: '',
            responseBytes: 0,
            httpVersion,
            timings: buildTimings(endAt),
            tls: tlsInfo,
          });
        });
        res.on('error', (err) => {
          err.errorCategory = classifyNetworkError(err);
          done(err);
        });
        return;
      }

      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maxResponseBytes) {
          const limitErr = new Error(`La respuesta excedió el límite máximo permitido (${maxResponseBytes} bytes).`);
          limitErr.errorCategory = 'size_limit';
          res.destroy();
          req.destroy();
          done(limitErr);
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        const endAt = performance.now();
        const bodyText = Buffer.concat(chunks).toString('utf8');
        done(null, {
          statusCode,
          headers: responseHeaders,
          bodyText,
          responseBytes: totalBytes,
          httpVersion,
          timings: buildTimings(endAt),
          tls: tlsInfo,
        });
      });

      res.on('error', (err) => {
        err.errorCategory = classifyNetworkError(err);
        done(err);
      });
    });

    req.on('socket', (socket) => {
      socketStart = performance.now();
      reusedConnection = Boolean(socket.reusedSocket);
      if (!reusedConnection) {
        socket.once('connect', () => {
          connectAt = performance.now();
        });
        if (isHttps) {
          socket.once('secureConnect', () => {
            secureConnectAt = performance.now();
            tlsInfo = extractTlsCertificate(socket);
          });
        }
      }
    });

    const timer = setTimeout(() => {
      const err = new Error(`Tiempo de espera agotado (timeout de ${timeoutMs} ms).`);
      err.name = 'AbortError';
      err.errorCategory = 'timeout';
      req.destroy(err);
      done(err);
    }, timeoutMs);

    req.on('error', (err) => {
      err.errorCategory = classifyNetworkError(err);
      done(err);
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export async function executeSafeHttpRequest({
  url,
  method = 'GET',
  headers = {},
  body = '',
  timeoutMs = 10000,
  maxResponseBytes = 1024 * 1024,
  maxRedirects = 5,
  allowlist = '',
  localPort = 3000,
  sensitiveHeaderNames = [],
}) {
  const entries = Array.isArray(allowlist) ? allowlist : parseAllowlist(allowlist);
  const startedAt = performance.now();
  const deadline = Date.now() + timeoutMs;

  let currentUrl = String(url || '').trim();
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentHeaders = { ...headers };
  let currentBody = body;
  let redirectCount = 0;

  while (true) {
    const remainingMs = Math.max(100, deadline - Date.now());
    const target = await resolveAndValidateTarget(currentUrl, { allowlist: entries, localPort });
    const hop = await performSingleHop({
      target,
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      timeoutMs: remainingMs,
      maxResponseBytes,
    });

    const location = hop.headers.location;
    if (REDIRECT_CODES.has(hop.statusCode) && location) {
      if (redirectCount >= maxRedirects) {
        const err = new Error(`Se superó el límite de redirecciones (${maxRedirects}).`);
        err.errorCategory = 'policy';
        throw err;
      }

      let nextUrl;
      try {
        nextUrl = new URL(location, target.parsed).toString();
      } catch {
        const err = new Error('El servidor devolvió una cabecera Location inválida.');
        err.errorCategory = 'policy';
        throw err;
      }

      const nextParsed = new URL(nextUrl);
      if (nextParsed.origin !== target.parsed.origin) {
        currentHeaders = stripSensitiveHeadersForRedirect(currentHeaders, sensitiveHeaderNames);
      }

      // En 303 (y 301/302 cuando no es GET/HEAD), cambiar a GET y omitir body
      if (
        hop.statusCode === 303 ||
        ((hop.statusCode === 301 || hop.statusCode === 302) && !['GET', 'HEAD'].includes(currentMethod))
      ) {
        currentMethod = 'GET';
        currentBody = '';
        for (const k of Object.keys(currentHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'content-length' || lower === 'content-type') {
            delete currentHeaders[k];
          }
        }
      }

      currentUrl = nextUrl;
      redirectCount += 1;
      continue;
    }

    const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
    return {
      statusCode: hop.statusCode,
      headers: hop.headers,
      bodyText: hop.bodyText,
      responseBytes: hop.responseBytes,
      httpVersion: hop.httpVersion || '',
      timings: hop.timings ? { ...hop.timings, totalMs: roundMs(hop.timings.totalMs ?? durationMs) } : null,
      tls: hop.tls || { applicable: target.parsed.protocol === 'https:' },
      finalUrl: currentUrl,
      redirectCount,
      durationMs,
    };
  }
}
