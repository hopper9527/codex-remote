import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadCore, loadPlatformServices } from '../scripts/load-core.mjs';

const core = await loadCore();
const platform = await loadPlatformServices();
after(async () => { await core.cleanup(); await platform.cleanup(); });
const { BridgeClient, WireFailure } = core;
const { NativeTransport, state, resetMocks } = platform;
const ORIGIN = 'https://company.example';
const THREAD = '11111111-2222-3333-4444-555555555555';
const REQUEST = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const JWT = 'header.initial.signature';
const NEW_JWT = 'header.renewed.signature';

function summary() {
  return { id: THREAD, title: 'Synthetic conversation', cwd: '/synthetic', project: 'synthetic', updatedAt: 1,
    archived: false, status: 'connected', canControl: true };
}
function detail() {
  return { ...summary(), status: 'idle', messages: [], pendingRequests: [], olderCursor: null,
    totalMessages: 0, revision: 'synthetic', controlToken: 'fresh-synthetic-control' };
}
function reply(body, status = 200) { return { status, body: JSON.stringify(body) }; }
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
class Transport {
  calls = [];
  constructor(handler) { this.handler = handler; }
  async request(request) {
    this.calls.push({ ...request });
    const custom = await this.handler?.(request);
    if (custom !== undefined) return custom;
    if (request.url.endsWith('/api/auth')) return reply({ token: JWT, expiresIn: 3600 });
    if (new URL(request.url).pathname === '/desktop/api/threads') return reply({ threads: [summary()] });
    if (request.method === 'GET') return reply(detail());
    return reply({ accepted: true });
  }
  reads() { return this.calls.filter(call => call.method === 'GET'); }
  auths() { return this.calls.filter(call => call.url.endsWith('/api/auth')); }
  writes() { return this.calls.filter(call => call.method === 'POST' && !call.url.endsWith('/api/auth')); }
}

test('manual recovery supersedes stalled authentication and rejects its stale token', async () => {
  const old = deferred(); let auths = 0; let rotations = 0;
  const wire = new Transport(request => {
    if (request.url.endsWith('/api/auth')) {
      if (++auths === 1) return old.promise;
      return reply({ token: NEW_JWT, expiresIn: 3600 });
    }
  });
  wire.prepareForResume = () => rotations++;
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const initial = client.listThreads(false);
  const rejected = assert.rejects(initial, /连接已更新/);
  client.prepareForRetry();
  await client.listThreads(false);
  old.resolve(reply({ token: JWT, expiresIn: 3600 })); await rejected;
  await client.listThreads(false);
  assert.equal(auths, 2); assert.equal(rotations, 1);
  assert.ok(wire.reads().every(request => request.bearer === NEW_JWT));
});

test('late login cleanup cannot release a newer shared authentication', async () => {
  const old = deferred(); const fresh = deferred(); let auths = 0;
  const wire = new Transport(request => request.url.endsWith('/api/auth') ? (++auths === 1 ? old : fresh).promise : undefined);
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const first = client.listThreads(false);
  const rejected = assert.rejects(first, /连接已更新/);
  client.prepareForRetry();
  const second = client.listThreads(false);
  old.resolve(reply({ token: JWT, expiresIn: 3600 })); await rejected;
  const third = client.listThreads(false);
  assert.equal(auths, 2);
  fresh.resolve(reply({ token: NEW_JWT, expiresIn: 3600 }));
  await Promise.all([second, third]);
  assert.equal(auths, 2);
});

