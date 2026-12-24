'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { zstdCompressSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { ThreadStore } = require('./thread-store.cjs');

const ID = '11111111-1111-1111-1111-111111111111';
function records(replies) {
  return [JSON.stringify({ type: 'session_meta', payload: { id: ID } }),
    ...replies.map((text, i) => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-27T00:00:00Z',
      payload: { type: 'item_completed', item: { id: 'reply-' + i, type: 'AgentMessage',
        phase: 'final', content: [{ type: 'Text', text }] } } }))].join('\n') + '\n';
}

function fixture(t, { archived = false, compressedPathInDatabase = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-compressed-history-'));
  const directory = path.join(root, archived ? 'archived_sessions' : 'sessions', '2026', '10', '27');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'synthetic.jsonl');
  const compressed = file + '.zst';
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, rollout_path TEXT, history_mode TEXT, source TEXT)');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)').run(ID, '', 'Synthetic', '/synthetic', 1,
    archived ? 1 : 0, compressedPathInDatabase ? compressed : file, 'paginated', 'cli');
  db.close();
  const store = new ThreadStore({ codexHome: root });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const writeCompressed = replies => fs.writeFileSync(compressed, zstdCompressSync(Buffer.from(records(replies))));
  return { root, file, compressed, store, writeCompressed };
}

test('compressed desktop history is readable through its original database path and retains pagination', async t => {
  const { store, writeCompressed } = fixture(t);
  writeCompressed(['First', 'Second', 'Third']);
  const latest = await store.history(ID, { limit: 2 });
  assert.deepEqual(latest.messages.map(item => item.text), ['Second', 'Third']);
  assert.equal(latest.messages[0].timestamp, '2026-10-27T00:00:00Z');
  assert.equal(latest.totalMessages, 3);
  assert.equal(latest.olderCursor, 1);
  const older = await store.history(ID, { before: latest.olderCursor, limit: 2 });
  assert.deepEqual(older.messages.map(item => item.text), ['First']);
  assert.equal(older.olderCursor, null);
});

test('archived history can reference the compressed file directly', async t => {
  const { store, writeCompressed } = fixture(t, { archived: true, compressedPathInDatabase: true });
  writeCompressed(['Archived reply']);
  const history = await store.history(ID);
  assert.equal(history.archived, true);
  assert.equal(history.messages[0].text, 'Archived reply');
});

test('an active uncompressed file takes precedence over an older compressed copy', async t => {
  const { file, store, writeCompressed } = fixture(t);
  writeCompressed(['Old reply']);
  fs.writeFileSync(file, records(['Current reply']));
  assert.equal((await store.history(ID)).messages[0].text, 'Current reply');
  fs.unlinkSync(file);
  assert.equal((await store.history(ID)).messages[0].text, 'Old reply');
});

test('compressed history changes are read in full without reusing a decompressed byte offset', async t => {
  const { store, writeCompressed } = fixture(t);
  writeCompressed(['Initial']);
  assert.equal((await store.history(ID)).totalMessages, 1);
  writeCompressed(['Initial', 'Later reply '.repeat(80)]);
  const updated = await store.history(ID);
  assert.equal(updated.totalMessages, 2);
  assert.equal(updated.messages.at(-1).text, 'Later reply '.repeat(80));
});

test('a corrupt compressed file fails cleanly and a later valid replacement can be read', async t => {
  const { compressed, store, writeCompressed } = fixture(t);
  fs.writeFileSync(compressed, Buffer.from('invalid zstd'));
  await assert.rejects(store.history(ID));
  writeCompressed(['Recovered']);
  assert.equal((await store.history(ID)).messages[0].text, 'Recovered');
  assert.equal(store.historyReads.size, 0);
});

test('a compressed sibling symlink cannot escape session storage', async t => {
  const { root, compressed, store } = fixture(t);
  const outside = path.join(root, 'outside.jsonl.zst');
  fs.writeFileSync(outside, zstdCompressSync(Buffer.from(records(['Outside']))));
  (process.platform === 'win32' ? fs.linkSync : fs.symlinkSync)(outside, compressed);
  await assert.rejects(store.history(ID), /History path outside Codex session storage/);
});
