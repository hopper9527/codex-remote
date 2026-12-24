'use strict';

// Synthetic processes only: no real Codex account, thread, or model work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Writable, PassThrough } = require('node:stream');
const { ModelCatalog, ModelCatalogError } = require('./model-catalog.cjs');

const model = (overrides = {}) => ({ id: 'opaque-catalog-id', model: 'example-model', displayName: 'Example Model',
  description: 'Useful for ordinary work.', hidden: false, modelSpecialty: null,
  defaultReasoningEffort: 'medium', supportedReasoningEfforts: [
    { reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'medium', description: 'Balanced' },
  ], ...overrides });

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'model-catalog-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return cwd;
}

class FakeChild extends EventEmitter {
  constructor(options = {}) {
    super();
    this.messages = [];
    this.kills = [];
    this.closed = false;
    this.stdout = new PassThrough();
    this.stdin = new Writable({ write: (chunk, _encoding, callback) => {
      const message = JSON.parse(chunk.toString('utf8').trim());
      this.messages.push(message);
      callback();
      queueMicrotask(() => {
        if (options.handler) options.handler(message, this);
        else this.defaultHandler(message);
      });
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
    if (message.method === 'initialize') this.reply(message.id, { userAgent: 'synthetic' });
    else if (message.method === 'config/read') this.reply(message.id, { config: {}, origins: {} });
    else if (message.method === 'model/list') this.reply(message.id, { data: [model()], nextCursor: null });
    else assert.equal(message.method, 'initialized');
  }
  reply(id, result) { this.stdout.write(JSON.stringify({ id, result }) + '\n'); }
  close() { if (!this.closed) { this.closed = true; this.emit('close', 0); } }
  dispose() { this.stdin.destroy(); this.stdout.destroy(); }
}

function fakeSpawner(t, options = {}) {
  const calls = [], children = [];
  const spawnProcess = (binary, args, config) => {
    calls.push({ binary, args, config });
    const child = new FakeChild(options);
    children.push(child);
    return child;
  };
  t.after(() => children.forEach(child => child.dispose()));
  return { calls, children, spawnProcess };
}

test('catalogue reads only official discovery RPCs, projects model slug and closes before success', async t => {
  const cwd = await fixture(t);
  const fake = fakeSpawner(t);
  const catalog = new ModelCatalog({ binary: '/synthetic/codex', codexHome: path.join(cwd, 'home'), spawnProcess: fake.spawnProcess });
  assert.deepEqual(await catalog.list(cwd), [{ id: 'example-model', name: 'Example Model', description: 'Useful for ordinary work.',
    efforts: ['low', 'medium'], defaultEffort: 'medium' }]);
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0], child = fake.children[0];
  assert.equal(call.binary, '/synthetic/codex');
  assert.deepEqual(call.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(call.config.cwd, await fs.realpath(cwd));
  assert.equal(call.config.env.CODEX_HOME, path.join(cwd, 'home'));
  assert.deepEqual(call.config.stdio, ['pipe', 'pipe', 'ignore']);
  assert.ok(!call.config.shell);
  assert.deepEqual(child.messages.map(value => value.method), ['initialize', 'initialized', 'config/read', 'model/list']);
  assert.deepEqual(child.messages[0].params.capabilities, { experimentalApi: true, requestAttestation: false });
  assert.deepEqual(child.messages[2].params, { cwd: await fs.realpath(cwd), includeLayers: false });
  assert.deepEqual(child.messages[3].params, { includeHidden: false, cursor: null, limit: 100 });
  assert.equal(child.endObserved, true);
  assert.equal(child.closed, true);
  assert.deepEqual(child.kills, []);
});

test('catalogue follows bounded cursor pages and omits hidden and specialty models defensively', async t => {
  const cwd = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method !== 'model/list') return child.defaultHandler(message);
    if (message.params.cursor === null) child.reply(message.id, { data: [model(), model({ model: 'hidden', hidden: true }),
      model({ model: 'special', modelSpecialty: 'cyber' }), model({ model: 'codex-auto-review' })], nextCursor: 'next' });
    else child.reply(message.id, { data: [model({ model: 'second', displayName: 'Second' })], nextCursor: null });
  } });
  const result = await new ModelCatalog({ spawnProcess: fake.spawnProcess }).list(cwd);
  assert.deepEqual(result.map(value => value.id), ['example-model', 'second']);
  assert.equal(fake.children[0].messages.filter(value => value.method === 'model/list')[1].params.cursor, 'next');
});

