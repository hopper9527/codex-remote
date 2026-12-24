'use strict';

// Isolated fake IPC only. No connection to the user's desktop or model service.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { DesktopIpcClient, applyPatches } = require('./ipc-client.cjs');

const THREAD = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-000000000002';
const TURN = '00000000-0000-4000-8000-000000000003';

async function fakeDesktop(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hapi-fake-desktop-'));
  fs.chmodSync(directory, 0o700);
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\codex-test-' + randomUUID() : path.join(directory, 'ipc.sock');
  const requests = [];
  const sockets = new Set();
  const state = { id: THREAD, cwd: '/synthetic/original-project', threadRuntimeStatus: { type: 'idle' }, turns: [], turnHistory: { kind: 'canonical', history: { entitiesByKey: {}, islands: [], isComplete: false } }, ...options.state };
  const controls = { owner: OWNER, supported: true, revision: 1, state, requests, following: 0, ...(options.controls ?? {}) };
  function send(socket, message) {
    const body = Buffer.from(JSON.stringify(message));
    const frame = Buffer.alloc(body.length + 4);
    frame.writeUInt32LE(body.length);
    body.copy(frame, 4);
    // Fragmented transport exercises stream framing instead of one-frame reads.
    socket.write(frame.subarray(0, 2));
    socket.write(frame.subarray(2));
  }
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let clientId;
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const length = buffer.readUInt32LE(0);
        const message = JSON.parse(buffer.subarray(4, length + 4));
        buffer = buffer.subarray(length + 4);
        requests.push(message);
        const respond = result => send(socket, { type: 'response', requestId: message.requestId, resultType: 'success', method: message.method, handledByClientId: controls.owner, result });
        const snapshot = () => send(socket, { type: 'broadcast', method: 'thread-stream-state-changed', version: 11, sourceClientId: controls.owner, targetClientIds: [clientId], params: { hostId: 'local', conversationId: THREAD, change: { type: 'snapshot', revision: controls.revision, conversationState: state } } });
        if (message.type === 'request') {
          if (message.method === 'initialize') { clientId = randomUUID(); respond({ clientId }); }
          else if (message.method === 'thread-owner-discovery') respond({ supportsUntrustedAppInput: controls.supported });
          else if (message.method === 'thread-follower-load-complete-history') {
            controls.revision++;
            state.turnHistory.history.isComplete = true;
            respond({ revision: controls.revision });
            setImmediate(snapshot);
          } else if (message.method === 'thread-follower-read-model-settings') respond({ settings: { model: 'desktop-model' } });
          else if (message.method === 'thread-follower-update-thread-settings') respond({ applied: controls.modelApplied ?? true });
          else if (message.method === 'thread-follower-start-turn') respond({ result: { turn: { id: TURN } } });
          else if (message.method === 'thread-follower-steer-turn') respond({ result: { turnId: TURN } });
          else if (message.method === 'thread-follower-interrupt-turn') respond({ interruptedTurnId: TURN, ok: true });
          else if (['thread-follower-command-approval-decision', 'thread-follower-file-approval-decision', 'thread-follower-submit-user-input'].includes(message.method)) respond({ ok: true });
          else assert.fail(`Unexpected fake request ${message.method}`);
        } else if (message.method === 'thread-stream-following-changed') {
          controls.following += message.params.following ? 1 : -1;
          if (message.params.following) snapshot();
        }
      }
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  if (process.platform !== 'win32') fs.chmodSync(socketPath, 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { options: process.platform === 'win32' ? { transport: () => net.createConnection(socketPath) } : { socketPath }, controls };
}

test('follows original owner and waits for requested complete-history revision', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options });
  t.after(() => client.close());
  const owner = await client.discoverOwner(THREAD);
  assert.equal(owner.ownerClientId, OWNER);
  const state = await client.readSnapshot(THREAD, { completeHistory: true });
  assert.equal(state.turnHistory.history.isComplete, true);
  const methods = fake.controls.requests.filter(r => r.type === 'request').map(r => r.method);
  assert.ok(methods.includes('thread-follower-load-complete-history'));
  assert.ok(methods.every(method => ['initialize', 'thread-owner-discovery', 'thread-follower-load-complete-history'].includes(method)));
});

