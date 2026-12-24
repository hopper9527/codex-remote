import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { loadPlatformServices } from '../scripts/load-core.mjs';
const { ClientController, NativeTransport, WireRequest, state, resetMocks, cleanup } = await loadPlatformServices();
after(cleanup); beforeEach(resetMocks);
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T = '11111111-1111-4111-8111-111111111111', E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const scope = 'a'.repeat(64), origins = ['https://primary.test', 'https://backup.test'];
function seed({ pinnedBackup = false, draft = '' } = {}) {
  state.preferences.set('profiles', JSON.stringify([A, B].map((id, i) => ({ id, name: 'Computer route ' + i, address: origins[i], lastConnectedAt: 0 }))));
  state.preferences.set('route-identities-v1', JSON.stringify((pinnedBackup ? [A, B] : [A]).map(profileId => ({ profileId, environmentId: E, accountScope: scope }))));
  if (draft) state.preferences.set('drafts-v1', JSON.stringify({ version: 1, entries: [{ scope: A, threadId: T, text: draft, updatedAt: 1 }] }));
  for (const id of [A, B]) state.secrets.set('codex-remote:' + id, new TextEncoder().encode('fixture-key'));
  state.durablePreferences = new Map(state.preferences);
}
function bridge({ primaryDown = false, environment = E, account = scope, send } = {}) {
  state.handler = async request => {
    const url = new URL(request.url);
    if (primaryDown && url.origin === origins[0]) throw Object.assign(new Error('fixture timeout'), { code: 1007900028 });
    if (url.pathname === '/desktop/descriptor') {
      assert.equal(request.headers.authorization, undefined, 'descriptor must not carry credentials');
      return { body: { protocol: 1, environmentId: environment } };
    }
    if (url.pathname === '/api/auth') return { body: { token: 'header.fixture.signature', expiresIn: 3600 } };
    if (url.pathname === '/desktop/api/threads') return { body: { threads: [], environmentId: environment, accountScope: account, capabilities: ['thread-sync-v1'] } };
    if (url.pathname.endsWith('/messages')) return send ? send(request) : { body: { accepted: true } };
    return { body: { id: T, title: 'Fixture', cwd: '/fixture', archived: false, canControl: true, status: 'idle', messages: [],
      totalMessages: 0, olderCursor: null, revision: '1', pendingRequests: [], controlToken: 'fresh-token' } };
  };
}
async function start() { const client = new ClientController({}); await client.initialize(); return client; }

test('cold primary descriptor failure falls back for the initial list and pins only a matching account', async () => {
  seed(); bridge({ primaryDown: true }); const client = await start();
  try {
    assert.deepEqual(await client.listThreads(A, false), []);
    assert.match(client.routeLabel(A), /备用线路/);
    assert.equal(JSON.parse(state.durablePreferences.get('route-identities-v1')).find(x => x.profileId === B).accountScope, scope);
    assert.equal(state.requests.filter(x => x.method === 'POST' && !x.url.endsWith('/api/auth')).length, 0);
  } finally { client.dispose(); }
});

test('a mismatched descriptor never receives a saved key; a mismatched account never supplies history', async () => {
  for (const mismatch of ['environment', 'account']) {
    resetMocks(); seed(); bridge({ primaryDown: true, ...(mismatch === 'environment' ? { environment: B } : { account: 'b'.repeat(64) }) });
    const client = await start();
    try {
      await assert.rejects(client.listThreads(A, false));
      if (mismatch === 'environment') assert.equal(state.requests.filter(x => x.url.endsWith('/api/auth')).length, 0);
      assert.equal(state.requests.filter(x => x.url.includes('/threads/' + T)).length, 0);
      assert.doesNotMatch(client.routeLabel(A), /备用线路/);
    } finally { client.dispose(); }
  }
});

test('verified history reads negotiate identity before rendering or using incremental sync', async () => {
  seed({ pinnedBackup: true }); bridge({ account: 'b'.repeat(64) }); const client = await start();
  try {
    await assert.rejects(client.readThread(A, T), /身份|账号/);
    assert.equal(state.requests.filter(x => x.url.includes('/threads/' + T)).length, 0);
  } finally { client.dispose(); }
});

