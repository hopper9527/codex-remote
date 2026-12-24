import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { loadPlatformServices } from '../scripts/load-core.mjs';

const { ClientController, SecureCredentials, NativeTransport, state, resetMocks, asset, cleanup } =
  await loadPlatformServices();
after(cleanup);
beforeEach(resetMocks);

const COMPUTER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const THREAD = '11111111-2222-3333-4444-555555555555';
const ORIGIN = 'https://company.example';
const KEY = 'synthetic-device-only-key';
const JWT = 'header.synthetic.signature';
const ALIAS = 'codex-remote:' + COMPUTER;

function savedProfile(overrides = {}) {
  return { id: COMPUTER, name: 'Company Linux', address: ORIGIN, lastConnectedAt: 123, ...overrides };
}
function detail(overrides = {}) {
  return { id: THREAD, title: 'Synthetic original thread', cwd: '/synthetic/project', archived: false,
    messages: [{ id: 'line-1', role: 'user', text: 'Synthetic', timestamp: null, phase: null }],
    olderCursor: null, totalMessages: 1, revision: 'synthetic-revision',
    canControl: true, status: 'idle', pendingRequests: [], controlToken: 'owner-token', ...overrides };
}
function installBridge(extra) {
  state.handler = async request => {
    const custom = await extra?.(request);
    if (custom !== undefined) return custom;
    const url = new URL(request.url);
    assert.equal(url.origin, ORIGIN, 'fixture rejects a request to any unconfigured computer');
    if (url.pathname === '/api/auth') return { body: { token: JWT, expiresIn: 3600 } };
    assert.equal(request.headers.authorization, 'Bearer ' + JWT);
    if (url.pathname === '/desktop/api/threads') return { body: { threads: [{
      id: THREAD, title: 'Synthetic original thread', cwd: '/synthetic/project', project: 'project',
      archived: false, canControl: true, status: 'connected', updatedAt: 123
    }] } };
    if (url.pathname === `/desktop/api/threads/${THREAD}`) return { body: detail() };
    if (url.pathname.endsWith('/messages')) return { body: { accepted: true } };
    if (url.pathname.endsWith('/open')) return { body: { opened: true } };
    throw new Error('Unexpected synthetic endpoint');
  };
}
function seed(profile = savedProfile(), key = KEY) {
  const metadata = JSON.stringify([profile]);
  state.preferences.set('profiles', metadata);
  state.durablePreferences.set('profiles', metadata);
  if (key) state.secrets.set('codex-remote:' + profile.id, new TextEncoder().encode(key));
}
async function initialized() {
  const controller = new ClientController({});
  await controller.initialize();
  return controller;
}
const logins = () => state.requests.filter(request => request.url.endsWith('/api/auth'));
const writes = () => state.requests.filter(request => request.url.endsWith('/messages'));

test('manual retry invalidates the selected initial list and leaves other computers connected', async () => {
  installBridge();
  const controller = await initialized();
  const first = await controller.saveComputer('', 'First', ORIGIN, KEY);
  const otherOrigin = 'https://other.example';
  state.handler = async request => request.url.endsWith('/api/auth')
    ? { body: { token: JWT, expiresIn: 3600 } }
    : { body: { threads: [] } };
  const second = await controller.saveComputer('', 'Second', otherOrigin, 'synthetic-other-key');
  controller.prepareForRetry(first.id);
  assert.equal(state.sessionRecords[0].closed, true);
  assert.equal(state.sessionRecords[1].closed, false);
  const before = state.requests.length;
  assert.deepEqual(await controller.listThreads(second.id, false), []);
  assert.equal(state.requests.length, before, 'other verified list remains available');
  assert.deepEqual(await controller.listThreads(first.id, false), []);
  assert.equal(state.requests.length, before + 1, 'retry must fetch a fresh list');
  assert.equal(state.requests.at(-1).method, 'GET');
  assert.equal(new URL(state.requests.at(-1).url).origin, ORIGIN);
  assert.equal(logins().length, 2, 'valid credentials need no extra authentication');
  assert.equal(state.sessions.length, 3);
  controller.dispose();
});

