#!/usr/bin/env node
'use strict';

// Loopback-only HAPI front door. API/event/socket traffic is streamed unchanged.
const http = require('node:http');
const { createHash } = require('node:crypto');
const { gzip } = require('node:zlib');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream');
const zip = promisify(gzip);

const port = Number(process.env.HAPI_PROXY_PORT || 3016);
const upstreamPort = Number(process.env.HAPI_PROXY_UPSTREAM_PORT || 3017);
const publicOrigin = process.env.HAPI_PROXY_PUBLIC_ORIGIN || '';
const desktopPort = Number(process.env.HAPI_PROXY_DESKTOP_PORT || 0);
if (!Number.isInteger(desktopPort) || desktopPort < 0 || desktopPort > 65535 || [port, upstreamPort].includes(desktopPort)) {
  throw new Error('Invalid desktop bridge loopback port');
}
if (publicOrigin && (new URL(publicOrigin).origin !== publicOrigin || !publicOrigin.startsWith('https://'))) {
  throw new Error('HAPI_PROXY_PUBLIC_ORIGIN must be an exact HTTPS origin');
}
if (![port, upstreamPort].every(p => Number.isInteger(p) && p > 0 && p < 65536) || port === upstreamPort) {
  throw new Error('Proxy and upstream ports must be distinct valid TCP ports');
}
const MAX_ENTRY = 8 * 1024 * 1024;
const MAX_CACHE = 32 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_BUILDERS = 4;
const CACHE_LIFETIME = 24 * 60 * 60 * 1000;
const cache = new Map();
let cacheBytes = 0;
let builders = 0;
const agent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 8 });

function cleanHeaders(headers, websocket = false) {
  const excluded = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  for (const value of String(headers.connection || '').split(',')) excluded.add(value.trim().toLowerCase());
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!excluded.has(name.toLowerCase()) && value !== undefined) result[name] = value;
  }
  if (websocket) {
    result.connection = 'Upgrade';
    result.upgrade = headers.upgrade;
  }
  return result;
}

function assetRequest(req) {
  const origin = req.headers.origin;
  return (req.method === 'GET' || req.method === 'HEAD') &&
    /^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{6,}\.(?:js|css|svg|json|wasm|woff2?|png|jpe?g|webp|gif|ico)$/.test(req.url || '') &&
    (origin === undefined || (publicOrigin && origin === publicOrigin)) &&
    !['authorization', 'cookie', 'range', 'if-range', 'if-match', 'if-unmodified-since'].some(h => req.headers[h] !== undefined);
}

function cacheable(response, url) {
  const h = response.headers;
  const control = String(h['cache-control'] || '');
  const vary = String(h.vary || '').toLowerCase().split(',').map(v => v.trim()).filter(Boolean);
  const mime = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
  const extension = url.slice(url.lastIndexOf('.') + 1);
  const mimeTypes = {
    js: ['text/javascript', 'application/javascript', 'application/x-javascript'], css: ['text/css'],
    svg: ['image/svg+xml'], json: ['application/json'], wasm: ['application/wasm'],
    woff: ['font/woff', 'application/font-woff'], woff2: ['font/woff2'],
    png: ['image/png'], jpg: ['image/jpeg'], jpeg: ['image/jpeg'], webp: ['image/webp'],
    gif: ['image/gif'], ico: ['image/x-icon', 'image/vnd.microsoft.icon'],
  };
  return response.statusCode === 200 && !h['set-cookie'] && !h['content-range'] &&
    !/\b(?:private|no-store|no-cache|no-transform)\b/i.test(control) && !h['content-encoding'] &&
    vary.every(v => v === 'accept-encoding' || v === 'origin') && mimeTypes[extension]?.includes(mime) &&
    (!h['content-length'] || Number(h['content-length']) <= MAX_ENTRY);
}

function quality(header, coding) {
  const values = new Map();
  for (const part of String(header || '').toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const param = params.map(p => p.trim()).find(p => p.startsWith('q='));
    const q = param === undefined ? 1 : Number(param.slice(2));
    values.set(name, Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0);
  }
  if (values.has(coding)) return values.get(coding);
  if (coding === 'identity') return values.get('*') === 0 ? 0 : 1;
  return values.get('*') || 0;
}

function representation(entry, header) {
  const identityQ = quality(header, 'identity');
  const gzipQ = quality(header, 'gzip');
  if (entry.gzip && gzipQ > 0 && gzipQ >= identityQ) return entry.gzip;
  return identityQ > 0 ? entry.identity : null;
}