test('cache is canonical-directory scoped, single flight, expires and cannot be mutated by callers', async t => {
  const cwd = await fixture(t), other = path.join(cwd, 'other'), alias = path.join(cwd, 'alias');
  await fs.mkdir(other); await fs.symlink(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  let now = 100;
  const fake = fakeSpawner(t);
  const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess, now: () => now, cacheMs: 100 });
  const [first, second] = await Promise.all([catalog.list(cwd), catalog.list(alias)]);
  assert.equal(fake.calls.length, 1);
  first[0].name = 'tampered'; first[0].efforts.push('unadvertised');
  assert.equal(second[0].name, 'Example Model');
  assert.deepEqual((await catalog.list(cwd))[0].efforts, ['low', 'medium']);
  await catalog.list(other);
  assert.equal(fake.calls.length, 2);
  now = 201;
  await catalog.list(cwd);
  assert.equal(fake.calls.length, 3);
});

test('custom provider must match effective config before any model discovery RPC', async t => {
  const cwd = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method === 'config/read') return child.reply(message.id, { config: { model_provider: 'custom-provider' }, origins: {} });
    child.defaultHandler(message);
  } });
  const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess });
  assert.equal((await catalog.list(cwd, { modelProvider: 'custom-provider' })).length, 1);
  await assert.rejects(catalog.list(cwd, { modelProvider: 'openai' }), ModelCatalogError);
  const rejected = fake.children[1];
  assert.deepEqual(rejected.messages.map(value => value.method), ['initialize', 'initialized', 'config/read']);
  assert.ok(rejected.kills.includes('SIGKILL'));
  assert.equal(catalog.cache.size, 1);
});

test('absent, null and empty provider fields resolve only to the official openai default', async t => {
  const cwd = await fixture(t);
  for (const configured of [undefined, null, '', 'openai']) {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method === 'config/read') return child.reply(message.id, { config: { model_provider: configured }, origins: {} });
      child.defaultHandler(message);
    } });
    const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess });
    for (const expected of [undefined, null, '', 'openai']) assert.equal((await catalog.list(cwd, { modelProvider: expected })).length, 1);
    assert.equal(fake.calls.length, 1);
    await assert.rejects(catalog.list(cwd, { modelProvider: 'different-provider' }), ModelCatalogError);
    assert.equal(fake.children[1].messages.some(value => value.method === 'model/list'), false);
  }
});

test('provider is part of both cache and single-flight identity for the same directory', async t => {
  const cwd = await fixture(t);
  let configured = 'openai';
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method === 'config/read') return child.reply(message.id, { config: { model_provider: configured }, origins: {} });
    child.defaultHandler(message);
  } });
  const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess });
  await catalog.list(cwd);
  configured = 'custom';
  const [first, second] = await Promise.all([catalog.list(cwd, { modelProvider: 'custom' }), catalog.list(cwd, { modelProvider: 'custom' })]);
  assert.equal(first.length, 1); assert.equal(second.length, 1); assert.equal(fake.calls.length, 2);
  assert.equal(catalog.cache.size, 2);
  await catalog.list(cwd, { modelProvider: 'openai' }); assert.equal(fake.calls.length, 2);
  const separate = new ModelCatalog({ spawnProcess: fake.spawnProcess });
  const results = await Promise.allSettled([separate.list(cwd, { modelProvider: 'custom' }), separate.list(cwd, { modelProvider: 'openai' })]);
  assert.deepEqual(results.map(value => value.status), ['fulfilled', 'rejected']); assert.equal(fake.calls.length, 4);
});

test('invalid provider or unreadable effective config fails closed without exposing config contents', async t => {
  const cwd = await fixture(t), fake = fakeSpawner(t);
  const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess });
  for (const modelProvider of [5, {}, 'bad\nprovider']) await assert.rejects(catalog.list(cwd, { modelProvider }), ModelCatalogError);
  assert.equal(fake.calls.length, 0);
  for (const config of [null, [], 'private-config-content', { model_provider: 42, private_field: 'secret' }]) {
    const invalid = fakeSpawner(t, { handler(message, child) {
      if (message.method === 'config/read') return child.reply(message.id, { config, origins: {} });
      child.defaultHandler(message);
    } });
    await assert.rejects(new ModelCatalog({ spawnProcess: invalid.spawnProcess }).list(cwd), error =>
      error instanceof ModelCatalogError && !error.message.includes('secret') && !error.message.includes('private'));
    assert.equal(invalid.children[0].messages.some(value => value.method === 'model/list'), false);
  }
});

test('failure clears single flight and is never cached or exposed verbatim', async t => {
  const cwd = await fixture(t);
  let count = 0;
  const fake = fakeSpawner(t);
  const catalog = new ModelCatalog({ spawnProcess(...args) {
    if (++count === 1) throw new Error('private credential payload');
    return fake.spawnProcess(...args);
  } });
  await assert.rejects(catalog.list(cwd), error => error instanceof ModelCatalogError &&
    error.statusCode === 503 && error.code === 'models_unavailable' && !error.message.includes('credential'));
  assert.equal((await catalog.list(cwd)).length, 1);
  assert.equal(count, 2);
});

