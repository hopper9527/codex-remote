'use strict';

// Synthetic protocol transport only. Never deletes a real user conversation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { ThreadManager, ManagementError } = require('./thread-manager.cjs');
const THREAD = '11111111-2222-4333-8444-555555555555';

function fixture(t, options = {}) {
  const calls = [], children = [];
  const spawnProcess = (binary, args, spawnOptions) => {
    calls.push({ binary, args, options: spawnOptions });
    if (options.spawnThrows) throw Error('Synthetic private spawn failure');
    const child = new EventEmitter();
    child.messages = []; child.kills = []; child.closed = false; child.endObserved = false;
    child.stdout = new PassThrough(); child.keepAlive = setInterval(() => {}, 1000);
    child.reply = (id, result) => child.stdout.write(JSON.stringify({ id, result }) + '\n');
    child.close = () => { if (!child.closed) { child.closed = true; clearInterval(child.keepAlive); child.emit('close', 0); } };
    child.defaultHandler = message => { if (message.id !== undefined) child.reply(message.id, {}); };
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      const message = JSON.parse(chunk.toString('utf8').trim()); child.messages.push(message); callback();
      queueMicrotask(() => (options.handler || child.defaultHandler)(message, child));
    } });
    child.stdin.on('finish', () => { child.endObserved = true; if (options.closeOnEnd !== false) queueMicrotask(child.close); });
    child.kill = signal => { child.kills.push(signal); if (options.closeOnKill !== false) queueMicrotask(child.close); return true; };
    children.push(child); return child;
  };
  t.after(() => children.forEach(child => { clearInterval(child.keepAlive); child.stdin.destroy(); child.stdout.destroy(); }));
  return { calls, children, spawnProcess };
}

test('explicit deletion uses the official API once, without archive, resume, prompt, model, or permission overrides', async t => {
  const fake = fixture(t); const manager = new ThreadManager({ codexHome: '/synthetic/private-home', binary: '/synthetic/codex', spawnProcess: fake.spawnProcess });
  assert.deepEqual(await manager.delete(THREAD), { deleted: true });
  assert.equal(fake.calls.length, 1); const call = fake.calls[0], child = fake.children[0];
  assert.equal(call.binary, '/synthetic/codex'); assert.deepEqual(call.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(call.options.cwd, '/synthetic/private-home'); assert.equal(call.options.env.CODEX_HOME, '/synthetic/private-home');
  assert.ok(!call.options.shell); assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual(child.messages.map(message => message.method), ['initialize', 'initialized', 'thread/delete']);
  assert.deepEqual(child.messages[2].params, { threadId: THREAD });
  assert.equal(child.endObserved, true); assert.equal(child.closed, true); assert.equal(manager.busy, false);
});

test('invalid deletion identities never spawn an official process', async t => {
  const fake = fixture(t), manager = new ThreadManager({ spawnProcess: fake.spawnProcess });
  for (const value of [null, '', '../unsafe', THREAD + '\n', 42]) await assert.rejects(manager.delete(value), error => error instanceof ManagementError && error.statusCode === 400);
  assert.equal(fake.calls.length, 0);
});

test('concurrent deletion cannot start a second management process', async t => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const fake = fixture(t, { handler(message, child) {
    if (message.method === 'thread/delete') { release = () => child.reply(message.id, {}); started(); }
    else child.defaultHandler(message);
  } });
  const manager = new ThreadManager({ spawnProcess: fake.spawnProcess });
  const first = manager.delete(THREAD); await ready;
  await assert.rejects(manager.delete(THREAD), error => error.code === 'management_in_progress');
  release(); await first; assert.equal(fake.calls.length, 1);
});

test('pre-dispatch process failures are unavailable and release the lock without deleting', async t => {
  for (const phase of ['spawn', 'close', 'stream', 'timeout', 'invalid-initialize']) await t.test(phase, async t => {
    const fake = fixture(t, { spawnThrows: phase === 'spawn', handler(message, child) {
      if (phase === 'close') child.close();
      else if (phase === 'stream') child.stdout.emit('error', Error('Synthetic private transport failure'));
      else if (phase === 'invalid-initialize') child.reply(message.id, null);
    } });
    const manager = new ThreadManager({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
    await assert.rejects(manager.delete(THREAD), error => error.code === 'management_unavailable' && !/private/.test(error.message));
    assert.equal(manager.busy, false); assert.ok(fake.children.every(child => !child.messages.some(message => message.method === 'thread/delete')));
  });
});

test('lost, rejected, or malformed deletion replies remain unknown and never replay the delete', async t => {
  for (const phase of ['timeout', 'rpc-error', 'null', 'array', 'extra-field', 'invalid-frame', 'close', 'stream']) await t.test(phase, async t => {
    const fake = fixture(t, { handler(message, child) {
      if (message.method !== 'thread/delete') return child.defaultHandler(message);
      if (phase === 'rpc-error') child.stdout.write(JSON.stringify({ id: message.id, error: { message: 'Synthetic private delete error' } }) + '\n');
      else if (phase === 'null') child.reply(message.id, null);
      else if (phase === 'array') child.reply(message.id, []);
      else if (phase === 'extra-field') child.reply(message.id, { unexpected: true });
      else if (phase === 'invalid-frame') child.stdout.write('not-json\n');
      else if (phase === 'close') child.close();
      else if (phase === 'stream') child.stdin.emit('error', Error('Synthetic transport error'));
    } });
    const manager = new ThreadManager({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
    await assert.rejects(manager.delete(THREAD), error => error.code === 'result_unknown' && !/private/.test(error.message));
    assert.equal(manager.busy, false); assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/delete').length, 1);
    assert.ok(fake.children[0].kills.includes('SIGKILL'));
  });
});

test('a valid deletion reply is not enough until the creating management process closes', async t => {
  const fake = fixture(t, { closeOnEnd: false, closeOnKill: false });
  const manager = new ThreadManager({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
  await assert.rejects(manager.delete(THREAD), error => error.code === 'result_unknown');
  assert.equal(fake.children[0].endObserved, true); assert.equal(fake.children[0].closed, false);
  assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/delete').length, 1);
});
