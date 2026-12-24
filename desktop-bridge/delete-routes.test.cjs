'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ActionLedger } = require('./action-ledger.cjs');
const { createBridge } = require('./server.cjs');
const THREAD = '11111111-2222-4333-8444-555555555555';
const OWNER = '22222222-3333-4444-8555-666666666666';
async function fixture(t, { durable = false } = {}) {
  const state = { row: { id: THREAD, title: 'Synthetic conversation', cwd: '/synthetic/project', updated_at: 1, archived: false },
    exists: true, owner: OWNER, discoveryError: false, snapshotError: false, queue: [], deletions: [], deleteError: false,
    native: { threadRuntimeStatus: { type: 'idle' }, turns: [], requests: [] } };
  const ipc = { discoverOwner: async () => { if (state.discoveryError) throw Error('synthetic discovery error'); return state.owner ? { ownerClientId: state.owner, supportsUntrustedAppInput: true } : null; },
    readSnapshot: async () => { if (state.snapshotError) throw Error('synthetic snapshot error'); return state.native; } };
  const store = { get: id => id === THREAD && state.exists ? { ...state.row } : null, list: () => state.exists ? [state.row] : [],
    history: async () => ({ id: THREAD, cwd: state.row.cwd, title: state.row.title, archived: state.row.archived, messages: [], totalMessages: 0, olderCursor: null, revision: 'synthetic' }) };
  const queue = { pending: () => state.queue, list: () => ({ source: 'bridge', paused: false, messages: state.queue }) };
  const manager = { delete: async id => { state.deletions.push(id); if (state.deleteError) throw Error('synthetic unknown'); state.exists = false; return { deleted: true }; } };
  let ledger = null;
  if (durable) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hapi-delete-ledger-'));
    ledger = new ActionLedger(path.join(root, 'actions.sqlite'));
    t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  }
  const server = createBridge({ store, ipc, queue, manager, ledger, queueIntervalMs: 0, authenticate: async req => ({ namespace: 'default', userId: Number(req.headers['x-user'] || 1) }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${THREAD}`;
  return { state, view: async () => (await fetch(base)).json(), post: (body, userId = 1) => fetch(base + '/delete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': userId }, body: JSON.stringify(body) }) };
}

test('explicit deletion uses a reviewed capability and idempotent retries after the row disappears do not delete twice', async t => {
  const f = await fixture(t); const view = await f.view(); assert.equal(view.canDelete, true); assert.ok(view.deleteToken);
  const body = { requestId: randomUUID(), deleteToken: view.deleteToken };
  assert.equal((await f.post(body)).status, 200);
  assert.equal((await f.post(body)).status, 200);
  assert.deepEqual(f.state.deletions, [THREAD]); assert.equal(f.state.exists, false);
  assert.equal((await f.post({ ...body, requestId: randomUUID() })).status, 404);
});

test('successful deletion persists its result in the production ledger and replays without a second deletion', async t => {
  const f = await fixture(t, { durable: true }); const view = await f.view();
  const body = { requestId: randomUUID(), deleteToken: view.deleteToken };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await f.post(body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true, deleted: true });
  }
  assert.deepEqual(f.state.deletions, [THREAD]);
});

test('changed content, runtime, queues or identity invalidate deletion before the official operation', async t => {
  for (const change of ['content', 'active', 'pending', 'queue', 'owner', 'user']) await t.test(change, async t => {
    const f = await fixture(t); const view = await f.view();
    if (change === 'content') f.state.row.updated_at++;
    if (change === 'active') f.state.native.threadRuntimeStatus.type = 'active';
    if (change === 'pending') f.state.native.requests = [{ id: 'approval', method: 'unsupported' }];
    if (change === 'queue') f.state.queue = [{ id: randomUUID(), status: 'queued', text: 'Synthetic pending' }];
    if (change === 'owner') f.state.owner = randomUUID();
    assert.equal((await f.post({ requestId: randomUUID(), deleteToken: view.deleteToken }, change === 'user' ? 2 : 1)).status, 409);
    assert.equal(f.state.deletions.length, 0);
  });
});

test('an unavailable discovery or snapshot is not mistaken for a safely offline conversation', async t => {
  for (const phase of ['discovery', 'snapshot']) await t.test(phase, async t => {
    const f = await fixture(t); f.state[phase === 'discovery' ? 'discoveryError' : 'snapshotError'] = true;
    const view = await f.view(); assert.equal(view.canDelete, false); assert.equal(view.deleteToken, null);
    assert.equal((await f.post({ requestId: randomUUID(), deleteToken: 'forged' })).status, 409);
    assert.equal(f.state.deletions.length, 0);
  });
});

test('archived and offline conversations can be truly deleted, while unconfirmed deletion never retries', async t => {
  const f = await fixture(t); f.state.owner = null; f.state.row.archived = true;
  const view = await f.view(); assert.equal(view.canDelete, true);
  f.state.deleteError = true;
  const body = { requestId: randomUUID(), deleteToken: view.deleteToken };
  assert.equal((await f.post(body)).status, 504); assert.equal((await f.post(body)).status, 504);
  assert.equal(f.state.deletions.length, 1); assert.equal(f.state.exists, true);
});

test('latest completed reply stays visible while its rollout write is pending', async t => {
  const f = await fixture(t); f.state.native.turns = [{ status: 'completed', items: [
    { id: 'user-latest', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic question' }] },
    { id: 'assistant-latest', type: 'agentMessage', text: 'Completed before disk flush', phase: 'final_answer' },
  ] }];
  const first = await f.view(); assert.deepEqual(first.messages.map(m => m.text), ['Synthetic question', 'Completed before disk flush']);
  f.state.native.turns[0].items[1].text += ' updated';
  const next = await f.view(); assert.notEqual(next.revision, first.revision); assert.match(next.messages.at(-1).text, /updated$/);
});

test('recent completed replies follow canonical island order rather than entity insertion order', async t => {
  const f = await fixture(t);
  const turn = text => ({ status: 'completed', items: [{ id: text, type: 'agentMessage', text, phase: 'final_answer' }] });
  f.state.native.turnHistory = { kind: 'canonical', history: {
    entitiesByKey: { newest: turn('newest'), middle: turn('middle'), oldest: turn('oldest') },
    islands: [{ entries: [{ value: 'oldest' }, { value: 'middle' }, { value: 'newest' }] }],
  } };
  const view = await f.view();
  assert.deepEqual(view.messages.map(message => message.text), ['middle', 'newest']);
});