test('model changes target the original owner with a conditional next-turn update and no permission overrides', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  assert.deepEqual(await client.updateModelFromUser(THREAD, 'model-next', {
    expectedOwnerClientId: OWNER, expectedModel: 'desktop-model', expectedEffort: null, effort: 'high',
    cwd: '/ignore', permissions: 'ignore', provider: 'ignore', activeTurnId: TURN,
  }), { applied: true });
  const request = fake.controls.requests.find(r => r.method === 'thread-follower-update-thread-settings');
  assert.equal(request.version, 2);
  assert.equal(request.targetClientId, OWNER);
  assert.deepEqual(request.params, { conversationId: THREAD,
    threadSettings: { model: 'model-next', effort: 'high' },
    condition: { ifModelEquals: 'desktop-model', ifEffortEquals: null } });
  fake.controls.modelApplied = false;
  assert.deepEqual(await client.updateModelFromUser(THREAD, 'model-next', {
    expectedOwnerClientId: OWNER, expectedModel: 'desktop-model', expectedEffort: null, effort: null,
  }), { applied: false });
});

test('model updates reject disabled actions, stale owners, missing conditions and pending input before dispatch', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  const reader = new DesktopIpcClient({ ...fake.options });
  t.after(() => { client.close(); reader.close(); });
  const options = { expectedOwnerClientId: OWNER, expectedModel: 'desktop-model', expectedEffort: null, effort: 'low' };
  await assert.rejects(reader.updateModelFromUser(THREAD, 'model-next', options), /actions-disabled/);
  await assert.rejects(client.updateModelFromUser(THREAD, 'model-next', { ...options, expectedEffort: undefined }), /invalid-model-settings/);
  await assert.rejects(client.updateModelFromUser(THREAD, 'model-next', { ...options, expectedOwnerClientId: randomUUID() }), /owner-changed/);
  fake.controls.state.requests = [{ id: 4, method: 'pending' }];
  await assert.rejects(client.updateModelFromUser(THREAD, 'model-next', options), /pending-input/);
  assert.ok(!fake.controls.requests.some(r => r.method === 'thread-follower-update-thread-settings'));
  await assert.rejects(client.readModelSettings(THREAD, { expectedOwnerClientId: randomUUID() }), /owner-changed/);
});

test('buffered desktop discovery frames after close do not write into an ended reader or crash it', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options });
  await client.connect(); client.close();
  const body = Buffer.from(JSON.stringify({ type: 'client-discovery-request', requestId: randomUUID() }));
  const frame = Buffer.alloc(body.length + 4); frame.writeUInt32LE(body.length); body.copy(frame, 4);
  assert.doesNotThrow(() => client.socket.emit('data', frame));
});

test('user actions are disabled unless explicitly enabled', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options });
  t.after(() => client.close());
  await assert.rejects(client.startTurnFromUser(THREAD, 'Continue', { expectedOwnerClientId: OWNER }), /user-actions-disabled/);
  assert.equal(fake.controls.requests.length, 0);
});

test('start delegates text to exact owner and inherits desktop settings', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  const result = await client.startTurnFromUser(THREAD, 'Continue this task', { expectedOwnerClientId: OWNER, model: 'must-not-be-forwarded', cwd: '/must-not-be-forwarded', permissions: 'must-not-be-forwarded' });
  assert.equal(result.result.turn.id, TURN);
  const request = fake.controls.requests.find(r => r.method === 'thread-follower-start-turn');
  assert.equal(request.targetClientId, OWNER);
  assert.equal(request.version, 2);
  assert.deepEqual(Object.keys(request.params.turnStart.request).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.deepEqual(request.params.turnStart.context, { inheritThreadSettings: true });
  assert.equal(request.params.turnStart.request.input[0].text, 'Continue this task');
  assert.ok(!fake.controls.requests.some(r => /resume|fork|owner-register/.test(r.method)));
});

