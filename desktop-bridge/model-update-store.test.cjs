'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { ModelUpdateStore } = require('./model-update-store.cjs');

const THREAD = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const OWNER = '44444444-4444-4444-8444-444444444444';
const pending = (overrides = {}) => ({ kind: 'model-settings', requestId: REQUEST,
  ownerClientId: OWNER, model: 'example-model', effort: 'high', ...overrides });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-update-store-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, 'pending.sqlite') };
}

test('model update reservation persists across restart and only its exact request can clear it', t => {
  const { file } = fixture(t);
  let store = new ModelUpdateStore(file);
  assert.equal(store.get(THREAD), null);
  assert.equal(store.begin(THREAD, pending()), true);
  assert.deepEqual(store.get(THREAD), pending());
  store.close();
  store = new ModelUpdateStore(file);
  try {
    assert.deepEqual(store.get(THREAD), pending());
    assert.equal(store.clear(THREAD, OTHER), false);
    assert.equal(store.clear(OTHER, REQUEST), false);
    assert.deepEqual(store.get(THREAD), pending());
    assert.equal(store.clear(THREAD, REQUEST), true);
    assert.equal(store.clear(THREAD, REQUEST), false);
    assert.equal(store.get(THREAD), null);
  } finally { store.close(); }
  const reopened = new ModelUpdateStore(file);
  try { assert.equal(reopened.get(THREAD), null); } finally { reopened.close(); }
});

test('another connection or repeated request cannot overwrite an unconfirmed model update', t => {
  const { file } = fixture(t);
  const first = new ModelUpdateStore(file), second = new ModelUpdateStore(file);
  try {
    assert.equal(first.begin(THREAD, pending()), true);
    assert.equal(first.begin(THREAD, pending()), false);
    assert.equal(second.begin(THREAD, pending({ requestId: OTHER, model: 'different-model', effort: null })), false);
    assert.deepEqual(second.get(THREAD), pending());
    assert.equal(second.begin(OTHER, pending({ requestId: OTHER, effort: null })), true);
    assert.equal(first.get(OTHER).effort, null);
    assert.equal(second.clear(THREAD, REQUEST), true);
    assert.equal(first.begin(THREAD, pending({ requestId: OTHER })), true);
    assert.equal(first.clear(THREAD, REQUEST), false, 'a stale response cannot clear the newer reservation');
    assert.equal(first.get(THREAD).requestId, OTHER);
  } finally { first.close(); second.close(); }
});

test('reservation survives immediate writer exit after the synchronous commit', t => {
  const { file } = fixture(t);
  const source = `const {ModelUpdateStore}=require(process.argv[1]);
    const store=new ModelUpdateStore(process.argv[2]);
    if (!store.begin(${JSON.stringify(THREAD)},${JSON.stringify(pending())})) process.exit(2);
    process.exit(0);`;
  execFileSync(process.execPath, ['-e', source, require.resolve('./model-update-store.cjs'), file], { stdio: 'pipe' });
  const store = new ModelUpdateStore(file);
  try {
    assert.deepEqual(store.get(THREAD), pending());
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { store.close(); }
});

test('metadata is private and contains only the minimum model receipt fields', t => {
  const { directory, file } = fixture(t);
  fs.chmodSync(directory, 0o755);
  const store = new ModelUpdateStore(file);
  try {
    if (process.platform !== 'win32') assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    store.begin(THREAD, pending());
    assert.deepEqual(store.db.prepare('PRAGMA table_info(pending_model_updates)').all().map(value => value.name),
      ['thread_id', 'request_id', 'owner_id', 'model', 'effort']);
    const value = store.get(THREAD);
    value.model = 'mutated-by-caller';
    assert.equal(store.get(THREAD).model, 'example-model');
  } finally { store.close(); }
  fs.chmodSync(file, 0o644);
  const reopened = new ModelUpdateStore(file);
  try { if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600); } finally { reopened.close(); }
});

test('invalid UUIDs, model and effort values or additional private fields are rejected before writing', t => {
  const { file } = fixture(t);
  const store = new ModelUpdateStore(file);
  try {
    for (const id of [null, '', 'not-a-thread', THREAD + '\n', 1]) {
      assert.throws(() => store.begin(id, pending()), /invalid-model-update-thread/);
      assert.throws(() => store.get(id), /invalid-model-update-thread/);
      assert.throws(() => store.clear(id, REQUEST), /invalid-model-update-thread/);
    }
    const invalid = [null, [], pending({ kind: 'messages' }), pending({ requestId: 'bad' }),
      pending({ ownerClientId: 'bad' }), pending({ model: 'x'.repeat(161) }), pending({ model: 'bad\nmodel' }),
      pending({ effort: undefined }), pending({ effort: 'High' }), pending({ effort: 'x'.repeat(33) }),
      pending({ accessToken: 'must-never-persist' }), pending({ text: 'private-chat-content' }),
      pending({ permissions: 'all' }), pending({ provider: 'other' })];
    for (const value of invalid) assert.throws(() => store.begin(THREAD, value), /invalid-model-update-record/);
    assert.throws(() => store.clear(THREAD, 'invalid'), /invalid-model-update-request/);
    assert.equal(store.get(THREAD), null);
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM pending_model_updates').get().count, 0);
  } finally { store.close(); }
  assert.ok(!fs.readFileSync(file).includes(Buffer.from('must-never-persist')));
  assert.ok(!fs.readFileSync(file).includes(Buffer.from('private-chat-content')));
});

test('unrelated databases and unsupported versions are refused without changing their bytes', t => {
  const { directory } = fixture(t);
  for (const version of [0, 99]) {
    const file = path.join(directory, 'unrelated-' + version + '.sqlite');
    const database = new DatabaseSync(file);
    database.exec(`PRAGMA application_id=${version === 99 ? 0x48414d55 : 0x48414442}; PRAGMA user_version=${version}; CREATE TABLE private_data(value TEXT); INSERT INTO private_data VALUES('preserve');`);
    database.close();
    const bytes = fs.readFileSync(file);
    assert.throws(() => new ModelUpdateStore(file), /refusing-unrecognized-model-update-database/);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  const empty = path.join(directory, 'empty'); fs.writeFileSync(empty, '');
  assert.throws(() => new ModelUpdateStore(empty), /refusing-unrecognized-model-update-database/);
  assert.equal(fs.readFileSync(empty).length, 0);
});

test('relative paths, symlink database paths and symlink immediate directories are refused', t => {
  const { directory, file } = fixture(t);
  assert.throws(() => new ModelUpdateStore('relative.sqlite'), /absolute-private-file/);
  const original = new ModelUpdateStore(file); original.close();
  const link = path.join(directory, 'linked.sqlite'); (process.platform === 'win32' ? fs.linkSync : fs.symlinkSync)(file, link);
  assert.throws(() => new ModelUpdateStore(link), /unsafe-model-update-file/);
  const realDirectory = path.join(directory, 'real'); fs.mkdirSync(realDirectory);
  const directoryLink = path.join(directory, 'linked'); fs.symlinkSync(realDirectory, directoryLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => new ModelUpdateStore(path.join(directoryLink, 'pending.sqlite')), /unsafe-model-update-directory/);
  assert.deepEqual(fs.readdirSync(realDirectory), []);
});
