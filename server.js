#!/usr/bin/env node
'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const UPSTREAM = new URL(process.env.OPENCODE_SERVER_URL || 'http://127.0.0.1:49374');
const SERVICE_FILE =
  process.env.OPENCODE_SERVICE_FILE ||
  path.join(process.env.HOME || '', '.config', 'opencode', 'service.json');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const OPENCODE_DB =
  process.env.OPENCODE_DB ||
  path.join(process.env.HOME || '', '.local', 'share', 'opencode', 'opencode.db');
const XAI_CLIENT_SECRETS_URL = 'https://api.x.ai/v1/realtime/client_secrets';
const GROK_MODEL = 'grok-voice-3.0';

const EXA_KEY_FILE =
  process.env.EXA_KEY_FILE ||
  path.join(process.env.HOME || '', '.config', 'opencode', 'exa-api-key');
const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const EXA_RATE_LIMIT = 20;
const EXA_RATE_WINDOW_MS = 60 * 1000;
const EXA_TIMEOUT_MS = 6 * 1000;
const EXA_BODY_LIMIT = 8 * 1024;
const EXA_RECENCY_DAYS = new Map([
  ['any', 0],
  ['day', 1],
  ['week', 7],
  ['month', 30],
  ['year', 365],
]);

const exaHits = [];
let exaFlight = Promise.resolve();

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

function die(message) {
  console.error(`[server] ${message}`);
  process.exit(1);
}

function readServicePassword() {
  const fromEnv = process.env.OPENCODE_SERVER_PASSWORD || process.env.OPENCODE_SERVICE_PASSWORD;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;

  try {
    const parsed = JSON.parse(fs.readFileSync(SERVICE_FILE, 'utf8'));
    if (typeof parsed.password !== 'string' || parsed.password.length === 0) {
      die(`No "password" field in ${SERVICE_FILE}. Set OPENCODE_SERVER_PASSWORD instead.`);
    }
    return parsed.password;
  } catch (error) {
    // Never include file contents here: the file holds the password.
    die(
      `Cannot read the OpenCode service password from ${SERVICE_FILE} (${error.code || 'parse error'}). ` +
        'Set OPENCODE_SERVER_PASSWORD or OPENCODE_SERVICE_PASSWORD instead.',
    );
  }
}

const USERNAME = process.env.OPENCODE_SERVER_USERNAME || 'opencode';
const PASSWORD = readServicePassword();
const AUTHORIZATION = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
const UPSTREAM_MODULE = UPSTREAM.protocol === 'https:' ? https : http;

const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "media-src 'self' blob: data: mediastream:",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self' wss://api.x.ai",
].join('; ');

function connectionTokens(headers) {
  const listed = new Set();
  const value = headers.connection;
  if (typeof value === 'string') {
    for (const token of value.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) listed.add(normalized);
    }
  }
  return listed;
}

function filterHeaders(headers, excluded) {
  const listed = connectionTokens(headers);
  const output = {};

  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || listed.has(key) || excluded.has(key)) continue;
    if (value === undefined) continue;
    output[key] = value;
  }

  return output;
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(text);
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function logRequest(req, res) {
  res.on('finish', () => {
    let pathname = req.url || '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
    }
    console.log(`${req.method} ${pathname} ${res.statusCode}`);
  });
}

function readXaiAccess() {
  const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    const rows = db
      .prepare("select value from credential where integration_id = 'xai' order by active desc, time_updated desc")
      .all();

    for (const row of rows) {
      let value;
      try {
        value = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (value && value.type === 'oauth' && typeof value.access === 'string') {
        return value.access;
      }
    }
    throw new Error('No xAI OAuth credential is stored in OpenCode.');
  } finally {
    db.close();
  }
}

async function createGrokSession(model = GROK_MODEL) {
  const access = readXaiAccess();
  const response = await fetch(XAI_CLIENT_SECRETS_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${access}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ expires_after: { seconds: 600 } }),
  });

  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
  }

  if (!response.ok || !data || typeof data.value !== 'string') {
    const detail =
      data && ((data.error && (data.error.message || data.error)) || data.message);
    throw new Error(
      detail
        ? `xAI realtime session failed: ${detail}`
        : `xAI realtime session failed (HTTP ${response.status}).`,
    );
  }

  const expiresAt = Number(data.expires_at);
  return {
    type: 'websocket',
    url: `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(model)}`,
    token: data.value,
    expiresAt: Number.isFinite(expiresAt)
      ? expiresAt < 1e12
        ? expiresAt * 1000
        : expiresAt
      : undefined,
  };
}

