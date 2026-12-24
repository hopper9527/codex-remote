import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadCore } from '../scripts/load-core.mjs';

const { BridgeClient, cleanup } = await loadCore();
after(cleanup);
const ORIGIN = 'https://synthetic-computer.example';
const THREAD = '11111111-2222-4333-8444-555555555555';
const REQUEST = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const QUEUE = '22222222-3333-4444-8555-666666666666';
const TURN = '33333333-4444-4555-8666-777777777777';
const JWT = 'synthetic.login.signature';

function summary(overrides = {}) {
  return { id: THREAD, title: 'Synthetic empty conversation', cwd: '/synthetic/project', project: 'project', projectId: '',
    updatedAt: 1, archived: false, canControl: true, status: 'idle', ...overrides };
}
function job(overrides = {}) {
  return { id: QUEUE, text: 'Synthetic delayed input', status: 'queued', reason: null, ...overrides };
}
function detail(overrides = {}) {
  return { ...summary(), activeTurnId: TURN, interruptToken: 'fresh-stop-token', queueToken: 'fresh-queue-token',
    queue: { source: 'bridge', paused: false, messages: [] }, controlToken: 'fresh-control-token',
    pendingRequests: [], messages: [], revision: 'synthetic-revision', olderCursor: null, totalMessages: 0, ...overrides };
}
function reply(body, status = 200) { return { status, body: typeof body === 'string' ? body : JSON.stringify(body) }; }
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
class FakeWire {
  calls = [];
  view = detail();
  projects = [{ id: 'synthetic-project', cwd: '/synthetic/project', name: 'project', rootPaths: ['/synthetic/project'] }];
  created = summary();
  handler = null;
  async request(request) {
    this.calls.push({ ...request });
    const custom = await this.handler?.(request);
    if (custom !== undefined) return custom;
    const path = new URL(request.url).pathname;
    if (path === '/api/auth') return reply({ token: JWT, expiresIn: 3600 });
    if (path === '/desktop/api/projects') return reply({ projects: this.projects });
    if (path === '/desktop/api/threads' && request.method === 'GET') return reply({ threads: [summary()] });
    if (path === '/desktop/api/threads' && request.method === 'POST') return reply({ thread: this.created });
    if (request.method === 'GET' && path === '/desktop/api/threads/' + THREAD) return reply(this.view);
    if (path.endsWith('/open')) return reply({ opened: true });
    if (request.method === 'POST') return reply({ accepted: true });
    throw new Error('Unexpected synthetic request');
  }
  posts() { return this.calls.filter(call => call.method === 'POST' && !call.url.endsWith('/api/auth')); }
  reads() { return this.calls.filter(call => call.method === 'GET'); }
}
function fixture(view = {}) {
  const wire = new FakeWire(); wire.view = detail(view);
  return { wire, client: new BridgeClient(ORIGIN, 'synthetic-connection-key', wire) };
}

test('an unconfirmed desktop opening keeps its specific explanation and never repeats the POST automatically', async () => {
  const { wire, client } = fixture({ status: 'offline', canControl: false, controlToken: null });
  wire.handler = req => req.url.endsWith('/open') ? reply({ error: 'thread_open_pending' }, 503) : undefined;
  await assert.rejects(client.openThread(THREAD), /已请求电脑加载原会话，但尚未连接成功/);
  assert.equal(wire.posts().length, 1);
  await client.readThread(THREAD);
  assert.equal(wire.posts().length, 1, 'reading after a failed opening must not replay it');
  wire.handler = null;
  await client.openThread(THREAD);
  assert.equal(wire.posts().length, 2, 'a later explicit connection attempt remains available');
});

