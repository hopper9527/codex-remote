'use strict';
// Local HTTP + fake owner only. No real settings or user turns are changed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createBridge } = require('./server.cjs');
const { ActionLedger } = require('./action-ledger.cjs');
const { QueueStore, settingsFingerprint } = require('./queue-store.cjs');
const { ModelUpdateStore } = require('./model-update-store.cjs');
const THREAD = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const identity = { userId: 1, namespace: 'default' };
const models = [
  { id: 'old-model', name: 'Old', description: '', efforts: ['low', 'ultra'], defaultEffort: 'low' },
  { id: 'new-model', name: 'New', description: '', efforts: ['low', 'high'], defaultEffort: 'low' },
];
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-settings-test-'));
  const ledger = new ActionLedger(path.join(root, 'actions.sqlite'));
  const queue = new QueueStore(path.join(root, 'queue.sqlite'));
  let modelUpdates = new ModelUpdateStore(path.join(root, 'model-updates.sqlite'));
  let clock = Date.now();
  const row = { id: THREAD, cwd: '/synthetic', archived: false };
  const control = { owner: OWNER, supported: true,
    settings: { model: 'old-model', reasoningEffort: null, modelProvider: 'custom', mode: 'default', daybreakEnabled: false },
    state: { threadRuntimeStatus: { type: 'active' }, turns: [], requests: [] },
    applied: true, writes: [], fail: null, readFail: false, readMismatch: false };
  const ipc = {
    discoverOwner: async () => control.owner ? { ownerClientId: control.owner, supportsUntrustedAppInput: control.supported } : null,
    readSnapshot: async () => control.state,
    readModelSettings: async (_id, { expectedOwnerClientId } = {}) => {
      if (control.readFail || (expectedOwnerClientId && expectedOwnerClientId !== control.owner)) throw Error('unavailable');
      return structuredClone(control.settings);
    },
    updateModelFromUser: async (id, model, opts) => {
      control.writes.push({ id, model, opts });
      if (control.fail === 'before') throw Error('desktop-ipc-request-timeout');
      if (control.fail === 'owner') throw Error('desktop-owner-changed');
      if (!control.applied) return { applied: false };
      control.settings.model = control.readMismatch ? 'changed-by-desktop' : model;
      control.settings.reasoningEffort = opts.effort;
      if (control.fail === 'after') throw Error('desktop-ipc-request-timeout');
      if (control.fail === 'read') control.readFail = true;
      return { applied: true };
    },
  };
  const store = { get: id => id === THREAD ? row : null,
    history: async () => ({ id: THREAD, messages: [], totalMessages: 0, olderCursor: null, revision: 'v' }) };
  const catalog = { list: async () => { if (control.catalogFail) throw Error('private-error'); return structuredClone(models); } };
  const createServer = () => createBridge({ ipc, store, catalog, ledger, queue, modelUpdates, queueIntervalMs: 0, now: () => clock,
    authenticate: async req => ({ ...identity, userId: Number(req.headers['x-user'] || 1) }) });
  let server = createServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const stop = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  t.after(async () => { await stop(); ledger.close(); queue.close(); modelUpdates.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = () => `http://127.0.0.1:${server.address().port}/desktop/api/threads/${THREAD}`;
  return { control, row, queue, ledger, restart: async () => {
      await stop(); modelUpdates.close(); modelUpdates = new ModelUpdateStore(path.join(root, 'model-updates.sqlite'));
      server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    }, advance: value => { clock += value; },
    get: async () => fetch(base() + '/model-settings'),
    view: async () => (await fetch(base() + '/model-settings')).json(),
    thread: async () => (await fetch(base())).json(),
    post: (body, user = 1) => fetch(base() + '/model-settings', { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: JSON.stringify(body) }) };
}
async function select(f, overrides = {}) {
  const view = await f.view();
  return { requestId: randomUUID(), updateToken: view.updateToken, model: 'new-model', ...overrides };
}
test('reads actual model and directory without exposing provider or raw settings', async t => {
  const f = await fixture(t), view = await f.view();
  assert.deepEqual(Object.keys(view).sort(), ['canUpdate', 'effort', 'model', 'models', 'reason', 'updateToken']);
  assert.equal(view.model, 'old-model'); assert.equal(view.effort, ''); assert.equal(view.canUpdate, true);
  assert.deepEqual(view.models, models); assert.ok(view.updateToken); assert.equal(f.control.writes.length, 0);
});
test('running model switch is a next-turn-only write, preserves provider, and is durably idempotent', async t => {
  const f = await fixture(t), body = await select(f);
  const response = await f.post(body); assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: true, model: 'new-model', effort: '' });
  assert.equal((await f.post(body)).status, 200); assert.equal(f.control.writes.length, 1);
  assert.deepEqual(f.control.writes[0], { id: THREAD, model: 'new-model', opts: {
    expectedOwnerClientId: OWNER, expectedModel: 'old-model', expectedEffort: null, effort: null } });
  assert.equal(f.control.settings.modelProvider, 'custom'); assert.equal(f.control.state.threadRuntimeStatus.type, 'active');
  const record = f.ledger.get(`default:1:${body.requestId}`);
  assert.deepEqual(record.result, { accepted: true });
});
test('keeps a supported effort and chooses actual model default if old effort is unsupported', async t => {
  const f = await fixture(t); f.control.settings.reasoningEffort = 'high';
  assert.equal((await f.post(await select(f))).status, 200); assert.equal(f.control.settings.reasoningEffort, 'high');
  f.control.settings.model = 'old-model'; f.control.settings.reasoningEffort = 'ultra';
  assert.equal((await f.post(await select(f))).status, 200); assert.equal(f.control.settings.reasoningEffort, 'low');
});
test('rejects a changed owner, changed full settings, expired token and token from another identity', async t => {
  const f = await fixture(t);
  let body = await select(f); f.control.owner = randomUUID();
  assert.equal((await f.post(body)).status, 409); f.control.owner = OWNER;
  body = await select(f); f.control.settings.daybreakEnabled = true;
  assert.equal((await f.post(body)).status, 409);
  body = await select(f); f.advance(120001); assert.equal((await f.post(body)).status, 409);
  body = await select(f); assert.equal((await f.post(body, 2)).status, 409);
  assert.equal(f.control.writes.length, 0);
});
test('only permits returned models and rejects overrides of permissions, provider or effort', async t => {
  const f = await fixture(t);
  for (const extra of [{ model: 'invented-model' }, { permissions: 'all' }, { provider: 'other' }, { effort: 'ultra' }])
    assert.equal((await f.post(await select(f, extra))).status, 400);
  assert.equal(f.control.writes.length, 0);
});
test('returns a blocked view and rechecks pending input or bridge queue after the view', async t => {
  const f = await fixture(t), body = await select(f);
  f.control.state.requests = [{ id: 'approval', method: 'pending' }];
  let view = await f.view(); assert.equal(view.canUpdate, false); assert.equal(view.updateToken, ''); assert.match(view.reason, /待确认/);
  assert.equal((await f.post(body)).status, 409); f.control.state.requests = [];
  const next = await select(f);
  f.queue.enqueue(identity, { id: randomUUID(), threadId: THREAD, ownerClientId: OWNER, settingsHash: settingsFingerprint(f.control.settings), text: 'synthetic queued text' });
  view = await f.view(); assert.equal(view.canUpdate, false); assert.match(view.reason, /待发/);
  assert.equal((await f.post(next)).status, 409); assert.equal(f.control.writes.length, 0);
});
test('atomic desktop condition conflicts are explicit rejection without a retry', async t => {
  const f = await fixture(t); f.control.applied = false;
  const body = await select(f); assert.equal((await f.post(body)).status, 409);
  assert.equal((await f.post(body)).status, 409); assert.equal(f.control.writes.length, 1);
  assert.equal((await f.view()).canUpdate, true);
});
test('unknown pre-apply result blocks sends and remains blocked until the exact setting is observed', async t => {
  const f = await fixture(t); f.control.fail = 'before'; const body = await select(f);
  assert.equal((await f.post(body)).status, 504);
  let view = await f.view(); assert.equal(view.canUpdate, false); assert.equal((await f.thread()).canControl, false);
  assert.equal((await f.post(body)).status, 504); assert.equal(f.control.writes.length, 1);
  f.control.settings.model = 'new-model';
  view = await f.view(); assert.equal(view.canUpdate, true); assert.equal(f.control.writes.length, 1);
});
test('lost acknowledgement is reconciled by an owner read with no model replay', async t => {
  const f = await fixture(t); f.control.fail = 'after';
  const body = await select(f); assert.equal((await f.post(body)).status, 504);
  const view = await f.view(); assert.equal(view.model, 'new-model'); assert.equal(view.canUpdate, true);
  assert.equal((await f.post(body)).status, 504); assert.equal(f.control.writes.length, 1);
});
test('accepted write with an unavailable readback cannot be reported as success', async t => {
  const f = await fixture(t); f.control.fail = 'read';
  assert.equal((await f.post(await select(f))).status, 504);
  f.control.readFail = false;
  assert.equal((await f.view()).model, 'new-model'); assert.equal(f.control.writes.length, 1);
});
test('a different readback is explicit conflict and never a success claim', async t => {
  const f = await fixture(t); f.control.readMismatch = true;
  assert.equal((await f.post(await select(f))).status, 409);
  assert.equal((await f.view()).model, 'changed-by-desktop'); assert.equal(f.control.writes.length, 1);
});
test('catalogue failures, archived threads and unsupported input capability do not dispatch a write', async t => {
  const f = await fixture(t); f.control.catalogFail = true;
  assert.equal((await f.get()).status, 503); f.control.catalogFail = false;
  f.row.archived = true; let view = await f.view(); assert.equal(view.canUpdate, false);
  assert.equal((await f.post({ requestId: randomUUID(), updateToken: '', model: 'new-model' })).status, 409);
  f.row.archived = false; f.control.supported = false; view = await f.view(); assert.equal(view.canUpdate, false);
  assert.equal(f.control.writes.length, 0);
});

test('restart restores unknown model barrier and only the original owner read can reconcile it', async t => {
  const f = await fixture(t); f.control.fail = 'before'; const body = await select(f);
  assert.equal((await f.post(body)).status, 504);
  await f.restart();
  assert.equal((await f.view()).canUpdate, false);
  assert.equal((await f.thread()).canControl, false);
  assert.equal((await f.post(body)).status, 504);
  assert.equal(f.control.writes.length, 1);
  f.control.settings.model = 'new-model'; f.control.owner = randomUUID();
  assert.equal((await f.view()).canUpdate, false, 'a different owner cannot resolve the pending write');
  f.control.owner = OWNER;
  assert.equal((await f.view()).canUpdate, true);
  await f.restart();
  assert.equal((await f.view()).canUpdate, true);
  assert.equal(f.control.writes.length, 1);
});