function readExaKey() {
  try {
    return fs.readFileSync(EXA_KEY_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

function exaRateLimited() {
  const now = Date.now();
  while (exaHits.length > 0 && now - exaHits[0] > EXA_RATE_WINDOW_MS) exaHits.shift();
  if (exaHits.length >= EXA_RATE_LIMIT) return true;
  exaHits.push(now);
  return false;
}

function exaSingleFlight(task) {
  const run = exaFlight.then(task);
  exaFlight = run.then(
    () => {},
    () => {},
  );
  return run;
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > limit) {
        fail(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => fail(new Error('Request aborted')));
  });
}

function parseExaSearch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;

  for (const key of Object.keys(body)) {
    if (key !== 'query' && key !== 'results' && key !== 'recency') return null;
  }

  if (typeof body.query !== 'string') return null;
  const query = body.query.trim();
  if (query.length < 1 || query.length > 200) return null;

  let results = 2;
  if (body.results !== undefined) {
    if (!Number.isInteger(body.results) || body.results < 1 || body.results > 3) return null;
    results = body.results;
  }

  let recency = 'any';
  if (body.recency !== undefined) {
    if (typeof body.recency !== 'string' || !EXA_RECENCY_DAYS.has(body.recency)) return null;
    recency = body.recency;
  }

  return { query, results, recency };
}

function collapseWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function exaPayload({ query, results, recency }) {
  const payload = {
    query,
    numResults: results,
    contents: { highlights: { numSentences: 2 } },
  };
  const days = EXA_RECENCY_DAYS.get(recency);
  if (days > 0) {
    payload.startPublishedDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  }
  return payload;
}

function exaRequest(payload, key, signal) {
  return fetch(EXA_SEARCH_URL, {
    method: 'POST',
    headers: {
      'x-api-key': key,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal,
  });
}

function shapeExaResults(data, limit) {
  const items = data && Array.isArray(data.results) ? data.results : [];
  const shaped = [];

  for (const item of items) {
    if (shaped.length >= limit) break;
    if (!item || typeof item !== 'object') continue;
    if (typeof item.url !== 'string') continue;
    const url = item.url.trim();
    if (!url) continue;

    let source = '';
    try {
      source = new URL(url).hostname.replace(/^www\./, '');
    } catch {
    }

    const title =
      typeof item.title === 'string' ? collapseWhitespace(item.title).slice(0, 120) : '';
    const highlight =
      Array.isArray(item.highlights) && typeof item.highlights[0] === 'string'
        ? collapseWhitespace(item.highlights[0]).slice(0, 320)
        : '';
    const published =
      typeof item.publishedDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(item.publishedDate.trim())
        ? item.publishedDate.trim().slice(0, 10)
        : null;

    shaped.push({ title, source, published, highlight, url });
  }

  return shaped;
}

async function handleExaSearch(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    req.resume();
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  let body = null;
  try {
    const raw = await readRequestBody(req, EXA_BODY_LIMIT);
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    body = null;
  }

  const parsed = parseExaSearch(body);
  if (!parsed) {
    sendJson(res, 400, { error: 'Invalid request' });
    return;
  }

  const key = readExaKey();
  if (!key) {
    sendJson(res, 503, { error: 'unavailable' });
    return;
  }

  if (exaRateLimited()) {
    sendJson(res, 429, { error: 'rate_limited' });
    return;
  }

  const payload = exaPayload(parsed);
  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const outcome = await exaSingleFlight(async () => {
      const started = Date.now();
      const signal = AbortSignal.any([AbortSignal.timeout(EXA_TIMEOUT_MS), controller.signal]);
      let response = await exaRequest(payload, key, signal);

      if (payload.startPublishedDate && response.status >= 400 && response.status < 500) {
        const detail = await response.text();
        if (/startPublishedDate/i.test(detail)) {
          delete payload.startPublishedDate;
          response = await exaRequest(payload, key, signal);
        }
      }

      if (!response.ok) {
        const error = new Error(`upstream ${response.status}`);
        error.upstreamStatus = response.status;
        throw error;
      }

      return { data: await response.json(), ms: Date.now() - started };
    });

    if (controller.signal.aborted) return;
    sendJson(res, 200, {
      results: shapeExaResults(outcome.data, parsed.results),
      ms: outcome.ms,
    });
  } catch (error) {
    if (controller.signal.aborted) return;

    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      console.error('[exa] timeout');
      sendJson(res, 504, { error: 'timeout' });
      return;
    }

    if (error.upstreamStatus === 401 || error.upstreamStatus === 403) {
      console.error(`[exa] upstream ${error.upstreamStatus}`);
      sendJson(res, 503, { error: 'unavailable' });
      return;
    }

    const detail = error.upstreamStatus
      ? `upstream ${error.upstreamStatus}`
      : error.code || error.name || 'request failed';
    console.error(`[exa] ${detail}`);
    sendJson(res, 502, { error: 'upstream' });
  }
}

