'use strict';
// Fake original-owner IPC only; these tests never contact the desktop or model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createBridge } = require('./server.cjs');
const { QueueStore } = require('./queue-store.cjs');
const THREAD = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const TURN = '33333333-3333-4333-8333-333333333333';
const identity = { userId: 1, namespace: 'default' };

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-queue-http-'));
  const queue = new QueueStore(path.join(root, 'queue.sqlite'), { now: options.now || Date.now });
  const controls = { owner: OWNER, settings: { model: 'fake-model', reasoningEffort: 'high' },
    state: { threadRuntimeStatus: { type: 'active' }, turns: [{ turnId: TURN, status: 'inProgress', items: [] }], requests: [] },
    sends: [], steers: [], interrupts: [], sendError: null, invisible: false };
  const ipc = {
    discoverOwner: async () => controls.owner ? { ownerClientId: controls.owner, supportsUntrustedAppInput: true } : null,
    readSnapshot: async () => controls.state,
    readModelSettings: async () => controls.settings,
    startTurnFromUser: async (id, text, options) => {
      controls.sends.push({ id, text, options });
      if (controls.sendError) throw new Error(controls.sendError);
      if (!controls.invisible) {
        controls.state.threadRuntimeStatus = { type: 'active' };
        controls.state.turns.push({ turnId: randomUUID(), status: 'inProgress', items: [{ type: 'userMessage', clientId: options.clientUserMessageId }] });
      }
    },
    steerTurnFromUser: async (id, text, options) => {
      controls.steers.push({ id, text, options });
      if (controls.sendError) throw new Error(controls.sendError);
      if (!controls.invisible) controls.state.turns.at(-1).items.push({ type: 'userMessage', clientId: options.clientUserMessageId });
    },
    interruptFromUser: async (id, options) => {
      controls.interrupts.push({ id, options });
      controls.state.threadRuntimeStatus = { type: 'idle' };
      controls.state.turns.forEach(turn => { turn.status = 'interrupted'; });
      return { ok: true, interruptedTurnId: options.expectedTurnId };
    },
  };
  const store = { get: id => id === THREAD ? { id } : null, list: () => [],
    history: async () => ({ id: THREAD, messages: [], olderCursor: null, totalMessages: 0, revision: 'fake' }) };
  const server = createBridge({ store, ipc, queue, queueIntervalMs: 0, now: options.now || Date.now,
    authenticate: async req => ({ ...identity, userId: Number(req.headers['x-test-user'] || 1) }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); queue.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${THREAD}`;
  const api = {
    controls, queue, server,
    view: async () => (await fetch(base)).json(),
    post: (action, body, userId = 1) => fetch(base + '/' + action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: JSON.stringify(body) }),
    idle: () => { controls.state.threadRuntimeStatus = { type: 'idle' }; controls.state.turns.forEach(turn => { turn.status = 'completed'; }); },
  };
  api.enqueue = async text => {
    const view = await api.view(), requestId = randomUUID();
    const payload = { requestId, text, queueToken: view.queueToken };
    assert.equal((await api.post('queue', payload)).status, 200);
    return { requestId, payload };
  };
  return api;
}

test('running threads get separate queue and interrupt capabilities; stop pauses delayed work and retries once', async t => {
  const f = await fixture(t), view = await f.view();
  assert.equal(view.controlToken, null); assert.equal(view.activeTurnId, TURN);
  assert.ok(view.interruptToken); assert.ok(view.queueToken); assert.notEqual(view.interruptToken, view.queueToken);
  const attempt = await f.post('messages', { requestId: randomUUID(), text: 'wrong token', controlToken: view.queueToken });
  assert.equal(attempt.status, 409); assert.equal(f.controls.sends.length, 0);
  const queued = await f.enqueue('After this task');
  const payload = { requestId: randomUUID(), interruptToken: view.interruptToken };
  assert.equal((await f.post('interrupt', payload)).status, 200);
  assert.equal((await f.post('interrupt', payload)).status, 200);
  assert.deepEqual(f.controls.interrupts, [{ id: THREAD, options: { expectedOwnerClientId: OWNER, expectedTurnId: TURN } }]);
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 0);
  const stopped = await f.view();
  assert.equal(stopped.queue.paused, true); assert.equal(stopped.queue.messages[0].reason, 'stopped');
  assert.equal((await f.post('queue/resume', { requestId: randomUUID(), queueToken: stopped.queueToken })).status, 200);
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 1);
  assert.equal(f.controls.sends[0].options.clientUserMessageId, queued.requestId);
});

test('stale turn tokens cannot interrupt the next task even when the owner remains the same', async t => {
  const f = await fixture(t), view = await f.view();
  f.controls.state.turns[0].turnId = randomUUID();
  const reply = await f.post('interrupt', { requestId: randomUUID(), interruptToken: view.interruptToken });
  assert.equal(reply.status, 409); assert.equal(f.controls.interrupts.length, 0);
  assert.equal(f.queue.control(THREAD).paused, 0, 'a stale stop must not pause the newer task queue');
});

test('computer queue drains FIFO without a phone view and waits for native message confirmation', async t => {
  const f = await fixture(t);
  const first = await f.enqueue('First delayed message'); await f.enqueue('Second delayed message');
  assert.equal((await f.post('queue', first.payload)).status, 200);
  assert.equal(f.queue.pending(THREAD).length, 2);
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 0);
  f.idle(); f.controls.invisible = true;
  await f.server.processQueue(); await f.server.processQueue();
  assert.equal(f.controls.sends.length, 1, 'an accepted reply alone must not release the next queued turn');
  assert.equal(f.queue.pending(THREAD)[0].status, 'sending');
  f.controls.state.turns.push({ turnId: randomUUID(), status: 'completed', items: [{ type: 'userMessage', clientId: first.requestId }] });
  await f.server.processQueue(); await f.server.processQueue();
  assert.equal(f.controls.sends.length, 2);
  assert.deepEqual(f.controls.sends.map(call => call.text), ['First delayed message', 'Second delayed message']);
});

test('queue respects pending approvals and pauses when its original owner or settings change', async t => {
  const f = await fixture(t); await f.enqueue('Keep original settings'); f.idle();
  f.controls.state.requests = [{ id: 'approval', method: 'item/commandExecution/requestApproval', params: { command: 'git status' } }];
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 0);
  f.controls.state.requests = []; f.controls.settings.reasoningEffort = 'low';
  await f.server.processQueue(); assert.equal(f.queue.control(THREAD).reason, 'settings_changed');
  let view = await f.view();
  assert.equal((await f.post('queue/resume', { requestId: randomUUID(), queueToken: view.queueToken })).status, 409);
  f.controls.settings.reasoningEffort = 'high'; view = await f.view();
  assert.equal((await f.post('queue/resume', { requestId: randomUUID(), queueToken: view.queueToken })).status, 200);
  f.controls.owner = randomUUID(); await f.server.processQueue();
  assert.equal(f.queue.control(THREAD).reason, 'owner_changed'); assert.equal(f.controls.sends.length, 0);
  view = await f.view();
  assert.equal((await f.post('queue/resume', { requestId: randomUUID(), queueToken: view.queueToken })).status, 409);
});

test('unknown dispatch pauses persistently, blocks following messages, and cannot be silently resumed', async t => {
  const f = await fixture(t); const first = await f.enqueue('Possibly delivered'); await f.enqueue('Must wait'); f.idle();
  f.controls.sendError = 'desktop-ipc-disconnected';
  await f.server.processQueue(); await f.server.processQueue();
  assert.equal(f.controls.sends.length, 1); assert.equal(f.queue.pending(THREAD)[0].status, 'unknown');
  assert.equal(f.queue.control(THREAD).reason, 'result_unknown');
  const view = await f.view();
  assert.equal(view.queue.paused, true); assert.equal(view.queueToken, null);
  assert.equal((await f.post('queue/remove', { requestId: randomUUID(), queueId: first.requestId }, 2)).status, 409);
  assert.equal((await f.post('queue/remove', { requestId: randomUUID(), queueId: first.requestId })).status, 200);
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 1, 'discarding an unknown entry must not resume the rest');
});

test('unconfirmed queued writes block immediate sends and expire into a durable unknown state', async t => {
  let now = Date.now();
  const f = await fixture(t, { now: () => now }); await f.enqueue('Await native confirmation'); f.idle();
  f.controls.invisible = true; await f.server.processQueue();
  let view = await f.view();
  assert.equal(view.controlToken, null, 'an idle snapshot must not permit another write while the queued start is unconfirmed');
  assert.equal(view.queueToken, null);
  now += 30001; await f.server.processQueue();
  assert.equal(f.queue.pending(THREAD)[0].status, 'unknown');
  assert.equal(f.queue.control(THREAD).reason, 'result_unknown');
  view = await f.view(); assert.equal(view.controlToken, null); assert.equal(view.queue.paused, true);
});

test('an atomic stop remains available during an unknown send and preserves its unresolved message record', async t => {
  const f = await fixture(t); await f.enqueue('Ambiguous start'); f.idle();
  f.controls.sendError = 'desktop-ipc-disconnected'; await f.server.processQueue();
  const nextTurn = randomUUID();
  f.controls.state.threadRuntimeStatus = { type: 'active' };
  f.controls.state.turns.push({ turnId: nextTurn, status: 'inProgress', items: [] });
  const view = await f.view();
  assert.equal(view.controlToken, null); assert.equal(view.queueToken, null); assert.ok(view.interruptToken);
  const reply = await f.post('interrupt', { requestId: randomUUID(), interruptToken: view.interruptToken });
  assert.equal(reply.status, 200);
  assert.deepEqual(f.controls.interrupts[0], { id: THREAD, options: { expectedOwnerClientId: OWNER, expectedTurnId: nextTurn } });
  assert.equal(f.queue.pending(THREAD)[0].status, 'unknown');
  assert.equal(f.queue.control(THREAD).paused, 1);
  assert.equal((await f.view()).controlToken, null, 'stopping must not erase the earlier unknown send');
  await f.server.processQueue(); assert.equal(f.controls.sends.length, 1);
});

test('editing keeps the original queued ID and rejects stale or other-user revisions', async t => {
  const f = await fixture(t); const first = await f.enqueue('Original text'); await f.enqueue('Second text');
  const view = await f.view(), original = view.queue.messages[0];
  assert.match(original.revision, /^[a-f0-9]{64}$/);
  const edit = { requestId: randomUUID(), queueId: first.requestId, revision: original.revision, text: 'Edited text' };
  assert.equal((await f.post('queue/edit', edit, 2)).status, 409);
  edit.requestId = randomUUID();
  assert.equal((await f.post('queue/edit', edit)).status, 200);
  assert.equal((await f.post('queue/edit', edit)).status, 200, 'same action is idempotent');
  const updated = (await f.view()).queue.messages;
  assert.deepEqual(updated.map(m => [m.id, m.text]), [[first.requestId, 'Edited text'], [updated[1].id, 'Second text']]);
  assert.notEqual(updated[0].revision, original.revision);
  assert.equal((await f.post('queue/edit', { ...edit, requestId: randomUUID(), text: 'Stale editor' })).status, 409);
  f.idle(); await f.server.processQueue();
  assert.equal(f.controls.sends[0].text, 'Edited text');
});

test('send now steers the selected queued message without stopping, duplicating or starting another turn', async t => {
  const f = await fixture(t); await f.enqueue('First'); const chosen = await f.enqueue('Change direction now');
  f.controls.invisible = true;
  const view = await f.view(), message = view.queue.messages.find(m => m.id === chosen.requestId);
  const payload = { requestId: randomUUID(), queueId: message.id, revision: message.revision, sendNowToken: view.sendNowToken };
  assert.ok(view.sendNowToken);
  assert.equal((await f.post('queue/send', payload)).status, 200);
  assert.equal((await f.post('queue/send', payload)).status, 200);
  assert.equal(f.controls.steers.length, 1); assert.equal(f.controls.sends.length, 0); assert.equal(f.controls.interrupts.length, 0);
  assert.deepEqual(f.controls.steers[0], { id: THREAD, text: 'Change direction now', options: { expectedOwnerClientId: OWNER, clientUserMessageId: message.id, expectedTurnId: TURN } });
  assert.equal(f.queue.pending(THREAD).find(m => m.id === message.id).status, 'sending');
  assert.equal((await f.post('queue/edit', { requestId: randomUUID(), queueId: message.id, revision: message.revision, text: 'Too late' })).status, 409);
  f.controls.state.turns[0].items.push({ type: 'userMessage', clientId: message.id });
  assert.deepEqual((await f.view()).queue.messages.map(m => m.text), ['First']);
});

test('send now rejects edited messages, changed turns and settings before dispatch', async t => {
  for (const change of ['edit', 'turn', 'settings']) await t.test(change, async () => {
    const f = await fixture(t); await f.enqueue('Bound text');
    const view = await f.view(), item = view.queue.messages[0];
    if (change === 'edit') f.queue.edit(identity, THREAD, item.id, item.revision, 'Changed elsewhere');
    if (change === 'turn') f.controls.state.turns[0].turnId = randomUUID();
    if (change === 'settings') f.controls.settings.model = 'Other';
    assert.equal((await f.post('queue/send', { requestId: randomUUID(), queueId: item.id, revision: item.revision, sendNowToken: view.sendNowToken })).status, 409);
    assert.equal(f.controls.steers.length + f.controls.sends.length, 0);
    assert.equal(f.queue.pending(THREAD)[0].status, 'queued');
  });
});

test('an ambiguous send-now is durable and never automatically resent', async t => {
  const f = await fixture(t); await f.enqueue('May have reached current turn');
  const view = await f.view(), item = view.queue.messages[0]; f.controls.sendError = 'desktop-ipc-disconnected';
  const payload = { requestId: randomUUID(), queueId: item.id, revision: item.revision, sendNowToken: view.sendNowToken };
  assert.equal((await f.post('queue/send', payload)).status, 504);
  assert.equal((await f.post('queue/send', payload)).status, 504);
  assert.equal(f.queue.pending(THREAD)[0].status, 'unknown');
  assert.equal(f.queue.control(THREAD).paused, 1);
  await f.server.processQueue(); assert.equal(f.controls.steers.length, 1);
});

test('send now starts a selected message once when the desktop is already idle', async t => {
  const f = await fixture(t); await f.enqueue('Ready now'); f.idle();
  const view = await f.view(), item = view.queue.messages[0];
  assert.equal((await f.post('queue/send', { requestId: randomUUID(), queueId: item.id, revision: item.revision, sendNowToken: view.sendNowToken })).status, 200);
  assert.equal(f.controls.sends.length, 1); assert.equal(f.controls.steers.length, 0);
});

test('accepted desktop steering receipt reconciles send-now without resending; pending and failed receipts do not', async t => {
  const f = await fixture(t); await f.enqueue('Synthetic steering');
  f.controls.invisible = true;
  const view = await f.view(), item = view.queue.messages[0];
  assert.equal((await f.post('queue/send', { requestId: randomUUID(), queueId: item.id, revision: item.revision, sendNowToken: view.sendNowToken })).status, 200);
  const receipt = { type: 'steeringUserMessage', clientUserMessageId: item.id, status: 'pending' };
  f.controls.state.turns[0].items.push(receipt);
  for (const status of ['pending', 'failed']) {
    receipt.status = status;
    assert.equal((await f.view()).queue.messages[0].status, 'sending');
  }
  receipt.status = 'accepted';
  assert.equal((await f.view()).queue.messages.length, 0);
  assert.equal(f.controls.steers.length, 1);
  assert.ok((await f.view()).sendNowToken);
});

test('a late accepted steering receipt clears an unknown result but does not resume paused work', async t => {
  const f = await fixture(t); const selected = await f.enqueue('Synthetic late receipt'); await f.enqueue('Stay paused');
  const view = await f.view(), item = view.queue.messages[0]; f.controls.sendError = 'desktop-ipc-disconnected';
  assert.equal((await f.post('queue/send', { requestId: randomUUID(), queueId: item.id, revision: item.revision, sendNowToken: view.sendNowToken })).status, 504);
  f.controls.state.turns[0].items.push({ type: 'steeringUserMessage', clientUserMessageId: selected.requestId, status: 'accepted' });
  const after = await f.view();
  assert.equal(after.canControl, true); assert.equal(after.queue.paused, true);
  assert.deepEqual(after.queue.messages.map(m => m.text), ['Stay paused']);
  await f.server.processQueue(); assert.equal(f.controls.steers.length, 1); assert.equal(f.controls.sends.length, 0);
});

test('stop then send waits for idle state and sends one new message, with stop request deduplication', async t => {
  const f = await fixture(t), before = await f.view();
  const stop = { requestId: randomUUID(), interruptToken: before.interruptToken };
  assert.equal((await f.post('interrupt', stop)).status, 200);
  assert.equal((await f.post('interrupt', stop)).status, 200);
  const idle = await f.view(); assert.equal(idle.status, 'idle');
  const send = { requestId: randomUUID(), text: 'After stop', controlToken: idle.controlToken };
  assert.equal((await f.post('messages', send)).status, 200);
  assert.equal((await f.post('messages', send)).status, 200);
  assert.equal(f.controls.interrupts.length, 1); assert.equal(f.controls.sends.length, 1);
});

test('paused queue reconciles a known late receipt without requiring the phone to open that chat', async t => {
  const f = await fixture(t); const selected = await f.enqueue('Synthetic receipt');
  f.queue.markSending(selected.requestId); f.queue.unknown(selected.requestId); f.queue.pause(THREAD, 'result_unknown');
  f.controls.state.turns[0].items.push({ type: 'userMessage', clientId: selected.requestId });
  await f.server.processQueue();
  assert.equal(f.queue.pending(THREAD).length, 0); assert.equal(f.queue.control(THREAD).paused, 1);
  assert.equal(f.controls.sends.length, 0); assert.equal(f.controls.steers.length, 0);
});