test('changing origin without a new key fails before credential reads or network activity', async () => {
  seed(); installBridge();
  const controller = await initialized();
  await assert.rejects(controller.saveComputer(COMPUTER, 'Other computer', 'https://other.example', ''), /重新填写/);
  await assert.rejects(controller.saveComputer(COMPUTER, 'Other computer', 'https://other.example', '   '), /重新填写/);
  assert.equal(state.assetQueryCalls.length, 0);
  assert.equal(state.requests.length, 0);
  assert.equal(state.preferencesWrites.length, 0);
  assert.equal(state.assetAddCalls.length, 0);
  assert.equal(state.preferences.get('profiles'), JSON.stringify([savedProfile()]));
});

test('renaming the same normalized origin can reuse its secure key', async () => {
  seed(); installBridge();
  const controller = await initialized();
  const updated = await controller.saveComputer(COMPUTER, 'Renamed computer', ORIGIN + ':443/desktop/', '');
  assert.equal(updated.id, COMPUTER);
  assert.equal(updated.name, 'Renamed computer');
  assert.equal(updated.address, ORIGIN);
  assert.equal(logins().length, 1);
  assert.equal(JSON.parse(logins()[0].body).accessToken, KEY);
  assert.equal(new TextDecoder().decode(state.secrets.get(ALIAS)), KEY);
  assert.equal(JSON.parse(state.durablePreferences.get('profiles'))[0].name, 'Renamed computer');
});

test('binding stores only metadata in Preferences and keeps the secret in AssetStore', async () => {
  installBridge();
  const controller = await initialized();
  const profile = await controller.saveComputer('', 'Company Linux', ORIGIN, KEY);
  const persisted = JSON.parse(state.durablePreferences.get('profiles'));
  assert.deepEqual(Object.keys(persisted[0]).sort(), ['address', 'id', 'lastConnectedAt', 'name']);
  assert.equal(persisted[0].id, profile.id);
  for (const write of state.preferencesWrites) {
    assert.ok(!write.value.includes(KEY));
    assert.ok(!write.value.includes(JWT));
    assert.ok(!/accessToken|connectionKey|bearer/.test(write.value));
  }
  assert.equal(new TextDecoder().decode(state.secrets.get('codex-remote:' + profile.id)), KEY);
  const attrs = state.assetAddCalls[0];
  assert.equal(attrs.get(asset.Tag.ACCESSIBILITY), asset.Accessibility.DEVICE_UNLOCKED);
  assert.equal(attrs.get(asset.Tag.REQUIRE_PASSWORD_SET), true);
  assert.equal(attrs.get(asset.Tag.SYNC_TYPE), asset.SyncType.NEVER);
  assert.equal(attrs.get(asset.Tag.CONFLICT_RESOLUTION), asset.ConflictResolution.OVERWRITE);
  assert.ok(state.assetAddBuffers.every(buffer => buffer.every(byte => byte === 0)));
  assert.equal(state.sessions.length, 1, 'authentication and validation reuse one computer session');
  assert.equal(state.sessionCloses, 0);
  assert.ok(state.sessions.every(session => session.requestConfiguration.transfer.autoRedirect === false));
  assert.ok(state.sessions.every(session => session.requestConfiguration.security.remoteValidation === 'system'));
  assert.ok(state.sessions.every(session => !JSON.stringify(session).includes(JWT)), 'no default bearer header');
  controller.dispose();
  assert.equal(state.sessionCloses, 1);
});

