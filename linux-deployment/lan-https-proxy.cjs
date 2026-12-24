#!/usr/bin/env node
'use strict';

// Explicit LAN-only TLS entry point. The destination is always the existing
// loopback proxy; neither the HTTP target nor client headers choose a server.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const os = require('node:os');
const { isIPv4 } = require('node:net');
const { X509Certificate } = require('node:crypto');
const { pipeline } = require('node:stream');

function privateIPv4(address) {
  const parts = String(address).split('.').map(Number);
  return isIPv4(address) && (parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168));
}

function addressOnInterface(name, interfaces = os.networkInterfaces()) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_.:-]{1,15}$/.test(name) || !Object.hasOwn(interfaces, name))
    throw new Error('Configured LAN interface is unavailable');
  const addresses = new Set(interfaces[name].filter(item => item && !item.internal && item.family === 'IPv4' && privateIPv4(item.address)).map(item => item.address));
  if (addresses.size !== 1) throw new Error('Configured LAN interface requires one unambiguous private IPv4 address');
  return addresses.values().next().value;
}

function readConfiguration(env = process.env, interfaces) {
  const bindInterface = env.HAPI_LAN_BIND_INTERFACE || '';
  const config = {
    bindAddress: bindInterface ? addressOnInterface(bindInterface, interfaces) : env.HAPI_LAN_BIND_ADDRESS || '',
    ...(bindInterface ? { bindInterface } : {}),
    port: Number(env.HAPI_LAN_HTTPS_PORT || 8443),
    publicHostname: env.HAPI_LAN_PUBLIC_HOST || '',
    upstreamPort: Number(env.HAPI_LAN_UPSTREAM_PORT || 3016),
    certificatePath: env.HAPI_LAN_CERTIFICATE || '',
    keyPath: env.HAPI_LAN_PRIVATE_KEY || '',
  };
  validateConfiguration(config);
  return config;
}

function validateConfiguration(config) {
  if (!privateIPv4(config.bindAddress)) throw new Error('LAN binding requires an explicit private IPv4 address');
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      !Number.isInteger(config.upstreamPort) || config.upstreamPort < 1 || config.upstreamPort > 65535) {
    throw new Error('Invalid LAN or loopback port');
  }
  if (typeof config.publicHostname !== 'string' || config.publicHostname.length > 253 ||
      !config.publicHostname.includes('.') || isIPv4(config.publicHostname) ||
      config.publicHostname !== config.publicHostname.toLowerCase() ||
      config.publicHostname.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new Error('An exact DNS hostname is required');
  }
  if (![config.certificatePath, config.keyPath].every(p => typeof p === 'string' && p.startsWith('/'))) {
    throw new Error('Certificate and private key require absolute file paths');
  }
}

function readTlsMaterial(config) {
  const certStat = fs.statSync(config.certificatePath);
  const keyStat = fs.statSync(config.keyPath);
  if (!certStat.isFile() || !keyStat.isFile() || certStat.size > 128 * 1024 || keyStat.size > 64 * 1024 ||
      (keyStat.mode & 0o077) !== 0 || (process.getuid && keyStat.uid !== process.getuid())) {
    throw new Error('Certificate or private key permissions are invalid');
  }
  const cert = fs.readFileSync(config.certificatePath);
  const key = fs.readFileSync(config.keyPath);
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  if (!leaf.checkHost(config.publicHostname) || now < Date.parse(leaf.validFrom) || now >= Date.parse(leaf.validTo)) {
    throw new Error('Certificate hostname or validity does not match');
  }
  const options = { cert, key, minVersion: 'TLSv1.2' };
  return { options, context: tls.createSecureContext(options), expiresAt: Date.parse(leaf.validTo),
    signature: [certStat.mtimeMs, certStat.size, keyStat.mtimeMs, keyStat.size].join(':') };
}

function cleanHeaders(headers) {
  const excluded = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  for (const token of String(headers.connection || '').split(',')) excluded.add(token.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined &&
    !excluded.has(name.toLowerCase())));
}

function reject(res, status) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
    connection: 'close' });
  res.end(status === 502 ? 'Local service unavailable\n' : 'Request rejected\n');
}

