import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadCore } from '../scripts/load-core.mjs';

const { BridgeClient, normalizeAddress, canSend, validThreadId, cleanup } = await loadCore();
after(cleanup);

const THREAD = '11111111-2222-3333-4444-555555555555';
const REQUEST = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = '22222222-3333-4444-5555-666666666666';
const ORIGIN = 'https://computer.example';
const JWT = 'header.payload.signature';

function summary(overrides = {}) {
  return {
    id: THREAD, title: 'Synthetic work', cwd: '/test/project', project: 'project',
    updatedAt: 123, archived: false, canControl: true, status: 'connected', ...overrides
  };
}

// Matches desktop-bridge/server.cjs and thread-store.cjs. No real thread is read.
function detail(overrides = {}) {
  return {
    id: THREAD, title: 'Synthetic work', cwd: '/test/project', archived: false,
    messages: [
      { id: 'line-1', role: 'user', text: 'Synthetic question', timestamp: null, phase: null },
      { id: 'answer', role: 'assistant', text: 'Synthetic response', timestamp: '2026-10-20T00:00:00Z', phase: 'final_answer' }
    ],
    olderCursor: null, totalMessages: 2, revision: 'fake-revision',
    canControl: true, status: 'idle', pendingRequests: [], controlToken: 'fresh-owner-token',
    ...overrides
  };
}

