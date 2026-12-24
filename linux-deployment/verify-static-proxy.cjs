#!/usr/bin/env node
'use strict';

// Isolated real HTTP/SSE/WebSocket integration checks; never reads deployment secrets.
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const path = require('node:path');
const bytes = Buffer.from('const message = "HAPI phone asset transfer";\n'.repeat(12000));
const big = Buffer.alloc(9 * 1024 * 1024, 120);
const counts = new Map();
const asset = '/assets/index-ABCdef12.js';
const publicOrigin = 'https://codex-pc.example.com';

const backend = http.createServer((req, res) => {
  counts.set(req.url, (counts.get(req.url) || 0) + 1);
  if (req.url === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('event: ready\ndata: 1\n\n');
    const timer = setTimeout(() => res.end('event: heartbeat\ndata: 2\n\n'), 180);
    res.once('close', () => clearTimeout(timer));
    return;
  }
  if (req.url === '/api/echo') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, authorization: req.headers.authorization,
        origin: req.headers.origin, body: Buffer.concat(chunks).toString() }));
    });
    return;
  }
  if (req.headers.range) {
    res.writeHead(206, { 'content-range': 'bytes 0-3/' + bytes.length });
    return res.end(bytes.subarray(0, 4));
  }
  const headers = { 'content-type': 'text/javascript', 'last-modified': 'Sun, 18 Oct 2026 00:00:00 GMT', etag: '"upstream"' };
  if (req.url.includes('cors-') && req.headers.origin) {
    headers['access-control-allow-origin'] = req.headers.origin;
    headers['access-control-allow-credentials'] = 'true';
    headers.vary = 'Origin';
  }
  if (req.url.includes('private-')) headers['cache-control'] = 'private';
  if (req.url.includes('cookie-')) headers['set-cookie'] = 'example=value; HttpOnly';
  if (req.url.includes('vary-')) headers.vary = 'Accept-Language';
  if (req.url.includes('big-')) {
    res.writeHead(200, headers);
    return res.end(big);
  }
  headers['content-length'] = bytes.length;
  res.writeHead(200, headers);
  if (req.url.includes('slow-')) setTimeout(() => res.end(bytes), 80);
  else res.end(bytes);
});
backend.on('upgrade', (req, socket) => {
  assert.equal(req.url, '/socket.io/?EIO=4&transport=websocket');
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from('ready')]));
  let pending = Buffer.alloc(0);
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 2) {
      const length = pending[1] & 127;
      const masked = Boolean(pending[1] & 128);
      const offset = masked ? 6 : 2;
      if (length >= 126 || pending.length < offset + length) return;
      const opcode = pending[0] & 15;
      const payload = Buffer.from(pending.subarray(offset, offset + length));
      if (masked) for (let i = 0; i < length; i++) payload[i] ^= pending[2 + i % 4];
      pending = pending.subarray(offset + length);
      if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    }
  });
  socket.on('error', () => {});
});

async function unusedPort() {
  const temporary = http.createServer();
  temporary.listen(0, '127.0.0.1');
  await once(temporary, 'listening');
  const port = temporary.address().port;
  await new Promise(resolve => temporary.close(resolve));
  return port;
}

