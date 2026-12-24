'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { QueueStore, settingsFingerprint } = require('./queue-store.cjs');
const id = '11111111-1111-4111-8111-111111111111';
const threadId = '22222222-2222-4222-8222-222222222222';
const ownerClientId = '33333333-3333-4333-8333-333333333333';
const identity = { userId: 1, namespace: 'default' };
const job = { id, threadId, ownerClientId, settingsHash: settingsFingerprint({ model: 'fake', effort: 'high' }), text: 'Queued work' };

test('queued text and binding persist; retries deduplicate and other identities cannot read or remove it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'queue.sqlite');
  let queue = new QueueStore(file);
  queue.enqueue(identity, job); queue.enqueue(identity, job);
  assert.equal(queue.pending(threadId).length, 1);
  assert.equal(queue.list({ ...identity, userId: 2 }, threadId).messages.length, 0);
  assert.equal(queue.remove({ ...identity, userId: 2 }, threadId, id), false);
  queue.pause(threadId, 'stopped'); queue.close();
  queue = new QueueStore(file);
  assert.deepEqual({ ...queue.pending(threadId)[0] }, { id, ownerClientId, settingsHash: job.settingsHash, text: job.text, status: 'queued' });
  assert.equal(queue.list(identity, threadId).paused, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(queue.remove(identity, threadId, id), true);
  assert.equal(queue.list(identity, threadId).messages.length, 0);
  assert.equal(queue.db.prepare('SELECT text FROM messages WHERE id=?').get(id).text, '');
  queue.close();
});

test('a crash after dispatch reservation is recovered as unknown and never automatically resumed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-queue-crash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'queue.sqlite');
  let queue = new QueueStore(file); queue.enqueue(identity, job);
  assert.equal(queue.markSending(id), true); assert.equal(queue.markSending(id), false); queue.close();
  queue = new QueueStore(file);
  assert.equal(queue.pending(threadId)[0].status, 'unknown');
  assert.deepEqual({ ...queue.control(threadId) }, { paused: 1, reason: 'result_unknown' });
  assert.throws(() => queue.resume(threadId), /result-unknown/);
  queue.sent(id); queue.resume(threadId);
  assert.equal(queue.list(identity, threadId).messages.length, 0);
  assert.equal(queue.control(threadId).paused, 0); queue.close();
});

test('settings hashes ignore property ordering and unrelated databases and symlinks remain untouched', t => {
  assert.equal(settingsFingerprint({ a: 1, b: { c: 2, d: 3 } }), settingsFingerprint({ b: { d: 3, c: 2 }, a: 1 }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-queue-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'other.sqlite'), db = new DatabaseSync(file);
  db.exec('CREATE TABLE private_data(value TEXT); INSERT INTO private_data VALUES(42)'); db.close();
  const before = fs.readFileSync(file);
  assert.throws(() => new QueueStore(file), /unrecognized/);
  assert.deepEqual(fs.readFileSync(file), before);
  const link = path.join(root, 'linked.sqlite'); (process.platform === 'win32' ? fs.linkSync : fs.symlinkSync)(file, link);
  assert.throws(() => new QueueStore(link), /unsafe-queue-file/);
});

test('dispatch confirmation deadline starts when sent, rather than when originally queued', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-queue-deadline-'));
  let now = 1000;
  const queue = new QueueStore(path.join(root, 'queue.sqlite'), { now: () => now });
  t.after(() => { queue.close(); fs.rmSync(root, { recursive: true, force: true }); });
  queue.enqueue(identity, job); now += 600000;
  queue.markSending(id); assert.equal(queue.sendingExpired(id), false);
  now += 30001; assert.equal(queue.sendingExpired(id), true);
});
