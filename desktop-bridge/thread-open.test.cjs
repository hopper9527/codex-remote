'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge } = require('./server.cjs');
const { ActionLedger } = require('./action-ledger.cjs');

async function fixture(t, options = {}) {
  const id = randomUUID(), ownerId = randomUUID();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-open-'));
  const ledger = new ActionLedger(path.join(root, 'actions.sqlite'));
  t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let opened = 0, reads = 0;
  const server = createBridge({
    authenticate: async () => ({ userId: 'synthetic', namespace: 'isolated' }), ledger,
    store: { get: value => value === id ? { id, archived: false } : null,
      history: async () => ({ id, messages: [], totalMessages: 0, revision: 'fixture' }) },
    ipc: { discoverOwner: async () => (++reads >= (options.readyAfter ?? 3) ? { ownerClientId: ownerId, supportsUntrustedAppInput: true } : null),
      readSnapshot: async () => ({ threadRuntimeStatus: { type: 'idle' }, requests: [] }) },
    openThread: async value => { assert.equal(value, id); opened++; },
    openReadyTimeoutMs: 75, openPollIntervalMs: 5,
    ...options.bridge,
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${id}`;
  return { post: body => fetch(base + '/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    counts: () => ({ opened, reads }) };
}

test('opening waits for the original desktop owner and a usable snapshot', async t => {
  const f = await fixture(t);
  const r = await f.post({ requestId: randomUUID() });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { opened: true });
  assert.ok(f.counts().reads >= 3);
  assert.equal(f.counts().opened, 1);
});

test('a successful URL dispatch alone is not reported as an established connection', async t => {
  const f = await fixture(t, { readyAfter: Infinity });
  const r = await f.post({ requestId: randomUUID() });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'thread_open_pending');
  assert.equal(f.counts().opened, 1);
});

test('concurrent connection requests share one desktop opening without starting a turn', async t => {
  const f = await fixture(t, { readyAfter: 5 });
  const replies = await Promise.all([f.post({ requestId: randomUUID() }), f.post({ requestId: randomUUID() })]);
  assert.ok(replies.every(r => r.status === 200));
  assert.equal(f.counts().opened, 1);
});

test('a loaded owner without a snapshot remains unavailable', async t => {
  const f = await fixture(t, { bridge: { ipc: {
    discoverOwner: async () => ({ ownerClientId: randomUUID(), supportsUntrustedAppInput: true }),
    readSnapshot: async () => { throw new Error('Synthetic unavailable state'); },
  } } });
  const r = await f.post({ requestId: randomUUID() });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'thread_open_pending');
});