test('invalid directories do not launch any process', async t => {
  const fake = fakeSpawner(t);
  const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess });
  for (const value of ['', 'relative', null, '/bad\npath']) await assert.rejects(catalog.list(value), ModelCatalogError);
  assert.equal(fake.calls.length, 0);
});

test('RPC rejection, early close and malformed output fail safely and kill the reader', async t => {
  const cwd = await fixture(t);
  for (const variant of ['rpc', 'close', 'json', 'wrong-id', 'double-result']) await t.test(variant, async t => {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method !== 'model/list') return child.defaultHandler(message);
      if (variant === 'rpc') child.stdout.write(JSON.stringify({ id: message.id, error: { message: 'private server data' } }) + '\n');
      if (variant === 'close') child.close();
      if (variant === 'json') child.stdout.write('invalid output\n');
      if (variant === 'wrong-id') child.reply(99999, {});
      if (variant === 'double-result') child.stdout.write(JSON.stringify({ id: message.id, result: {}, error: {} }) + '\n');
    } });
    await assert.rejects(new ModelCatalog({ spawnProcess: fake.spawnProcess }).list(cwd), ModelCatalogError);
    assert.ok(fake.children[0].kills.includes('SIGKILL'));
  });
});

test('discovery and shutdown share one deadline; no success is returned while child remains open', async t => {
  const cwd = await fixture(t);
  for (const shutdown of [false, true]) await t.test(String(shutdown), async t => {
    const fake = fakeSpawner(t, { closeOnEnd: false, closeOnKill: false, handler(message, child) {
      if (shutdown || message.method !== 'model/list') child.defaultHandler(message);
    } });
    const catalog = new ModelCatalog({ spawnProcess: fake.spawnProcess, timeoutMs: 20 });
    await assert.rejects(catalog.list(cwd), ModelCatalogError);
    assert.ok(fake.children[0].kills.includes('SIGKILL'));
    assert.equal(fake.children[0].closed, false);
    assert.equal(catalog.cache.size, 0);
  });
});

test('repeated or excessive cursor pages and oversized output are rejected', async t => {
  const cwd = await fixture(t);
  for (const variant of ['repeat', 'pages', 'large']) await t.test(variant, async t => {
    let page = 0;
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method !== 'model/list') return child.defaultHandler(message);
      if (variant === 'large') child.stdout.write('x'.repeat(4 * 1024 * 1024 + 1));
      else child.reply(message.id, { data: [model()], nextCursor: variant === 'repeat' ? 'same' : 'page-' + ++page });
    } });
    await assert.rejects(new ModelCatalog({ spawnProcess: fake.spawnProcess }).list(cwd), ModelCatalogError);
    assert.ok(fake.children[0].messages.length <= 13);
  });
});

test('malformed model metadata cannot advertise invalid switches or fabricated effort defaults', async t => {
  const cwd = await fixture(t);
  const variants = [{ model: 'bad\nslug' }, { model: 'x'.repeat(161) }, { supportedReasoningEfforts: [] },
    { supportedReasoningEfforts: [{ reasoningEffort: 'bad value' }] }, { defaultReasoningEffort: 'unsupported' }];
  for (const overrides of variants) {
    const fake = fakeSpawner(t, { handler(message, child) {
      if (message.method !== 'model/list') return child.defaultHandler(message);
      child.reply(message.id, { data: [model(overrides)], nextCursor: null });
    } });
    await assert.rejects(new ModelCatalog({ spawnProcess: fake.spawnProcess }).list(cwd), ModelCatalogError);
  }
});

test('labels and descriptions are bounded; an empty supported catalogue is unavailable', async t => {
  const cwd = await fixture(t);
  const fake = fakeSpawner(t, { handler(message, child) {
    if (message.method !== 'model/list') return child.defaultHandler(message);
    child.reply(message.id, { data: [model({ displayName: 'X'.repeat(200), description: '\u0000' + 'D'.repeat(900) })], nextCursor: null });
  } });
  const [value] = await new ModelCatalog({ spawnProcess: fake.spawnProcess }).list(cwd);
  assert.equal(value.name.length, 120);
  assert.equal(value.description.length, 600);
  assert.ok(!value.description.includes('\u0000'));
  const empty = fakeSpawner(t, { handler(message, child) {
    if (message.method !== 'model/list') return child.defaultHandler(message);
    child.reply(message.id, { data: [model({ hidden: true })], nextCursor: null });
  } });
  await assert.rejects(new ModelCatalog({ spawnProcess: empty.spawnProcess }).list(cwd), ModelCatalogError);
});