test('concurrent cold reads share one credential load, client and JWT exchange', async () => {
  seed(); installBridge();
  const controller = await initialized();
  let release;
  state.assetQueryGate = new Promise(resolve => { release = resolve; });
  const reads = [controller.listThreads(COMPUTER, false), controller.readThread(COMPUTER, THREAD)];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.assetQueryCalls.length, 1);
  release();
  await Promise.all(reads);
  state.assetQueryGate = null;
  assert.equal(state.assetQueryCalls.length, 1);
  assert.equal(logins().length, 1);
  assert.equal(state.requests.filter(request => request.method === 'GET').length, 2);
  assert.ok(state.assetQueryBuffers.every(buffer => buffer.every(byte => byte === 0)));
});

test('forgetting a computer deletes its secure key and prevents cached-client reuse', async () => {
  seed(); installBridge();
  const controller = await initialized();
  await controller.listThreads(COMPUTER, false);
  await controller.forgetComputer(COMPUTER);
  assert.equal(state.secrets.has(ALIAS), false);
  assert.deepEqual(JSON.parse(state.durablePreferences.get('profiles')), []);
  assert.equal(state.assetRemoveCalls.length, 1);
  const previousRequests = state.requests.length;
  await assert.rejects(controller.listThreads(COMPUTER, false), /已移除/);
  await assert.rejects(controller.readThread(COMPUTER, THREAD), /已移除/);
  await assert.rejects(controller.reconnectComputer(COMPUTER), /已移除/);
  assert.equal(state.requests.length, previousRequests);
  assert.equal(state.sessionCloses, 1, 'forget releases the cached connection');
});

test('forgetting during a cold credential read cannot resurrect a removed client', async () => {
  seed(); installBridge();
  const controller = await initialized();
  let release;
  state.assetQueryGate = new Promise(resolve => { release = resolve; });
  const reading = controller.readThread(COMPUTER, THREAD);
  await new Promise(resolve => setImmediate(resolve));
  await controller.forgetComputer(COMPUTER);
  release();
  await assert.rejects(reading);
  assert.equal(state.requests.length, 0);
  assert.equal(state.secrets.has(ALIAS), false);
});

test('uncertain sends remain blocked through refresh and clear only on explicit reconnect without resending', async () => {
  seed();
  let failPost = true;
  installBridge(request => {
    if (request.url.endsWith('/messages') && failPost) throw new Error('Synthetic lost reply after send');
  });
  const controller = await initialized();
  await assert.rejects(controller.sendMessage(COMPUTER, THREAD, 'Synthetic task', 'shown'), /结果未确认/);
  assert.equal(writes().length, 1);
  assert.equal((await controller.readThread(COMPUTER, THREAD)).canControl, false);
  await controller.listThreads(COMPUTER, false);
  await assert.rejects(controller.sendMessage(COMPUTER, THREAD, 'Synthetic task', 'shown'));
  await assert.rejects(controller.openThread(COMPUTER, THREAD));
  assert.equal(writes().length, 1);
  failPost = false;
  await controller.reconnectComputer(COMPUTER);
  assert.equal(writes().length, 1, 'reconnect must not resend the uncertain message');
  assert.equal(logins().length, 2, 'explicit reconnect creates a fresh client');
  assert.equal((await controller.readThread(COMPUTER, THREAD)).canControl, true);
  await controller.sendMessage(COMPUTER, THREAD, 'A separately confirmed new task', 'shown');
  assert.equal(writes().length, 2);
});

test('AssetStore save failures never write a credential into Preferences or complete a binding', async () => {
  installBridge();
  const controller = await initialized();
  state.assetAddError = Object.assign(new Error('Synthetic device locked'), { code: 24000001 });
  await assert.rejects(controller.saveComputer('', 'Company Linux', ORIGIN, KEY), /不会以明文保存/);
  assert.equal(state.preferencesWrites.length, 0);
  assert.equal(state.secrets.size, 0);
  assert.ok(state.assetAddBuffers.every(buffer => buffer.every(byte => byte === 0)));
  assert.deepEqual(await new ClientController({}).initialize(), []);
});

