#!/usr/bin/env node
'use strict';

// Isolated TLS/HTTP integration checks. Uses temporary certificates, a fake
// loopback backend, and synthetic credentials; never reads deployment secrets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');

const hostname = 'lan-proxy-test.example';
const authority = hostname + ':8443';
const origin = 'https://' + authority;
let checks = 0;

function openssl(directory, args) {
  execFileSync('openssl', args, { cwd: directory, stdio: 'ignore' });
}

async function closeServer(server) {
  if (!server) return;
  const done = new Promise(resolve => server.close(resolve));
  server.closeAllConnections?.();
  await done;
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-proxy-isolated-'));
  let backend;
  let gateway;
  try {
    openssl(directory, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=Isolated LAN Proxy Test CA', '-keyout', 'ca.key', '-out', 'ca.crt']);
    openssl(directory, ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + hostname,
      '-keyout', 'server.key', '-out', 'server.csr']);
    fs.writeFileSync(path.join(directory, 'extensions.cnf'),
      'subjectAltName=DNS:' + hostname + '\n' +
      'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    openssl(directory, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-CAcreateserial', '-days', '2', '-extfile', 'extensions.cnf', '-out', 'server.crt']);
    fs.chmodSync(path.join(directory, 'server.key'), 0o600);
    const ca = fs.readFileSync(path.join(directory, 'ca.crt'));
    const seen = [];
    backend = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const record = { method: req.method, path: req.url, headers: req.headers,
          body: Buffer.concat(chunks) };
        seen.push(record);
        if (req.url === '/isolated-events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write('event: ready\ndata: isolated\n\n');
          const timer = setTimeout(() => res.end('event: done\ndata: isolated\n\n'), 150);
          res.once('close', () => clearTimeout(timer));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream',
          connection: 'keep-alive, x-response-hop', 'x-response-hop': 'remove-me',
          'x-upstream-marker': 'isolated', 'content-length': record.body.length || 2 });
        res.end(record.body.length ? record.body : 'ok');
      });
    });
    backend.listen(0, '127.0.0.1');
    await once(backend, 'listening');
    const { createLanProxy, readConfiguration } = require('./lan-https-proxy.cjs');
    const configuration = { bindAddress: '10.0.0.1', port: 8443,
      publicHostname: hostname, upstreamPort: backend.address().port,
      certificatePath: path.join(directory, 'server.crt'), keyPath: path.join(directory, 'server.key') };
    const environment = { HAPI_LAN_BIND_ADDRESS: configuration.bindAddress,
      HAPI_LAN_PUBLIC_HOST: hostname, HAPI_LAN_CERTIFICATE: configuration.certificatePath,
      HAPI_LAN_PRIVATE_KEY: configuration.keyPath, HAPI_LAN_UPSTREAM_PORT: String(configuration.upstreamPort) };
    assert.deepEqual(readConfiguration(environment), configuration);
    for (const address of ['0.0.0.0', '127.0.0.1', '203.0.113.4', '10.1.2.999']) {
      assert.throws(() => readConfiguration({ ...environment, HAPI_LAN_BIND_ADDRESS: address }));
    }
    checks++;
    gateway = createLanProxy(configuration);
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const port = gateway.address().port;

    function request(target = '/', options = {}) {
      return new Promise((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port, servername: hostname, ca,
          agent: false, method: options.method || 'GET', path: target,
          headers: { host: authority, ...(options.headers || {}) } }, res => {
          const chunks = [];
          const authorized = res.socket.authorized;
          const fingerprint256 = res.socket.getPeerCertificate().fingerprint256;
          res.on('data', chunk => { chunks.push(chunk); options.onData?.(chunk); });
          res.on('error', reject);
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
            body: Buffer.concat(chunks), authorized, fingerprint256 }));
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
        });
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
        });
        req.setTimeout(5000, () => req.destroy(new Error('Isolated request timed out')));
        req.on('error', reject);
        if (Array.isArray(options.body)) {
          for (const chunk of options.body) req.write(chunk);
          req.end();
        } else req.end(options.body);
      });
    }

    // Successful certificate validation is mandatory; no rejectUnauthorized=false.
    const good = await request('/health');
    assert.equal(good.status, 200);
    assert.equal(good.authorized, true);
    checks++;

    // An untrusted client must not silently accept the server certificate.
    await assert.rejects(new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', port, servername: hostname,
        agent: false, headers: { host: authority } }, res => { res.resume(); resolve(); });
      req.on('error', reject); req.end();
    }));
    checks++;

    const body = [Buffer.alloc(128 * 1024, 1), Buffer.from('isolated-body'), Buffer.alloc(96 * 1024, 255)];
    const expectedBody = Buffer.concat(body);
    const echoed = await request('/isolated-echo?value=%2F%2B&second=1', { method: 'POST', body,
      headers: { authorization: 'Bearer isolated-test-token', origin,
        connection: 'keep-alive, x-request-hop', 'x-request-hop': 'remove-me',
        forwarded: 'for=198.51.100.8;host=untrusted.example;proto=http',
        'x-forwarded-for': '198.51.100.8', 'x-forwarded-host': 'untrusted.example',
        'x-forwarded-proto': 'http', 'proxy-authorization': 'isolated-proxy-secret' } });
    assert.equal(echoed.status, 200);
    assert.deepEqual(echoed.body, expectedBody);
    const record = seen.at(-1);
    assert.equal(record.method, 'POST');
    assert.equal(record.path, '/isolated-echo?value=%2F%2B&second=1');
    assert.equal(record.headers.authorization, 'Bearer isolated-test-token');
    assert.equal(record.headers.origin, origin);
    assert.equal(record.headers.host, authority);
    assert.deepEqual(record.body, expectedBody);
    assert.equal(record.headers['x-request-hop'], undefined);
    assert.equal(record.headers['proxy-authorization'], undefined);
    assert.equal(record.headers.forwarded, undefined);
    assert.equal(record.headers['x-forwarded-host'], authority);
    assert.equal(record.headers['x-forwarded-proto'], 'https');
    assert.notEqual(record.headers['x-forwarded-for'], '198.51.100.8');
    assert.equal(echoed.headers['x-response-hop'], undefined);
    assert.equal(echoed.headers['x-upstream-marker'], 'isolated');
    checks++;

    // Host and target failures must never reach the only permitted upstream.
    for (const [target, options] of [
      ['/', { headers: { host: 'untrusted.example:8443' } }],
      ['/', { headers: { host: hostname } }],
      ['https://untrusted.example/absolute?isolated=secret', {}],
      ['//untrusted.example/path', {}],
      ['untrusted.example:443', { method: 'CONNECT' }],
      ['/', { headers: { connection: 'Upgrade', upgrade: 'websocket' } }],
    ]) {
      const before = seen.length;
      try {
        const rejected = await request(target, options);
        assert.ok(rejected.status >= 400 && rejected.status < 500);
        const message = rejected.body.toString();
        assert.ok(!message.includes('isolated=secret'));
        assert.ok(!message.includes('untrusted.example'));
      } catch (error) {
        // CONNECT/Upgrade rejection may close the socket rather than reply.
        if (error instanceof assert.AssertionError) throw error;
        assert.ok(options.method === 'CONNECT' || options.headers?.upgrade);
      }
      assert.equal(seen.length, before);
      checks++;
    }

    async function rejectedSni(servername) {
      const before = seen.length;
      const result = await new Promise((resolve, reject) => {
        let received = '';
        const socket = tls.connect({ host: '127.0.0.1', port, servername, ca,
          // Keep CA and hostname verification even when testing wrong/missing SNI.
          checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(hostname, certificate) }, () => {
          socket.write('GET / HTTP/1.1\r\nHost: ' + authority + '\r\nConnection: close\r\n\r\n');
        });
        socket.setTimeout(5000, () => socket.destroy(new Error('Isolated SNI probe timed out')));
        socket.on('data', chunk => { received += chunk.toString(); });
        socket.on('error', () => resolve({ failedTls: true }));
        socket.on('close', () => resolve({ response: received }));
      });
      assert.equal(seen.length, before);
      assert.ok(result.failedTls || result.response === '' || /^HTTP\/1\.[01] 4\d\d/.test(result.response));
    }
    await rejectedSni('untrusted.example'); checks++;
    await rejectedSni(''); checks++;

    let finished = false;
    let firstChunk;
    const first = new Promise(resolve => { firstChunk = resolve; });
    const streamed = request('/isolated-events', { onData: firstChunk }).then(value => { finished = true; return value; });
    await first;
    assert.equal(finished, false);
    const events = await streamed;
    assert.equal(events.status, 200);
    assert.equal(events.headers['content-type'], 'text/event-stream');
    assert.match(events.body.toString(), /event: ready[\s\S]*event: done/);
    checks++;

    // Rotate only temporary certificate files. New connections must see the
    // replacement certificate, while a malformed renewal keeps the last good one.
    assert.equal(gateway.reloadCertificate(), false);
    openssl(directory, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-set_serial', '1002', '-days', '2', '-extfile', 'extensions.cnf', '-out', 'rotated.crt']);
    fs.copyFileSync(path.join(directory, 'rotated.crt'), configuration.certificatePath);
    const changedAt = new Date(Date.now() + 2000);
    fs.utimesSync(configuration.certificatePath, changedAt, changedAt);
    assert.equal(gateway.reloadCertificate(), true);
    const rotated = await request('/rotated-certificate');
    assert.equal(rotated.status, 200);
    assert.equal(rotated.authorized, true);
    assert.notEqual(rotated.fingerprint256, good.fingerprint256);
    assert.equal(gateway.reloadCertificate(), false);
    checks++;

    fs.writeFileSync(configuration.certificatePath, 'isolated malformed certificate');
    assert.throws(() => gateway.reloadCertificate());
    const retained = await request('/retained-certificate');
    assert.equal(retained.status, 200);
    assert.equal(retained.authorized, true);
    assert.equal(retained.fingerprint256, rotated.fingerprint256);
    checks++;

    // A failed loopback service returns a fixed error without upstream details.
    await closeServer(backend); backend = undefined;
    const unavailable = await request('/private?isolated=secret', { headers: { authorization: 'Bearer isolated-test-token' } });
    assert.equal(unavailable.status, 502);
    assert.ok(!unavailable.body.toString().includes('isolated'));
    assert.ok(!unavailable.body.toString().includes('127.0.0.1'));
    checks++;

    // Exercise the real main-entrypoint lifecycle in a child with synthetic
    // interfaces. Only this preload redirects its fake LAN bind to loopback;
    // the production script and the computer's network are unchanged.
    fs.copyFileSync(path.join(directory, 'rotated.crt'), configuration.certificatePath);
    const fixturePath = path.join(directory, 'isolated-network-preload.cjs');
    fs.writeFileSync(fixturePath, `
'use strict';
const os = require('node:os');
const net = require('node:net');
const fs = require('node:fs');
const https = require('node:https');
let inspections = 0;
os.networkInterfaces = () => {
  inspections++;
  if (process.env.ISOLATED_NETWORK_MODE === 'missing' || inspections > 1) return {};
  return { isolated: [{ address: process.env.HAPI_LAN_BIND_ADDRESS, family: 'IPv4', internal: false }] };
};
const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (args[1] === process.env.HAPI_LAN_BIND_ADDRESS) {
    args[1] = '127.0.0.1';
    console.log('fixture_bind=127.0.0.1');
    this.once('listening', () => {
      const req = https.request({ hostname: '127.0.0.1', port: Number(process.env.HAPI_LAN_HTTPS_PORT),
        servername: process.env.HAPI_LAN_PUBLIC_HOST, ca: fs.readFileSync(process.env.ISOLATED_CA_FILE),
        agent: false, path: '/isolated?private=isolated-query-must-not-appear',
        headers: { host: process.env.HAPI_LAN_PUBLIC_HOST + ':' + process.env.HAPI_LAN_HTTPS_PORT,
          authorization: 'Bearer isolated-credential-must-not-appear' } }, res => {
        console.log('fixture_response_status=' + res.statusCode);
        res.resume();
      });
      req.on('error', () => {});
      req.end();
    });
  }
  return originalListen.apply(this, args);
};
const originalInterval = global.setInterval;
global.setInterval = (callback, delay, ...args) => originalInterval(callback, delay === 15000 ? 50 : delay, ...args);
`);
    async function exerciseMain(mode) {
      const temporary = http.createServer();
      temporary.listen(0, '127.0.0.1');
      await once(temporary, 'listening');
      const childPort = temporary.address().port;
      await closeServer(temporary);
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--require', fixturePath,
          path.join(__dirname, 'lan-https-proxy.cjs')], {
          env: { ...process.env, ...environment, HAPI_LAN_HTTPS_PORT: String(childPort),
            ISOLATED_NETWORK_MODE: mode, ISOLATED_CA_FILE: path.join(directory, 'ca.crt') },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let logs = '';
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Isolated main-entrypoint lifecycle timed out'));
        }, 5000);
        child.stdout.on('data', chunk => { logs += chunk.toString(); });
        child.stderr.on('data', chunk => { logs += chunk.toString(); });
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('close', (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal, logs });
        });
      });
    }
    const disappeared = await exerciseMain('disappear');
    assert.equal(disappeared.code, 1);
    assert.equal(disappeared.signal, null);
    assert.match(disappeared.logs, /fixture_bind=127\.0\.0\.1/);
    assert.match(disappeared.logs, /event=listening/);
    assert.match(disappeared.logs, /fixture_response_status=502/);
    assert.match(disappeared.logs, /event=configured_lan_address_missing/);
    assert.ok(!disappeared.logs.includes('isolated-credential-must-not-appear'));
    assert.ok(!disappeared.logs.includes('isolated-query-must-not-appear'));
    checks++;

    const initiallyMissing = await exerciseMain('missing');
    assert.equal(initiallyMissing.code, 1);
    assert.equal(initiallyMissing.signal, null);
    assert.match(initiallyMissing.logs, /event=startup_failed/);
    assert.ok(!initiallyMissing.logs.includes('event=listening'));
    assert.ok(!initiallyMissing.logs.includes('fixture_bind='));
    assert.ok(!initiallyMissing.logs.includes('isolated-credential-must-not-appear'));
    assert.ok(!initiallyMissing.logs.includes('isolated-query-must-not-appear'));
    checks++;

    console.log(JSON.stringify({ checks, passed: checks, failed: 0, isolated: true,
      actualDeploymentSecretsRead: false, certificateVerificationRequired: true }));
  } finally {
    await closeServer(gateway);
    await closeServer(backend);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
