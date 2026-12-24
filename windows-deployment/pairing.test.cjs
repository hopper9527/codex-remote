'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const jsqr = require('jsqr');
const { createPairing, QR_MS, SESSION_MS } = require('./pairing.cjs');
const { createBridge } = require('../desktop-bridge/server.cjs');
const { parseOrigin, privateOrigin } = require('./launcher.cjs');

function decode(matrix) {
  const rows = matrix.split('/');
  const width = (rows.length + 8) * 6;
  const bytes = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    if (rows[Math.floor(y / 6) - 4]?.[Math.floor(x / 6) - 4] === '1') {
      const n = (y * width + x) * 4;
      bytes.fill(0, n, n + 3);
    }
  }
  return jsqr(bytes, width, width).data;
}

test('only a complete expected tunnel URL is picked up by the launcher', () => {
  assert.equal(parseOrigin(' |  https://hello-123.trycloudflare.com  | '), 'https://hello-123.trycloudflare.com');
  assert.equal(parseOrigin('https://hello-123.trycloudflare.com.fake.test'), null);
  assert.equal(parseOrigin('https://api.trycloudflare.com/tunnel'), null);
  assert.equal(privateOrigin('https://pc.tail-name.ts.net:55435/', 55435), 'https://pc.tail-name.ts.net:55435');
  assert.equal(privateOrigin('https://pc.tail-name.ts.net:443/', 55435), null);
  assert.equal(privateOrigin('https://pc.example.test:55435/', 55435), null);
});

async function fixture(t) {
  const events = [];
  let clock = Date.now();
  const advance = n => { clock += n; pairing.tick(); };
  const pairing = createPairing({ now: () => clock, notify: (type, value) => events.push({type, value}) });
  const server = createBridge({ pairing, authenticate: pairing.authenticate, store: { list: () => [] }, ipc: {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { pairing.close(); server.closeAllConnections(); server.close(); });
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'https://' + host;
  pairing.open(origin);
  const current = () => decode(events.findLast(e => e.type === 'qr').value).split('#pair=')[1];
  const challenge = () => events.findLast(e => e.type === 'confirm').value.split(':')[0];
  const send = (route, opts) => fetch('http://' + host + route, opts);
  const get = cookie => send('/desktop/api/threads', { headers: { cookie } });
  const post = (route, data, cookie = '', from = origin) => send(route, { method: 'POST', body: JSON.stringify(data),
    headers: { origin: from, 'content-type': 'application/json', cookie } });
  const start = (invite, from) => post('/pair/start', { invite }, '', from);
  const poll = cookie => post('/pair/status', {}, cookie);
  return { pairing, get, start, send, poll, advance, current, challenge, events, post };
}
const take = (res, name) => res.headers.getSetCookie().find(s => s.startsWith(name + '=')).split(';')[0];

test('no API before desktop approval, one-time scan, same-device claim and expiry', async t => {
  const f = await fixture(t);
  const id = f.current();
  assert.equal((await f.get('')).status, 401);
  assert.equal((await f.send('/desktop/descriptor')).status, 401);
  assert.equal((await f.start(id, 'https://another.invalid')).status, 403);
  const scan = await f.start(id);
  assert.equal(scan.status, 200);
  const pending = take(scan, '__Host-request');
  const data = await scan.json();
  assert.match(data.code, /^\d{6}$/);
  assert.equal((await f.start(id)).status, 410);
  assert.equal((await f.get(pending)).status, 401);
  f.pairing.decide('wrong', true);
  assert.equal((await (await f.poll(pending)).json()).ready, false);
  f.pairing.decide(f.challenge(), true);
  assert.equal((await f.poll('')).status, 410);
  assert.equal((await f.get(pending)).status, 401);
  const allowed = await f.poll(pending);
  assert.equal((await allowed.json()).ready, true);
  const cookie = take(allowed, '__Host-cr');
  assert.match(allowed.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await f.poll(pending)).status, 410);
  assert.equal((await f.get(cookie)).status, 200);
  assert.equal((await f.post('/desktop/api/threads', { requestId: randomUUID() }, cookie, 'https://wrong.example')).status, 403);
  assert.equal((await f.send('/api/auth')).status, 404);
  f.advance(SESSION_MS);
  assert.equal((await f.get(cookie)).status, 401);
});
test('denial, QR renewal, stale confirmation and shutting down invalidate outstanding connections', async t => {
  const f = await fixture(t);
  const old = f.current();
  f.advance(QR_MS);
  assert.equal((await f.start(old)).status, 410);
  const scan = await f.start(f.current());
  const challenge = f.challenge();
  f.pairing.decide(challenge, false);
  assert.equal((await f.poll(take(scan, '__Host-request'))).status, 410);
  const scan2 = await f.start(f.current());
  f.pairing.decide(challenge, true);
  assert.equal((await (await f.poll(take(scan2, '__Host-request'))).json()).ready, false);
  f.advance(QR_MS + 1);
  assert.equal((await f.poll(take(scan2, '__Host-request'))).status, 410);
  f.pairing.close();
  assert.equal((await f.send('/')).status, 404);
});
