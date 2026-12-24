'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { ThreadStore } = require('./thread-store.cjs');
const { createBridge } = require('./server.cjs');
const { ActionLedger } = require('./action-ledger.cjs');

const id = '11111111-1111-1111-1111-111111111111';
const ownerId = '22222222-2222-2222-2222-222222222222';
function message(itemId, role, text) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
    id: itemId, type: role === 'user' ? 'UserMessage' : 'AgentMessage', content: [{ type: role === 'user' ? 'text' : 'Text', text }],
  } } }) + '\n';
}

test('desktop shortcut has its own scoped manifest and local PNG icons', async t => {
  let authCalls = 0;
  const server = createBridge({ authenticate: async () => { authCalls++; throw new Error('Static files do not need session access'); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base + '/desktop/');
  assert.match(page.headers.get('content-security-policy'), /manifest-src 'self'/);
  const html = await page.text();
  assert.match(html, /<title>电脑上的 Codex<\/title>/);
  assert.match(html, /rel="manifest" href="\/desktop\/manifest\.webmanifest"/);
  const response = await fetch(base + '/desktop/manifest.webmanifest');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/manifest\+json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const manifest = await response.json();
  assert.equal(manifest.name, 'Codex 远程');
  assert.equal(manifest.short_name, 'Codex 远程');
  for (const key of ['id', 'start_url', 'scope']) assert.equal(manifest[key], '/desktop/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.icons.length, 2);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(value => value.sizes === `${size}x${size}`);
    assert.equal(icon.src, `/desktop/icon-${size}.png`);
    const response = await fetch(base + icon.src);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const image = Buffer.from(await response.arrayBuffer());
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(image.readUInt32BE(16), size); assert.equal(image.readUInt32BE(20), size);
  }
  assert.equal(authCalls, 0);
});

test('history is read-only, paginated, deduplicated, and excludes instruction/tool data', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-history-'));
  fs.mkdirSync(path.join(root, 'sessions'));
  const log = path.join(root, 'sessions', 'test.jsonl');
  fs.writeFileSync(log, message('u1', 'user', 'first') + message('a1', 'assistant', 'draft') +
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'private instruction' }] } }) + '\n' +
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', id: 'r1', summary_text: ['private reasoning'] } } }) + '\n');
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, rollout_path TEXT, history_mode TEXT, source TEXT, has_user_event INTEGER)');
  const insert = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?)');
  insert.run(id, '', 'Work', '/project', 100, 0, log, 'paginated', 'vscode', 1);
  insert.run(randomUUID(), '', 'Child', '/project', 101, 0, log, 'paginated', '{"subagent":{}}', 1);
  db.close();
  const before = fs.readFileSync(path.join(root, 'state_5.sqlite'));
  const store = new ThreadStore({ codexHome: root }); t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.list().length, 1);
  let result = await store.history(id, { limit: 1 });
  assert.deepEqual(result.messages.map(x => x.text), ['draft']);
  assert.equal(result.olderCursor, 1);
  assert.deepEqual((await store.history(id, { before: 1 })).messages.map(x => x.text), ['first']);
  fs.appendFileSync(log, message('a1', 'assistant', 'final') + message('u2', 'user', 'second'));
  result = await store.history(id);
  assert.deepEqual(result.messages.map(x => x.text), ['first', 'final', 'second']);
  const partial = message('a2', 'assistant', 'complete after append');
  fs.appendFileSync(log, partial.slice(0, -8));
  assert.equal((await store.history(id)).totalMessages, 3);
  fs.appendFileSync(log, partial.slice(-8));
  assert.equal((await store.history(id)).messages.at(-1).text, 'complete after append');
  assert.deepEqual(fs.readFileSync(path.join(root, 'state_5.sqlite')), before);
});