test('explicit stop/send conflicts allow a fresh user attempt, while HTTP 408 remains uncertain', async () => {
  for (const kind of ['interrupt', 'messages']) {
    const { client, wire } = fixture();
    const invoke = id => kind === 'interrupt' ? client.interruptThread(THREAD, 'displayed', id)
      : client.sendMessage(THREAD, 'After stopping', 'displayed', id);
    wire.handler = req => req.url.endsWith('/' + kind) && req.method === 'POST' ? reply({}, 409) : undefined;
    await assert.rejects(invoke(REQUEST), /状态已改变/);
    assert.equal((await client.readThread(THREAD)).canControl, true);
    wire.handler = null;
    await invoke('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff');
    assert.equal(wire.posts().length, 2);
  }
  const f = fixture({ sendNowToken: 'send-now', queue: { source: 'bridge', paused: false, messages: [job({ revision: 'a'.repeat(64) })] } });
  f.wire.handler = req => req.url.endsWith('/queue/send') ? reply({}, 408) : undefined;
  await assert.rejects(f.client.sendQueuedNow(THREAD, f.wire.view.queue.messages[0], REQUEST), /未确认/);
  assert.equal((await f.client.readThread(THREAD)).canControl, false);
  assert.equal(f.wire.posts().length, 1);
});

test('legacy servers without queue or interrupt capability stay readable and cannot receive new action writes', async () => {
  const { wire, client } = fixture();
  delete wire.view.activeTurnId; delete wire.view.interruptToken; delete wire.view.queueToken; delete wire.view.queue;
  const view = await client.readThread(THREAD);
  assert.equal(view.activeTurnId, ''); assert.equal(view.interruptToken, ''); assert.equal(view.queueToken, '');
  assert.equal(view.queue.source, ''); assert.deepEqual(view.queue.messages, []);
  await assert.rejects(client.interruptThread(THREAD, 'stale-stop-token', REQUEST));
  await assert.rejects(client.queueMessage(THREAD, 'Synthetic request', 'stale-queue-token', REQUEST));
  await assert.rejects(client.resumeQueue(THREAD, REQUEST));
  assert.equal(wire.posts().length, 0);
});

test('interrupt refreshes capability but submits the token reviewed by the user, preserving its exact turn binding', async () => {
  const { wire, client } = fixture({ status: 'running', controlToken: null });
  await client.interruptThread(THREAD, 'reviewed-previous-turn-token', REQUEST);
  assert.equal(wire.reads().length, 1);
  assert.equal(wire.posts().length, 1);
  const post = wire.posts()[0];
  assert.equal(post.url, ORIGIN + '/desktop/api/threads/' + THREAD + '/interrupt');
  assert.deepEqual(JSON.parse(post.body), { requestId: REQUEST, interruptToken: 'reviewed-previous-turn-token' });
  assert.ok(!post.body.includes('fresh-stop-token'), 'the next turn token must never replace the displayed token');
});

test('missing interrupt capability, displayed token or active turn and archived records block before POST', async t => {
  for (const [name, overrides, token] of [
    ['display token', {}, ''], ['active turn', { activeTurnId: null }, 'displayed'],
    ['server token', { interruptToken: null }, 'displayed'], ['archive', { archived: true }, 'displayed'],
  ]) await t.test(name, async () => {
    const { wire, client } = fixture(overrides);
    await assert.rejects(client.interruptThread(THREAD, token, REQUEST));
    assert.equal(wire.posts().length, 0);
  });
});

test('queue accepts idle and running states only and keeps the displayed owner-bound queue token', async t => {
  for (const status of ['idle', 'running']) await t.test(status, async () => {
    const { wire, client } = fixture({ status });
    await client.queueMessage(THREAD, 'Synthetic queued requirement', 'reviewed-queue-token', REQUEST);
    assert.equal(wire.reads().length, 1);
    assert.deepEqual(JSON.parse(wire.posts()[0].body), {
      requestId: REQUEST, queueToken: 'reviewed-queue-token', text: 'Synthetic queued requirement'
    });
    assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/queue');
  });
});

