'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createBridge } = require('./server.cjs');
const { ActionLedger } = require('./action-ledger.cjs');
const { environmentId, accountScope } = require('./environment.cjs');
const { AuthError } = require('./auth.cjs');
const id = randomUUID(), other = randomUUID(), owner = randomUUID();
async function fixture(t, options = {}) {
  const ipc = new EventEmitter(); let subscriptions = 0, closed = 0, sends = 0, state = { threadRuntimeStatus: { type: 'idle' }, requests: [] };
  let messages = [{ id: 'a', role: 'assistant', text: 'first' }, { id: 'b', role: 'user', text: 'remove' }];
  ipc.discoverOwner = async () => ({ ownerClientId: owner, supportsUntrustedAppInput: true });
  ipc.readSnapshot = async () => state;
  ipc.subscribe = async () => { subscriptions++; return { close() { closed++; } }; };
  ipc.startTurnFromUser = async () => { sends++; };
  const row = { id, title: 'Fixture', cwd: '/fixture', archived: false, updatedAt: 1 };
  const store = { get: key => key === id ? row : null, list: () => [row], history: async () => ({ ...row, messages, totalMessages: messages.length, olderCursor: null, revision: JSON.stringify(messages) }) };
  const server = createBridge({ store, ipc, syncWaitMaxMs: 500, authenticate: async req => {
    if (!req.headers.authorization) throw new AuthError(401, 'auth_required', 'Login');
    return { userId: req.headers.authorization, namespace: req.headers['x-fixture-namespace'] || 'test', expiresAt: Date.now() + 60000 };
  }, ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, ipc, base, get: (route, headers = { authorization: 'user-a' }, signal) => fetch(base + '/desktop' + route, { headers, signal }),
    post: (route, body) => fetch(base + '/desktop/api' + route, { method: 'POST', headers: { authorization: 'user-a', 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    setMessages(value) { messages = value; }, setState(value) { state = value; }, stats: () => ({ subscriptions, closed, sends }) };
}
const until = async check => { for (let n = 0; n < 80; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail('fixture condition did not become true'); };

test('environment identity survives restart, rejects damaged identity and does not follow symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-environment-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'private', 'environment-id'); const first = environmentId(file);
  assert.equal(environmentId(file), first); if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.notEqual(accountScope(first, { userId: 'a', namespace: 'one' }), accountScope(first, { userId: 'a', namespace: 'two' }));
  fs.writeFileSync(file, 'damaged'); assert.throws(() => environmentId(file), /invalid-environment/); assert.equal(fs.readFileSync(file, 'utf8'), 'damaged');
  fs.rmSync(file); fs.writeFileSync(path.join(root, 'target'), first); (process.platform === 'win32' ? fs.linkSync : fs.symlinkSync)(path.join(root, 'target'), file);
  assert.throws(() => environmentId(file), /unsafe-environment/);
});

test('public descriptor discloses only protocol and environment; capabilities and cursors remain account scoped', async t => {
  const f = await fixture(t); const descriptor = await (await f.get('/descriptor', {})).json();
  assert.deepEqual(Object.keys(descriptor).sort(), ['environmentId', 'protocol']);
  assert.equal((await f.get('/api/threads/' + id + '?since=&wait=10000', {})).status, 401); assert.equal(f.stats().subscriptions, 0);
  const listA = await (await f.get('/api/threads')).json(), listB = await (await f.get('/api/threads', { authorization: 'user-b' })).json();
  assert.equal(listA.environmentId, descriptor.environmentId); assert.notEqual(listA.accountScope, listB.accountScope);
  assert.deepEqual(listA.capabilities, ['thread-sync-v1'], 'receipts require a durable ledger');
  const first = await (await f.get('/api/threads/' + id + '?since=')).json();
  const otherAccount = await (await f.get('/api/threads/' + id + '?since=' + first.sync.cursor, { authorization: 'user-b' })).json();
  assert.equal(otherAccount.sync.mode, 'snapshot');
});

test('HTTP deltas include fresh controls, message changes, ordering, deletions and a full fallback for unknown cursors', async t => {
  const f = await fixture(t); const route = '/api/threads/' + id;
  const first = await (await f.get(route + '?since=')).json();
  const unchanged = await (await f.get(route + '?since=' + first.sync.cursor)).json();
  assert.equal(unchanged.sync.mode, 'delta'); assert.deepEqual(unchanged.messages, []); assert.notEqual(unchanged.controlToken, first.controlToken);
  f.setMessages([{ id: 'c', role: 'assistant', text: 'new' }, { id: 'a', role: 'assistant', text: 'changed' }]);
  const delta = await (await f.get(route + '?since=' + first.sync.cursor)).json();
  assert.deepEqual(delta.sync.order, ['c', 'a']); assert.deepEqual(delta.messages.map(x => x.text), ['new', 'changed']);
  const reset = await (await f.get(route + '?since=' + randomUUID() + '.' + 'a'.repeat(64))).json(); assert.equal(reset.sync.mode, 'snapshot');
  for (const suffix of ['?since=bad', '?since=&before=0', '?wait=100', '?since=&wait=10001']) assert.equal((await f.get(route + suffix)).status, 400);
  assert.equal((await f.get(route)).status, 200, 'legacy full reads stay supported');
});

test('long polling wakes for pending-state changes and releases listeners and subscriptions after client abort', async t => {
  const f = await fixture(t); const route = '/api/threads/' + id;
  const first = await (await f.get(route + '?since=')).json();
  const waiting = f.get(route + '?since=' + first.sync.cursor + '&wait=10000');
  await until(() => f.ipc.listenerCount('state') === 1);
  f.setState({ threadRuntimeStatus: { type: 'active' }, requests: [] }); f.ipc.emit('state', { conversationId: id });
  const changed = await (await waiting).json(); assert.notEqual(changed.sync.cursor, first.sync.cursor); assert.equal(changed.status, 'running');
  assert.equal(f.stats().subscriptions, f.stats().closed); assert.equal(f.ipc.listenerCount('state'), 0);
  const controller = new AbortController(); const aborted = f.get(route + '?since=' + changed.sync.cursor + '&wait=10000', undefined, controller.signal);
  await until(() => f.ipc.listenerCount('state') === 1); controller.abort(); await assert.rejects(aborted, { name: 'AbortError' });
  await until(() => f.stats().subscriptions === f.stats().closed); assert.equal(f.ipc.listenerCount('state'), 0); assert.equal(f.ipc.listenerCount('disconnected'), 0);
});

test('action receipts bind durable POST results to request, original thread, namespace and account', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-receipts-')), file = path.join(root, 'actions.sqlite');
  const ledger = new ActionLedger(file); t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const f = await fixture(t, { ledger }); const requestId = randomUUID();
  const detail = await (await f.get('/api/threads/' + id)).json();
  assert.equal((await f.post('/threads/' + id + '/messages', { requestId, text: 'fixture-only', controlToken: detail.controlToken })).status, 200);
  const route = '/api/threads/' + id + '/actions/' + requestId;
  assert.deepEqual(await (await f.get(route)).json(), { requestId, status: 'accepted', kind: 'messages' }); assert.equal(f.stats().sends, 1);
  assert.equal((await f.get(route, {})).status, 401);
  for (const headers of [{ authorization: 'user-b' }, { authorization: 'user-a', 'x-fixture-namespace': 'other' }]) assert.equal((await (await f.get(route, headers)).json()).status, 'unknown');
  assert.equal((await (await f.get(route.replace(id, other))).json()).status, 'unknown');
  for (const [name, statusCode] of [['unknown', 504], ['rejected', 409], ['pending', null]]) {
    const request = randomUUID(), key = 'test:user-a:' + request;
    ledger.reserve(key, createHash('sha256').update(name).digest('hex'), { threadId: id, kind: 'answers' });
    if (statusCode) ledger.fail(key, { statusCode, code: 'fixture', message: 'fixture' });
    assert.equal((await (await f.get('/api/threads/' + id + '/actions/' + request)).json()).status, name);
  }
  const fresh = new ActionLedger(file); assert.equal(fresh.get('test:user-a:' + requestId).threadId, id); fresh.close();
});

test('receipt targets are pruned with terminal actions and legacy entries stay unbound', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-receipt-prune-')), file = path.join(root, 'actions.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); let now = 1; const ledger = new ActionLedger(file, { now: () => now });
  const hash = createHash('sha256').update('fixture').digest('hex');
  ledger.reserve('bound', hash, { threadId: id, kind: 'messages' }); ledger.complete('bound', { accepted: true });
  ledger.reserve('legacy', hash); assert.equal(ledger.get('legacy').threadId, undefined);
  now += 8 * 86400000; ledger.reserve('new', hash); assert.equal(ledger.get('bound'), null); ledger.close();
  const inspect = new DatabaseSync(file, { readOnly: true });
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM action_targets').get().count, 0); inspect.close();
});