function response(body, status = 200) {
  return { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

class FakeTransport {
  calls = [];
  constructor(handler = () => undefined) { this.handler = handler; }
  async request(input) {
    this.calls.push({ ...input });
    const custom = await this.handler(input, this.calls);
    if (custom !== undefined) return custom;
    const path = new URL(input.url).pathname;
    if (path === '/api/auth') return response({ token: JWT, expiresIn: 3600 });
    if (path === '/desktop/api/threads') return response({ threads: [summary()] });
    if (path === `/desktop/api/threads/${THREAD}`) return response(detail());
    if (path === `/desktop/api/threads/${THREAD}/messages`) return response({ accepted: true });
    if (path === `/desktop/api/threads/${THREAD}/decisions`) return response({ accepted: true });
    if (path === `/desktop/api/threads/${THREAD}/answers`) return response({ accepted: true });
    if (path === `/desktop/api/threads/${THREAD}/open`) return response({ opened: true });
    throw new Error(`Unexpected fake path: ${path}`);
  }
  writes() { return this.calls.filter(call => call.url.endsWith('/messages')); }
}

test('accepted addresses normalize only an HTTPS origin', async t => {
  const samples = [
    ['Computer.Example', 'https://computer.example'],
    [' https://Computer.Example:443/desktop/ ', 'https://computer.example'],
    ['192.168.1.8:8443', 'https://192.168.1.8:8443'],
    ['https://127.0.0.1/', 'https://127.0.0.1'],
    ['https://[::1]:443/desktop', 'https://[::1]'],
    ['https://[2001:db8::abcd]:8443', 'https://[2001:db8::abcd]:8443'],
    ['https://[2001:0db8:0000:0000:0000:0000:0000:0001]', 'https://[2001:0db8:0000:0000:0000:0000:0000:0001]']
  ];
  for (const [input, expected] of samples) {
    await t.test(input, () => assert.equal(normalizeAddress(input), expected));
  }
});

function commandPending(overrides = {}) {
  return { id: 'approval-1', method: 'item/commandExecution/requestApproval', kind: 'command',
    summary: 'Review this synthetic command', command: 'git status', cwd: '/test/project',
    canAccept: true, canDecline: true, ...overrides };
}

function filePending(overrides = {}) {
  return { id: 'file-1', method: 'item/fileChange/requestApproval', kind: 'file',
    summary: 'Review this synthetic file change on the computer', canAccept: false, canDecline: true, ...overrides };
}

function questionsPending(overrides = {}) {
  return { id: 17, method: 'item/tool/requestUserInput', kind: 'questions', summary: 'Answer these synthetic questions',
    canAccept: false, canDecline: false, questions: [
      { id: 'plan', header: 'Next action', question: 'Choose a synthetic action', isOther: false,
        options: [{ label: 'Run checks', description: 'Synthetic option' }] },
      { id: 'notes', header: 'Notes', question: 'Enter a synthetic note', isOther: true, options: [] }
    ], ...overrides };
}

function pendingHarness(initial) {
  const state = { pending: initial, patch: {}, reads: 0 };
  const wire = new FakeTransport(input => {
    if (new URL(input.url).pathname === `/desktop/api/threads/${THREAD}`) {
      state.reads++;
      return response(detail({ status: 'needsApproval', pendingRequests: state.pending,
        controlToken: 'fresh-review-token-' + state.reads, ...state.patch }));
    }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  return { state, wire, client, posts: () => wire.calls.filter(call => call.method === 'POST' && !call.url.endsWith('/api/auth')) };
}

test('pending projection preserves reviewed command and question content but never enables file approval', async () => {
  const { client } = pendingHarness([commandPending(), filePending({ canAccept: true }), questionsPending(),
    { id: 'unsupported-1', kind: 'unsupported', method: 'item/permissions/requestApproval', canAccept: true, canDecline: true }]);
  const result = await client.readThread(THREAD);
  assert.equal(result.hasPending, true);
  const [command, file, questions, unsupported] = result.pendingRequests;
  assert.equal(command.command, 'git status');
  assert.equal(command.cwd, '/test/project');
  assert.equal(command.canAccept, true);
  assert.equal(command.canDecline, true);
  assert.ok(command.reviewFingerprint);
  assert.equal(file.canAccept, false, 'file acceptance needs a full diff and stays unavailable');
  assert.equal(file.canDecline, true);
  assert.equal(questions.id, 17, 'numeric and string pending IDs are not interchangeable');
  assert.equal(questions.answerable, true);
  assert.equal(questions.questions[0].options[0].description, 'Synthetic option');
  assert.equal(unsupported.kind, 'unsupported');
  assert.equal(unsupported.canAccept, false);
  assert.equal(unsupported.canDecline, false);
});

test('single command approval uses freshly reviewed owner token and exact pending ID and method', async t => {
  for (const decision of ['accept', 'decline']) {
    await t.test(decision, async () => {
      const { client, posts, state } = pendingHarness([commandPending()]);
      const displayed = await client.readThread(THREAD);
      await client.decidePending(THREAD, displayed.pendingRequests[0], decision, displayed.controlToken, REQUEST);
      assert.equal(state.reads, 2, 'a write must read fresh state after the displayed card');
      assert.equal(posts().length, 1);
      assert.equal(posts()[0].url, ORIGIN + `/desktop/api/threads/${THREAD}/decisions`);
      assert.deepEqual(JSON.parse(posts()[0].body), {
        requestId: REQUEST, controlToken: 'fresh-review-token-2', pendingRequestId: 'approval-1',
        method: 'item/commandExecution/requestApproval', decision
      });
    });
  }
});

test('files can be refused once; unknown requests and broader approval modes cannot be submitted', async t => {
  const { client, posts } = pendingHarness([filePending({ canAccept: true })]);
  const displayed = await client.readThread(THREAD);
  await assert.rejects(client.decidePending(THREAD, displayed.pendingRequests[0], 'accept', displayed.controlToken, REQUEST));
  assert.equal(posts().length, 0);
  await client.decidePending(THREAD, displayed.pendingRequests[0], 'decline', displayed.controlToken, REQUEST);
  assert.equal(JSON.parse(posts()[0].body).method, 'item/fileChange/requestApproval');
  for (const decision of ['acceptForSession', 'cancel', 'acceptWithExecpolicyAmendment', 'acceptWithProposedExecpolicyAmendment']) {
    await t.test(decision, async () => {
      const harness = pendingHarness([commandPending()]);
      const shown = await harness.client.readThread(THREAD);
      const before = harness.wire.calls.length;
      await assert.rejects(harness.client.decidePending(THREAD, shown.pendingRequests[0], decision, shown.controlToken, REQUEST));
      assert.equal(harness.wire.calls.length, before);
    });
  }
  for (const request of [
    commandPending({ canAccept: false, canDecline: false }),
    commandPending({ command: ' ' }), commandPending({ command: 'x'.repeat(16385) }),
    commandPending({ method: 'item/permissions/requestApproval' }),
    commandPending({ kind: 'unknown' })
  ]) {
    await t.test(JSON.stringify(request).slice(0, 100), async () => {
      const harness = pendingHarness([request]);
      const shown = await harness.client.readThread(THREAD);
      await assert.rejects(harness.client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, REQUEST));
      assert.equal(harness.posts().length, 0);
    });
  }
});

test('changed or expired displayed pending content is rejected before any decision POST', async t => {
  for (const changed of [
    commandPending({ command: 'git diff' }), commandPending({ summary: 'A different reason' }),
    commandPending({ cwd: '/different/project' }), commandPending({ canAccept: false }),
    commandPending({ id: 'approval-replaced' }), null
  ]) {
    await t.test(changed ? JSON.stringify(changed) : 'request no longer pending', async () => {
      const { client, state, posts } = pendingHarness([commandPending()]);
      const shown = await client.readThread(THREAD);
      state.pending = changed ? [changed] : [];
      await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, REQUEST), /改变/);
      assert.equal(posts().length, 0);
    });
  }
  for (const patch of [{ status: 'running' }, { status: 'offline' }, { canControl: false }, { archived: true }, { controlToken: null }]) {
    await t.test(JSON.stringify(patch), async () => {
      const { client, state, posts } = pendingHarness([commandPending()]);
      const shown = await client.readThread(THREAD);
      state.patch = patch;
      await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, REQUEST));
      assert.equal(posts().length, 0);
    });
  }
});

