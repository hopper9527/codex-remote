'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { ThreadStore } = require('./thread-store.cjs');

const ID = '11111111-1111-1111-1111-111111111111';
function record(text) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
    id: 'answer', type: 'AgentMessage', content: [{ type: 'Text', text }]
  } } }) + '\n';
}
function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-live-history-'));
  fs.mkdirSync(path.join(root, 'sessions'));
  const file = path.join(root, 'sessions', 'synthetic.jsonl');
  fs.writeFileSync(file, record('Initial'));
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, rollout_path TEXT, history_mode TEXT, source TEXT)');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)').run(ID, '', 'Synthetic', '/synthetic', 1, 0, file, 'paginated', 'cli');
  db.close();
  const store = new ThreadStore({ codexHome: root });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { file, root, store };
}

test('overlapping incremental history polls cannot publish an older tail after a newer answer', async t => {
  const { file, store } = fixture(t);
  await store.history(ID);
  fs.appendFileSync(file, record('Intermediate'));
  const entered = gate(), release = gate();
  const original = fs.createReadStream;
  let blocked = false;
  fs.createReadStream = function (...args) {
    const input = original.apply(this, args);
    if (args[0] !== file || blocked) return input;
    blocked = true;
    return { async *[Symbol.asyncIterator]() { entered.resolve(); await release.promise; yield* input; },
      destroy() { input.destroy(); } };
  };
  t.after(() => { release.resolve(); fs.createReadStream = original; });
  const first = store.history(ID);
  await entered.promise;
  fs.appendFileSync(file, record('Latest'));
  let completed = false;
  const second = store.history(ID).then(result => { completed = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(completed, false, 'the later tail read waits for the active read to commit its offset');
  release.resolve();
  const views = await Promise.all([first, second]);
  assert.equal(views[1].messages.at(-1).text, 'Latest');
  assert.equal(views[1].totalMessages, 1);
  assert.equal((await store.history(ID)).messages.at(-1).text, 'Latest');
});

test('an atomically replaced history file invalidates cache even when its size and mtime match', async t => {
  const { file, store } = fixture(t);
  const before = await store.history(ID), stat = fs.statSync(file);
  const replacement = file + '.replacement';
  fs.writeFileSync(replacement, record('Updated'));
  assert.equal(fs.statSync(replacement).size, stat.size);
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, file);
  // Match the exact filesystem timestamp used by the replacement. The inode
  // is the only changing cache field in this regression scenario.
  store.cache.get(ID).mtime = fs.statSync(file).mtimeMs;
  const after = await store.history(ID);
  assert.equal(before.messages.at(-1).text, 'Initial');
  assert.equal(after.messages.at(-1).text, 'Updated');
});

test('one failed read does not poison the next read queue for that conversation', async t => {
  const { file, store } = fixture(t);
  fs.unlinkSync(file);
  await assert.rejects(store.history(ID));
  fs.writeFileSync(file, record('Recovered'));
  assert.equal((await store.history(ID)).messages.at(-1).text, 'Recovered');
  assert.equal(store.historyReads.size, 0);
});
