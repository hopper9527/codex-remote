import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadPlatformServices } from '../scripts/load-core.mjs';

const platform = await loadPlatformServices();
const { BridgeClient, NativeTransport, state, resetMocks } = platform;
after(() => platform.cleanup());

const ORIGIN = 'https://synthetic.example';
const request = (method = 'GET') => ({ url: ORIGIN + '/desktop/api/threads', origin: ORIGIN,
  method, bearer: 'private-synthetic-bearer', body: method === 'POST' ? 'private-synthetic-body' : '' });
function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('manual client retry reads through a new pool before a stalled native GET finishes', async () => {
  resetMocks();
  const started = gate(); const finish = gate(); let reads = 0;
  state.handler = async input => {
    if (input.url.endsWith('/api/auth')) return { body: { token: 'header.synthetic.signature', expiresIn: 3600 } };
    if (++reads === 1) { started.resolve(); await finish.promise; }
    return { body: { threads: [] } };
  };
  const client = new BridgeClient(ORIGIN, 'synthetic-key', new NativeTransport());
  const stale = client.listThreads(false);
  await started.promise;
  client.prepareForRetry();
  assert.deepEqual(await client.listThreads(false), []);
  assert.equal(state.sessions.length, 2);
  assert.deepEqual(state.sessionRecords.map(record => record.requests.map(input => input.method)), [['POST', 'GET'], ['GET']]);
  assert.equal(state.sessionRecords[0].closed, false, 'old operation drains on its own pool');
  finish.resolve(); await stale;
  assert.equal(state.sessionRecords[0].closeCalls, 1);
  assert.equal(state.sessionRecords[1].closed, false);
  client.close();
});

test('resuming starts a new read pool while the original POST completes exactly once', async () => {
  resetMocks();
  const started = gate();
  const finish = gate();
  state.handler = async input => {
    if (input.method === 'POST') { started.resolve(); await finish.promise; }
    return { body: { accepted: true } };
  };
  const transport = new NativeTransport();
  const write = transport.request(request('POST'));
  await started.promise;
  transport.prepareForResume();
  assert.equal(state.sessionCloses, 0, 'foreground recovery must preserve an in-flight write');
  assert.equal((await transport.request(request())).status, 200);
  assert.equal(state.sessions.length, 2);
  assert.deepEqual(state.sessionRecords.map(record => record.requests.length), [1, 1]);
  finish.resolve();
  assert.equal((await write).status, 200);
  assert.equal(state.sessionRecords[0].closeCalls, 1);
  assert.equal(state.requests.filter(input => input.method === 'POST').length, 1);
  transport.close();
});

test('an idle phone gets a new connection pool while ordinary polling reuses its pool', async () => {
  resetMocks();
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  state.handler = async () => ({ body: { ok: true } });
  const transport = new NativeTransport();
  try {
    await transport.request(request());
    now += 5000; await transport.request(request());
    assert.equal(state.sessions.length, 1);
    now += 20000; await transport.request(request());
    assert.equal(state.sessions.length, 2);
    assert.equal(state.sessionRecords[0].closeCalls, 1);
    transport.prepareForResume();
    transport.prepareForResume();
    assert.equal(state.sessionCloses, 2, 'resume rotation is idempotent until another request');
  } finally { Date.now = realNow; transport.close(); }
});

test('native session, request and decoding failures all get safe diagnostics and recover with a new pool', async t => {
  for (const phase of ['session', 'request', 'decode']) await t.test(phase, async () => {
    resetMocks();
    const nativeError = Object.assign(new Error('private-synthetic-bearer private-synthetic-body ' + ORIGIN), { code: 1007900999 });
    if (phase === 'session') state.sessionCreateError = nativeError;
    if (phase === 'request') state.requestCreateError = nativeError;
    state.handler = async () => ({ body: { ok: true }, ...(phase === 'decode' ? { decodeError: nativeError } : {}) });
    const transport = new NativeTransport();
    await assert.rejects(transport.request(request()), error => {
      assert.equal(error.retryable, true);
      assert.doesNotMatch(error.message, /private|synthetic\.example/);
      return true;
    });
    assert.deepEqual(state.diagnosticLogs[0].values, ['GET', phase, 1007900999]);
    assert.doesNotMatch(JSON.stringify(state.diagnosticLogs), /private|synthetic\.example/);
    state.sessionCreateError = null; state.requestCreateError = null;
    state.handler = async () => ({ body: { ok: true } });
    assert.equal((await transport.request(request())).status, 200);
    transport.close();
  });
});

test('a TLS handshake interruption permits read recovery while certificate rejection still fails closed', async () => {
  resetMocks();
  const transport = new NativeTransport();
  for (const [code, retryable] of [[1007900035, true], [1007900060, false]]) {
    state.handler = async () => { throw Object.assign(new Error('private native message'), { code }); };
    await assert.rejects(transport.request(request()), error => error.retryable === retryable);
  }
  for (const options of state.sessions) assert.equal(options.requestConfiguration.security.remoteValidation, 'system');
  transport.close();
});

test('an unstructured native failure cannot break error mapping or disclose its content', async () => {
  resetMocks();
  state.handler = async () => { throw null; };
  const transport = new NativeTransport();
  await assert.rejects(transport.request(request()), error => error.retryable === true && /网络/.test(error.message));
  assert.deepEqual(state.diagnosticLogs[0].values, ['GET', 'fetch', 0]);
  transport.close();
});

test('a real client GET recovery replaces the failed native pool and never repeats its authentication POST', async () => {
  resetMocks();
  let reads = 0;
  state.handler = async input => {
    if (input.url.endsWith('/api/auth')) return { body: { token: 'header.synthetic.signature', expiresIn: 3600 } };
    if (++reads === 1) throw Object.assign(new Error('private native diagnostic'), { code: 1007900056 });
    return { body: { threads: [] } };
  };
  const client = new BridgeClient(ORIGIN, 'synthetic-key', new NativeTransport());
  assert.deepEqual(await client.listThreads(false), []);
  assert.equal(state.sessions.length, 2);
  assert.deepEqual(state.sessionRecords.map(record => record.requests.map(input => input.method)), [['POST', 'GET'], ['GET']]);
  client.close();
});