test('queue preflight rejects unavailable, archived, pending and unsupported state without poisoning a later valid write', async t => {
  for (const overrides of [
    { status: 'needsApproval' }, { status: 'offline' }, { status: 'connected' }, { canControl: false }, { archived: true },
    { queueToken: null }, { queue: { source: '', paused: false, messages: [] } },
    { pendingRequests: [{ id: 'synthetic-pending', method: 'unsupported' }] },
  ]) await t.test(JSON.stringify(overrides), async () => {
    const { wire, client } = fixture(overrides);
    await assert.rejects(client.queueMessage(THREAD, 'Synthetic text', 'displayed', REQUEST));
    assert.equal(wire.posts().length, 0);
    wire.view = detail();
    await client.queueMessage(THREAD, 'Synthetic text', 'displayed', REQUEST);
    assert.equal(wire.posts().length, 1, 'a known local preflight rejection is safe to correct');
  });
});

test('queue enforces 64 KiB in UTF-8 and requires a displayed token', async t => {
  const atLimit = '中'.repeat(21844) + '😀';
  assert.equal(Buffer.byteLength(atLimit), 65536);
  for (const [name, text, token, accepted] of [
    ['exact bytes', atLimit, 'displayed', true], ['too many bytes', atLimit + 'x', 'displayed', false],
    ['whitespace', ' \n\t', 'displayed', false], ['missing reviewed token', 'text', '', false],
  ]) await t.test(name, async () => {
    const { wire, client } = fixture();
    if (accepted) await client.queueMessage(THREAD, text, token, REQUEST);
    else await assert.rejects(client.queueMessage(THREAD, text, token, REQUEST));
    assert.equal(wire.posts().length, accepted ? 1 : 0);
  });
});

test('queue escaped JSON is capped before posting and does not create an uncertain action', async () => {
  const { wire, client } = fixture();
  await assert.rejects(client.queueMessage(THREAD, 'x' + '\n'.repeat(60000), 'displayed', REQUEST), /数据过大/);
  assert.equal(wire.posts().length, 0);
  await client.queueMessage(THREAD, 'Smaller synthetic request', 'displayed', REQUEST);
  assert.equal(wire.posts().length, 1);
});

test('queue removal reads fresh state and removes only the selected still-queued entry', async () => {
  const { wire, client } = fixture({ queue: { source: 'bridge', paused: true, messages: [job()] } });
  await client.removeQueued(THREAD, QUEUE, REQUEST);
  assert.equal(wire.reads().length, 1);
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { requestId: REQUEST, queueId: QUEUE });
  assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/queue/remove');
});

test('queue removal cannot discard sending, unknown, absent or archived entries', async t => {
  for (const [name, overrides, id] of [
    ['sending', { queue: { source: 'bridge', paused: true, messages: [job({ status: 'sending' })] } }, QUEUE],
    ['unknown', { queue: { source: 'bridge', paused: true, messages: [job({ status: 'unknown' })] } }, QUEUE],
    ['absent', {}, QUEUE], ['archived', { archived: true, queue: { source: 'bridge', paused: true, messages: [job()] } }, QUEUE],
    ['unsafe queue id', {}, '../unsafe'],
  ]) await t.test(name, async () => {
    const { wire, client } = fixture(overrides);
    await assert.rejects(client.removeQueued(THREAD, id, REQUEST));
    assert.equal(wire.posts().length, 0);
  });
});

test('queue resume requires a fresh paused all-queued snapshot and submits its newly read token', async () => {
  const { wire, client } = fixture({ queue: { source: 'bridge', paused: true, messages: [job()] }, queueToken: 'fresh-resume-token' });
  await client.resumeQueue(THREAD, REQUEST);
  assert.equal(wire.reads().length, 1);
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { requestId: REQUEST, queueToken: 'fresh-resume-token' });
  assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/queue/resume');
});