function notModified(req, tag, modified) {
  const condition = req.headers['if-none-match'];
  if (condition !== undefined) {
    return String(condition).split(',').some(t => t.trim() === '*' || t.trim().replace(/^W\//, '') === tag);
  }
  const since = Date.parse(req.headers['if-modified-since'] || '');
  const time = Date.parse(modified || '');
  return Number.isFinite(since) && Number.isFinite(time) && time <= since;
}

function replyCached(req, res, entry) {
  // The no-Origin and permitted exact-Origin responses have separate cache keys.
  // Always emit Origin in Vary, even if the upstream forgot it for reflected CORS.
  const vary = [...new Set(String(entry.headers.vary || '').split(',').map(v => v.trim().toLowerCase())
    .filter(Boolean).concat(['origin', 'accept-encoding']))]
    .map(v => v === 'origin' ? 'Origin' : v === 'accept-encoding' ? 'Accept-Encoding' : v).join(', ');
  const selected = representation(entry, req.headers['accept-encoding']);
  if (!selected) {
    res.writeHead(406, { 'content-length': '0', vary });
    return res.end();
  }
  const headers = { ...entry.headers, etag: selected.etag, vary,
    'cache-control': 'public, max-age=31536000, immutable' };
  if (selected.encoding) headers['content-encoding'] = selected.encoding;
  if (notModified(req, selected.etag, headers['last-modified'])) {
    // A 304 has no payload; it still describes the selected cached representation.
    res.writeHead(304, headers);
    return res.end();
  }
  headers['content-length'] = String(selected.body.length);
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : selected.body);
}

function drop(key) {
  const old = cache.get(key);
  if (old) cacheBytes -= old.bytes;
  cache.delete(key);
}

function remember(key, entry) {
  drop(key);
  while (cache.size && (cacheBytes + entry.bytes > MAX_CACHE || cache.size >= MAX_ENTRIES)) {
    drop(cache.keys().next().value);
  }
  cache.set(key, entry);
  cacheBytes += entry.bytes;
}

function variant(body, encoding) {
  return { body, encoding, etag: '"' + createHash('sha256').update(body).digest('base64url') + '"' };
}

function badGateway(res) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end('HAPI upstream unavailable\n');
}