test('owner change or missing capability blocks the action', async t => {
  const fake = await fakeDesktop(t);
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  await assert.rejects(client.startTurnFromUser(THREAD, 'Continue', { expectedOwnerClientId: randomUUID() }), /owner-changed/);
  fake.controls.supported = false;
  await assert.rejects(client.startTurnFromUser(THREAD, 'Continue', { expectedOwnerClientId: OWNER }), /does-not-support-user-input/);
  assert.ok(!fake.controls.requests.some(r => r.method === 'thread-follower-start-turn'));
});

test('start rejects active turn; steer checks the seen turn and interrupt delegates its atomic expected turn', async t => {
  const fake = await fakeDesktop(t, { state: { threadRuntimeStatus: { type: 'active' }, turns: [{ turnId: TURN, status: 'inProgress', items: [] }] } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  await assert.rejects(client.startTurnFromUser(THREAD, 'Continue', { expectedOwnerClientId: OWNER }), /already-active/);
  await assert.rejects(client.steerTurnFromUser(THREAD, 'Change direction', { expectedOwnerClientId: OWNER, expectedTurnId: randomUUID() }), /active-turn-changed/);
  await client.steerTurnFromUser(THREAD, 'Change direction', { expectedOwnerClientId: OWNER, expectedTurnId: TURN });
  await client.interruptFromUser(THREAD, { expectedOwnerClientId: OWNER, expectedTurnId: TURN });
  const interrupt = fake.controls.requests.find(r => r.method === 'thread-follower-interrupt-turn');
  assert.equal(interrupt.version, 4);
  assert.deepEqual(interrupt.params, { conversationId: THREAD, mode: 'user-stop', expectedTurnId: TURN });
});

test('steering restores a plain text draft in the original snapshot directory without model or permission overrides', async t => {
  const fake = await fakeDesktop(t, { state: { threadRuntimeStatus: { type: 'active' }, turns: [{ turnId: TURN, status: 'inProgress', items: [] }] } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true }); t.after(() => client.close());
  const clientUserMessageId = randomUUID(), text = 'Use the new direction';
  await client.steerTurnFromUser(THREAD, text, { expectedOwnerClientId: OWNER, expectedTurnId: TURN, clientUserMessageId,
    cwd: '/must-not-be-forwarded', model: 'must-not-be-forwarded', permissions: 'must-not-be-forwarded',
    restoreMessage: { context: { sandbox: 'must-not-be-forwarded' } } });
  const request = fake.controls.requests.find(r => r.method === 'thread-follower-steer-turn');
  assert.equal(request.targetClientId, OWNER); assert.equal(request.version, 1);
  assert.deepEqual(Object.keys(request.params).sort(), ['clientUserMessageId', 'conversationId', 'input', 'restoreMessage']);
  assert.deepEqual(request.params.input, [{ type: 'text', text, text_elements: [] }]);
  const { createdAt, ...draft } = request.params.restoreMessage;
  assert.ok(Number.isSafeInteger(createdAt) && createdAt <= Date.now());
  assert.deepEqual(draft, { id: clientUserMessageId, text, cwd: '/synthetic/original-project',
    context: { prompt: text, addedFiles: [], fileAttachments: [], ideContext: null, imageAttachments: [], commentAttachments: [] } });
  assert.ok(!fake.controls.requests.some(r => /interrupt|start-turn|resume|fork/.test(r.method)));
});

test('steering uses the latest canonical active turn and refuses missing original directories', async t => {
  const newerTurn = randomUUID();
  const fake = await fakeDesktop(t, { state: { threadRuntimeStatus: { type: 'active' }, turns: [{ turnId: TURN, status: 'inProgress' }],
    turnHistory: { kind: 'canonical', history: { entitiesByKey: { old: { turnId: TURN, status: 'inProgress' }, latest: { turnId: newerTurn, status: 'inProgress' } },
      islands: [{ entries: [{ value: 'old' }, { value: 'latest' }] }] } } } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true }); t.after(() => client.close());
  await assert.rejects(client.steerTurnFromUser(THREAD, 'Change', { expectedOwnerClientId: OWNER, expectedTurnId: TURN }), /active-turn-changed/);
  await assert.rejects(client.steerTurnFromUser(THREAD, 'Change', { expectedOwnerClientId: randomUUID(), expectedTurnId: newerTurn }), /owner-changed/);
  for (const cwd of [undefined, null, 'relative', '/bad\nname']) {
    fake.controls.state.cwd = cwd; fake.controls.revision++;
    await assert.rejects(client.steerTurnFromUser(THREAD, 'Change', { expectedOwnerClientId: OWNER, expectedTurnId: newerTurn }), /thread-cwd-unavailable/);
  }
  assert.ok(!fake.controls.requests.some(r => r.method === 'thread-follower-steer-turn'));
});

test('applies canonical history patches without allowing prototype writes', () => {
  const original = { turns: [{ status: 'inProgress', items: [] }] };
  const state = applyPatches(original, [
    { op: 'add', path: ['turns', 0, 'items', 0], value: { type: 'agentMessage', text: 'Done' } },
    { op: 'replace', path: ['turns', 0, 'status'], value: 'completed' },
  ]);
  assert.equal(state.turns[0].items[0].text, 'Done');
  assert.equal(original.turns[0].items.length, 0);
  assert.throws(() => applyPatches({}, [{ op: 'add', path: ['__proto__', 'polluted'], value: true }]), /unsafe/);
  assert.equal({}.polluted, undefined);
});

test('approval rechecks pending request and only delegates individual decisions', async t => {
  const method = 'item/commandExecution/requestApproval';
  const fake = await fakeDesktop(t, { state: { requests: [{ id: 'approval-1', method, params: { threadId: THREAD, turnId: TURN, availableDecisions: ['accept', 'decline'] } }] } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  await assert.rejects(client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'approval-1', method, decision: 'acceptForSession' }), /unsupported-desktop-approval/);
  await assert.rejects(client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'wrong-request', method, decision: 'accept' }), /no-longer-pending/);
  await client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'approval-1', method, decision: 'accept' });
  const request = fake.controls.requests.find(value => value.method === 'thread-follower-command-approval-decision');
  assert.equal(request.version, 1);
  assert.equal(request.targetClientId, OWNER);
  assert.deepEqual(request.params, { conversationId: THREAD, requestId: 'approval-1', decision: 'accept' });
  fake.controls.state.requests = [];
  await assert.rejects(client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'approval-1', method, decision: 'accept' }), /no-longer-pending/);
});