test('questions submit only the reviewed complete answers with exact option values', async () => {
  const { client, posts } = pendingHarness([questionsPending()]);
  const shown = await client.readThread(THREAD);
  await client.answerPending(THREAD, shown.pendingRequests[0], [
    { questionId: 'plan', answer: 'Run checks' }, { questionId: 'notes', answer: 'Synthetic note' }
  ], shown.controlToken, REQUEST);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].url, ORIGIN + `/desktop/api/threads/${THREAD}/answers`);
  assert.deepEqual(JSON.parse(posts()[0].body), {
    requestId: REQUEST, controlToken: 'fresh-review-token-2', pendingRequestId: 17,
    answers: { plan: ['Run checks'], notes: ['Synthetic note'] }
  });
});

test('secret, duplicate, dangerous and unknown question shapes never expose an answer form or POST', async t => {
  const valid = questionsPending().questions[0];
  for (const request of [
    questionsPending({ isSecret: true }), questionsPending({ questions: [{ ...valid, isSecret: true }] }),
    questionsPending({ questions: [{ ...valid, isSecret: 'true' }] }),
    questionsPending({ questions: [] }), questionsPending({ questions: Array.from({ length: 21 }, (_, i) => ({ ...valid, id: 'q' + i })) }),
    questionsPending({ questions: [valid, valid] }),
    questionsPending({ questions: [{ ...valid, id: '__proto__' }] }),
    questionsPending({ questions: [{ ...valid, id: 'constructor' }] }),
    questionsPending({ questions: [{ ...valid, id: 'prototype' }] }),
    questionsPending({ questions: [{ ...valid, isOther: 'true' }] }),
    questionsPending({ questions: [{ ...valid, options: null }] }),
    questionsPending({ questions: [{ ...valid, options: [{ label: 'valid', description: null }] }] }),
    questionsPending({ method: 'item/mcp/requestUserInput' })
  ]) {
    await t.test(JSON.stringify(request), async () => {
      const { client, posts } = pendingHarness([request]);
      const shown = await client.readThread(THREAD);
      assert.equal(shown.hasPending, true);
      assert.equal(shown.pendingRequests[0].answerable, false);
      assert.equal(shown.pendingRequests[0].questions.length, 0);
      await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], [], shown.controlToken, REQUEST));
      assert.equal(posts().length, 0);
    });
  }
});

test('incomplete, duplicate, unknown and out-of-range answers fail locally without an uncertain write', async t => {
  for (const answers of [
    [], [{ questionId: 'plan', answer: 'Run checks' }],
    [{ questionId: 'plan', answer: 'Run checks' }, { questionId: 'plan', answer: 'Run checks' }],
    [{ questionId: 'plan', answer: 'Unknown option' }, { questionId: 'notes', answer: 'Note' }],
    [{ questionId: 'plan', answer: 'Run checks' }, { questionId: 'unknown', answer: 'Note' }],
    [{ questionId: 'plan', answer: 'Run checks' }, { questionId: 'notes', answer: '   ' }],
    [{ questionId: 'plan', answer: 'Run checks' }, { questionId: 'constructor', answer: 'Note' }]
  ]) {
    await t.test(JSON.stringify(answers), async () => {
      const { client, posts } = pendingHarness([questionsPending()]);
      const shown = await client.readThread(THREAD);
      await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], answers, shown.controlToken, REQUEST));
      assert.equal(posts().length, 0);
      assert.equal((await client.readThread(THREAD)).canControl, true);
    });
  }
});

test('changing an option or question after display cannot submit a stale answer', async () => {
  const { client, state, posts } = pendingHarness([questionsPending()]);
  const shown = await client.readThread(THREAD);
  const changed = questionsPending();
  changed.questions[0].options[0].description = 'A different implication';
  state.pending = [changed];
  await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], [
    { questionId: 'plan', answer: 'Run checks' }, { questionId: 'notes', answer: 'Synthetic note' }
  ], shown.controlToken, REQUEST), /改变/);
  assert.equal(posts().length, 0);
});

test('question answers honor UTF-8 and escaped request limits before POST', async t => {
  const request = questionsPending({ questions: [{ id: 'free', header: '', question: 'Synthetic', isOther: true, options: [] }] });
  const text = '中'.repeat(21845) + 'a';
  const valid = pendingHarness([request]);
  const shown = await valid.client.readThread(THREAD);
  await valid.client.answerPending(THREAD, shown.pendingRequests[0], [{ questionId: 'free', answer: text }], shown.controlToken, REQUEST);
  assert.equal(valid.posts().length, 1);
  for (const answer of [text + 'a', '"'.repeat(60000)]) {
    await t.test(Buffer.byteLength(answer).toString() + ' bytes', async () => {
      const { client, posts } = pendingHarness([request]);
      const detail = await client.readThread(THREAD);
      await assert.rejects(client.answerPending(THREAD, detail.pendingRequests[0], [{ questionId: 'free', answer }], detail.controlToken, REQUEST));
      assert.equal(posts().length, 0);
      assert.equal((await client.readThread(THREAD)).canControl, true);
    });
  }
});