test('failed metadata flush restores cached metadata and the old secure credential', async () => {
  seed(); installBridge();
  const controller = await initialized();
  state.preferencesFlushError = new Error('Synthetic disk failure');
  await assert.rejects(controller.saveComputer(COMPUTER, 'Renamed computer', ORIGIN, 'synthetic-replacement-key'), /保存失败/);
  assert.deepEqual(JSON.parse(state.preferences.get('profiles')), [savedProfile()]);
  assert.deepEqual(JSON.parse(state.durablePreferences.get('profiles')), [savedProfile()]);
  assert.equal(new TextDecoder().decode(state.secrets.get(ALIAS)), KEY);
  assert.ok(state.preferencesWrites.every(write => !write.value.includes(KEY) && !write.value.includes('synthetic-replacement-key')));
});

test('failure to delete a secure key leaves the computer available for retry', async () => {
  seed(); installBridge();
  const controller = await initialized();
  state.assetRemoveError = Object.assign(new Error('Synthetic unavailable secure storage'), { code: 24000001 });
  await assert.rejects(controller.forgetComputer(COMPUTER), /删除未完成/);
  assert.equal(state.secrets.has(ALIAS), true);
  assert.equal(state.preferencesWrites.length, 0);
  state.assetRemoveError = null;
  await controller.forgetComputer(COMPUTER);
  assert.equal(state.secrets.has(ALIAS), false);
});

test('unavailable secure storage cannot fall back to metadata or launch a request', async () => {
  seed(); installBridge();
  const controller = await initialized();
  state.assetQueryError = Object.assign(new Error('Synthetic unavailable secure storage'), { code: 24000001 });
  await assert.rejects(controller.readThread(COMPUTER, THREAD), /安全存储暂不可用/);
  assert.equal(state.requests.length, 0);
  assert.equal(state.preferencesWrites.length, 0);
});

test('SecureCredentials handles missing values, UTF-8 limits and zeroes returned byte buffers', async () => {
  const credentials = new SecureCredentials();
  assert.equal(await credentials.get(COMPUTER), '');
  await credentials.remove(COMPUTER);
  for (const secret of ['', '中'.repeat(342), 'a'.repeat(1025)]) {
    await assert.rejects(credentials.put(COMPUTER, secret), /1024 字节/);
  }
  assert.equal(state.assetAddCalls.length, 0);
  const secret = '中'.repeat(341) + 'a';
  assert.equal(Buffer.byteLength(secret), 1024);
  await credentials.put(COMPUTER, secret);
  assert.equal(await credentials.get(COMPUTER), secret);
  assert.ok(state.assetAddBuffers.every(buffer => buffer.every(byte => byte === 0)));
  assert.ok(state.assetQueryBuffers.every(buffer => buffer.every(byte => byte === 0)));
  await credentials.remove(COMPUTER);
  assert.equal(state.secrets.size, 0);
});

test('NativeTransport rejects origin confusion and unsafe bearer before constructing an RCP session', async () => {
  const transport = new NativeTransport();
  for (const patch of [
    { url: 'https://company.example.evil/api/auth' }, { origin: 'http://company.example' },
    { method: 'DELETE' }, { bearer: 'synthetic\r\nInjected: header' }
  ]) {
    await assert.rejects(transport.request({ url: ORIGIN + '/api/auth', origin: ORIGIN,
      method: 'POST', body: '{}', bearer: '', ...patch }));
  }
  assert.equal(state.sessions.length, 0);
  assert.equal(state.requests.length, 0);
});

