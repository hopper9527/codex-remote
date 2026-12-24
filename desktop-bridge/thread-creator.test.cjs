'use strict';

// Every child and RPC below is synthetic. These tests never launch Codex,
// touch the real Codex home, create a user conversation, or start a model turn.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Writable, PassThrough } = require('node:stream');
const { ThreadCreator, projectDirectory, CreationError } = require('./thread-creator.cjs');

const THREAD = '11111111-2222-4333-8444-555555555555';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-empty-creator-'));
  const directory = path.join(root, 'project ; $(must-not-run) [a]');
  await fs.mkdir(directory, { mode: 0o700 });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, directory };
}

class FakeChild extends EventEmitter {
  constructor(cwd, options = {}) {
    super();
    this.cwd = cwd;
    this.messages = [];
    this.kills = [];
    this.closed = false;
    this.endObserved = false;
    this.stdout = new PassThrough();
    // A real child keeps the event loop alive. The mock does the same so the
    // creator's unref'd deadline is exercised rather than cancelled by Node.
    this.keepAlive = setInterval(() => {}, 1000);
    this.stdin = new Writable({ write: (chunk, _encoding, callback) => {
      const message = JSON.parse(chunk.toString('utf8').trim());
      this.messages.push(message);
      callback();
      queueMicrotask(() => Promise.resolve(message.method === 'thread/name/set' && !options.handleNameSet ?
        this.reply(message.id, {}) : (options.handler || this.defaultHandler.bind(this))(message, this))
        .catch(error => this.emit('error', error)));
    } });
    this.stdin.on('finish', () => {
      this.endObserved = true;
      if (options.closeOnEnd !== false) queueMicrotask(() => this.close());
    });
    this.kill = signal => {
      this.kills.push(signal);
      if (options.closeOnKill !== false) queueMicrotask(() => this.close());
      return true;
    };
  }

  defaultHandler(message) {
    if (message.method === 'initialize') this.reply(message.id, { userAgent: 'synthetic-codex' });
    else if (message.method === 'thread/start') this.reply(message.id, { thread: { id: THREAD, cwd: this.cwd, ephemeral: false, projectId: message.params.projectId } });
    else if (message.method === 'thread/name/set') this.reply(message.id, {});
    else assert.equal(message.method, 'initialized');
  }

  reply(id, result) { this.stdout.write(JSON.stringify({ id, result }) + '\n'); }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    this.emit('close', 0, null);
  }
  dispose() { clearInterval(this.keepAlive); this.stdin.destroy(); this.stdout.destroy(); }
}

function fakeSpawner(t, options = {}) {
  const calls = [];
  const children = [];
  const spawnProcess = (binary, args, spawnOptions) => {
    calls.push({ binary, args, options: spawnOptions });
    if (options.throwOnSpawn) throw new Error('Synthetic spawn error containing private details');
    const child = new FakeChild(spawnOptions.cwd, options);
    children.push(child);
    return child;
  };
  t.after(() => children.forEach(child => child.dispose()));
  return { spawnProcess, calls, children };
}

test('project directory validation requires an existing accessible absolute directory and canonicalizes symlinks', async t => {
  const { root, directory } = await fixture(t);
  const link = path.join(root, 'alias');
  await fs.symlink(directory, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await projectDirectory(link), await fs.realpath(directory));
  const file = path.join(root, 'regular-file');
  await fs.writeFile(file, 'synthetic');
  for (const value of [null, 123, '', 'relative', '../project', '/invalid\npath', '/invalid\0path', '/' + 'x'.repeat(4096), file, path.join(root, 'missing')]) {
    await assert.rejects(projectDirectory(value), error => error instanceof CreationError && error.statusCode === 400);
  }
  if (process.getuid && process.getuid() !== 0) {
    const blocked = path.join(root, 'blocked');
    await fs.mkdir(blocked, { mode: 0 });
    try { await assert.rejects(projectDirectory(blocked), /无法访问/); }
    finally { await fs.chmod(blocked, 0o700); }
  }
});

test('invalid client directories never reach the child process', async t => {
  const fake = fakeSpawner(t);
  const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess });
  await assert.rejects(creator.create('relative'), error => error.code === 'invalid_directory');
  assert.equal(fake.calls.length, 0);
  assert.equal(creator.busy, false);
});