test('a lost or unaccepted pending response blocks every write type and never auto retries', async t => {
  for (const reply of ['timeout', {}, { accepted: false }, 'malformed']) {
    await t.test(JSON.stringify(reply), async () => {
      const { client, wire, posts } = pendingHarness([commandPending()]);
      const shown = await client.readThread(THREAD);
      const previous = wire.handler;
      wire.handler = input => {
        if (input.url.endsWith('/decisions')) {
          if (reply === 'timeout') throw new Error('Synthetic reply lost');
          return response(reply);
        }
        return previous(input);
      };
      await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, REQUEST), /结果未确认/);
      assert.equal(posts().length, 1);
      const updated = await client.readThread(THREAD);
      assert.equal(updated.canControl, false);
      assert.match(updated.notice, /未确认/);
      await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, OTHER));
      await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], [], shown.controlToken, OTHER));
      await assert.rejects(client.sendMessage(THREAD, 'Synthetic', 'shown', OTHER));
      await assert.rejects(client.openThread(THREAD));
      assert.equal(posts().length, 1);
    });
  }
});

test('an explicitly expired question does not lock later questions while a lost answer still does', async () => {
  const question = questionsPending({ questions: [{ id: 'test', header: 'Test', question: 'Synthetic', isOther: true, options: [] }] });
  const { client, wire, posts } = pendingHarness([question]);
  const shown = await client.readThread(THREAD);
  const previous = wire.handler;
  wire.handler = input => input.url.endsWith('/answers')
    ? response({ code: 'request_expired', message: '该操作已结束或会话状态发生变化。' }, 409) : previous(input);
  await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], [{ questionId: 'test', answer: 'Synthetic' }], shown.controlToken, REQUEST), /状态已改变/);
  assert.equal((await client.readThread(THREAD)).canControl, true);
  wire.handler = input => {
    if (input.url.endsWith('/answers')) throw new Error('Synthetic lost response');
    return previous(input);
  };
  await assert.rejects(client.answerPending(THREAD, shown.pendingRequests[0], [{ questionId: 'test', answer: 'Synthetic' }], shown.controlToken, OTHER), /未确认/);
  assert.equal((await client.readThread(THREAD)).canControl, false);
  assert.equal(posts().length, 2);
});

test('concurrent pending and message submissions cannot produce two writes', async () => {
  const { client, wire, posts } = pendingHarness([commandPending()]);
  const shown = await client.readThread(THREAD);
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const previous = wire.handler;
  wire.handler = async input => {
    if (input.url.endsWith('/decisions')) { entered(); await blocked; return response({ accepted: true }); }
    return previous(input);
  };
  const first = client.decidePending(THREAD, shown.pendingRequests[0], 'accept', shown.controlToken, REQUEST);
  await ready;
  try {
    await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'decline', shown.controlToken, OTHER));
    await assert.rejects(client.sendMessage(THREAD, 'Synthetic', 'shown', OTHER));
    assert.equal(posts().length, 1);
  } finally { release(); }
  await first;
});

test('an approval needs a displayed control token and the exact reviewed card marker', async () => {
  const { client, posts } = pendingHarness([commandPending()]);
  const shown = await client.readThread(THREAD);
  await assert.rejects(client.decidePending(THREAD, shown.pendingRequests[0], 'accept', '', REQUEST));
  const unreviewed = { ...shown.pendingRequests[0], reviewFingerprint: '' };
  await assert.rejects(client.decidePending(THREAD, unreviewed, 'accept', shown.controlToken, REQUEST));
  assert.equal(posts().length, 0);
});

test('closing a client rejects a late login and cannot launch subsequent requests', async () => {
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const wire = new FakeTransport(async input => {
    if (input.url.endsWith('/api/auth')) { entered(); await blocked; return response({ token: JWT }); }
  });
  let closes = 0;
  wire.close = () => { closes++; };
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const connecting = client.connect();
  await ready;
  client.close();
  client.close();
  release();
  await assert.rejects(connecting, /关闭/);
  await assert.rejects(client.readThread(THREAD), /关闭/);
  assert.equal(closes, 1);
  assert.equal(wire.calls.length, 1);
});

test('unsafe and invalid addresses are rejected before credentials can be sent', async t => {
  const samples = [
    '', 'http://computer.example', 'ftp://computer.example',
    'https://user:secret@computer.example', 'https://computer.example?token=secret',
    'https://computer.example/#token', 'https://computer.example/sessions/' + THREAD,
    'https://computer.example\\@other.example', 'https://computer .example',
    'https://computer.example\n.evil', 'https://computer.example:0', 'https://computer.example:65536',
    'https://256.1.1.1', 'https://1.2.3', 'https://01.2.3.4', 'https://1.2.3.4.5',
    'https://-computer.example', 'https://computer..example', 'https://computer.example.',
    'https://[:::1]', 'https://[2001:::1]', 'https://[1::2::3]', 'https://[1:2:3:4:5:6:7]',
    'https://[1:2:3:4:5:6:7:8:9]', 'https://[1:2:3:4:5:6:7:8::]',
    'https://[12345::1]', 'https://[:1]', 'https://[1:]'
  ];
  for (const input of samples) {
    await t.test(JSON.stringify(input), () => assert.throws(() => normalizeAddress(input)));
  }
});

