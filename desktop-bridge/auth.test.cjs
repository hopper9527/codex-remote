'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createAuthenticator, AuthError } = require('./auth.cjs');

const origin = 'https://phone.example.test';
function jwt(claims = {}) {
  return [Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
    Buffer.from(JSON.stringify({ uid: 42, ns: 'default', exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url'),
    'fakeHubChecksThisSignature'].join('.');
}
function request(token, { method = 'GET', url = '/desktop/api/threads', headers = {}, ...rest } = {}) {
  return { method, url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...rest };
}
async function fakeHub(t, handler) {
  let count = 0;
  const server = http.createServer((req, res) => {
    count++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/machines');
    assert.equal(req.headers['accept-encoding'], 'identity');
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { port: server.address().port, get count() { return count; } };
}
function json(res, status, data) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
function rejects(promise, status, code) {
  return assert.rejects(promise, error => error instanceof AuthError && error.statusCode === status && (!code || error.code === code));
}

test('only the exact JWT accepted by Hub gains desktop access; concurrent verification is shared', async t => {
  const token = jwt();
  const hub = await fakeHub(t, (req, res) => setTimeout(() => json(res, req.headers.authorization === `Bearer ${token}` ? 200 : 401,
    req.headers.authorization === `Bearer ${token}` ? { machines: [] } : { error: 'Invalid token' }), 15));
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port });
  const identities = await Promise.all([auth.authenticate(request(token)), auth.authenticate(request(token))]);
  assert.deepEqual(identities[0], { userId: 42, namespace: 'default', expiresAt: JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp * 1000 });
  assert.equal(hub.count, 1);
  await auth.authenticate(request(token));
  assert.equal(hub.count, 1);
  const forged = token.replace('fakeHubChecksThisSignature', 'forgedSignature');
  await rejects(auth.authenticate(request(forged)), 401, 'invalid_token');
  await rejects(auth.authenticate(request(forged)), 401, 'invalid_token');
  assert.equal(hub.count, 3, 'failed validation is never cached');
});

test('cookies and URL tokens do not authenticate, malformed and wrong namespace tokens are denied', async t => {
  const hub = await fakeHub(t, (_req, res) => json(res, 200, { machines: [] }));
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port });
  await rejects(auth.authenticate(request(null, { headers: { cookie: 'token=secret' } })), 401);
  await rejects(auth.authenticate(request(jwt(), { url: '/desktop/api/threads?%74oken=secret' })), 400, 'url_credentials_rejected');
  await rejects(auth.authenticate(request('long-lived-cli-token')), 401);
  await rejects(auth.authenticate(request(jwt({ ns: 'other-user' }))), 403, 'namespace_rejected');
  await rejects(auth.authenticate(request(jwt({ exp: 1 }))), 401, 'expired_token');
  await rejects(auth.authenticate(request(jwt(), { rawHeaders: ['Authorization', 'Bearer a', 'authorization', 'Bearer b'] })), 400);
  assert.equal(hub.count, 0);
});

test('write authentication requires exact Origin, same-origin Fetch Metadata and JSON even after a cache hit', async t => {
  const hub = await fakeHub(t, (_req, res) => json(res, 200, { machines: [] }));
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port });
  const token = jwt();
  await auth.authenticate(request(token));
  await rejects(auth.authenticate(request(token, { method: 'POST', headers: { 'content-type': 'application/json' } })), 403, 'origin_required');
  await rejects(auth.authenticate(request(token, { headers: { origin: 'https://evil.example' } })), 403);
  await rejects(auth.authenticate(request(token, { headers: { 'sec-fetch-site': 'same-site' } })), 403);
  await rejects(auth.authenticate(request(token, { method: 'POST', headers: { origin, 'content-type': 'text/plain' } })), 415);
  await rejects(auth.authenticate(request(token, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } })), 403);
  await auth.authenticate(request(token, { method: 'POST', headers: { origin, 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' } }));
  assert.equal(hub.count, 1);
});

test('verification cache is capped at 15 seconds and cannot outlive JWT expiry', async t => {
  const hub = await fakeHub(t, (_req, res) => json(res, 200, { machines: [] }));
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port, cacheTtlMs: 999999, now: () => clock });
  const token = jwt({ exp: clock / 1000 + 18 });
  await auth.authenticate(request(token));
  clock += 14999;
  await auth.authenticate(request(token));
  assert.equal(hub.count, 1);
  clock += 2;
  await auth.authenticate(request(token));
  assert.equal(hub.count, 2);
  clock += 3000;
  await rejects(auth.authenticate(request(token)), 401, 'expired_token');
  assert.equal(hub.count, 2);
});

test('Hub unavailable, HTML, malformed JSON and the wrong response shape fail closed', async t => {
  let responseKind = 'unavailable';
  const hub = await fakeHub(t, (_req, res) => {
    if (responseKind === 'unavailable') return json(res, 503, { error: 'Not connected' });
    if (responseKind === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>login</html>'); }
    if (responseKind === 'broken') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{'); }
    return json(res, 200, { ok: true });
  });
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port });
  for (const kind of ['unavailable', 'html', 'broken', 'shape']) {
    responseKind = kind;
    await rejects(auth.authenticate(request(jwt())), 503, 'auth_unavailable');
  }
});

test('an unresponsive Hub has a total timeout and expiry is rechecked after verification', async t => {
  const hub = await fakeHub(t, (_req, _res) => {});
  const auth = createAuthenticator({ publicOrigin: origin, hubPort: hub.port, timeoutMs: 25 });
  await rejects(auth.authenticate(request(jwt())), 503, 'auth_unavailable');
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const slowHub = await fakeHub(t, (_req, res) => { clock += 2000; json(res, 200, { machines: [] }); });
  const expiringAuth = createAuthenticator({ publicOrigin: origin, hubPort: slowHub.port, now: () => clock });
  await rejects(expiringAuth.authenticate(request(jwt({ exp: clock / 1000 + 1 }))), 401, 'expired_token');
});