test('creation initializes in order, uses no shell or model overrides, creates only an empty thread and closes ownership first', async t => {
  const { root, directory } = await fixture(t);
  const fake = fakeSpawner(t);
  const creator = new ThreadCreator({ binary: '/synthetic/codex', codexHome: path.join(root, 'synthetic-home'), spawnProcess: fake.spawnProcess });
  const result = await creator.create(directory);
  assert.deepEqual(result, { threadId: THREAD, cwd: await fs.realpath(directory) });
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.equal(call.binary, '/synthetic/codex');
  assert.deepEqual(call.args, ['app-server', '--listen', 'stdio://']);
  assert.ok(!call.options.shell);
  assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(call.options.env.CODEX_HOME, path.join(root, 'synthetic-home'));
  assert.equal(call.options.cwd, result.cwd);
  assert.deepEqual(fake.children[0].messages.map(message => message.method), ['initialize', 'initialized', 'thread/start', 'thread/name/set']);
  assert.deepEqual(fake.children[0].messages[2].params, { cwd: result.cwd, ephemeral: false, projectId: null });
  assert.deepEqual(fake.children[0].messages[3].params, { threadId: THREAD, name: '新会话' });
  assert.deepEqual(fake.children[0].messages[0].params.capabilities, { experimentalApi: true, requestAttestation: false });
  assert.ok(!fake.children[0].messages.some(message => /turn\/|resume|fork/.test(message.method)));
  assert.equal(fake.children[0].endObserved, true);
  assert.equal(fake.children[0].closed, true, 'a saved id is returned only after the creating process closes');
  assert.equal(fake.children[0].kills.length, 0);
  assert.equal(creator.busy, false);
});

test('project creation passes its canonical identity and refuses a mismatched or ignored assignment', async t => {
  const { directory } = await fixture(t);
  const projectId = 'project_fixture';
  const fake = fakeSpawner(t);
  await new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory, { projectId });
  assert.equal(fake.children[0].messages.find(message => message.method === 'thread/start').params.projectId, projectId);
  for (const returned of [null, 'different_project']) await t.test(String(returned), async t => {
    const mismatch = fakeSpawner(t, { handler(message, child) {
      if (message.method === 'thread/start') child.reply(message.id, { thread: { id: THREAD, cwd: directory, ephemeral: false, projectId: returned } });
      else child.defaultHandler(message);
    } });
    await assert.rejects(new ThreadCreator({ spawnProcess: mismatch.spawnProcess }).create(directory, { projectId }), error => error.code === 'result_unknown');
    assert.ok(!mismatch.children[0].messages.some(message => message.method === 'thread/name/set'));
  });
  await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory, { projectId: '../invalid' }), error => error.code === 'invalid_project');
});

test('fragmented replies and ordinary server notifications preserve request order', async t => {
  const { directory } = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) {
    child.stdout.write(JSON.stringify({ method: 'synthetic/status', params: { ok: true } }) + '\n');
    if (message.method === 'initialized') return;
    const result = message.method === 'initialize' ? {} : { thread: { id: THREAD, cwd: child.cwd, ephemeral: false } };
    const line = JSON.stringify({ id: message.id, result }) + '\n';
    child.stdout.write(line.slice(0, 8));
    child.stdout.write(line.slice(8));
  } });
  assert.equal((await new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory)).threadId, THREAD);
});

test('concurrent creation is rejected without a second process or thread/start request', async t => {
  const { directory } = await fixture(t);
  const started = deferred();
  let pending;
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method === 'initialize') child.reply(message.id, {});
    if (message.method === 'thread/start') { pending = { child, message }; started.resolve(); }
  } });
  const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess });
  const first = creator.create(directory);
  await started.promise;
  await assert.rejects(creator.create(directory), error => error.statusCode === 409 && error.code === 'creation_in_progress');
  pending.child.reply(pending.message.id, { thread: { id: THREAD, cwd: directory, ephemeral: false } });
  await first;
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
});

test('a timeout after dispatch is unknown and never replays thread/start', async t => {
  const { directory } = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) { if (message.method === 'initialize') child.reply(message.id, {}); } });
  const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
  await assert.rejects(creator.create(directory), error => error.statusCode === 504 && error.code === 'result_unknown' && /避免重复/.test(error.message));
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
  assert.ok(fake.children[0].kills.includes('SIGKILL'));
  assert.equal(creator.busy, false);
});

test('the total deadline also bounds waiting for close after a valid saved-thread reply', async t => {
  const { directory } = await fixture(t);
  const fake = fakeSpawner(t, { closeOnEnd: false, closeOnKill: false });
  const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
  await assert.rejects(creator.create(directory), error => error.code === 'result_unknown');
  assert.equal(fake.children[0].endObserved, true);
  assert.equal(fake.children[0].closed, false, 'sending a kill signal is not evidence that ownership was released');
  assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
  assert.equal(creator.busy, false);
});

test('metadata rejection or a lost naming reply leaves creation unknown without creating or naming twice', async t => {
  const { directory } = await fixture(t);
  for (const kind of ['rpc-error', 'timeout']) await t.test(kind, async t => {
    const fake = fakeSpawner(t, { handleNameSet: true, handler(message, child) {
      if (message.method !== 'thread/name/set') return child.defaultHandler(message);
      if (kind === 'rpc-error') child.stdout.write(JSON.stringify({ id: message.id, error: { message: 'Synthetic naming failure' } }) + '\n');
    } });
    await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 25 }).create(directory), error => error.code === 'result_unknown');
    assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
    assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/name/set').length, 1);
    assert.ok(!fake.children[0].messages.some(message => message.method.startsWith('turn/')));
  });
});

