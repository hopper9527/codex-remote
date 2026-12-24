'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { WindowsThreads } = require('./local-threads.cjs');
const { findBinary } = require('./paths.cjs');
const { ThreadStore } = require('../desktop-bridge/thread-store.cjs');
const { createBridge } = require('../desktop-bridge/server.cjs');
const { ActionLedger } = require('../desktop-bridge/action-ledger.cjs');

// Real desktop-bundled executable, temporary profile, loopback model fixture.
// Never inherit the user's Codex configuration, authentication or projects.
const windows = process.platform === 'win32' ? test : test.skip;
windows('Windows app-server creates a thread, accepts an isolated turn and forks saved history without resuming it', { timeout: 80000 }, async t => {
  const binary = findBinary();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-本地对话-'));
  const home = path.join(root, 'profile'), cwd = path.join(root, '临时 项目');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const requests = [];
  const model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end();
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length > 1) { res.flushHeaders(); return; }
    const msg = { type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed',
      content: [{ type: 'output_text', text: '测试通过', annotations: [] }] };
    for (const event of [
      { type: 'response.created', response: { id: 'resp_fixture' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...msg, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: msg.id, delta: '测试通过' },
      { type: 'response.output_item.done', output_index: 0, item: msg },
      { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [msg] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model = "gpt-5"', 'model_provider = "fixture"', '[model_providers.fixture]', 'name = "Local test only"',
    'base_url = "http://127.0.0.1:' + model.address().port + '/v1"', 'wire_api = "responses"',
    'requires_openai_auth = false', 'supports_websockets = false',
  ].join('\n'));
  const ipc = new WindowsThreads({ binary, codexHome: home, allowUserActions: true, spawnProcess(command, args, options) {
    const { SystemRoot, PATH, TEMP, TMP, ComSpec, PATHEXT } = process.env;
    options.env = { SystemRoot, PATH, TEMP, TMP, ComSpec, PATHEXT, USERPROFILE: root, HOME: root, APPDATA: root,
      LOCALAPPDATA: root, CODEX_HOME: home, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
    return require('node:child_process').spawn(command, args, options);
  } });
  let store, server, ledger;
  t.after(async () => {
    if (server) { server.closeAllConnections(); server.close(); }
    store?.close(); ledger?.close();
    const closing = [...ipc.workers.values()].map(w => once(w.child, 'close'));
    ipc.close();
    await Promise.all(closing);
    model.closeAllConnections(); model.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  });
  const { threadId } = await ipc.create(cwd);
  store = new ThreadStore({ codexHome: home });
  for (let i = 0; i < 40 && !store.get(threadId); i++) await delay(100);
  assert.ok(store.get(threadId));
  ledger = new ActionLedger(path.join(root, 'state', 'actions.sqlite'));
  server = createBridge({ store, ipc, creator: ipc, ledger, authenticate: async () => ({ userId: 1, namespace: 'fixture' }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/desktop/api/threads/' + threadId;
  const read = async () => (await fetch(base)).json();
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body) });
  const initial = await read();
  assert.equal(initial.canControl, true, initial.message);
  assert.ok(initial.localThread);
  const wrongOwner = { expectedOwnerClientId: randomUUID(), clientUserMessageId: randomUUID() };
  await assert.rejects(ipc.startTurnFromUser(threadId, '不发送', wrongOwner), /owner-changed/);
  assert.equal(requests.length, 0);
  const action = { requestId: randomUUID(), controlToken: initial.controlToken, text: '这是本机的隔离测试' };
  const response = await post('/messages', action);
  assert.equal(response.status, 200, await response.text());
  assert.equal((await post('/messages', action)).status, 200);
  for (let i = 0; i < 100 && (await read()).status === 'running'; i++) await delay(100);
  const after = await read();
  assert.equal(requests.length, 1);
  assert.ok(after.messages.some(m => m.role === 'assistant' && m.text === '测试通过'));
  const branch = { mode: 'fork', requestId: randomUUID() };
  const fork = await post('/branch', branch);
  const created = await fork.json();
  assert.equal(fork.status, 200, created.message);
  const newId = created.thread.id;
  assert.notEqual(newId, threadId);
  assert.equal((await (await post('/branch', branch)).json()).thread.id, newId);
  assert.ok(ipc.workers.has(newId));
  assert.equal((await post('/branch', { mode: 'new', cwd: cwd, requestId: randomUUID() })).status, 400);
  assert.equal(requests.length, 1);
  const branchRead = async () => (await fetch(base.replace(threadId, newId))).json();
  const branchState = await branchRead();
  assert.ok(branchState.messages.some(m => m.text === '测试通过'));
  const start = await fetch(base.replace(threadId, newId) + '/messages', { method: 'POST',
    body: JSON.stringify({ requestId: randomUUID(), controlToken: branchState.controlToken, text: '等待停止' }) });
  assert.equal(start.status, 200);
  for (let i = 0; i < 50 && requests.length < 2; i++) await delay(100);
  const running = await branchRead();
  assert.ok(running.canInterrupt && running.interruptToken);
  const stop = await fetch(base.replace(threadId, newId) + '/interrupt', { method: 'POST',
    body: JSON.stringify({ requestId: randomUUID(), interruptToken: running.interruptToken }) });
  assert.equal(stop.status, 200, await stop.text());
  for (let i = 0; i < 40 && (await branchRead()).status === 'running'; i++) await delay(100);
  assert.equal((await branchRead()).status, 'idle');
  assert.equal(requests.length, 2);
  assert.equal((await read()).status, 'idle');
});
