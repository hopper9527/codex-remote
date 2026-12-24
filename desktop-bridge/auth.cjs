'use strict';

const http = require('node:http');
const { createHash } = require('node:crypto');

class AuthError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function deny(status, code, message) { throw new AuthError(status, code, message); }

function singleHeader(req, name) {
  const value = req.headers?.[name];
  if (Array.isArray(value)) deny(400, 'invalid_headers', 'Invalid request headers');
  if (Array.isArray(req.rawHeaders)) {
    let count = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === name) count++;
    }
    if (count > 1) deny(400, 'invalid_headers', 'Invalid request headers');
  }
  return value;
}

function jwtClaims(token) {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) {
    deny(401, 'invalid_token', 'Invalid authorization token');
  }
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); }
  catch { deny(401, 'invalid_token', 'Invalid authorization token'); }
  if (!claims || !Number.isSafeInteger(claims.uid) || typeof claims.ns !== 'string' ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= 0) {
    deny(401, 'invalid_token', 'Invalid authorization token');
  }
  return claims;
}

// Verification always goes to the private Hub, never through the public proxy
// or a browser cache. This module never reads the Hub's signing secret.
function verifyWithHub(token, hubPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer;
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const unavailable = () => new AuthError(503, 'auth_unavailable', 'Login verification is unavailable');
    const request = http.request({
      host: '127.0.0.1', port: hubPort, method: 'GET', path: '/api/machines',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'accept-encoding': 'identity' },
      agent: false
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return finish(response.statusCode === 401 || response.statusCode === 403
          ? new AuthError(401, 'invalid_token', 'Invalid authorization token') : unavailable());
      }
      if (!/^application\/json(?:\s*;|\s*$)/i.test(String(response.headers['content-type'] || '')) ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
        response.resume();
        return finish(unavailable());
      }
      let bytes = 0;
      const chunks = [];
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 256 * 1024) { finish(unavailable()); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.once('end', () => {
        if (finished) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!response.complete || !body || !Array.isArray(body.machines)) return finish(unavailable());
          finish();
        } catch { finish(unavailable()); }
      });
      response.once('aborted', () => finish(unavailable()));
      response.once('error', () => finish(unavailable()));
    });
    request.once('error', () => finish(unavailable()));
    timer = setTimeout(() => { finish(unavailable()); request.destroy(); }, timeoutMs);
    timer.unref();
    request.end();
  });
}

function validateRequest(req, publicOrigin) {
  const method = String(req.method || 'GET').toUpperCase();
  const write = method !== 'GET' && method !== 'HEAD';
  const requestOrigin = singleHeader(req, 'origin');
  if (requestOrigin !== undefined && requestOrigin !== publicOrigin) deny(403, 'origin_rejected', 'Use the same secure origin');
  if (write && requestOrigin !== publicOrigin) deny(403, 'origin_required', 'A same-origin request is required');
  const fetchSite = singleHeader(req, 'sec-fetch-site');
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && !(fetchSite === 'none' && !write)) {
    deny(403, 'origin_rejected', 'Use the same secure origin');
  }
  if (write && !/^application\/json(?:\s*;|\s*$)/i.test(String(singleHeader(req, 'content-type') || ''))) {
    deny(415, 'json_required', 'Send an application/json request');
  }
  let url;
  try {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error();
    url = new URL(req.url, publicOrigin);
  } catch { deny(400, 'invalid_url', 'Invalid request URL'); }
  for (const key of url.searchParams.keys()) {
    if (/^(?:token|access_token|accesstoken|authorization|jwt)$/i.test(key)) {
      deny(400, 'url_credentials_rejected', 'Do not send credentials in URLs');
    }
  }
}

function createAuthenticator(options = {}) {
  const publicOrigin = options.publicOrigin || process.env.HAPI_DESKTOP_PUBLIC_ORIGIN || process.env.HAPI_PROXY_PUBLIC_ORIGIN;
  let origin;
  try { origin = new URL(publicOrigin); } catch { throw new Error('An exact HTTPS publicOrigin is required'); }
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin) throw new Error('An exact HTTPS publicOrigin is required');
  const hubPort = Number(options.hubPort ?? process.env.HAPI_DESKTOP_HUB_PORT ?? 3017);
  if (!Number.isInteger(hubPort) || hubPort < 1 || hubPort > 65535) throw new Error('Invalid Hub loopback port');
  const namespace = options.namespace ?? process.env.HAPI_DESKTOP_NAMESPACE ?? 'default';
  if (typeof namespace !== 'string' || !namespace || namespace.trim() !== namespace) throw new Error('Invalid allowed namespace');
  const timeoutMs = Math.min(10000, Math.max(1, Number(options.timeoutMs ?? 3000)));
  const cacheTtlMs = Math.min(15000, Math.max(0, Number(options.cacheTtlMs ?? 15000)));
  if (!Number.isFinite(timeoutMs) || !Number.isFinite(cacheTtlMs)) throw new Error('Invalid authentication timing');
  const now = options.now ?? Date.now;
  const cache = new Map();
  const inFlight = new Map();
  let generation = 0;

  async function authenticate(req) {
    validateRequest(req, publicOrigin);
    // Cookies are never read as credentials. The HAPI PWA supplies a JWT in
    // this header after exchanging its existing access token at /api/auth.
    const authorization = singleHeader(req, 'authorization');
    if (typeof authorization !== 'string' || authorization.length > 8300 || !/^Bearer [A-Za-z0-9_.-]+$/.test(authorization)) {
      deny(401, 'bearer_required', 'Login to HAPI first');
    }
    const token = authorization.slice(7);
    const claims = jwtClaims(token);
    if (claims.exp * 1000 <= now()) deny(401, 'expired_token', 'Login has expired');
    if (claims.ns !== namespace) deny(403, 'namespace_rejected', 'This login cannot access the desktop');
    const key = createHash('sha256').update(token).digest('hex');
    const cached = cache.get(key);
    if (cached && cached.until > now()) return cached.identity;
    cache.delete(key);
    let verification = inFlight.get(key);
    if (!verification) {
      const startedGeneration = generation;
      verification = verifyWithHub(token, hubPort, timeoutMs).then(() => {
        // Claims are trusted only after Hub verification of this exact JWT.
        if (claims.exp * 1000 <= now()) deny(401, 'expired_token', 'Login has expired');
        const identity = Object.freeze({ userId: claims.uid, namespace: claims.ns, expiresAt: claims.exp * 1000 });
        if (cacheTtlMs && startedGeneration === generation) {
          for (const [oldKey, entry] of cache) if (entry.until <= now()) cache.delete(oldKey);
          if (cache.size >= 256) cache.delete(cache.keys().next().value);
          cache.set(key, { identity, until: Math.min(now() + cacheTtlMs, identity.expiresAt) });
        }
        return identity;
      }).finally(() => { if (inFlight.get(key) === verification) inFlight.delete(key); });
      inFlight.set(key, verification);
    }
    return verification;
  }

  return { authenticate, clearCache() { generation++; cache.clear(); inFlight.clear(); } };
}

module.exports = { AuthError, createAuthenticator, validateRequest };
