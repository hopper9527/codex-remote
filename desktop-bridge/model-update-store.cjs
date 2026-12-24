'use strict';

// Independent bridge metadata. Never open a Codex/HAPI database here, and
// never store chat text, access tokens, configuration, or raw owner snapshots.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const APPLICATION_ID = 0x48414d55; // HAMU, distinct from the action ledger and queue.
const SCHEMA_VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const RECORD_KEYS = ['kind', 'requestId', 'ownerClientId', 'model', 'effort'];

function threadId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('invalid-model-update-thread');
  return value;
}

function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== RECORD_KEYS.length || Object.keys(value).some(key => !RECORD_KEYS.includes(key)) ||
      value.kind !== 'model-settings' || typeof value.requestId !== 'string' || !UUID.test(value.requestId) ||
      typeof value.ownerClientId !== 'string' || !UUID.test(value.ownerClientId) ||
      typeof value.model !== 'string' || !MODEL.test(value.model) ||
      !(value.effort === null || (typeof value.effort === 'string' && EFFORT.test(value.effort)))) {
    throw new Error('invalid-model-update-record');
  }
  return value;
}

class ModelUpdateStore {
  constructor(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('model-update-store-requires-absolute-private-file');
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(directory), uid = process.getuid?.();
    if (!parent.isDirectory() || parent.isSymbolicLink() || (uid !== undefined && parent.uid !== uid)) throw new Error('unsafe-model-update-directory');
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);

    let created = false;
    try {
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.closeSync(fd);
      created = true;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1) throw new Error('unsafe-model-update-file');
    if (!created) {
      const inspect = new DatabaseSync(file, { readOnly: true });
      try {
        if (inspect.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID ||
            inspect.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) throw new Error('refusing-unrecognized-model-update-database');
      } finally { inspect.close(); }
    }
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
      if (created) {
        this.db.exec(`BEGIN IMMEDIATE;
          PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION};
          CREATE TABLE pending_model_updates(
            thread_id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            model TEXT NOT NULL,
            effort TEXT
          ) STRICT;
          COMMIT;`);
        require('./platform.cjs').syncDirectory(directory);
      }
      this.read = this.db.prepare('SELECT request_id AS requestId,owner_id AS ownerClientId,model,effort FROM pending_model_updates WHERE thread_id=?');
      this.insert = this.db.prepare('INSERT INTO pending_model_updates(thread_id,request_id,owner_id,model,effort) VALUES(?,?,?,?,?) ON CONFLICT(thread_id) DO NOTHING');
      this.remove = this.db.prepare('DELETE FROM pending_model_updates WHERE thread_id=? AND request_id=?');
    } catch (error) { this.db.close(); throw error; }
  }

  get(id) {
    const value = this.read.get(threadId(id));
    return value ? record({ kind: 'model-settings', ...value }) : null;
  }

  begin(id, value) {
    threadId(id); record(value);
    // SQLite FULL synchronous auto-commit finishes the durable reservation
    // before the caller can dispatch. A different request cannot overwrite it.
    return this.insert.run(id, value.requestId, value.ownerClientId, value.model, value.effort).changes === 1;
  }

  clear(id, requestId) {
    threadId(id);
    if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new Error('invalid-model-update-request');
    return this.remove.run(id, requestId).changes === 1;
  }

  close() { this.db.close(); }
}

module.exports = { ModelUpdateStore };