test('file approval cannot accept a documented session-wide grantRoot', async t => {
  const method = 'item/fileChange/requestApproval';
  const fake = await fakeDesktop(t, { state: { requests: [{ id: 7, method, params: { threadId: THREAD, turnId: TURN, grantRoot: '/workspace' } }] } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  await assert.rejects(client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 7, method, decision: 'accept' }), /session-scope/);
  await client.approveFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 7, method, decision: 'decline' });
  assert.equal(fake.controls.requests.filter(request => request.method === 'thread-follower-file-approval-decision').length, 1);
});

test('question answers are constrained to current nonsecret question IDs', async t => {
  const fake = await fakeDesktop(t, { state: { requests: [{ id: 'question-1', method: 'item/tool/requestUserInput', params: { threadId: THREAD, turnId: TURN, questions: [{ id: 'choice', question: 'Choose', options: [{ label: 'A', description: 'A' }, { label: 'B', description: 'B' }] }] } }] } });
  const client = new DesktopIpcClient({ ...fake.options, allowUserActions: true });
  t.after(() => client.close());
  await assert.rejects(client.answerQuestionsFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'question-1', answers: { choice: ['unknown'] } }), /not-an-option/);
  await client.answerQuestionsFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'question-1', answers: { choice: ['A'] } });
  const request = fake.controls.requests.find(request => request.method === 'thread-follower-submit-user-input');
  assert.deepEqual(request.params.response, { answers: { choice: { answers: ['A'] } } });
  fake.controls.state.requests[0].params.questions[0].isSecret = true;
  await assert.rejects(client.answerQuestionsFromUser(THREAD, { expectedOwnerClientId: OWNER, requestId: 'question-1', answers: { choice: ['A'] } }), /unsupported-desktop-questions/);
});

