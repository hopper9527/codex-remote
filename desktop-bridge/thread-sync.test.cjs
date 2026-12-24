'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ThreadSync } = require('./thread-sync.cjs');
const a = { userId: 1, namespace: 'a' }, b = { userId: 2, namespace: 'a' };
const reply = (messages, extra = {}) => ({ id: 'thread', messages, pendingRequests: [], controlToken: 'token', ...extra });
test('delta retains ordering, changed replies, removals and current controls', () => {
  const sync = new ThreadSync();
  const first = sync.read(a, 'thread', reply([{ id: 'a', text: 'old' }, { id: 'b', text: 'remove' }]));
  const next = sync.read(a, 'thread', reply([{ id: 'a', text: 'updated' }, { id: 'c', text: 'new' }], { controlToken: 'fresh' }), first.sync.cursor);
  assert.equal(next.sync.mode, 'delta'); assert.deepEqual(next.sync.order, ['a', 'c']);
  assert.deepEqual(next.messages.map(x => x.text), ['updated', 'new']); assert.equal(next.controlToken, 'fresh');
  const same = sync.read(a, 'thread', reply([{ id: 'a', text: 'updated' }, { id: 'c', text: 'new' }], { controlToken: 'newer' }), next.sync.cursor);
  assert.deepEqual(same.messages, []); assert.equal(same.sync.cursor, next.sync.cursor);
});
test('unknown cursors, another identity, expired cache and server restart require snapshots', () => {
  let now = 0; const sync = new ThreadSync({ now: () => now }); const value = reply([{ id: 'a' }]);
  const first = sync.read(a, 'thread', value);
  assert.equal(sync.read(b, 'thread', value, first.sync.cursor).sync.mode, 'snapshot');
  assert.equal(sync.read(a, 'other-thread', value, first.sync.cursor).sync.mode, 'snapshot');
  now = 300001;
  assert.equal(sync.read(a, 'thread', value, first.sync.cursor).sync.mode, 'snapshot');
  assert.equal(new ThreadSync().read(a, 'thread', value, first.sync.cursor).sync.mode, 'snapshot');
});
test('pending questions and queue changes advance the cursor even without a new reply', () => {
  const sync = new ThreadSync(); const first = sync.read(a, 'thread', reply([]));
  const next = sync.read(a, 'thread', reply([], { pendingRequests: [{ id: 'question' }], queue: { paused: true } }), first.sync.cursor);
  assert.notEqual(next.sync.cursor, first.sync.cursor); assert.equal(next.pendingRequests[0].id, 'question');
});
