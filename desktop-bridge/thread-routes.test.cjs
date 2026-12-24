'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createBridge } = require('./server.cjs');
const { ActionLedger } = require('./action-ledger.cjs');
const { CreationError } = require('./thread-creator.cjs');

async function serve(t, options) {
  const server = createBridge({ authenticate: async req => {
    if (req.headers.authorization !== 'Bearer synthetic') throw new (require('./auth.cjs').AuthError)(401, 'auth_required', 'Login required');
    return { userId: 'test', namespace: 'fixture' };
  }, ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api`;
  return { server, get: (route, headers = { authorization: 'Bearer synthetic' }) => fetch(base + route, { headers }),
    post: (route, value) => fetch(base + route, { method: 'POST', headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' }, body: JSON.stringify(value) }) };
}

test('project choices expose saved projects including empty ones, never infer from history, and remain authenticated', async t => {
  let calls = 0;
  const projects = [{ id: 'project_a', cwd: '/synthetic/a', name: 'Saved', rootPaths: ['/synthetic/a'] },
    { id: 'project_b', cwd: '/synthetic/empty', name: 'Empty', rootPaths: ['/synthetic/empty'] }];
  const { get } = await serve(t, { store: { projects: () => { calls++; return projects; }, list: () => { throw Error('history must not be used as projects'); } } });
  assert.equal((await get('/projects', {})).status, 401); assert.equal(calls, 0);
  const r = await get('/projects'); assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).projects, projects);
  assert.equal(calls, 1);
});

test('plain new conversations use home by default and explicitly opt out of project membership', async t => {
  const rows = new Map(), calls = [];
  const { post } = await serve(t, { defaultCwd: '/synthetic/home', store: { get: id => rows.get(id) },
    creator: { create: async (cwd, options) => {
      calls.push({ cwd, ...options }); const id = randomUUID();
      rows.set(id, { id, cwd, projectId: options.projectId }); return { threadId: id };
    } }, openThread: async () => {} });
  const response = await post('/threads', { requestId: randomUUID(), projectId: null });
  assert.equal(response.status, 200); assert.equal((await response.json()).thread.projectId, null);
  assert.deepEqual(calls, [{ cwd: '/synthetic/home', projectId: null }]);
  assert.equal((await post('/threads', { requestId: randomUUID() })).status, 400);
});

test('project creation persists the selected project and confines canonical directories to its roots', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-creation-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main'), nested = path.join(main, 'nested'), outside = path.join(root, 'main-sibling'), extra = path.join(root, 'extra');
  fs.mkdirSync(nested, { recursive: true }); fs.mkdirSync(outside); fs.mkdirSync(extra);
  fs.symlinkSync(outside, path.join(main, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir'); fs.symlinkSync(nested, path.join(root, 'nested-alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const project = { id: 'project_fixture', name: 'Fixture', cwd: main, rootPaths: [main, extra] };
  const rows = new Map(), calls = [];
  const { post } = await serve(t, { store: { projects: () => [project], get: id => rows.get(id) },
    creator: { create: async (cwd, options) => {
      calls.push({ cwd, ...options }); const id = randomUUID();
      rows.set(id, { id, cwd, projectId: options.projectId }); return { threadId: id };
    } }, openThread: async () => {} });
  for (const cwd of [undefined, nested, extra, path.join(root, 'nested-alias')]) {
    const response = await post('/threads', { requestId: randomUUID(), projectId: project.id, ...(cwd ? { cwd } : {}) });
    assert.equal(response.status, 200); const thread = (await response.json()).thread;
    assert.equal(thread.projectId, project.id); assert.equal(thread.cwd, fs.realpathSync(cwd || main));
  }
  for (const cwd of [outside, path.join(main, 'outside-link'), path.join(root, 'missing')]) {
    const response = await post('/threads', { requestId: randomUUID(), projectId: project.id, cwd });
    assert.equal(response.status, 400); assert.equal((await response.json()).error, 'invalid_directory');
  }
  const invalid = await post('/threads', { requestId: randomUUID(), projectId: 'removed_project' });
  assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error, 'invalid_project');
  assert.equal(calls.length, 4);
});

test('list and detail both carry canonical membership and old backends default to null', async t => {
  const id = randomUUID(), otherId = randomUUID();
  const rows = [{ id, cwd: '/fixture', projectId: 'project_fixture' }, { id: otherId, cwd: '/fixture' }];
  const { get } = await serve(t, { store: { list: () => rows, get: id => rows.find(row => row.id === id),
    history: async id => ({ id, messages: [], totalMessages: 0, revision: 'synthetic' }) }, ipc: { discoverOwner: async () => null } });
  const list = (await (await get('/threads')).json()).threads;
  assert.equal(list[0].projectId, 'project_fixture'); assert.equal(list[1].projectId, null);
  assert.equal((await (await get('/threads/' + id)).json()).projectId, 'project_fixture');
  assert.equal((await (await get('/threads/' + otherId)).json()).projectId, null);
});

test('creation waits for the durable project assignment and keeps an unconfirmed mismatch unknown', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-membership-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = randomUUID(), projectId = 'fixture_project'; let reads = 0, creates = 0, opens = 0;
  const project = { id: projectId, name: 'Fixture', cwd: root, rootPaths: [root] };
  let matchAfterReads = 2;
  const { post } = await serve(t, { store: { projects: () => [project], get: () => {
    reads++; return { id, cwd: root, projectId: reads > matchAfterReads ? projectId : null };
  } }, creator: { create: async () => { creates++; return { threadId: id }; } }, openThread: async () => { opens++; } });
  const accepted = await post('/threads', { requestId: randomUUID(), projectId });
  assert.equal(accepted.status, 200); assert.ok(reads > 2); assert.equal(opens, 1);
  reads = 0; matchAfterReads = Infinity;
  const unknownPayload = { requestId: randomUUID(), projectId };
  const unknown = await post('/threads', unknownPayload);
  assert.equal(unknown.status, 504); assert.equal((await unknown.json()).error, 'result_unknown');
  assert.equal(opens, 1);
  assert.equal((await post('/threads', unknownPayload)).status, 504);
  assert.equal(creates, 2, 'an unknown persisted assignment cannot trigger a duplicate create');
});

test('new empty thread is idempotent across bridge restart and carries no prompt or permission fields', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'new-thread-ledger-'));
  const ledger = new ActionLedger(path.join(root, 'actions.sqlite'));
  t.after(() => { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const id = randomUUID(), requestId = randomUUID(); let creates = 0, opens = 0;
  const rows = new Map();
  const options = { ledger, store: { get: id => rows.get(id) }, creator: { create: async cwd => {
    creates++; assert.equal(cwd, '/synthetic/project');
    rows.set(id, { id, title: '', cwd, archived: 0 }); return { threadId: id, cwd };
  } }, openThread: async value => { opens++; assert.equal(value, id); } };
  let api = await serve(t, options);
  const payload = { cwd: '/synthetic/project', requestId };
  const a = await api.post('/threads', payload); assert.equal(a.status, 200);
  const thread = (await a.json()).thread; assert.equal(thread.id, id); assert.equal(thread.cwd, payload.cwd); assert.equal(thread.status, 'offline');
  assert.equal((await api.post('/threads', payload)).status, 200); assert.equal(creates, 1); assert.equal(opens, 1);
  const conflict = await api.post('/threads', { ...payload, cwd: '/other' }); assert.equal(conflict.status, 409);
  api = await serve(t, options);
  assert.equal((await api.post('/threads', payload)).status, 200); assert.equal(creates, 1);
  assert.equal((await api.post('/threads', { ...payload, requestId: randomUUID(), prompt: 'must never run' })).status, 400);
  assert.equal(creates, 1);
});

test('desktop navigation failure does not erase a saved new-thread receipt or create twice', async t => {
  const id = randomUUID(); let creates = 0;
  const row = { id, title: '', cwd: '/fixture', archived: false };
  const { post } = await serve(t, { store: { get: () => row }, creator: { create: async () => { creates++; return { threadId: id }; } }, openThread: async () => { throw Error('window unavailable'); } });
  const payload = { cwd: '/fixture', requestId: randomUUID() };
  assert.equal((await post('/threads', payload)).status, 200);
  assert.equal((await post('/threads', payload)).status, 200); assert.equal(creates, 1);
});

test('invalid directory and unknown creation responses do not leak process errors or auto-retry', async t => {
  let calls = 0;
  const { post } = await serve(t, { store: { get: () => null }, creator: { create: async () => { calls++; throw new CreationError(400, 'invalid_directory', '电脑目录不存在。'); } } });
  const payload = { cwd: '/missing', requestId: randomUUID() };
  const a = await post('/threads', payload); assert.equal(a.status, 400); assert.equal((await a.json()).error, 'invalid_directory');
  assert.equal((await post('/threads', payload)).status, 400); assert.equal(calls, 1);
});