test('network retry keeps uncertain write protection and never replays the message', async () => {
  const wire = new Transport(request => {
    if (request.url.endsWith('/messages')) throw new Error('synthetic lost reply');
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await assert.rejects(client.sendMessage(THREAD, 'Synthetic draft', 'fresh-synthetic-control', REQUEST));
  assert.equal(wire.writes().length, 1);
  client.prepareForRetry();
  const current = await client.readThread(THREAD);
  assert.equal(current.canControl, false);
  assert.equal(current.controlToken, '');
  assert.match(current.notice, /未确认/);
  assert.equal(wire.writes().length, 1);
});

test('manual retry cannot rotate a connection during write preflight or submission', async () => {
  const preflight = deferred(); const submitted = deferred();
  const preflightStarted = deferred(); const submitStarted = deferred(); let rotations = 0;
  const wire = new Transport(request => {
    if (request.method === 'GET') { preflightStarted.resolve(); return preflight.promise; }
    if (request.url.endsWith('/messages')) { submitStarted.resolve(); return submitted.promise; }
  });
  wire.prepareForResume = () => rotations++;
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const sending = client.sendMessage(THREAD, 'Synthetic draft', 'fresh-synthetic-control', REQUEST);
  await preflightStarted.promise;
  assert.throws(() => client.prepareForRetry(), /操作正在提交/);
  preflight.resolve(reply(detail()));
  await submitStarted.promise;
  assert.throws(() => client.prepareForRetry(), /操作正在提交/);
  assert.equal(rotations, 0);
  submitted.resolve(reply({ accepted: true })); await sending;
  client.prepareForRetry();
  assert.equal(rotations, 1);
  assert.equal(wire.writes().length, 1);
});

test('a temporary GET disconnect recovers once without losing the login', async () => {
  let failed = false;
  const wire = new Transport(request => {
    if (request.method === 'GET' && !failed) { failed = true; throw new Error('Synthetic connection reset'); }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  assert.equal((await client.listThreads(false)).length, 1);
  assert.equal(wire.reads().length, 2);
  assert.equal(wire.auths().length, 1);
  assert.equal(wire.writes().length, 0);
});

test('repeated GET disconnects stop after one recovery attempt with safe diagnostics', async () => {
  const wire = new Transport(request => {
    if (request.method === 'GET') throw new Error('Synthetic secret-bearing native message');
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await assert.rejects(client.readThread(THREAD), error => {
    assert.match(error.message, /网络/);
    assert.doesNotMatch(error.message, /secret-bearing/);
    return true;
  });
  assert.equal(wire.reads().length, 2);
});

test('temporary gateway errors recover once, but permission, redirect and rate-limit errors never retry', async t => {
  for (const status of [408, 502, 503, 504]) await t.test('temporary HTTP ' + status, async () => {
    let reads = 0;
    const wire = new Transport(request => request.method === 'GET' && ++reads === 1 ? reply({}, status) : undefined);
    assert.equal((await new BridgeClient(ORIGIN, 'synthetic-key', wire).listThreads(false)).length, 1);
    assert.equal(wire.reads().length, 2);
  });
  for (const status of [302, 403, 404, 409, 429, 500]) await t.test('terminal HTTP ' + status, async () => {
    const wire = new Transport(request => request.method === 'GET' ? reply({}, status) : undefined);
    await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).listThreads(false));
    assert.equal(wire.reads().length, 1);
  });
});

test('repeated gateway failures are bounded and retain an actionable HTTP code', async () => {
  const wire = new Transport(request => request.method === 'GET' ? reply({}, 503) : undefined);
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).readThread(THREAD), /HTTP 503/);
  assert.equal(wire.reads().length, 2);
});

test('nonretryable transport failures do not get a read recovery attempt', async () => {
  const wire = new Transport(request => {
    if (request.method === 'GET') throw new WireFailure('Synthetic certificate validation failed', false);
  });
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).listThreads(false), /certificate/);
  assert.equal(wire.reads().length, 1);
});

test('expired login recovery shares one refresh even when an older 401 arrives after it finishes', async () => {
  let oldReads = 0;
  const bothStarted = deferred();
  const lateReply = deferred();
  const wire = new Transport(async request => {
    if (request.url.endsWith('/api/auth')) return reply({ token: wire.auths().length === 1 ? JWT : NEW_JWT, expiresIn: 3600 });
    if (request.url.endsWith('/' + THREAD) && request.bearer === JWT) {
      oldReads++;
      if (oldReads === 1) await bothStarted.promise;
      else { bothStarted.resolve(); await lateReply.promise; }
      return reply({}, 401);
    }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await client.connect();
  const first = client.readThread(THREAD);
  const second = client.readThread(THREAD);
  await first;
  lateReply.resolve();
  await second;
  await client.listThreads(false);
  assert.equal(wire.auths().length, 2, 'a late old 401 cannot clear the renewed login');
  assert.equal(oldReads, 2);
  assert.equal(wire.calls.filter(call => call.url.endsWith('/' + THREAD) && call.bearer === NEW_JWT).length, 2);
});

test('repeated unauthorized reads renew at most once per user read', async () => {
  const wire = new Transport(request => request.method === 'GET' ? reply({}, 401) : undefined);
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).listThreads(false), /登录已过期/);
  assert.equal(wire.auths().length, 2);
  assert.equal(wire.reads().length, 2);
});