test('native sessions are reused per origin while authorization stays on each request', async () => {
  state.handler = async () => ({ body: { ok: true } });
  const first = new NativeTransport();
  const second = new NativeTransport();
  const request = (origin, bearer) => ({ url: origin + '/desktop/api/threads', origin,
    method: 'GET', body: '', bearer });
  await Promise.all([first.request(request(ORIGIN, 'first-token')), first.request(request(ORIGIN, 'new-token'))]);
  await first.request(request(ORIGIN, ''));
  await second.request(request('https://other.example', 'other-token'));
  assert.equal(state.sessions.length, 2, 'one RCP session per computer, including simultaneous first reads');
  assert.deepEqual(state.sessionRecords.map(record => record.requests.length), [3, 1]);
  assert.deepEqual(state.sessionRecords[0].requests.map(item => item.headers.authorization),
    ['Bearer first-token', 'Bearer new-token', undefined]);
  await assert.rejects(first.request(request('https://other.example', 'first-token')));
  assert.equal(state.requests.length, 4, 'a reused session cannot change its computer origin');
  first.close(); first.close(); second.close();
  assert.equal(state.sessionCloses, 2, 'close is idempotent');
  await assert.rejects(first.request(request(ORIGIN, 'first-token')));
  assert.equal(state.requests.length, 4, 'closing cannot lazily recreate a session');
});

test('binding hands its first verified list to the next connection once, without caching thread details', async () => {
  installBridge();
  const controller = await initialized();
  const profile = await controller.saveComputer('', 'Company Linux', ORIGIN, KEY);
  const lists = () => state.requests.filter(request => new URL(request.url).pathname === '/desktop/api/threads');
  assert.equal(lists().length, 1);
  assert.equal((await controller.listThreads(profile.id, false)).length, 1);
  assert.equal(lists().length, 1, 'clicking Connect consumes the already verified list');
  await controller.listThreads(profile.id, false);
  assert.equal(lists().length, 2, 'subsequent refreshes are live requests');
  await controller.readThread(profile.id, THREAD);
  await controller.readThread(profile.id, THREAD);
  assert.equal(state.requests.filter(request => new URL(request.url).pathname === `/desktop/api/threads/${THREAD}`).length, 2);
  assert.equal(state.sessions.length, 1);
  controller.dispose();
});

test('expired initial lists are fetched again and cannot become an offline cache', async () => {
  installBridge();
  const controller = await initialized();
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const profile = await controller.saveComputer('', 'Company Linux', ORIGIN, KEY);
    clock += 5001;
    await controller.listThreads(profile.id, false);
    assert.equal(state.requests.filter(request => new URL(request.url).pathname === '/desktop/api/threads').length, 2);
  } finally {
    Date.now = realNow;
    controller.dispose();
  }
});

test('a verified list never replaces the fresh safety check before a write', async () => {
  installBridge(request => new URL(request.url).pathname === `/desktop/api/threads/${THREAD}`
    ? { body: detail({ status: 'running', controlToken: null }) } : undefined);
  const controller = await initialized();
  const profile = await controller.saveComputer('', 'Company Linux', ORIGIN, KEY);
  await controller.listThreads(profile.id, false);
  await assert.rejects(controller.sendMessage(profile.id, THREAD, 'Synthetic task', 'displayed-token'), /正在运行/);
  assert.equal(state.requests.filter(request => new URL(request.url).pathname === `/desktop/api/threads/${THREAD}`).length, 1);
  assert.equal(writes().length, 0);
  controller.dispose();
});

test('replacement and disposal release sessions while a failed edit preserves the working client', async () => {
  seed(); installBridge();
  const controller = await initialized();
  await controller.listThreads(COMPUTER, false);
  state.preferencesFlushError = new Error('Synthetic disk failure');
  await assert.rejects(controller.saveComputer(COMPUTER, 'Failed edit', ORIGIN, KEY));
  assert.equal(state.sessions.length, 2);
  assert.equal(state.sessionCloses, 1, 'failed binding closes only its candidate session');
  assert.equal(state.sessionRecords[0].closed, false);
  await controller.listThreads(COMPUTER, false);
  assert.equal(logins().length, 2, 'the old client and JWT remain usable');
  state.preferencesFlushError = null;
  await controller.saveComputer(COMPUTER, 'Successful edit', ORIGIN, KEY);
  assert.equal(state.sessionCloses, 2, 'a successful edit releases the previous client');
  await controller.reconnectComputer(COMPUTER);
  assert.equal(state.sessionCloses, 3, 'a successful explicit reconnect releases the previous client');
  controller.dispose(); controller.dispose();
  assert.equal(state.sessionCloses, 4);
  const count = state.requests.length;
  await assert.rejects(controller.listThreads(COMPUTER, false), /已关闭/);
  assert.equal(state.requests.length, count);
});