test('queue resume never restarts pending, sending, unknown, unavailable or unpaused work', async t => {
  const base = { queue: { source: 'bridge', paused: true, messages: [job()] } };
  for (const [name, overrides] of [
    ['unpaused', { queue: { source: 'bridge', paused: false, messages: [job()] } }],
    ['sending', { queue: { source: 'bridge', paused: true, messages: [job({ status: 'sending' })] } }],
    ['unknown', { queue: { source: 'bridge', paused: true, messages: [job({ status: 'unknown' })] } }],
    ['no control', { canControl: false }], ['no token', { queueToken: null }], ['archive', { archived: true }],
    ['pending approval', { pendingRequests: [{ id: 'synthetic-pending', method: 'unsupported' }] }],
  ]) await t.test(name, async () => {
    const { wire, client } = fixture({ ...base, ...overrides });
    await assert.rejects(client.resumeQueue(THREAD, REQUEST));
    assert.equal(wire.posts().length, 0);
  });
});

test('malformed queue projections cannot supply action capability', async t => {
  for (const queue of [
    { source: 'bridge', paused: 'yes', messages: [] },
    { source: 'bridge', paused: false, messages: null },
    { source: 'bridge', paused: false, messages: [job({ id: '../bad' })] },
    { source: 'bridge', paused: false, messages: [job({ status: 'sent' })] },
    { source: 'bridge', paused: false, messages: [job({ text: 'x'.repeat(65537) })] },
    { source: 'bridge', paused: false, messages: [job({ reason: 5 })] },
  ]) await t.test('malformed queue', async () => {
    const { wire, client } = fixture({ queue });
    await assert.rejects(client.readThread(THREAD), /待发队列/);
    await assert.rejects(client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST));
    assert.equal(wire.posts().length, 0);
  });
});

function actionCalls(client) {
  const reviewed = { id: 'synthetic-pending', reviewFingerprint: 'synthetic-review' };
  return [
    () => client.queueMessage(THREAD, 'Synthetic text', 'displayed-queue', REQUEST),
    () => client.removeQueued(THREAD, QUEUE, REQUEST),
    () => client.resumeQueue(THREAD, REQUEST),
    () => client.sendMessage(THREAD, 'Synthetic text', 'displayed-control', REQUEST),
    () => client.openThread(THREAD),
    () => client.decidePending(THREAD, reviewed, 'decline', 'displayed-control', REQUEST),
    () => client.answerPending(THREAD, reviewed, [], 'displayed-control', REQUEST),
  ];
}

test('an unknown new-action reply locks continuation writes for that thread and is never automatically replayed', async t => {
  for (const kind of ['interrupt', 'queue', 'queue/remove', 'queue/resume']) await t.test(kind, async () => {
    const { wire, client } = fixture({ queue: { source: 'bridge', paused: true, messages: [job()] } });
    wire.handler = request => {
      if (request.url.endsWith('/' + kind) && request.method === 'POST') throw new Error('Synthetic reply lost after dispatch');
    };
    const call = kind === 'interrupt' ? () => client.interruptThread(THREAD, 'displayed', REQUEST) :
      kind === 'queue' ? () => client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST) :
      kind === 'queue/remove' ? () => client.removeQueued(THREAD, QUEUE, REQUEST) : () => client.resumeQueue(THREAD, REQUEST);
    await assert.rejects(call(), /未确认/);
    assert.equal(wire.posts().length, 1);
    const refreshed = await client.readThread(THREAD);
    assert.equal(refreshed.canControl, false); assert.equal(refreshed.queueToken, '');
    for (const write of actionCalls(client)) await assert.rejects(write(), /未确认/);
    assert.equal(wire.posts().length, 1);
  });
});