test('a server supplied short login lifetime renews before expiry instead of assuming one hour', async () => {
  const originalNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const wire = new Transport(request => request.url.endsWith('/api/auth') ? reply({ token: JWT, expiresIn: 10 }) : undefined);
    const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
    await client.listThreads(false);
    now += 8999; await client.listThreads(false);
    assert.equal(wire.auths().length, 1);
    now += 2; await client.listThreads(false);
    assert.equal(wire.auths().length, 2);
  } finally { Date.now = originalNow; }
});

test('closing while a GET backs off prevents a replacement request', async () => {
  const firstFailed = deferred();
  const wire = new Transport(request => {
    if (request.method === 'GET') { firstFailed.resolve(); throw new Error('Synthetic disconnect'); }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const read = client.listThreads(false);
  await firstFailed.promise;
  client.close();
  await assert.rejects(read, /关闭/);
  assert.equal(wire.reads().length, 1);
});

test('a transient token exchange recovers once while concurrent reads share the login', async () => {
  let attempts = 0, rotations = 0;
  const wire = new Transport(request => {
    if (request.url.endsWith('/api/auth') && ++attempts === 1) throw new WireFailure('Synthetic handshake interrupted', true);
  });
  wire.prepareForResume = () => rotations++;
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await Promise.all([client.listThreads(false), client.readThread(THREAD)]);
  assert.equal(wire.auths().length, 2);
  assert.equal(rotations, 1);
  assert.equal(wire.reads().length, 2);
  assert.equal(wire.writes().length, 0);
});

test('persistent authentication disconnects stop after two exchanges and never reach work APIs', async () => {
  const wire = new Transport(() => { throw new Error('Synthetic authentication disconnect'); });
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).connect(), /网络/);
  assert.equal(wire.calls.length, 2);
  assert.equal(wire.reads().length, 0);
  assert.equal(wire.writes().length, 0);
});

test('authentication retries only transient HTTP or transport failures', async t => {
  for (const status of [408, 502, 503, 504, 400, 401, 403, 429, 302]) await t.test(String(status), async () => {
    const wire = new Transport(request => request.url.endsWith('/api/auth') ? reply({}, status) : undefined);
    await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).connect());
    assert.equal(wire.auths().length, [408, 502, 503, 504].includes(status) ? 2 : 1);
    assert.equal(wire.reads().length, 0);
  });
  const permanent = new Transport(() => { throw new WireFailure('Synthetic certificate rejected', false); });
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', permanent).connect());
  assert.equal(permanent.auths().length, 1);
});

test('closing or superseding authentication during its recovery delay prevents stale exchanges', async t => {
  for (const action of ['close', 'manual-retry']) await t.test(action, async () => {
    const failed = deferred(); let attempts = 0;
    const wire = new Transport(request => {
      if (request.url.endsWith('/api/auth') && ++attempts === 1) {
        failed.resolve(); throw new WireFailure('Synthetic temporary failure', true);
      }
    });
    const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
    const first = client.connect();
    const rejected = assert.rejects(first, action === 'close' ? /关闭/ : /连接已更新/);
    await failed.promise;
    if (action === 'close') client.close();
    else { client.prepareForRetry(); await client.listThreads(false); }
    await rejected;
    assert.equal(wire.auths().length, action === 'close' ? 1 : 2);
  });
});