test('disposing during authentication closes the candidate and never finishes a binding', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  installBridge(async request => {
    if (request.url.endsWith('/api/auth')) {
      await gate;
      return { body: { token: JWT, expiresIn: 3600 } };
    }
  });
  const controller = await initialized();
  const binding = controller.saveComputer('', 'Company Linux', ORIGIN, KEY);
  await new Promise(resolve => setImmediate(resolve));
  controller.dispose();
  assert.equal(state.sessionCloses, 1);
  release();
  await assert.rejects(binding);
  assert.equal(state.requests.length, 1, 'a late login cannot launch the validation GET');
  assert.equal(state.secrets.size, 0);
  assert.equal(state.preferencesWrites.length, 0);
});

test('disposing during credential lookup cannot resurrect a client or start networking', async () => {
  seed(); installBridge();
  const controller = await initialized();
  let release;
  state.assetQueryGate = new Promise(resolve => { release = resolve; });
  const reading = controller.readThread(COMPUTER, THREAD);
  await new Promise(resolve => setImmediate(resolve));
  controller.dispose();
  release();
  await assert.rejects(reading, /已关闭/);
  assert.equal(state.requests.length, 0);
  assert.equal(state.sessions.length, 0);
});

test('pending controller actions use the selected computer, fresh review state and separate request IDs', async () => {
  seed();
  let pending = { id: 42, method: 'item/commandExecution/requestApproval', kind: 'command',
    summary: 'Synthetic command review', command: 'pwd', cwd: '/synthetic/project',
    canAccept: true, canDecline: true };
  installBridge(request => {
    const path = new URL(request.url).pathname;
    if (path === `/desktop/api/threads/${THREAD}`) {
      return { body: detail({ status: 'needsApproval', pendingRequests: [pending] }) };
    }
    if (path.endsWith('/decisions') || path.endsWith('/answers')) return { body: { accepted: true } };
  });
  const controller = await initialized();
  const command = await controller.readThread(COMPUTER, THREAD);
  await controller.decidePending(COMPUTER, THREAD, command.pendingRequests[0], 'accept', command.controlToken);
  pending = { id: 'synthetic-question', method: 'item/tool/requestUserInput', kind: 'questions',
    summary: 'Synthetic question', canAccept: false, canDecline: false,
    questions: [{ id: 'target', header: 'Target', question: 'Which target?', isOther: false,
      options: [{ label: 'Staging', description: 'Synthetic option' }] }] };
  const question = await controller.readThread(COMPUTER, THREAD);
  await controller.answerPending(COMPUTER, THREAD, question.pendingRequests[0],
    [{ questionId: 'target', answer: 'Staging' }], question.controlToken);
  const actions = state.requests.filter(request => /\/(decisions|answers)$/.test(new URL(request.url).pathname));
  assert.deepEqual(actions.map(request => request.url), [
    `${ORIGIN}/desktop/api/threads/${THREAD}/decisions`, `${ORIGIN}/desktop/api/threads/${THREAD}/answers`
  ]);
  const bodies = actions.map(request => JSON.parse(request.body));
  for (const body of bodies) assert.match(body.requestId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  assert.notEqual(bodies[0].requestId, bodies[1].requestId);
  assert.equal(bodies[0].pendingRequestId, 42);
  assert.equal(bodies[0].decision, 'accept');
  assert.deepEqual(bodies[1].answers, { target: ['Staging'] });
  assert.equal(state.requests.filter(request => new URL(request.url).pathname === `/desktop/api/threads/${THREAD}`).length, 4,
    'each action re-reads its pending state despite an existing reviewed card');
  assert.equal(state.sessions.length, 1);
  assert.equal(writes().length, 0);
  controller.dispose();
});