test('an explicit exact-turn stop remains available after an unknown write and never clears its existing lock', async t => {
  for (const kind of ['messages', 'queue', 'queue/remove', 'queue/resume', 'interrupt']) await t.test(kind, async () => {
    const { wire, client } = fixture({ queue: { source: 'bridge', paused: true, messages: [job()] } });
    if (kind === 'messages') wire.view.queue.messages = [];
    wire.handler = request => {
      if (request.url.endsWith('/' + kind) && request.method === 'POST') throw new Error('Synthetic lost initial receipt');
    };
    const initial = kind === 'messages' ? () => client.sendMessage(THREAD, 'Synthetic', 'displayed', REQUEST) :
      kind === 'queue' ? () => client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST) :
      kind === 'queue/remove' ? () => client.removeQueued(THREAD, QUEUE, REQUEST) :
      kind === 'queue/resume' ? () => client.resumeQueue(THREAD, REQUEST) : () => client.interruptThread(THREAD, 'displayed', REQUEST);
    await assert.rejects(initial(), /未确认/);
    wire.handler = null;
    wire.view.status = 'running'; wire.view.interruptToken = 'new-preflight-stop-token';
    const beforeStop = await client.readThread(THREAD);
    assert.equal(beforeStop.canControl, false); assert.equal(beforeStop.interruptToken, 'new-preflight-stop-token');
    const stopRequest = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await client.interruptThread(THREAD, 'user-reviewed-original-stop-token', stopRequest);
    assert.equal(wire.posts().length, 2, 'only the explicit stop may add a second POST');
    const stop = wire.posts()[1];
    assert.equal(stop.url, ORIGIN + '/desktop/api/threads/' + THREAD + '/interrupt');
    assert.deepEqual(JSON.parse(stop.body), { requestId: stopRequest, interruptToken: 'user-reviewed-original-stop-token' });
    const afterStop = await client.readThread(THREAD);
    assert.equal(afterStop.canControl, false); assert.equal(afterStop.queueToken, '');
    for (const write of actionCalls(client)) await assert.rejects(write(), /未确认/);
    assert.equal(wire.posts().length, 2, 'a successful stop cannot unlock or replay the earlier ambiguous write');
  });
});

test('a rejected or unknown stop preserves an earlier ambiguous write without retrying either POST', async t => {
  for (const outcome of [409, 'disconnect']) await t.test(String(outcome), async () => {
    const { wire, client } = fixture();
    wire.handler = request => {
      if (request.url.endsWith('/messages') && request.method === 'POST') throw new Error('Synthetic message reply lost');
    };
    await assert.rejects(client.sendMessage(THREAD, 'Synthetic', 'displayed', REQUEST), /未确认/);
    wire.view.status = 'running';
    wire.handler = request => {
      if (request.url.endsWith('/interrupt') && request.method === 'POST') {
        if (outcome === 'disconnect') throw new Error('Synthetic stop reply lost');
        return reply({}, outcome);
      }
    };
    await assert.rejects(client.interruptThread(THREAD, 'reviewed-stop', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'), /未确认/);
    assert.equal(wire.posts().length, 2);
    assert.equal((await client.readThread(THREAD)).canControl, false);
    for (const write of actionCalls(client)) await assert.rejects(write(), /未确认/);
    assert.equal(wire.posts().length, 2);
  });
});

test('an unsuccessful HTTP or malformed action receipt is unknown instead of being replayed', async t => {
  for (const receipt of [{}, { accepted: false }, { accepted: 'true' }, 'not-json', 401, 503]) await t.test(JSON.stringify(receipt), async () => {
    const { wire, client } = fixture();
    wire.handler = request => {
      if (request.url.endsWith('/queue') && request.method === 'POST') return typeof receipt === 'number' ? reply({}, receipt) : reply(receipt);
    };
    await assert.rejects(client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST), /未确认/);
    await assert.rejects(client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST), /未确认/);
    assert.equal(wire.posts().length, 1);
  });
});

test('concurrent interrupt and queue actions cannot post twice while the first preflight is pending', async () => {
  const { wire, client } = fixture();
  const started = deferred(); const finish = deferred();
  wire.handler = async request => {
    if (request.method === 'GET') { started.resolve(); await finish.promise; }
  };
  const first = client.interruptThread(THREAD, 'displayed', REQUEST);
  await started.promise;
  await assert.rejects(client.queueMessage(THREAD, 'Synthetic', 'displayed', REQUEST), /未确认/);
  finish.resolve(); await first;
  assert.equal(wire.posts().length, 1);
});