test('message POST failures never replay; explicit authentication rejection can recover through a read', async t => {
  for (const failure of [401, 503, 'disconnect']) await t.test(String(failure), async () => {
    const wire = new Transport(request => {
      if (!request.url.endsWith('/messages')) return;
      if (failure === 'disconnect') throw new Error('Synthetic write reply lost');
      return reply({}, failure);
    });
    const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
    await assert.rejects(client.sendMessage(THREAD, 'Synthetic text', 'displayed-token', REQUEST), failure === 401 ? /登录已过期/ : /未确认/);
    assert.equal(wire.writes().length, 1);
    if (failure === 401) {
      assert.equal((await client.readThread(THREAD)).canControl, true);
      assert.equal(wire.writes().length, 1, 'read reauthentication never replays the rejected POST');
      return;
    }
    await assert.rejects(client.sendMessage(THREAD, 'Synthetic text', 'displayed-token', REQUEST), /未确认/);
    assert.equal(wire.writes().length, 1);
  });
});

function nativeRequest(method = 'GET') {
  return { url: ORIGIN + '/desktop/api/threads', origin: ORIGIN, method, bearer: 'synthetic-token', body: method === 'POST' ? '{}' : '' };
}

test('a failed native session is retired and the next request uses a fresh session', async () => {
  resetMocks();
  let fail = true;
  state.handler = async () => {
    if (fail) { fail = false; throw Object.assign(new Error('Synthetic RCP disconnect'), { code: 1007900056 }); }
    return { body: { ok: true } };
  };
  const transport = new NativeTransport();
  await assert.rejects(transport.request(nativeRequest()), /网络/);
  assert.equal(state.requests.length, 1, 'the native transport itself never replays a request');
  assert.equal(state.sessionCloses, 1);
  assert.equal((await transport.request(nativeRequest())).status, 200);
  assert.equal(state.sessions.length, 2);
  transport.close();
  assert.equal(state.sessionCloses, 2);
});

test('retiring a failed read session leaves an in-flight write alone and a late old failure cannot retire its replacement', async () => {
  resetMocks();
  const writeStarted = deferred();
  const finishWrite = deferred();
  const oldReadStarted = deferred();
  const finishOldRead = deferred();
  let reads = 0;
  state.handler = async request => {
    if (request.method === 'POST') { writeStarted.resolve(); await finishWrite.promise; return { body: { accepted: true } }; }
    reads++;
    if (reads === 1) { oldReadStarted.resolve(); await finishOldRead.promise; throw new Error('Late old failure'); }
    if (reads === 2) throw new Error('First old failure');
    return { body: { ok: true } };
  };
  const transport = new NativeTransport();
  const write = transport.request(nativeRequest('POST'));
  await writeStarted.promise;
  const oldRead = transport.request(nativeRequest());
  await oldReadStarted.promise;
  await assert.rejects(transport.request(nativeRequest()));
  assert.equal(state.sessionCloses, 0, 'a failed GET must not abort the unrelated in-flight write');
  await transport.request(nativeRequest());
  assert.equal(state.sessions.length, 2);
  finishOldRead.resolve();
  await assert.rejects(oldRead);
  await transport.request(nativeRequest());
  assert.equal(state.sessions.length, 2, 'a late old failure cannot remove the new connection');
  finishWrite.resolve();
  assert.equal((await write).status, 200);
  assert.equal(state.sessionCloses, 1, 'the retired connection closes after its final request finishes');
  transport.close();
  assert.equal(state.sessionCloses, 2);
});

test('native certificate failures use safe actionable diagnostics and remain nonretryable', async () => {
  resetMocks();
  state.handler = async () => { throw Object.assign(new Error('Synthetic URL and authorization details'), { code: 1007900060 }); };
  const transport = new NativeTransport();
  await assert.rejects(transport.request(nativeRequest()), error => {
    assert.equal(error.retryable, false);
    assert.match(error.message, /证书/);
    assert.doesNotMatch(error.message, /authorization/);
    return true;
  });
  assert.equal(state.requests.length, 1);
  assert.equal(state.sessionCloses, 1);
});

test('a native POST failure is retired for later reads but never retried by the transport', async () => {
  resetMocks();
  state.handler = async () => { throw Object.assign(new Error('Synthetic lost reply'), { code: 1007900028 }); };
  const transport = new NativeTransport();
  await assert.rejects(transport.request(nativeRequest('POST')), /超时/);
  assert.equal(state.requests.length, 1);
  assert.equal(state.sessionCloses, 1);
  transport.close();
  assert.equal(state.sessionCloses, 1);
});