function proxyToOpenCode(req, res) {
  let target;
  try {
    target = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }

  const requestHeaders = filterHeaders(
    req.headers,
    new Set(['authorization', 'cookie', 'host', 'origin', 'referer', 'www-authenticate']),
  );
  requestHeaders.authorization = AUTHORIZATION;
  requestHeaders.host = UPSTREAM.host;
  // Keep SSE and other responses uncompressed so nothing between here and the
  // browser holds a partial event in a compression buffer.
  requestHeaders['accept-encoding'] = 'identity';

  const upstreamRequest = UPSTREAM_MODULE.request({
    protocol: UPSTREAM.protocol,
    hostname: UPSTREAM.hostname,
    port: UPSTREAM.port || undefined,
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers: requestHeaders,
  });

  let settled = false;
  let bytes = 0;

  const abortUpstream = () => {
    if (!settled) upstreamRequest.destroy();
  };

  req.on('aborted', abortUpstream);
  res.on('close', () => {
    if (!res.writableEnded) abortUpstream();
  });

  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes <= MAX_BODY_BYTES) return;
    settled = true;
    upstreamRequest.destroy();
    req.destroy();
    if (!res.headersSent) sendJson(res, 413, { error: 'Request body too large' });
  });

  upstreamRequest.on('response', (upstreamResponse) => {
    settled = true;
    const responseHeaders = filterHeaders(
      upstreamResponse.headers,
      new Set(['www-authenticate', 'proxy-authenticate', 'set-cookie']),
    );
    const isEventStream =
      typeof responseHeaders['content-type'] === 'string' &&
      responseHeaders['content-type'].includes('text/event-stream');

    if (isEventStream) {
      responseHeaders['cache-control'] = 'no-cache, no-transform';
      responseHeaders['x-accel-buffering'] = 'no';
    }

    res.writeHead(upstreamResponse.statusCode || 502, responseHeaders);
    res.flushHeaders();
    if (isEventStream && res.socket) res.socket.setNoDelay(true);

    upstreamResponse.pipe(res);

    upstreamResponse.on('error', () => {
      res.destroy();
    });
    upstreamResponse.on('end', () => {
      if (!res.writableEnded) res.end();
    });
  });

  upstreamRequest.on('error', (error) => {
    if (settled) return;
    settled = true;
    console.error(`[proxy] ${error.code || error.name || 'request failed'}`);
    sendJson(res, 502, { error: 'OpenCode server unavailable' });
  });

  req.pipe(upstreamRequest);
}

async function resolveStaticPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  if (decoded.includes('\0')) return null;
  if (decoded === '/') decoded = '/index.html';

  const resolved = path.resolve(PUBLIC_DIR, `.${decoded}`);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(`${PUBLIC_DIR}${path.sep}`)) return null;

  try {
    let stats = await fsp.stat(resolved);
    let filePath = resolved;

    if (stats.isDirectory()) {
      filePath = path.join(resolved, 'index.html');
      stats = await fsp.stat(filePath);
    }

    if (!stats.isFile()) return null;

    let realPath;
    try {
      realPath = await fsp.realpath(filePath);
    } catch {
      return null;
    }

    if (!realPath.startsWith(`${PUBLIC_DIR}${path.sep}`)) return null;
    return { filePath: realPath, stats };
  } catch {
    return null;
  }
}

async function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD');
    sendText(res, 405, 'Method not allowed');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, `http://${HOST}:${PORT}`).pathname;
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }

  const found = await resolveStaticPath(pathname);
  if (!found) {
    sendText(res, 404, 'Not found');
    return;
  }

  const extension = path.extname(found.filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME.get(extension) || 'application/octet-stream',
    'content-length': String(found.stats.size),
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': CSP,
    'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(found.filePath);
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 500, 'Could not read file');
    else res.destroy();
  });
  stream.pipe(res);
}

const server = http.createServer((req, res) => {
  logRequest(req, res);

  let pathname;
  try {
    pathname = new URL(req.url, `http://${HOST}:${PORT}`).pathname;
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }

  if (pathname === '/healthz') {
    sendJson(res, 200, { ok: true, service: 'opencode-voice' });
    return;
  }

  if (pathname === '/local/grok/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      req.resume();
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    let available = false;
    try {
      readXaiAccess();
      available = true;
    } catch {
      available = false;
    }
    sendJson(res, 200, { available, model: GROK_MODEL });
    return;
  }

  if (pathname === '/local/grok/session') {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      req.resume();
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    req.resume();
    createGrokSession(GROK_MODEL)
      .then((transport) => sendJson(res, 200, { transport }))
      .catch((error) => {
        console.error(`[grok] ${error.message}`);
        sendJson(res, 502, {
          error: error.message || 'Could not create a Grok voice session.',
        });
      });
    return;
  }

  if (pathname === '/local/exa/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      req.resume();
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    sendJson(res, 200, { available: readExaKey().length > 0 });
    return;
  }

  if (pathname === '/local/exa/search') {
    void handleExaSearch(req, res);
    return;
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    proxyToOpenCode(req, res);
    return;
  }

  void serveStatic(req, res);
});

server.on('clientError', (error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  else socket.destroy();
  if (error.code !== 'ECONNRESET') console.error(`[server] client error ${error.code || ''}`.trim());
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[server] Port ${PORT} is already in use on ${HOST}.`);
    process.exit(1);
  }
  console.error(`[server] ${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[server] OpenCode Voice listening on http://${HOST}:${PORT}`);
  console.log(
    `[server] Proxying /api/* to ${UPSTREAM.protocol}//${UPSTREAM.hostname}:${UPSTREAM.port || (UPSTREAM.protocol === 'https:' ? 443 : 80)}`,
  );
});

function shutdown(signal) {
  console.log(`[server] ${signal}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