async function main() {
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const frontPort = await unusedPort();
  const desktop = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({
      path: req.url, authorization: req.headers.authorization, origin: req.headers.origin,
      body: Buffer.concat(chunks).toString(),
    })); });
  });
  desktop.listen(0, '127.0.0.1'); await once(desktop, 'listening');
  const child = spawn(process.execPath, [path.join(__dirname, 'static-proxy.cjs')], {
    env: { ...process.env, HAPI_PROXY_PORT: String(frontPort), HAPI_PROXY_UPSTREAM_PORT: String(backend.address().port),
      HAPI_PROXY_PUBLIC_ORIGIN: publicOrigin, HAPI_PROXY_DESKTOP_PORT: String(desktop.address().port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', chunk => process.stderr.write(chunk));
  try {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('Proxy failed to start'); })]);
    async function request(url, headers = {}, method = 'GET', body) {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: frontPort, path: url, method, headers }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end(body);
      });
    }
    const compressed = await request(asset, { 'accept-encoding': 'gzip, deflate, br' });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(compressed.body), bytes);
    assert.ok(compressed.body.length < bytes.length / 10);
    assert.equal(Number(compressed.headers['content-length']), compressed.body.length);
    assert.equal(compressed.headers.vary, 'Origin, Accept-Encoding');
    assert.match(compressed.headers['cache-control'], /immutable/);
    const identity = await request(asset, { 'accept-encoding': 'gzip;q=0' });
    assert.deepEqual(identity.body, bytes);
    assert.equal(identity.headers['content-encoding'], undefined);
    assert.notEqual(identity.headers.etag, compressed.headers.etag);
    assert.equal(counts.get(asset), 1);
    assert.equal((await request(asset, { 'accept-encoding': 'gzip', 'if-none-match': 'W/' + compressed.headers.etag })).status, 304);
    assert.equal((await request(asset, { 'if-none-match': compressed.headers.etag })).status, 200);
    assert.equal((await request(asset, { 'if-modified-since': 'Mon, 19 Oct 2026 00:00:00 GMT' })).status, 304);
    assert.equal((await request(asset, { 'if-none-match': '"different"', 'if-modified-since': 'Mon, 19 Oct 2026 00:00:00 GMT' })).status, 200);
    assert.equal((await request(asset, { 'accept-encoding': 'identity;q=0,gzip;q=0' })).status, 406);
    const head = await request('/assets/head-ABCdef12.js', { 'accept-encoding': 'gzip' }, 'HEAD');
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-encoding'], 'gzip');
    assert.equal(Number(head.headers['content-length']), compressed.body.length);
    await request(asset, { 'cache-control': 'no-cache' });
    assert.equal(counts.get(asset), 2);
    const corsAsset = '/assets/cors-ABCdef12.js';
    const cors = await request(corsAsset, { origin: publicOrigin, 'accept-encoding': 'gzip' });
    assert.deepEqual(gunzipSync(cors.body), bytes);
    assert.equal(cors.headers['access-control-allow-origin'], publicOrigin);
    assert.equal(cors.headers['access-control-allow-credentials'], 'true');
    assert.equal(cors.headers.vary, 'Origin, Accept-Encoding');
    await request(corsAsset, { origin: publicOrigin, 'accept-encoding': 'gzip' });
    assert.equal(counts.get(corsAsset), 1);
    const noOrigin = await request(corsAsset, { 'accept-encoding': 'gzip' });
    assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);
    assert.equal(counts.get(corsAsset), 2);
    await request(corsAsset, { 'accept-encoding': 'gzip' });
    assert.equal(counts.get(corsAsset), 2);
    const revalidatedCors = await request(corsAsset, { origin: publicOrigin, 'accept-encoding': 'gzip, deflate, br, zstd', 'cache-control': 'no-cache' });
    assert.equal(revalidatedCors.headers['content-encoding'], 'gzip');
    assert.equal(counts.get(corsAsset), 3);
    assert.equal((await request(corsAsset, { origin: publicOrigin, 'accept-encoding': 'gzip', 'if-none-match': cors.headers.etag })).status, 304);
    const otherOrigin = { origin: 'https://other.invalid', 'accept-encoding': 'gzip' };
    const bypass = await request(corsAsset, otherOrigin);
    assert.equal(bypass.headers['content-encoding'], undefined);
    assert.equal(bypass.headers['access-control-allow-origin'], otherOrigin.origin);
    await request(corsAsset, otherOrigin);
    assert.equal(counts.get(corsAsset), 5);
    for (const url of ['/assets/private-ABCdef12.js', '/assets/cookie-ABCdef12.js', '/assets/vary-ABCdef12.js', asset + '?v=1']) {
      await request(url, { 'accept-encoding': 'gzip' });
      await request(url, { 'accept-encoding': 'gzip' });
      assert.equal(counts.get(url), 2);
    }
    for (const headers of [{ authorization: 'test-only' }, { cookie: 'test-only=true' }, { origin: publicOrigin, cookie: 'test-only=true' }]) {
      const before = counts.get(asset);
      const response = await request(asset, headers);
      assert.equal(counts.get(asset), before + 1);
      assert.equal(response.headers['cache-control'], undefined);
    }
    const ranged = await request(asset, { range: 'bytes=0-3', 'accept-encoding': 'gzip' });
    assert.equal(ranged.status, 206);
    assert.deepEqual(ranged.body, bytes.subarray(0, 4));
    for (let i = 0; i < 2; i++) {
      const oversized = await request('/assets/big-ABCdef12.js', { 'accept-encoding': 'gzip' });
      assert.deepEqual(oversized.body, big);
      assert.equal(oversized.headers['content-encoding'], undefined);
    }
    assert.equal(counts.get('/assets/big-ABCdef12.js'), 2);
    const concurrent = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      request('/assets/slow-' + i + 'ABCdef12.js', { 'accept-encoding': 'gzip' })));
    assert.equal(concurrent.filter(r => r.headers['content-encoding'] === 'gzip').length, 4);
    const echo = await request('/api/echo', { authorization: 'test-only', origin: 'https://example.invalid', 'content-type': 'application/json' }, 'POST', '{"check":true}');
    assert.deepEqual(JSON.parse(echo.body), { method: 'POST', authorization: 'test-only', origin: 'https://example.invalid', body: '{"check":true}' });
    const bridged = await request('/desktop/api/threads/test/messages', { authorization: 'test-only', origin: publicOrigin,
      'content-type': 'application/json' }, 'POST', '{"text":"test-only"}');
    assert.deepEqual(JSON.parse(bridged.body), { path: '/desktop/api/threads/test/messages', authorization: 'test-only',
      origin: publicOrigin, body: '{"text":"test-only"}' });
    await new Promise((resolve, reject) => {
      const start = Date.now();
      http.get({ hostname: '127.0.0.1', port: frontPort, path: '/api/events', headers: { 'accept-encoding': 'gzip' } }, res => {
        assert.equal(res.headers['content-encoding'], undefined);
        let events = '';
        let first = true;
        res.on('data', chunk => {
          if (first) { assert.ok(Date.now() - start < 150, 'SSE first event must arrive before the delayed heartbeat'); first = false; }
          events += chunk;
        });
        res.on('end', () => { assert.match(events, /event: ready/); assert.match(events, /event: heartbeat/); resolve(); });
        res.on('error', reject);
      }).on('error', reject);
    });
    await new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:' + frontPort + '/socket.io/?EIO=4&transport=websocket');
      const timeout = setTimeout(() => { ws.close(); reject(new Error('WebSocket timed out')); }, 2000);
      const received = [];
      ws.onmessage = event => {
        received.push(event.data);
        if (event.data === 'ready') ws.send('echo-check');
        if (event.data === 'echo-check') ws.close();
      };
      ws.onerror = reject;
      ws.onclose = () => { clearTimeout(timeout); assert.deepEqual(received, ['ready', 'echo-check']); resolve(); };
    });
    await new Promise(resolve => backend.close(resolve));
    assert.equal((await request('/health')).status, 502);
    console.log(JSON.stringify({ passed: true, checks: [
      'gzip complete-body integrity', 'identity and encoding negotiation', 'variant ETags and conditional requests',
      'HEAD miss lengths', 'cache privacy and Vary bypass', 'range transparency', 'oversize fallback',
      'exact Origin cache partition and gzip', 'CORS header preservation and Vary merge', 'cross-Origin bypass',
      'bounded concurrent compression', 'API auth/body/header forwarding', 'SSE immediate delivery',
      'desktop bridge exact path auth Origin and body forwarding',
      'WebSocket upgrade and bidirectional frames', 'upstream failure 502',
    ] }, null, 2));
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
    desktop.closeAllConnections();
    await new Promise(resolve => desktop.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
