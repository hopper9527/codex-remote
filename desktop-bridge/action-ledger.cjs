'use strict';

// Independent bridge metadata only. Never point this at Codex or HAPI storage.
// No message text, answers, authorization values, or full model responses belong
// in this ledger. Keys are hashed and successful results contain boolean flags and optional new-thread identity only.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const APPLICATION_ID = 0x48414442; // HADB, distinct from Codex and HAPI databases.
const SCHEMA_VERSION = 1;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FINGERPRINT = /^[a-f0-9]{64}$/;

function hashKey(key) {
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 1024) throw new Error('invalid-ledger-key');
  return createHash('sha256').update(key).digest('hex');
}

function successJson(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      Object.keys(result).length === 0 || Object.keys(result).some(key => key === 'threadId'
        ? !(result.accepted === true && typeof result.threadId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.threadId))
        : !['accepted', 'opened', 'deleted'].includes(key) || typeof result[key] !== 'boolean')) {
    throw new Error('ledger-result-must-contain-safe-flags-only');
  }
  return JSON.stringify(result);
}

function errorJson(error) {
  if (!error || typeof error !== 'object' || !Number.isInteger(error.statusCode) || error.statusCode < 400 || error.statusCode > 599 ||
      typeof error.code !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(error.code) ||
      typeof error.message !== 'string' || !error.message || error.message.length > 1000) {
    throw new Error('invalid-safe-ledger-error');
  }
  // Callers supply the bridge's static public error text, never a raw tool,
  // app-server, or authentication exception which could contain private data.
  return JSON.stringify({ statusCode: error.statusCode, code: error.code, message: error.message });
}

class ActionLedger {
  constructor(file, options = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('ledger-requires-absolute-private-file');
    this.file = file;
    this.now = options.now ?? Date.now;
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(directory);
    const uid = process.getuid?.();
    if (!parent.isDirectory() || parent.isSymbolicLink() || (uid !== undefined && parent.uid !== uid)) throw new Error('unsafe-ledger-directory');
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);

    let created = false;
    try {
      const descriptor = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.closeSync(descriptor);
      created = true;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1) throw new Error('unsafe-ledger-file');

    if (!created) {
      const inspect = new DatabaseSync(file, { readOnly: true });
      try {
        const applicationId = inspect.prepare('PRAGMA application_id').get().application_id;
        const version = inspect.prepare('PRAGMA user_version').get().user_version;
        if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) throw new Error('refusing-unrecognized-ledger-database');
      } finally { inspect.close(); }
    }
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);

    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
      if (created) {
        this.db.exec(`BEGIN IMMEDIATE;
          PRAGMA application_id = ${APPLICATION_ID};
          PRAGMA user_version = ${SCHEMA_VERSION};
          CREATE TABLE actions (
            key_hash TEXT PRIMARY KEY CHECK(length(key_hash)=64),
            fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
            status TEXT NOT NULL CHECK(status IN ('pending','complete','failed')),
            result_json TEXT,
            error_json TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          CREATE INDEX actions_retention ON actions(status, updated_at);
          COMMIT;`);
        require('./platform.cjs').syncDirectory(directory);
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS action_targets (
        key_hash TEXT PRIMARY KEY REFERENCES actions(key_hash) ON DELETE CASCADE,
        thread_id TEXT NOT NULL, kind TEXT NOT NULL
      ) STRICT;`);
      this.db.exec('DELETE FROM action_targets WHERE key_hash NOT IN (SELECT key_hash FROM actions)');
      this.bind = this.db.prepare('INSERT INTO action_targets VALUES(?,?,?)');
      this.read = this.db.prepare('SELECT a.fingerprint,a.status,a.result_json,a.error_json,t.thread_id,t.kind FROM actions a LEFT JOIN action_targets t USING(key_hash) WHERE a.key_hash = ?');
      this.insert = this.db.prepare("INSERT INTO actions(key_hash,fingerprint,status,created_at,updated_at) VALUES(?,?,'pending',?,?) ON CONFLICT(key_hash) DO NOTHING");
      this.finish = this.db.prepare("UPDATE actions SET status='complete',result_json=?,error_json=NULL,updated_at=? WHERE key_hash=? AND status='pending'");
      this.failure = this.db.prepare("UPDATE actions SET status='failed',result_json=NULL,error_json=?,updated_at=? WHERE key_hash=? AND status='pending'");
      this.prune = this.db.prepare("DELETE FROM actions WHERE status <> 'pending' AND updated_at < ?");
      this.prune.run(this.now() - RETENTION_MS);
    } catch (error) { this.db.close(); throw error; }
  }

  #record(row) {
    if (!row) return null;
    return { fingerprint: row.fingerprint, status: row.status,
      ...(row.thread_id ? { threadId: row.thread_id, kind: row.kind } : {}),
      ...(row.result_json ? { result: JSON.parse(row.result_json) } : {}),
      ...(row.error_json ? { error: JSON.parse(row.error_json) } : {}),
    };
  }

  get(key) { return this.#record(this.read.get(hashKey(key))); }

  reserve(key, fingerprint, target = null) {
    const keyHash = hashKey(key);
    if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) throw new Error('ledger-fingerprint-must-be-sha256');
    // This synchronous commit finishes before callers may dispatch the action.
    // A crash after this point leaves durable pending, which must be treated as
    // an unknown result rather than authorization to run the action again.
    if (target && (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target.threadId) ||
      !/^[a-z][a-z/-]{0,40}$/.test(target.kind))) throw Error('invalid-receipt-target');
    const time = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    let inserted;
    try {
      inserted = this.insert.run(keyHash, fingerprint, time, time).changes === 1;
      if (inserted && target) this.bind.run(keyHash, target.threadId, target.kind);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.prune.run(time - RETENTION_MS);
    return { ...this.#record(this.read.get(keyHash)), created: inserted };
  }

  complete(key, result) {
    const keyHash = hashKey(key);
    this.finish.run(successJson(result), this.now(), keyHash);
    const record = this.#record(this.read.get(keyHash));
    if (!record) throw new Error('ledger-reservation-missing');
    return record;
  }

  fail(key, error) {
    const keyHash = hashKey(key);
    this.failure.run(errorJson(error), this.now(), keyHash);
    const record = this.#record(this.read.get(keyHash));
    if (!record) throw new Error('ledger-reservation-missing');
    return record;
  }

  close() { this.db.close(); }
}

module.exports = { ActionLedger };