test('the independent stop cannot race a message whose write is still in flight', async () => {
  const { wire, client } = fixture();
  const started = deferred(); const finish = deferred();
  wire.handler = async request => {
    if (request.url.endsWith('/messages') && request.method === 'POST') { started.resolve(); await finish.promise; }
  };
  const first = client.sendMessage(THREAD, 'Synthetic in-flight message', 'displayed', REQUEST);
  await started.promise;
  await assert.rejects(client.interruptThread(THREAD, 'reviewed-stop', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'), /未确认/);
  assert.equal(wire.posts().length, 1);
  finish.resolve(); await first;
});

test('queued work blocks an immediate message even if the current desktop turn is idle', async () => {
  const { wire, client } = fixture({ queue: { source: 'bridge', paused: false, messages: [job()] } });
  await assert.rejects(client.sendMessage(THREAD, 'Synthetic immediate text', 'displayed', REQUEST));
  assert.equal(wire.posts().length, 0);
});

test('project lists accept bounded desktop projects and retain projects without roots', async t => {
  const { wire, client } = fixture();
  assert.deepEqual(await client.listProjects(), wire.projects);
  assert.equal(wire.reads()[0].url, ORIGIN + '/desktop/api/projects');
  const rootless = fixture();
  rootless.wire.projects = [{ id: 'rootless', name: 'Rootless project', cwd: '', rootPaths: [] }];
  assert.deepEqual(await rootless.client.listProjects(), rootless.wire.projects);
  for (const projects of [
    null, {}, Array.from({ length: 201 }, () => ({ cwd: '/synthetic', name: 'synthetic' })),
    [null], [{ cwd: 'relative', name: 'synthetic' }], [{ cwd: '/bad\npath', name: 'synthetic' }],
    [{ cwd: '/' + 'x'.repeat(4096), name: 'synthetic' }], [{ cwd: '/synthetic', name: 7 }],
  ]) await t.test('invalid project list', async () => {
    const f = fixture(); f.wire.projects = projects;
    await assert.rejects(f.client.listProjects(), /项目列表/);
    assert.equal(f.wire.posts().length, 0);
  });
});

test('a directory-only new conversation explicitly has no project, prompt or model settings', async () => {
  const { wire, client } = fixture();
  assert.deepEqual(await client.createThread('/synthetic/project', REQUEST), summary());
  assert.equal(wire.posts().length, 1);
  const post = wire.posts()[0];
  assert.equal(post.url, ORIGIN + '/desktop/api/threads');
  assert.deepEqual(JSON.parse(post.body), { cwd: '/synthetic/project', projectId: null, requestId: REQUEST });
  assert.equal(wire.reads().length, 0);
});

test('ordinary creation needs no directory and explicitly requests no project', async () => {
  const { wire, client } = fixture();
  wire.created = summary({ cwd: '/synthetic/home', projectId: null });
  const created = await client.createThread('', REQUEST);
  assert.equal(created.cwd, '/synthetic/home');
  assert.equal(created.projectId, '');
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { projectId: null, requestId: REQUEST });
});

test('project creation sends the selected project identity and checks the returned membership', async () => {
  const { wire, client } = fixture();
  wire.created = summary({ projectId: 'selected-project' });
  assert.equal((await client.createThread('/synthetic/project', REQUEST, 'selected-project')).projectId, 'selected-project');
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { cwd: '/synthetic/project', projectId: 'selected-project', requestId: REQUEST });
  const other = fixture();
  other.wire.created = summary({ projectId: 'different-project' });
  await assert.rejects(other.client.createThread('', REQUEST, 'selected-project'), /新建结果未确认/);
  await assert.rejects(other.client.createThread('', REQUEST, 'selected-project'), /未确认/);
  assert.equal(other.wire.posts().length, 1);
});