test('thread IDs cannot inject a path or query', () => {
  assert.equal(validThreadId(THREAD), true);
  for (const id of ['', THREAD + '/messages', THREAD + '?x=1', '../api/auth', 'abc']) {
    assert.equal(validThreadId(id), false);
  }
});

test('only idle, controllable, unarchived threads without pending approval allow sending', () => {
  assert.equal(canSend('idle', true, false, false, 'token'), true);
  for (const state of [
    ['running', true, false, false, 'token'], ['offline', true, false, false, 'token'],
    ['needsApproval', true, false, false, 'token'], ['idle', false, false, false, 'token'],
    ['idle', true, true, false, 'token'], ['idle', true, false, true, 'token'],
    ['idle', true, false, false, '']
  ]) assert.equal(canSend(...state), false);
});

test('two computers keep credentials, JWTs, endpoints and same-ID thread writes isolated', async () => {
  const machines = {
    'https://first.example': { key: 'synthetic-first-key', jwt: 'header.first.signature', control: 'first-owner' },
    'https://second.example:8443': { key: 'synthetic-second-key', jwt: 'header.second.signature', control: 'second-owner' }
  };
  const wire = new FakeTransport(input => {
    const url = new URL(input.url);
    const machine = machines[url.origin];
    assert.ok(machine, 'request must remain on a configured computer');
    assert.equal(input.origin, url.origin);
    if (url.pathname === '/api/auth') {
      assert.equal(input.bearer, '');
      assert.deepEqual(JSON.parse(input.body), { accessToken: machine.key });
      return response({ token: machine.jwt, expiresIn: 3600 });
    }
    assert.equal(input.bearer, machine.jwt, 'a JWT belongs only to its computer');
    assert.ok(!input.body.includes(machine.key), 'connection key is used only at login');
    if (url.pathname === `/desktop/api/threads/${THREAD}`) return response(detail({ controlToken: machine.control }));
    if (url.pathname.endsWith('/messages')) {
      assert.equal(JSON.parse(input.body).controlToken, machine.control);
      return response({ accepted: true });
    }
  });
  const first = new BridgeClient('https://first.example/desktop/', machines['https://first.example'].key, wire);
  const second = new BridgeClient('https://second.example:8443', machines['https://second.example:8443'].key, wire);
  await Promise.all([first.connect(), second.connect()]);
  await Promise.all([
    first.sendMessage(THREAD, 'First computer only', 'displayed-first', REQUEST),
    second.sendMessage(THREAD, 'Second computer only', 'displayed-second', OTHER)
  ]);
  assert.equal(wire.calls.filter(call => call.url.endsWith('/api/auth')).length, 2);
  assert.deepEqual(wire.writes().map(call => [new URL(call.url).origin, JSON.parse(call.body).text]).sort(), [
    ['https://first.example', 'First computer only'], ['https://second.example:8443', 'Second computer only']
  ]);
});

test('concurrent reads share one login without losing either request', async () => {
  const wire = new FakeTransport();
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await Promise.all([client.listThreads(false), client.readThread(THREAD)]);
  assert.equal(wire.calls.filter(call => call.url.endsWith('/api/auth')).length, 1);
  assert.equal(wire.calls.filter(call => call.method === 'GET').length, 2);
});

test('login failures and redirects never continue to thread APIs', async t => {
  for (const status of [301, 302, 307, 308, 401, 403, 404, 429, 500]) {
    await t.test(String(status), async () => {
      const wire = new FakeTransport(() => response({ token: JWT }, status));
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).connect());
      assert.equal(wire.calls.length, 1);
      assert.equal(wire.calls[0].url, ORIGIN + '/api/auth');
    });
  }
  for (const body of ['not json', '{}', 'null', '{"token":"not-a-jwt"}']) {
    await t.test(body, async () => {
      const wire = new FakeTransport(() => response(body));
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).connect());
      assert.equal(wire.calls.length, 1);
    });
  }
});

test('redirect replies from authenticated APIs are refused without a second hop', async () => {
  const wire = new FakeTransport(input => input.url.includes('/desktop/') ? response('moved', 302) : undefined);
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).connect(), /跳转/);
  assert.equal(wire.calls.length, 2);
  assert.ok(wire.calls.every(call => call.url.startsWith(ORIGIN + '/')));
});

