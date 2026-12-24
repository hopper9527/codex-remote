'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ActionLedger } = require('./action-ledger.cjs');

const hash = value => createHash('sha256').update(value).digest('hex');
function privateFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hapi-ledger-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'private', 'actions.sqlite');
}

test('reservation survives restart as pending and cannot authorize a second action', t => {
  const file = privateFile(t);
  let ledger = new ActionLedger(file);
  const key = 'default:user42:request-do-not-store-plaintext';
  const fingerprint = hash('synthetic-fingerprint');
  assert.equal(ledger.get(key), null);
  assert.deepEqual(ledger.reserve(key, fingerprint), { fingerprint, status: 'pending', created: true });
  ledger.close();
  ledger = new ActionLedger(file);
  try {
    assert.deepEqual(ledger.get(key), { fingerprint, status: 'pending' });
    assert.deepEqual(ledger.reserve(key, fingerprint), { fingerprint, status: 'pending', created: false });
    assert.equal(ledger.reserve(key, hash('different')).fingerprint, fingerprint, 'conflicting fingerprint cannot overwrite old action');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file).includes(Buffer.from(key)), false, 'raw identity/request key is not persisted');
  } finally { ledger.close(); }
});

test('completed and failed results persist and terminal records cannot be overwritten', t => {
  const file = privateFile(t);
  let ledger = new ActionLedger(file);
  const fingerprint = hash('request');
  const error = { statusCode: 504, code: 'result_unknown', message: '结果尚未确认，请先查看最新记录。' };
  ledger.reserve('success', fingerprint);
  ledger.complete('success', { accepted: true });
  ledger.reserve('failure', fingerprint);
  ledger.fail('failure', { ...error, prompt: 'must not be stored', token: 'must not be stored' });
  ledger.close();
  ledger = new ActionLedger(file);
  try {
    assert.deepEqual(ledger.get('success'), { fingerprint, status: 'complete', result: { accepted: true } });
    assert.deepEqual(ledger.get('failure'), { fingerprint, status: 'failed', error });
    ledger.fail('success', error);
    ledger.complete('failure', { accepted: true });
    assert.equal(ledger.get('success').status, 'complete');
    assert.equal(ledger.get('failure').status, 'failed');
    assert.equal(fs.readFileSync(file).includes(Buffer.from('must not be stored')), false);
  } finally { ledger.close(); }
});

test('only safe boolean results and hashed fingerprints can be stored', t => {
  const ledger = new ActionLedger(privateFile(t));
  try {
    assert.throws(() => ledger.reserve('key', 'raw user text'), /must-be-sha256/);
    ledger.reserve('key', hash('safe'));
    assert.throws(() => ledger.complete('key', { accepted: true, prompt: 'private' }), /safe-flags-only/);
    assert.throws(() => ledger.complete('key', { token: 'secret' }), /safe-flags-only/);
    assert.throws(() => ledger.fail('key', { statusCode: 200, code: 'error', message: 'bad' }), /invalid-safe/);
    assert.equal(ledger.get('key').status, 'pending');
  } finally { ledger.close(); }
});

test('seven-day cleanup removes terminal records and retains old pending reservations', t => {
  const file = privateFile(t);
  let now = Date.UTC(2026, 0, 1);
  let ledger = new ActionLedger(file, { now: () => now });
  ledger.reserve('old-complete', hash('complete'));
  ledger.complete('old-complete', { opened: true });
  ledger.reserve('old-failure', hash('failure'));
  ledger.fail('old-failure', { statusCode: 409, code: 'state_expired', message: '状态已变化。' });
  ledger.reserve('old-pending', hash('pending'));
  ledger.close();
  now += 8 * 24 * 60 * 60 * 1000;
  ledger = new ActionLedger(file, { now: () => now });
  try {
    assert.equal(ledger.get('old-complete'), null);
    assert.equal(ledger.get('old-failure'), null);
    assert.equal(ledger.get('old-pending').status, 'pending');
  } finally { ledger.close(); }
});

test('refuses existing unrelated database without altering its bytes', t => {
  const file = privateFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const other = new DatabaseSync(file);
  other.exec('CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES (\'keep\')');
  other.close();
  const before = fs.readFileSync(file);
  assert.throws(() => new ActionLedger(file), /refusing-unrecognized/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('refuses a symlink to another database', t => {
  const file = privateFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = path.join(path.dirname(file), 'target.sqlite');
  fs.writeFileSync(target, 'untouched');
  (process.platform === 'win32' ? fs.linkSync : fs.symlinkSync)(target, file);
  assert.throws(() => new ActionLedger(file), /unsafe-ledger-file/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
});