test('legacy directory guesses and malformed project roots are not presented as desktop projects', async () => {
  for (const projects of [
    [{ name: 'legacy', cwd: '/synthetic/project' }],
    [{ id: 'project', name: 'bad roots', cwd: '/synthetic', rootPaths: [] }],
    [{ id: 'project', name: 'missing primary root', cwd: '/other', rootPaths: ['/synthetic'] }],
    [{ id: 'project', name: 'missing cwd', cwd: '', rootPaths: ['/synthetic'] }],
    [{ id: 'project', name: 'bad roots', cwd: '/synthetic', rootPaths: ['relative'] }],
    [{ id: 'project\nunsafe', name: 'bad id', cwd: '/synthetic', rootPaths: ['/synthetic'] }],
  ]) {
    const { wire, client } = fixture(); wire.projects = projects;
    await assert.rejects(client.listProjects(), /项目列表/);
    assert.equal(wire.posts().length, 0);
  }
});

test('invalid creation directories and request ids are rejected before authentication or any POST', async t => {
  for (const [cwd, request] of [['relative', REQUEST], ['/bad\0path', REQUEST], ['/' + 'x'.repeat(4096), REQUEST], ['/synthetic', '../invalid']]) {
    await t.test('invalid new thread input', async () => {
      const { wire, client } = fixture();
      await assert.rejects(client.createThread(cwd, request));
      assert.equal(wire.calls.length, 0);
    });
  }
});

test('unknown creation outcomes stay locked through reads and never create a second conversation', async t => {
  for (const result of ['disconnect', 401, 503, '{}', 'not-json', { thread: summary({ archived: true }) }, { thread: summary({ id: '../bad' }) }, { thread: summary({ updatedAt: 'not-numeric' }) }]) {
    await t.test(typeof result === 'object' ? 'invalid thread' : String(result), async () => {
      const { wire, client } = fixture();
      wire.handler = request => {
        if (request.method !== 'POST' || !request.url.endsWith('/desktop/api/threads')) return;
        if (result === 'disconnect') throw new Error('Synthetic lost new thread reply');
        return typeof result === 'number' ? reply({}, result) : reply(result);
      };
      await assert.rejects(client.createThread('/synthetic/project', REQUEST), /新建结果未确认/);
      await client.listThreads(false);
      await assert.rejects(client.createThread('/synthetic/project', REQUEST), /未确认/);
      assert.equal(wire.posts().length, 1);
    });
  }
});

test('a confirmed directory rejection never auto-retries and allows an explicit corrected creation', async t => {
  for (const status of [400, 422]) await t.test('HTTP ' + status, async () => {
    const { wire, client } = fixture();
    wire.handler = request => request.method === 'POST' && request.url.endsWith('/desktop/api/threads') ? reply({}, status) : undefined;
    await assert.rejects(client.createThread('/synthetic/missing-project', REQUEST), error => {
      assert.doesNotMatch(error.message, /新建结果未确认/);
      return true;
    });
    assert.equal(wire.posts().length, 1, 'a rejected POST is never retried automatically');
    wire.handler = null;
    await client.createThread('/synthetic/correct-project', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff');
    assert.equal(wire.posts().length, 2, 'only a second explicit creation can submit the corrected directory');
    assert.equal(JSON.parse(wire.posts()[1].body).cwd, '/synthetic/correct-project');
  });
});

test('simultaneous creation requests share a lock rather than issuing duplicate POSTs', async () => {
  const { wire, client } = fixture();
  const dispatched = deferred(); const finish = deferred();
  wire.handler = async request => {
    if (request.method === 'POST' && request.url.endsWith('/desktop/api/threads')) { dispatched.resolve(); await finish.promise; }
  };
  const first = client.createThread('/synthetic/project', REQUEST);
  await dispatched.promise;
  await assert.rejects(client.createThread('/synthetic/project', REQUEST), /未确认/);
  assert.equal(wire.posts().length, 1);
  finish.resolve(); await first;
});

const REVISION = 'a'.repeat(64);
test('editing a queued message keeps its identity and the reviewed content version', async () => {
  const displayed = job({ revision: REVISION });
  const { wire, client } = fixture({ queue: { source: 'bridge', paused: false, messages: [displayed] } });
  await client.editQueued(THREAD, displayed, 'Edited local queue', REQUEST);
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { requestId: REQUEST, queueId: QUEUE, revision: REVISION, text: 'Edited local queue' });
  assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/queue/edit');
});