test('draft migration survives process recreation and stays scoped to the original computer and thread', async () => {
  seed({ draft: 'unsent draft' }); bridge(); const client = await start();
  await client.listThreads(A, false); await client.flushDrafts(); client.dispose();
  state.preferences = new Map(state.durablePreferences);
  const next = await start();
  try { assert.equal(next.readDraft(A, T), 'unsent draft'); assert.equal(next.readDraft(B, T), ''); }
  finally { next.dispose(); }
});

test('failed draft persistence keeps edits available and a later retry stores only the newest text', async () => {
  seed(); bridge(); const client = await start();
  try {
    client.saveDraft(A, T, 'first'); state.preferencesFlushError = new Error('fixture storage full'); await client.flushDrafts();
    assert.match(client.draftWarning, /尚未保存/); assert.equal(client.readDraft(A, T), 'first');
    client.saveDraft(A, T, 'latest'); state.preferencesFlushError = null; await client.flushDrafts();
    assert.equal(client.draftWarning, '');
    assert.equal(JSON.parse(state.durablePreferences.get('drafts-v1')).entries[0].text, 'latest');
  } finally { client.dispose(); }
});

test('forgetting the active backup restores a usable route and preserves drafts until the last verified route is removed', async () => {
  seed({ pinnedBackup: true }); bridge({ primaryDown: true }); const client = await start();
  try {
    await client.listThreads(A, false); client.saveDraft(A, T, 'keep'); await client.flushDrafts();
    await client.forgetComputer(B); bridge();
    assert.deepEqual(await client.listThreads(A, false), []); assert.equal(client.readDraft(A, T), 'keep');
    await client.forgetComputer(A); await client.flushDrafts();
    assert.equal(JSON.parse(state.durablePreferences.get('drafts-v1')).entries.length, 0);
  } finally { client.dispose(); }
});

test('manual route selection keeps unknown-result locks and the original thread without replaying a message', async () => {
  seed({ pinnedBackup: true }); bridge({ send: () => { throw new Error('fixture response lost'); } }); const client = await start();
  try {
    await client.listThreads(A, false); await assert.rejects(client.sendMessage(A, T, 'fixture', 'displayed'), /未确认/);
    await client.selectRoute(A, B); const detail = await client.readThread(A, T);
    assert.equal(detail.id, T); assert.equal(detail.canControl, false); assert.equal(client.activeRouteId(A), B);
    assert.equal(state.requests.filter(x => x.url.endsWith('/messages')).length, 1);
    assert.equal(client.groupedComputers().length, 1); assert.equal(client.verifiedRoutes(A).length, 2);
  } finally { client.dispose(); }
});

test('route changes cannot close or replace a client while a business write is in flight', async () => {
  let finish; seed({ pinnedBackup: true }); bridge({ send: () => new Promise(done => { finish = done; }) }); const client = await start();
  try {
    await client.listThreads(A, false); const writing = client.sendMessage(A, T, 'fixture', 'displayed');
    while (!finish) await new Promise(done => setImmediate(done));
    const requests = state.requests.length; await assert.rejects(client.selectRoute(A, B), /正在提交/);
    assert.equal(state.requests.length, requests); assert.equal(client.activeRouteId(A), A);
    finish({ body: { accepted: true } }); await writing;
    assert.equal(state.requests.filter(x => x.url.endsWith('/messages')).length, 1);
  } finally { client.dispose(); }
});

test('descriptor probes allow public-network latency while keeping local dead-route checks short', async () => {
  bridge();
  for (const connectIp of ['', '192.168.1.2']) {
    const transport = new NativeTransport(connectIp, true), request = new WireRequest();
    request.origin = origins[0]; request.url = origins[0] + '/desktop/descriptor';
    await transport.request(request);
    assert.equal(state.sessions.at(-1).requestConfiguration.transfer.timeout.transferMs, connectIp ? 2500 : 15000);
    assert.equal(state.requests.at(-1).headers.authorization, undefined); transport.close();
  }
});

test('a full local settings store does not turn a verified backup into a network failure', async () => {
  seed(); bridge({ primaryDown: true }); state.preferencesFlushError = new Error('fixture storage full'); const client = await start();
  try { assert.deepEqual(await client.listThreads(A, false), []); assert.match(client.routeLabel(A), /尚未保存/); }
  finally { client.dispose(); }
});