function createLanProxy(config) {
  validateConfiguration(config);
  let material = readTlsMaterial(config);
  const authority = config.publicHostname + ':' + config.port;
  const counters = { requests: 0, get: 0, post: 0, responses2xx: 0, responses4xx: 0,
    responses5xx: 0, requestRejected: 0, tlsFailures: 0, upstreamErrors: 0 };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 8 });
  const server = https.createServer({ ...material.options, handshakeTimeout: 10000,
    SNICallback(servername, callback) {
      if (servername !== config.publicHostname) return callback(new Error('Unrecognized TLS server name'));
      callback(null, material.context);
    },
  }, (req, res) => {
    const hostCount = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length;
    if (req.socket.servername !== config.publicHostname || hostCount !== 1 || req.headers.host !== authority ||
        typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//') ||
        /[\u0000-\u0020\u007f\\]/.test(req.url) || req.method === 'CONNECT') {
      counters.requestRejected++;
      return reject(res, 400);
    }
    counters.requests++;
    if (req.method === 'GET') counters.get++;
    if (req.method === 'POST') counters.post++;
    res.once('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) counters.responses2xx++;
      if (res.statusCode >= 400 && res.statusCode < 500) counters.responses4xx++;
      if (res.statusCode >= 500) counters.responses5xx++;
    });
    const headers = cleanHeaders(req.headers);
    for (const key of Object.keys(headers)) {
      if (key === 'forwarded' || key.startsWith('x-forwarded-')) delete headers[key];
    }
    headers.host = authority;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = authority;
    const upstream = http.request({ host: '127.0.0.1', port: config.upstreamPort,
      path: req.url, method: req.method, headers, agent });
    const deadline = setTimeout(() => upstream.destroy(new Error('Loopback headers timeout')), 45000);
    deadline.unref();
    upstream.once('error', () => { counters.upstreamErrors++; clearTimeout(deadline); reject(res, 502); });
    req.once('aborted', () => upstream.destroy());
    req.once('error', () => upstream.destroy());
    res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.once('response', response => {
      clearTimeout(deadline);
      res.writeHead(response.statusCode, cleanHeaders(response.headers));
      pipeline(response, res, () => {});
    });
    req.pipe(upstream);
  });
  // A client without SNI never invokes SNICallback. Reject it explicitly.
  server.on('secureConnection', socket => {
    if (socket.servername !== config.publicHostname) socket.destroy();
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('tlsClientError', () => { counters.tlsFailures++; });
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.headersTimeout = 15000;
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 5000;
  server.on('close', () => agent.destroy());
  server.reloadCertificate = () => {
    const next = readTlsMaterial(config);
    if (next.signature === material.signature) return false;
    server.setSecureContext(next.options);
    material = next;
    return true;
  };
  server.certificateExpiresAt = () => material.expiresAt;
  server.snapshotCounters = () => ({ ...counters });
  return server;
}

function assignedToHost(address) {
  return Object.values(os.networkInterfaces()).flat().some(info => info && !info.internal && info.address === address);
}

function startGateway(config) {
  if (!assignedToHost(config.bindAddress)) throw new Error('Configured LAN address is not assigned to this computer');
  const server = createLanProxy(config);
  let stopping = false;
  let renewalFailed = false;
  const stop = (code, event) => {
    if (stopping) return;
    stopping = true;
    clearInterval(poll);
    // Fixed event labels only: never log request URLs, headers, bodies, or native errors.
    console.log('lan_https event=' + event);
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 35000).unref();
  };
  const reload = () => {
    try {
      if (server.reloadCertificate()) console.log('lan_https event=certificate_reloaded');
      if (renewalFailed) console.log('lan_https event=certificate_reload_recovered');
      renewalFailed = false;
    } catch {
      if (!renewalFailed) console.error('lan_https event=certificate_reload_failed');
      renewalFailed = true;
      if (Date.now() >= server.certificateExpiresAt()) stop(1, 'certificate_expired');
    }
  };
  const poll = setInterval(() => {
    if (config.bindInterface) {
      try { if (addressOnInterface(config.bindInterface) !== config.bindAddress) return stop(1, 'configured_lan_address_changed'); }
      catch { return stop(1, 'configured_lan_interface_unavailable'); }
    }
    if (!assignedToHost(config.bindAddress)) return stop(1, 'configured_lan_address_missing');
    reload();
  }, 15000);
  poll.unref();
  process.on('SIGHUP', reload);
  process.on('SIGUSR1', () => console.log('lan_https event=counters ' + JSON.stringify(server.snapshotCounters())));
  process.on('SIGTERM', () => stop(0, 'shutdown'));
  process.on('SIGINT', () => stop(0, 'shutdown'));
  server.on('error', error => {
    const code = ['EADDRNOTAVAIL', 'EADDRINUSE', 'EACCES'].includes(error.code) ? error.code : 'LISTEN_FAILED';
    console.error('lan_https event=listen_failed code=' + code);
    stop(1, 'listen_failed');
  });
  server.listen(config.port, config.bindAddress, () => {
    console.log('lan_https event=listening address=' + config.bindAddress + ' port=' + config.port);
  });
  return server;
}

if (require.main === module) {
  try { startGateway(readConfiguration()); }
  catch (error) {
    const code = /^[A-Z0-9_]{1,64}$/.test(error.code || '') ? error.code : 'CONFIGURATION_OR_TLS';
    console.error('lan_https event=startup_failed code=' + code + ' check=explicit_lan_address_certificate_configuration');
    process.exitCode = 1;
  }
}

module.exports = { readConfiguration, createLanProxy, startGateway };