test('unauthorized read refreshes only that client login and recovers once', async () => {
  let rejected = false;
  const wire = new FakeTransport(input => {
    if (input.url.includes('/desktop/') && !rejected) { rejected = true; return response({}, 401); }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await client.listThreads(false);
  assert.equal(wire.calls.length, 4);
  assert.equal(wire.calls.filter(call => call.url.endsWith('/api/auth')).length, 2);
});

test('list schema failures are rejected, including unexpected privilege types', async t => {
  const invalid = [
    ['null response', null], ['missing threads', {}], ['non-array threads', { threads: {} }],
    ['null thread', { threads: [null] }], ['unsafe thread ID', { threads: [summary({ id: '../bad' })] }],
    ['non-text title', { threads: [summary({ title: 3 })] }],
    ['non-boolean archive state', { threads: [summary({ archived: 'false' })] }],
    ['non-boolean control permission', { threads: [summary({ canControl: 'true' })] }],
    ['missing working directory', { threads: [summary({ cwd: undefined })] }],
    ['missing project', { threads: [summary({ project: undefined })] }],
    ['non-text project', { threads: [summary({ project: 12 })] }],
    ['non-text working directory', { threads: [summary({ cwd: 12 })] }],
    ['missing update time', { threads: [summary({ updatedAt: undefined })] }],
    ['non-numeric update time', { threads: [summary({ updatedAt: '123' })] }],
    ['null update time', { threads: [summary({ updatedAt: null })] }],
    ['unknown thread status', { threads: [summary({ status: 'unknown' })] }],
    ['archived row in working list', { threads: [summary({ archived: true })] }]
  ];
  for (const [label, body] of invalid) {
    await t.test(label, async () => {
      const wire = new FakeTransport(input => input.url.includes('/desktop/') ? response(body) : undefined);
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).listThreads(false));
    });
  }
});

test('real bridge nullable metadata is normalized and history pagination is supported', async () => {
  const wire = new FakeTransport(input => input.url.endsWith('?before=12')
    ? response(detail({ olderCursor: 4, totalMessages: 20 })) : undefined);
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const latest = await client.readThread(THREAD);
  assert.equal(latest.page.olderCursor, -1);
  // ThreadStore.history assigns line-N when projectRecord has no message ID.
  assert.equal(latest.page.messages[0].id, 'line-1');
  assert.equal(latest.page.messages[0].timestamp, '');
  assert.equal(latest.page.messages[0].phase, '');
  assert.equal(latest.project, '', 'history response does not require the list-only project field');
  assert.equal(latest.updatedAt, 0, 'history response does not require list-only updatedAt');
  const older = await client.readThread(THREAD, 12);
  assert.equal(older.page.olderCursor, 4);
  assert.equal(older.page.totalMessages, 20);
  const previousCalls = wire.calls.length;
  for (const cursor of [-2, 1.5, NaN, Infinity]) await assert.rejects(client.readThread(THREAD, cursor));
  assert.equal(wire.calls.length, previousCalls);
});

test('malformed detail schema cannot enable writing or corrupt pagination', async t => {
  const invalid = [
    ['null response', null], ['missing detail', {}], ['different thread ID', detail({ id: OTHER })],
    ['non-array messages', detail({ messages: {} })],
    ['unexpected message role', detail({ messages: [{ role: 'system', text: 'synthetic' }] })],
    ['non-text message', detail({ messages: [{ role: 'assistant', text: 12 }] })],
    ['null pending requests', detail({ pendingRequests: null })],
    ['negative message count', detail({ totalMessages: -1 })],
    ['fractional message count', detail({ totalMessages: 1.5 })],
    ['non-numeric message count', detail({ totalMessages: '2' })],
    ['non-boolean archive state', detail({ archived: 'false' })],
    ['non-boolean control permission', detail({ canControl: 'true' })],
    ['non-text control token', detail({ controlToken: 12 })],
    ['negative cursor', detail({ olderCursor: -1 })],
    ['fractional cursor', detail({ olderCursor: 1.5 })],
    ['missing cursor', detail({ olderCursor: undefined })],
    ['cursor past total', detail({ olderCursor: 3 })],
    ['unsafe integer cursor', detail({ olderCursor: Number.MAX_SAFE_INTEGER + 1 })],
    ['unsafe integer count', detail({ totalMessages: Number.MAX_SAFE_INTEGER + 1 })],
    ['null title', detail({ title: null })], ['null status', detail({ status: null })],
    ['missing title', detail({ title: undefined })], ['missing cwd', detail({ cwd: undefined })],
    ['non-text cwd', detail({ cwd: 12 })], ['unknown status', detail({ status: 'unknown' })],
    ['missing archive state', detail({ archived: undefined })],
    ['missing control permission', detail({ canControl: undefined })],
    ['missing control token', detail({ controlToken: undefined })],
    ['missing revision', detail({ revision: undefined })], ['non-text revision', detail({ revision: 12 })],
    ['null message ID', detail({ messages: [{ id: null, role: 'user', text: 'Synthetic' }] })],
    ['empty message ID', detail({ messages: [{ id: '', role: 'user', text: 'Synthetic' }] })]
  ];
  for (const [label, body] of invalid) {
    await t.test(label, async () => {
      const wire = new FakeTransport(input => input.url.includes('/desktop/') ? response(body) : undefined);
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire).readThread(THREAD));
      assert.equal(wire.writes().length, 0);
    });
  }
});