test('spawn and initialization failures release the lock before creation was dispatched', async t => {
  const { directory } = await fixture(t);
  for (const kind of ['spawn', 'error', 'close', 'timeout', 'primitive-result']) await t.test(kind, async t => {
    const fake = fakeSpawner(t, { throwOnSpawn: kind === 'spawn', handler(message, child) {
      if (kind === 'error') child.emit('error', new Error('Synthetic private spawn details'));
      else if (kind === 'close') child.close();
      else if (kind === 'primitive-result') child.reply(message.id, 17);
    } });
    const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 25 });
    await assert.rejects(creator.create(directory), error => error.code === 'creation_unavailable' && !/private/.test(error.message));
    assert.equal(creator.busy, false);
    assert.ok(fake.children.every(child => !child.messages.some(message => message.method === 'thread/start')));
  });
});

test('closing immediately after initialize cannot write a later thread/start into a dead process', async t => {
  const { directory } = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method === 'initialize') { child.reply(message.id, {}); child.close(); }
  } });
  await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory), error => error.code === 'creation_unavailable');
  assert.deepEqual(fake.children[0].messages.map(message => message.method), ['initialize']);
});

test('stream error events fail cleanly instead of becoming uncaught process errors', async t => {
  const { directory } = await fixture(t);
  for (const stream of ['stdin', 'stdout']) await t.test(stream, async t => {
    const fake = fakeSpawner(t, { handler(_message, child) { child[stream].emit('error', new Error('Synthetic stream error')); } });
    const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess });
    await assert.rejects(creator.create(directory), error => error.code === 'creation_unavailable');
    assert.equal(creator.busy, false);
    assert.ok(fake.children[0].kills.includes('SIGKILL'));
  });
});

test('malformed protocol frames fail closed without uncaught parser callbacks or a second start', async t => {
  const { directory } = await fixture(t);
  for (const frame of ['null\n', '[]\n', 'not-json\n', '{}\n', '{"id":null,"result":{}}\n', '{"id":2,"result":{},"error":{}}\n', '{"id":2}\n']) {
    await t.test(frame.trim(), async t => {
      const fake = fakeSpawner(t, { handler(message, child) {
        if (message.method === 'initialize') child.reply(message.id, {});
        if (message.method === 'thread/start') child.stdout.write(frame);
      } });
      const creator = new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 50 });
      await assert.rejects(creator.create(directory), error => error.code === 'result_unknown');
      assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
      assert.equal(creator.busy, false);
    });
  }
});

test('wrong RPC ids cannot complete a different request or cause an automatic replay', async t => {
  const { directory } = await fixture(t);
  for (const id of [999, '2']) await t.test(String(id), async t => {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method === 'initialize') child.reply(message.id, {});
      if (message.method === 'thread/start') child.reply(id, { thread: { id: THREAD, cwd: child.cwd, ephemeral: false } });
    } });
    await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess, timeoutMs: 25 }).create(directory), error => error.code === 'result_unknown');
    assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
  });
});

test('invalid saved-thread ids, wrong directories and ephemeral results never reach desktop opening', async t => {
  const { directory } = await fixture(t);
  for (const result of [
    null, {}, { thread: null }, { thread: { id: '../unsafe', cwd: directory, ephemeral: false } },
    { thread: { id: THREAD, cwd: '/other-directory', ephemeral: false } },
    { thread: { id: THREAD, cwd: directory, ephemeral: true } },
  ]) await t.test(JSON.stringify(result), async t => {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method === 'initialize') child.reply(message.id, {});
      if (message.method === 'thread/start') child.reply(message.id, result);
    } });
    await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory), error => error.code === 'result_unknown');
    assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, 1);
    assert.ok(fake.children[0].kills.includes('SIGKILL'));
  });
});

test('RPC rejections do not disclose error contents or create follow-up requests', async t => {
  const { directory } = await fixture(t);
  for (const phase of ['initialize', 'thread/start']) await t.test(phase, async t => {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method === phase) child.stdout.write(JSON.stringify({ id: message.id, error: { message: 'Synthetic private details' } }) + '\n');
      else child.defaultHandler(message);
    } });
    await assert.rejects(new ThreadCreator({ spawnProcess: fake.spawnProcess }).create(directory), error => {
      assert.equal(error.code, phase === 'initialize' ? 'creation_unavailable' : 'result_unknown');
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(fake.children[0].messages.filter(message => message.method === 'thread/start').length, phase === 'initialize' ? 0 : 1);
  });
});