test('async answers use desktop structured reply and steer the exact original conversation', async t => {
  const { asyncRequests, readReplies } = require('./async-questions.cjs');
  const ask = { type:'agentMessage',id:'call_synthetic',questions:[{title:'Select a node',options:['Primary','Backup']}] };
  const fake = await fakeDesktop(t, {state:{threadRuntimeStatus:{type:'active'}, turns:[{turnId:TURN,status:'inProgress',items:[ask]}]}});
  const client = new DesktopIpcClient({...fake.options,allowUserActions:true}); t.after(()=>client.close());
  const pending=asyncRequests(fake.controls.state)[0]; const clientId=randomUUID();
  const params={expectedOwnerClientId:OWNER,requestId:pending.id,method:'item/tool/requestUserInputAsync',expectedQuestions:pending.questions,
    clientUserMessageId:clientId,answers:{[pending.questions[0].id]:['My custom node']}};
  await client.answerQuestionsFromUser(THREAD,params);
  const sends=fake.controls.requests.filter(r=>r.method==='thread-follower-steer-turn');assert.equal(sends.length,1);
  assert.equal(sends[0].targetClientId,OWNER);assert.equal(sends[0].params.conversationId,THREAD);
  assert.equal(sends[0].params.clientUserMessageId,clientId);
  assert.deepEqual(readReplies(sends[0].params.input[0].text),[{questionItemId:pending.questions[0].id,question:'Select a node',answer:'My custom node'}]);
  ask.questions[0].title='Changed question';
  await assert.rejects(client.answerQuestionsFromUser(THREAD,params),/no-longer-pending/);
  ask.questions[0].title='Select a node';
  fake.controls.state.turns[0].items.push({type:'steeringUserMessage',status:'accepted',input:sends[0].params.input});
  await assert.rejects(client.answerQuestionsFromUser(THREAD,params),/no-longer-pending/);
  assert.equal(fake.controls.requests.filter(r=>r.method==='thread-follower-steer-turn').length,1);
});

test('async replies reject invalid, excessive or cross-owner submissions without sending', async t => {
  const { asyncRequests }=require('./async-questions.cjs');
  const fake=await fakeDesktop(t,{state:{threadRuntimeStatus:{type:'active'},turns:[{turnId:TURN,status:'inProgress',items:[{type:'agentMessage',id:'call_synthetic',questions:[{title:'Question'}]}]}]}});
  const client=new DesktopIpcClient({...fake.options,allowUserActions:true});t.after(()=>client.close());
  const pending=asyncRequests(fake.controls.state)[0];const args={expectedOwnerClientId:OWNER,requestId:pending.id,method:'item/tool/requestUserInputAsync',expectedQuestions:pending.questions};
  for(const answers of [{},{wrong:['x']},{[pending.questions[0].id]:['']},{[pending.questions[0].id]:['a','b']}])await assert.rejects(client.answerQuestionsFromUser(THREAD,{...args,answers}),/invalid-desktop/);
  await assert.rejects(client.answerQuestionsFromUser(THREAD,{...args,answers:{[pending.questions[0].id]:['x'.repeat(65536)]}}),/invalid-user-message/);
  fake.controls.owner=randomUUID();await assert.rejects(client.answerQuestionsFromUser(THREAD,{...args,answers:{[pending.questions[0].id]:['x']}}),/owner-changed/);
  assert.equal(fake.controls.requests.filter(r=>r.method==='thread-follower-steer-turn').length,0);
});