test('sending rechecks current desktop state and uses the fresh owner token', async () => {
  const wire = new FakeTransport();
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await client.sendMessage(THREAD, 'Synthetic task', 'stale-displayed-token', REQUEST);
  const write = wire.writes()[0];
  assert.deepEqual(JSON.parse(write.body), {
    text: 'Synthetic task', requestId: REQUEST, controlToken: 'fresh-owner-token', mode: 'start'
  });
  const writeIndex = wire.calls.indexOf(write);
  assert.ok(wire.calls[writeIndex - 1].url.endsWith('/' + THREAD));
  assert.equal(write.origin, ORIGIN);
  assert.equal(write.bearer, JWT);
});

test('fresh running, archived, unavailable, pending or tokenless state blocks a stale send', async t => {
  const states = [{ status: 'running' }, { archived: true }, { canControl: false },
    { status: 'offline' }, { status: 'needsApproval' }, { pendingRequests: [{ id: 'approval' }] },
    { controlToken: null }];
  for (const patch of states) {
    await t.test(JSON.stringify(patch), async () => {
      const wire = new FakeTransport(input => new URL(input.url).pathname === `/desktop/api/threads/${THREAD}`
        ? response(detail(patch)) : undefined);
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire)
        .sendMessage(THREAD, 'Synthetic task', 'old-token', REQUEST));
      assert.equal(wire.writes().length, 0);
    });
  }
});

test('a displayed control token and valid nonempty message are mandatory', async () => {
  const wire = new FakeTransport();
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  for (const [text, token, request] of [
    ['   ', 'token', REQUEST], ['x'.repeat(65537), 'token', REQUEST],
    ['Synthetic', 'token', 'invalid'], ['Synthetic', '', REQUEST]
  ]) await assert.rejects(client.sendMessage(THREAD, text, token, request));
  assert.equal(wire.writes().length, 0);
});

test('message size uses the real bridge 64 KiB UTF-8 limit rather than character count', async t => {
  const accepted = [
    ['ASCII at 65536 bytes', 'a'.repeat(65536)],
    ['CJK plus ASCII at 65536 bytes', '中'.repeat(21845) + 'a'],
    ['emoji at 65536 bytes', '😀'.repeat(16384)],
    ['unpaired high surrogate at 65536 bytes', '\ud800' + 'a'.repeat(65533)],
    ['unpaired low surrogate at 65536 bytes', '\udc00' + 'a'.repeat(65533)]
  ];
  for (const [label, text] of accepted) {
    await t.test(label, async () => {
      assert.equal(Buffer.byteLength(text, 'utf8'), 65536);
      const wire = new FakeTransport();
      await new BridgeClient(ORIGIN, 'synthetic-key', wire).sendMessage(THREAD, text, 'shown', REQUEST);
      assert.equal(wire.writes().length, 1);
      assert.equal(JSON.parse(wire.writes()[0].body).text, text);
      assert.ok(Buffer.byteLength(wire.writes()[0].body, 'utf8') <= 100000,
        'fixture also fits the bridge JSON request cap');
    });
  }
  for (const [label, text] of accepted) {
    await t.test(label.replace('65536', '65537') + ' is refused before network access', async () => {
      const oversized = text + 'a';
      assert.equal(Buffer.byteLength(oversized, 'utf8'), 65537);
      const wire = new FakeTransport();
      await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', wire)
        .sendMessage(THREAD, oversized, 'shown', REQUEST), /64 KiB/);
      assert.equal(wire.calls.length, 0);
    });
  }
});

test('escaped JSON request cap is checked before POST without poisoning the next send', async t => {
  const overhead = Buffer.byteLength(JSON.stringify({
    text: '', requestId: REQUEST, controlToken: 'fresh-owner-token', mode: 'start'
  }));
  const budget = 100000 - overhead;
  const exact = '"'.repeat(Math.floor(budget / 2)) + 'a'.repeat(budget % 2);
  const acceptedWire = new FakeTransport();
  await new BridgeClient(ORIGIN, 'synthetic-key', acceptedWire)
    .sendMessage(THREAD, exact, 'shown', REQUEST);
  assert.equal(Buffer.byteLength(acceptedWire.writes()[0].body), 100000);
  for (const [label, text] of [
    ['one byte over JSON limit', exact + 'a'],
    ['escaped newlines', 'x' + '\n'.repeat(60000)],
    ['escaped quotes', '"'.repeat(60000)],
    ['escaped isolated surrogates', '\ud800'.repeat(20000)]
  ]) {
    await t.test(label, async () => {
      assert.ok(Buffer.byteLength(text) <= 65536, 'plain message alone is below the text limit');
      assert.ok(Buffer.byteLength(JSON.stringify({
        text, requestId: REQUEST, controlToken: 'fresh-owner-token', mode: 'start'
      })) > 100000);
      const wire = new FakeTransport();
      const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
      await assert.rejects(client.sendMessage(THREAD, text, 'shown', REQUEST), /转义/);
      assert.equal(wire.writes().length, 0);
      assert.equal((await client.readThread(THREAD)).canControl, true,
        'a known local preflight failure does not create an uncertain write');
      await client.sendMessage(THREAD, 'A shorter synthetic message', 'shown', OTHER);
      assert.equal(wire.writes().length, 1);
    });
  }
});

