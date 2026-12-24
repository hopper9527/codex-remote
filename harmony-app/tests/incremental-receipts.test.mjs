import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadCore } from '../scripts/load-core.mjs';
const { BridgeClient, BridgeWriteSafety, cleanup } = await loadCore(); after(cleanup);
const T = '11111111-1111-4111-8111-111111111111', R = '22222222-2222-4222-8222-222222222222';
const E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', cursor = c => E + '.' + c.repeat(64);
const reply = (extra = {}) => ({ id: T, title: 'Fixture', cwd: '/fixture', archived: false, canControl: true,
  status: 'idle', messages: [{ id: 'a', role: 'assistant', text: 'first' }, { id: 'b', role: 'user', text: 'remove' }],
  totalMessages: 2, revision: '1', olderCursor: null, pendingRequests: [], controlToken: 'fresh', ...extra });
function fixture(handler) {
  const calls = [];
  const client = new BridgeClient('https://fixture.test', 'fixture-key', { async request(request) {
    calls.push(request); const url = new URL(request.url);
    if (url.pathname === '/api/auth') return { status: 200, body: JSON.stringify({ token: 'header.fixture.signature', expiresIn: 3600 }) };
    if (url.pathname === '/desktop/api/threads') return { status: 200, body: JSON.stringify({ threads: [], environmentId: E, accountScope: 'a'.repeat(64), capabilities: ['thread-sync-v1', 'action-receipts-v1'] }) };
    const value = await handler(request, url);
    return { status: value.status || 200, body: JSON.stringify(value.body || value) };
  } });
  return { client, calls };
}
test('message deltas apply edits, removal and order while replacing pending state and control tokens', async () => {
  let reads = 0;
  const { client, calls } = fixture(() => ++reads === 1 ? reply({ sync: { mode: 'snapshot', cursor: cursor('a') } }) :
    reply({ revision: '2', messages: [{ id: 'a', role: 'assistant', text: 'updated' }, { id: 'c', role: 'assistant', text: 'new' }],
      sync: { mode: 'delta', baseCursor: cursor('a'), cursor: cursor('b'), order: ['c', 'a'] }, controlToken: 'new-token' }));
  await client.connect(); await client.pollThread(T); const next = await client.pollThread(T);
  assert.deepEqual(next.page.messages.map(x => [x.id, x.text]), [['c', 'new'], ['a', 'updated']]); assert.equal(next.controlToken, 'new-token');
  assert.match(calls.at(-1).url, /wait=10000/); client.close();
});
test('unusable delta bases and missing ordered messages fall back to a fresh full read', async () => {
  for (const invalid of [{ baseCursor: cursor('f'), order: ['a'] }, { baseCursor: cursor('a'), order: ['missing'] }, { baseCursor: cursor('a'), order: ['a', 'a'] }]) {
    let reads = 0;
    const { client, calls } = fixture(() => ++reads === 1 ? reply({ sync: { mode: 'snapshot', cursor: cursor('a') } }) : reads === 2 ?
      reply({ messages: [], sync: { mode: 'delta', cursor: cursor('b'), ...invalid } }) : reply());
    await client.connect(); await client.pollThread(T); assert.equal((await client.pollThread(T)).page.messages.length, 2);
    assert.equal(new URL(calls.at(-1).url).search, ''); assert.equal(reads, 3); client.close();
  }
});
test('a late long poll never overwrites the base of a newer manual refresh', async () => {
  let reads = 0, resolve;
  const { client, calls } = fixture(() => {
    reads++;
    if (reads === 1) return reply({ sync: { mode: 'snapshot', cursor: cursor('a') } });
    if (reads === 2) return new Promise(done => { resolve = done; });
    return reply({ messages: [{ id: 'new', role: 'assistant', text: 'new' }], sync: { mode: 'snapshot', cursor: cursor('c') } });
  });
  await client.connect(); await client.pollThread(T); const late = client.pollThread(T); await new Promise(done => setImmediate(done));
  await client.readThread(T); resolve(reply({ sync: { mode: 'delta', baseCursor: cursor('a'), cursor: cursor('b'), order: ['a', 'b'] }, messages: [] }));
  await late; await client.pollThread(T); assert.match(calls.at(-1).url, new RegExp(encodeURIComponent(cursor('c')))); client.close();
});
test('lost send responses query the exact accepted receipt and never repeat the POST', async () => {
  for (const status of ['accepted', 'pending', 'unknown', 'wrong-request', 'wrong-kind']) {
    const { client, calls } = fixture(request => {
      if (request.url.endsWith('/messages')) throw new Error('fixture response lost');
      if (request.url.includes('/actions/')) return { requestId: status === 'wrong-request' ? T : R, status: status.startsWith('wrong') ? 'accepted' : status,
        kind: status === 'wrong-kind' ? 'interrupt' : 'messages' };
      return reply();
    });
    await client.connect();
    if (status === 'accepted') await client.sendMessage(T, 'fixture', 'displayed', R);
    else await assert.rejects(client.sendMessage(T, 'fixture', 'displayed', R), /未确认/);
    assert.equal(calls.filter(x => x.url.endsWith('/messages')).length, 1);
    assert.equal(calls.filter(x => x.url.endsWith('/actions/' + R)).length, 1);
    assert.equal((await client.readThread(T)).canControl, status === 'accepted'); client.close();
  }
});
test('sharing a verified route preserves unknown locks and refuses replacement during a write', () => {
  const source = new BridgeWriteSafety(), target = new BridgeWriteSafety(); source.uncertain.add(T); source.uncertainVersion = 2;
  const client = new BridgeClient('https://fixture.test', 'key', {}, source);
  target.writes.add(T); assert.throws(() => client.shareSafety(target), /正在提交/);
  target.writes.clear(); client.shareSafety(target); assert.equal(target.uncertain.has(T), true);
  assert.equal(source.uncertain.has(T), true); assert.ok(target.uncertainVersion > 2); client.close();
});
