'use strict';

// Explicitly authorized delayed messages, separate from the desktop's native
// queue. Text stays in this user's private local database until sent/discarded.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const APP_ID = 0x48415142;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
function queueRevision(id, text) {
  return createHash('sha256').update(JSON.stringify([id, text])).digest('hex');
}
function identityKey(identity) {
  return createHash('sha256').update(JSON.stringify([identity.namespace, identity.userId])).digest('hex');
}
function settingsFingerprint(settings) {
  const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(normalize(settings))).digest('hex');
}

class QueueStore {
  constructor(file, { now = Date.now } = {}) {
    if (!path.isAbsolute(file)) throw new Error('queue-requires-absolute-private-file');
    this.now = now;
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(directory), uid = process.getuid?.();
    if (!parent.isDirectory() || parent.isSymbolicLink() || (uid !== undefined && parent.uid !== uid)) throw new Error('unsafe-queue-directory');
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
    let created = false;
    try {
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.closeSync(fd); created = true;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1) throw new Error('unsafe-queue-file');
    if (!created) {
      const inspect = new DatabaseSync(file, { readOnly: true });
      try {
        if (inspect.prepare('PRAGMA application_id').get().application_id !== APP_ID || inspect.prepare('PRAGMA user_version').get().user_version !== 1)
          throw new Error('refusing-unrecognized-queue-database');
      } finally { inspect.close(); }
    }
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    if (created) this.db.exec(`BEGIN IMMEDIATE; PRAGMA application_id=${APP_ID}; PRAGMA user_version=1;
      CREATE TABLE messages(sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, identity_hash TEXT NOT NULL,
        thread_id TEXT NOT NULL, owner_id TEXT NOT NULL, settings_hash TEXT NOT NULL, text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','sending','unknown','sent','cancelled')), created_at INTEGER NOT NULL,
        dispatched_at INTEGER) STRICT;
      CREATE TABLE controls(thread_id TEXT PRIMARY KEY, paused INTEGER NOT NULL, reason TEXT NOT NULL) STRICT;
      COMMIT;`);
    // A crash between commit-before-dispatch and its reply is never replayed.
    this.db.exec("INSERT INTO controls SELECT DISTINCT thread_id,1,'result_unknown' FROM messages WHERE status='sending' ON CONFLICT(thread_id) DO UPDATE SET paused=1,reason='result_unknown'; UPDATE messages SET status='unknown' WHERE status='sending';");
    this.db.prepare("DELETE FROM messages WHERE status IN ('sent','cancelled') AND created_at < ?").run(now() - 7 * 86400000);
  }
  enqueue(identity, { id, threadId, ownerClientId, settingsHash, text }) {
    if (![id, threadId, ownerClientId].every(value => ID.test(value ?? '')) || !HASH.test(settingsHash ?? '') || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) throw new Error('invalid-queued-message');
    const key = identityKey(identity);
    const existing = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    if (existing) {
      if (existing.identity_hash !== key || existing.thread_id !== threadId || (existing.text && existing.text !== text)) throw new Error('queue-request-conflict');
      return;
    }
    if (this.db.prepare("SELECT count(*) AS n FROM messages WHERE status IN ('queued','sending','unknown')").get().n >= 100 ||
        this.db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND status IN ('queued','sending','unknown')").get(threadId).n >= 20) throw new Error('queue-full');
    this.db.prepare("INSERT INTO messages(id,identity_hash,thread_id,owner_id,settings_hash,text,status,created_at) VALUES(?,?,?,?,?,?,'queued',?)")
      .run(id, key, threadId, ownerClientId, settingsHash, text, this.now());
  }
  control(threadId) { return this.db.prepare('SELECT paused,reason FROM controls WHERE thread_id=?').get(threadId) || { paused: 0, reason: '' }; }
  list(identity, threadId) {
    const control = this.control(threadId);
    return { source: 'bridge', paused: Boolean(control.paused), messages: this.db.prepare("SELECT id,text,status FROM messages WHERE identity_hash=? AND thread_id=? AND status IN ('queued','sending','unknown') ORDER BY sequence")
      .all(identityKey(identity), threadId).map(row => ({ ...row, revision: queueRevision(row.id, row.text), reason: row.status === 'unknown' ? 'result_unknown' : control.reason || null })) };
  }
  edit(identity, threadId, id, revision, text) {
    if (!HASH.test(revision ?? '') || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) throw new Error('invalid-queued-message');
    const key = identityKey(identity);
    const row = this.db.prepare("SELECT text FROM messages WHERE identity_hash=? AND thread_id=? AND id=? AND status='queued'").get(key, threadId, id);
    if (!row || queueRevision(id, row.text) !== revision) return false;
    return this.db.prepare("UPDATE messages SET text=? WHERE identity_hash=? AND thread_id=? AND id=? AND status='queued' AND text=?")
      .run(text, key, threadId, id, row.text).changes === 1;
  }
  threads() { return this.db.prepare("SELECT DISTINCT thread_id AS id FROM messages WHERE status IN ('queued','sending','unknown')").all(); }
  pending(threadId) { return this.db.prepare("SELECT id,owner_id AS ownerClientId,settings_hash AS settingsHash,text,status FROM messages WHERE thread_id=? AND status IN ('queued','sending','unknown') ORDER BY sequence").all(threadId); }
  pause(threadId, reason) {
    if (!['stopped', 'owner_changed', 'settings_changed', 'result_unknown', 'offline', 'archived', 'dispatch_rejected'].includes(reason)) throw new Error('invalid-queue-pause-reason');
    this.db.prepare('INSERT INTO controls VALUES(?,1,?) ON CONFLICT(thread_id) DO UPDATE SET paused=1,reason=excluded.reason').run(threadId, reason);
  }
  resume(threadId) {
    if (this.pending(threadId).some(row => ['sending','unknown'].includes(row.status))) throw new Error('queue-result-unknown');
    this.db.prepare("INSERT INTO controls VALUES(?,0,'') ON CONFLICT(thread_id) DO UPDATE SET paused=0,reason=''").run(threadId);
  }
  markSending(id) { return this.db.prepare("UPDATE messages SET status='sending',dispatched_at=? WHERE id=? AND status='queued'").run(this.now(), id).changes === 1; }
  sendingExpired(id, timeoutMs = 30000) {
    const row = this.db.prepare("SELECT dispatched_at FROM messages WHERE id=? AND status='sending'").get(id);
    return Boolean(row && row.dispatched_at <= this.now() - timeoutMs);
  }
  sent(id) { this.db.prepare("UPDATE messages SET status='sent',text='' WHERE id=? AND status IN ('sending','unknown')").run(id); }
  unknown(id) { this.db.prepare("UPDATE messages SET status='unknown' WHERE id=? AND status='sending'").run(id); }
  rejected(id) { this.db.prepare("UPDATE messages SET status='queued' WHERE id=? AND status='sending'").run(id); }
  remove(identity, threadId, id) {
    return this.db.prepare("UPDATE messages SET status='cancelled',text='' WHERE identity_hash=? AND thread_id=? AND id=? AND status IN ('queued','unknown')")
      .run(identityKey(identity), threadId, id).changes === 1;
  }
  close() { this.db.close(); }
}
module.exports = { QueueStore, settingsFingerprint };