test('a stale queued editor cannot overwrite a newer queue version or dispatch a changed message', async () => {
  for (const action of ['edit', 'send']) {
    const displayed = job({ revision: REVISION });
    const { wire, client } = fixture({ sendNowToken: 'fresh-send-now', queue: { source: 'bridge', paused: false, messages: [job({ revision: 'b'.repeat(64) })] } });
    await assert.rejects(action === 'edit' ? client.editQueued(THREAD, displayed, 'Stale text', REQUEST) : client.sendQueuedNow(THREAD, displayed, REQUEST), /已变化/);
    assert.equal(wire.posts().length, 0);
  }
});

test('send-now uses its own fresh capability while preserving the selected queued identity', async () => {
  const displayed = job({ revision: REVISION });
  const { wire, client } = fixture({ status: 'running', controlToken: null, sendNowToken: 'current-send-now', queue: { source: 'bridge', paused: false, messages: [displayed] } });
  await client.sendQueuedNow(THREAD, displayed, REQUEST);
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { requestId: REQUEST, queueId: QUEUE, revision: REVISION, sendNowToken: 'current-send-now' });
  assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/queue/send');
});

test('explicit queue conflicts remain editable while ambiguous sends lock further work', async () => {
  const displayed = job({ revision: REVISION });
  const f = fixture({ sendNowToken: 'send-now', queue: { source: 'bridge', paused: false, messages: [displayed] } });
  f.wire.handler = req => req.url.endsWith('/queue/edit') ? reply({ message: '队列已变化' }, 409) : undefined;
  await assert.rejects(f.client.editQueued(THREAD, displayed, 'Edited', REQUEST));
  f.wire.handler = null;
  await f.client.editQueued(THREAD, displayed, 'Edited', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff');
  f.wire.handler = req => { if (req.url.endsWith('/queue/send')) throw new Error('synthetic disconnect'); };
  await assert.rejects(f.client.sendQueuedNow(THREAD, displayed, REQUEST), /未确认/);
  const count = f.wire.posts().length;
  await assert.rejects(f.client.sendQueuedNow(THREAD, displayed, 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa'), /未确认/);
  assert.equal(f.wire.posts().length, count);
});

test('delete preserves the confirmation token the user reviewed and never deletes an active or queued conversation', async () => {
  const { wire, client } = fixture({ canDelete: true, deleteToken: 'newly-read-token' });
  await client.deleteThread(THREAD, 'reviewed-confirmation-token', REQUEST);
  assert.deepEqual(JSON.parse(wire.posts()[0].body), { requestId: REQUEST, deleteToken: 'reviewed-confirmation-token' });
  assert.equal(wire.posts()[0].url, ORIGIN + '/desktop/api/threads/' + THREAD + '/delete');
  for (const state of [{ status: 'running' }, { pendingRequests: [{ id: 'p', method: 'unknown' }] }, { queue: { source: 'bridge', paused: false, messages: [job()] } }]) {
    const f = fixture({ canDelete: true, deleteToken: 'token', ...state });
    await assert.rejects(f.client.deleteThread(THREAD, 'reviewed', REQUEST));
    assert.equal(f.wire.posts().length, 0);
  }
  const missing = fixture(); await assert.rejects(missing.client.deleteThread(THREAD, '', REQUEST)); assert.equal(missing.wire.posts().length, 0);
});