test('an uncertain write is not retried and remains blocked after refreshing history', async () => {
  const wire = new FakeTransport(input => {
    if (input.url.endsWith('/messages')) throw new Error('synthetic socket timeout after sending');
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  await assert.rejects(client.sendMessage(THREAD, 'Synthetic task', 'shown', REQUEST), /结果未确认/);
  assert.equal(wire.writes().length, 1);
  const fresh = await client.readThread(THREAD);
  assert.equal(fresh.canControl, false);
  assert.equal(fresh.controlToken, '');
  assert.match(fresh.notice, /未确认/);
  await assert.rejects(client.sendMessage(THREAD, 'Synthetic task', 'shown', OTHER));
  assert.equal(wire.writes().length, 1);
});

test('HTTP success without accepted true is uncertain, so submitting again stays blocked', async t => {
  for (const body of [{}, { accepted: false }, { accepted: 'true' }, 'invalid json']) {
    await t.test(JSON.stringify(body), async () => {
      const wire = new FakeTransport(input => input.url.endsWith('/messages') ? response(body) : undefined);
      const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
      await assert.rejects(client.sendMessage(THREAD, 'Synthetic task', 'shown', REQUEST));
      await assert.rejects(client.sendMessage(THREAD, 'Synthetic task', 'shown', OTHER));
      assert.equal(wire.writes().length, 1);
      assert.equal((await client.readThread(THREAD)).canControl, false);
    });
  }
});

test('a second simultaneous write cannot issue a duplicate POST', async () => {
  let release;
  let started;
  const posted = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const wire = new FakeTransport(async input => {
    if (input.url.endsWith('/messages')) { started(); await blocked; return response({ accepted: true }); }
  });
  const client = new BridgeClient(ORIGIN, 'synthetic-key', wire);
  const first = client.sendMessage(THREAD, 'Synthetic task', 'shown', REQUEST);
  await posted;
  try {
    await assert.rejects(client.sendMessage(THREAD, 'Synthetic task', 'shown', OTHER));
    assert.equal(wire.writes().length, 1);
  } finally { release(); }
  await first;
});

test('opening an offline original thread never sends a prompt; archived threads stay read only', async () => {
  const wire = new FakeTransport(input => new URL(input.url).pathname === `/desktop/api/threads/${THREAD}`
    ? response(detail({ canControl: false, status: 'offline', controlToken: null })) : undefined);
  await new BridgeClient(ORIGIN, 'synthetic-key', wire).openThread(THREAD);
  const open = wire.calls.find(call => call.url.endsWith('/open'));
  assert.ok(open);
  assert.deepEqual(JSON.parse(open.body), {});
  assert.equal(wire.writes().length, 0);
  const archived = new FakeTransport(input => new URL(input.url).pathname === `/desktop/api/threads/${THREAD}`
    ? response(detail({ archived: true, canControl: false, controlToken: null })) : undefined);
  await assert.rejects(new BridgeClient(ORIGIN, 'synthetic-key', archived).openThread(THREAD));
  assert.equal(archived.calls.filter(call => call.url.endsWith('/open')).length, 0);
});

test('async desktop questions support exact IDs, options and custom answers on native client', async () => {
  const qid=JSON.stringify(['request_user_input_async','call_test',0]);
  const pending=questionsPending({id:'async:synthetic',method:'item/tool/requestUserInputAsync',questions:[{id:qid,header:'问题 1',question:'选择节点',isOther:true,options:[{label:'自动（推荐）',description:''}]}]});
  const {client,posts,state}=pendingHarness([pending]);
  const view=await client.readThread(THREAD);assert.equal(view.pendingRequests[0].answerable,true);
  await client.answerPending(THREAD,view.pendingRequests[0],[{questionId:qid,answer:'自定义节点'}],view.controlToken,REQUEST);
  assert.deepEqual(JSON.parse(posts()[0].body).answers,{[qid]:['自定义节点']});
  state.pending=[{...pending,questions:[{...pending.questions[0],question:'修改后的问题'}]}];
  await assert.rejects(client.answerPending(THREAD,view.pendingRequests[0],[{questionId:qid,answer:'旧回答'}],view.controlToken,'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
  assert.equal(posts().length,1);
});