test('only authenticated user actions reach the original owner, once; changed state fails closed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-submit-'));
  const ledger = new ActionLedger(path.join(root, 'actions.sqlite'));
  t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let state = { threadRuntimeStatus: { type: 'idle' }, requests: [] };
  let currentOwner = ownerId; let sends = 0; let opens = 0;
  const ipc = {
    discoverOwner: async () => currentOwner ? { ownerClientId: currentOwner, supportsUntrustedAppInput: true } : null,
    readSnapshot: async () => state,
    startTurnFromUser: async (threadId, text, options) => {
      sends++; assert.equal(threadId, id); assert.equal(text, 'human message');
      assert.equal(options.expectedOwnerClientId, ownerId);
    },
  };
  const store = { get: value => value === id ? { id } : null, list: () => [{ id, title: 'Work' }],
    history: async () => ({ id, messages: [], olderCursor: null }) };
  const authenticate = async req => {
      if (req.headers.authorization !== 'Bearer fake') { const e = new (require('./auth.cjs').AuthError)(401, 'auth_required', 'Login'); throw e; }
      return { userId: 1, namespace: 'default' };
    };
  const server = createBridge({ store, ipc, ledger, openThread: async value => { assert.equal(value, id); opens++; }, authenticate });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${id}`;
  const headers = { authorization: 'Bearer fake', 'content-type': 'application/json' };
  assert.equal((await fetch(base)).status, 401);
  let view = await (await fetch(base, { headers })).json();
  assert.ok(view.controlToken); assert.equal(sends, 0);
  const payload = { text: 'human message', requestId: randomUUID(), mode: 'start', controlToken: view.controlToken };
  const post = body => fetch(base + '/messages', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post(payload)).status, 200);
  assert.equal((await post(payload)).status, 200);
  assert.equal(sends, 1, 'retry must not start another model turn');
  const restarted = createBridge({ store, ipc, ledger, authenticate });
  restarted.listen(0, '127.0.0.1'); await once(restarted, 'listening');
  const restartReply = await fetch(`http://127.0.0.1:${restarted.address().port}/desktop/api/threads/${id}/messages`,
    { method: 'POST', headers, body: JSON.stringify(payload) });
  assert.equal(restartReply.status, 200); assert.equal(sends, 1, 'a new bridge instance must not repeat a persisted submission');
  await new Promise(resolve => restarted.close(resolve));
  assert.equal((await post({ ...payload, text: 'different' })).status, 409);
  view = await (await fetch(base, { headers })).json();
  state = { threadRuntimeStatus: { type: 'active' }, requests: [] };
  assert.equal((await post({ ...payload, requestId: randomUUID(), controlToken: view.controlToken })).status, 409);
  assert.equal(sends, 1);
  view = await (await fetch(base, { headers })).json(); assert.equal(view.controlToken, null);
  state = { threadRuntimeStatus: { type: 'idle' }, requests: [] };
  view = await (await fetch(base, { headers })).json(); currentOwner = randomUUID();
  assert.equal((await post({ ...payload, requestId: randomUUID(), controlToken: view.controlToken })).status, 409);
  assert.equal(sends, 1);
  assert.equal((await fetch(base + '/open', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(opens, 1); assert.equal(sends, 1, 'opening must not send a prompt');
  assert.equal((await post({ ...payload, requestId: randomUUID(), method: 'command/exec' })).status, 400);
});

async function fakeActionBridge(t, ipc) {
  const store = { get: value => value === id ? { id } : null, list: () => [{ id, title: 'Work' }],
    history: async () => ({ id, messages: [], olderCursor: null, totalMessages: 0, revision: 'fake' }) };
  const server = createBridge({ store, ipc: {
    discoverOwner: async () => ({ ownerClientId: ownerId, supportsUntrustedAppInput: true }),
    ...ipc,
  }, authenticate: async () => ({ userId: 1, namespace: 'default' }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${id}`;
  const headers = { 'content-type': 'application/json' };
  return {
    view: async () => (await fetch(base, { headers })).json(),
    post: (action, body) => fetch(base + '/' + action, { method: 'POST', headers, body: JSON.stringify(body) }),
  };
}

test('different request IDs and control tokens cannot dispatch concurrent actions on one thread', { timeout: 5000 }, async t => {
  let release; let entered; let sends = 0; let decisions = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const dispatched = new Promise(resolve => { entered = resolve; });
  t.after(() => release());
  const state = { threadRuntimeStatus: { type: 'idle' }, requests: [] };
  const bridge = await fakeActionBridge(t, {
    readSnapshot: async () => state,
    startTurnFromUser: async () => { sends++; entered(); await gate; },
    approveFromUser: async () => { decisions++; },
  });
  const views = await Promise.all([bridge.view(), bridge.view()]);
  assert.ok(views.every(view => view.controlToken));
  assert.notEqual(views[0].controlToken, views[1].controlToken);
  const first = bridge.post('messages', { text: 'first', requestId: randomUUID(), controlToken: views[0].controlToken });
  try {
    await dispatched;
    const second = await bridge.post('messages', { text: 'second', requestId: randomUUID(), controlToken: views[1].controlToken });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error, 'action_in_progress');
    const decision = await bridge.post('decisions', { requestId: randomUUID(), controlToken: views[1].controlToken,
      pendingRequestId: 'approval-1', method: 'item/commandExecution/requestApproval', decision: 'accept' });
    assert.equal(decision.status, 409);
    assert.equal((await decision.json()).error, 'action_in_progress');
    assert.equal(sends, 1); assert.equal(decisions, 0);
  } finally { release(); await first; }
  assert.equal((await first).status, 200);
});

test('command approval must match the content displayed with its control token', async t => {
  const method = 'item/commandExecution/requestApproval';
  const state = { requests: [{ id: 'approval-1', method,
    params: { command: 'git status', cwd: '/project', reason: 'Inspect the working tree', availableDecisions: ['accept', 'decline'] } }] };
  const calls = [];
  const bridge = await fakeActionBridge(t, {
    readSnapshot: async () => state,
    approveFromUser: async (...args) => { calls.push(args); },
  });
  const stale = await bridge.view();
  assert.equal(stale.pendingRequests[0].command, 'git status');
  assert.ok(stale.controlToken);
  state.requests[0].params.command = 'git diff';
  const rejected = await bridge.post('decisions', { requestId: randomUUID(), controlToken: stale.controlToken,
    pendingRequestId: 'approval-1', method, decision: 'accept' });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error, 'request_changed');
  assert.equal(calls.length, 0, 'same pending ID must not approve a different command');
  const fresh = await bridge.view();
  assert.equal(fresh.pendingRequests[0].command, 'git diff');
  const payload = { requestId: randomUUID(), controlToken: fresh.controlToken,
    pendingRequestId: 'approval-1', method, decision: 'accept' };
  assert.equal((await bridge.post('decisions', payload)).status, 200);
  assert.equal((await bridge.post('decisions', payload)).status, 200);
  assert.deepEqual(calls, [[id, { expectedOwnerClientId: ownerId, requestId: 'approval-1', method, decision: 'accept' }]]);
});

test('question answers must match the questions and options displayed with their control token', async t => {
  const question = { id: 'choice', header: 'Action', question: 'Which action?', isOther: false,
    options: [{ label: 'Inspect', description: 'Read the status' }, { label: 'Continue', description: 'Continue work' }] };
  const state = { requests: [{ id: 'question-1', method: 'item/tool/requestUserInput', params: { questions: [question] } }] };
  const calls = [];
  const bridge = await fakeActionBridge(t, {
    readSnapshot: async () => state,
    answerQuestionsFromUser: async (...args) => { calls.push(args); },
  });
  const stale = await bridge.view();
  assert.ok(stale.controlToken);
  question.options[0].description = 'Inspect and alter files';
  const rejected = await bridge.post('answers', { requestId: randomUUID(), controlToken: stale.controlToken,
    pendingRequestId: 'question-1', answers: { choice: ['Inspect'] } });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error, 'request_changed');
  assert.equal(calls.length, 0, 'same question and option IDs must not authorize changed option content');
  const fresh = await bridge.view();
  const payload = { requestId: randomUUID(), controlToken: fresh.controlToken,
    pendingRequestId: 'question-1', answers: { choice: ['Inspect'] } };
  assert.equal((await bridge.post('answers', payload)).status, 200);
  assert.equal((await bridge.post('answers', payload)).status, 200);
  assert.deepEqual(calls, [[id, { expectedOwnerClientId: ownerId, requestId: 'question-1', answers: { choice: ['Inspect'] } }]]);
});