async function writeChunk(res, chunk) {
  if (res.destroyed) return;
  if (res.write(chunk)) return;
  await new Promise(resolve => {
    const done = () => { res.removeListener('drain', done); res.removeListener('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
    if (res.destroyed) done();
  });
}

const server = http.createServer((req, res) => {
  if (desktopPort && (req.url === '/desktop' || req.url.startsWith('/desktop/') || req.url.startsWith('/desktop?'))) {
    const bridge = http.request({ host: '127.0.0.1', port: desktopPort, path: req.url,
      method: req.method, headers: cleanHeaders(req.headers), agent });
    const deadline = setTimeout(() => bridge.destroy(), 45000);
    deadline.unref();
    bridge.once('error', () => { clearTimeout(deadline); badGateway(res); });
    req.once('aborted', () => bridge.destroy());
    res.once('close', () => { if (!res.writableFinished) bridge.destroy(); });
    bridge.once('response', response => {
      clearTimeout(deadline);
      res.writeHead(response.statusCode, cleanHeaders(response.headers));
      pipeline(response, res, () => {});
    });
    return req.pipe(bridge);
  }
  const candidate = assetRequest(req) && !/\b(?:no-store|no-transform)\b/i.test(String(req.headers['cache-control'] || ''));
  const revalidate = /\b(?:no-cache|no-store|max-age\s*=\s*0)\b/i.test(String(req.headers['cache-control'] || ''));
  const key = JSON.stringify([req.url, req.headers.origin || '']);
  const cached = candidate && cache.get(key);
  if (cached && !revalidate && Date.now() - cached.created < CACHE_LIFETIME) {
    cache.delete(key);
    cache.set(key, cached);
    return replyCached(req, res, cached);
  }
  if (cached) drop(key);
  // HEAD misses use GET so validators and lengths match the eventual cached body.
  const build = candidate && builders < MAX_BUILDERS;
  let reserved = build;
  if (reserved) builders++;
  const release = () => { if (reserved) { reserved = false; builders--; } };
  const headers = cleanHeaders(req.headers);
  if (build) {
    headers['accept-encoding'] = 'identity';
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }
  const upstream = http.request({ host: '127.0.0.1', port: upstreamPort,
    path: req.url, method: build ? 'GET' : req.method, headers, agent });
  const deadline = setTimeout(() => upstream.destroy(new Error('Upstream headers timeout')), build ? 20000 : 120000);
  deadline.unref();
  upstream.setTimeout(build ? 30000 : 0, () => upstream.destroy(new Error('Asset read timeout')));
  upstream.once('error', () => { clearTimeout(deadline); release(); badGateway(res); });
  req.once('aborted', () => { release(); upstream.destroy(); });
  req.once('error', () => { release(); upstream.destroy(); });
  res.once('close', () => { if (!res.writableFinished) { release(); upstream.destroy(); } });
  upstream.once('response', async response => {
    clearTimeout(deadline);
    const forward = cleanHeaders(response.headers);
    const direct = () => {
      if (res.destroyed) return response.destroy();
      res.writeHead(response.statusCode, forward);
      if (req.method === 'HEAD') { response.resume(); res.end(); }
      else pipeline(response, res, () => {});
    };
    if (!build || !cacheable(response, req.url)) { release(); return direct(); }
    const chunks = [];
    let length = 0;
    let streaming = false;
    try {
      for await (const chunk of response) {
        length += chunk.length;
        if (!streaming && length <= MAX_ENTRY) {
          chunks.push(chunk);
          continue;
        }
        if (!streaming) {
          streaming = true;
          if (!res.destroyed) res.writeHead(response.statusCode, forward);
          for (const saved of chunks) if (req.method !== 'HEAD') await writeChunk(res, saved);
          chunks.length = 0;
        }
        if (res.destroyed) break;
        if (req.method !== 'HEAD') await writeChunk(res, chunk);
      }
      if (streaming) { if (!res.destroyed) res.end(); return; }
      if (!response.complete) throw new Error('Incomplete upstream body');
      const body = Buffer.concat(chunks, length);
      chunks.length = 0;
      const entry = { headers: { ...forward }, identity: variant(body), created: Date.now() };
      delete entry.headers['content-length'];
      delete entry.headers.etag;
      delete entry.headers['accept-ranges'];
      if (/\.(?:js|css|svg|json|wasm)$/.test(req.url)) {
        const compressed = await zip(body, { level: 6 });
        if (compressed.length < body.length) entry.gzip = variant(compressed, 'gzip');
      }
      entry.bytes = body.length + (entry.gzip?.body.length || 0);
      remember(key, entry);
      if (!res.destroyed) replyCached(req, res, entry);
    } catch {
      response.destroy();
      badGateway(res);
    } finally { release(); }
  });
  req.pipe(upstream);
});

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  if (req.url === '/desktop' || req.url.startsWith('/desktop/') || req.url.startsWith('/desktop?')) return socket.destroy();
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return socket.destroy();
  const upstream = http.request({ host: '127.0.0.1', port: upstreamPort, path: req.url,
    method: req.method, headers: cleanHeaders(req.headers, true), agent: false });
  const deadline = setTimeout(() => upstream.destroy(), 20000);
  deadline.unref();
  upstream.once('error', () => { clearTimeout(deadline); socket.destroy(); });
  socket.once('close', () => upstream.destroy());
  upstream.once('upgrade', (response, peer, upstreamHead) => {
    clearTimeout(deadline);
    const headers = cleanHeaders(response.headers, true);
    socket.write('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\n' +
      Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value])
        .map(v => name + ': ' + v + '\r\n')).join('') + '\r\n');
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) peer.write(head);
    socket.on('error', () => peer.destroy());
    peer.on('error', () => socket.destroy());
    socket.once('close', () => peer.destroy());
    peer.once('close', () => socket.destroy());
    socket.pipe(peer).pipe(socket);
  });
  upstream.once('response', response => {
    clearTimeout(deadline);
    socket.write('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\n' +
      'Connection: close\r\nContent-Length: 0\r\n\r\n');
    response.resume();
    socket.end();
  });
  upstream.end();
});

server.headersTimeout = 15000;
server.requestTimeout = 120000;
server.maxHeadersCount = 128;
server.maxConnections = 256;
server.listen(port, '127.0.0.1', () => {
  console.log('HAPI loopback proxy listening on 127.0.0.1:' + port + ' upstream port ' + upstreamPort);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
