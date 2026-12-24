import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
const rowSource = page.slice(page.indexOf('class DisplayMessage'), page.indexOf('class QuestionDraft'));
function method(name) {
  const expression = new RegExp('^  private (?:async )?' + name + '\\([^]*?^  \\}', 'm');
  const value = page.match(expression)?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const keyExpression = page.match(/\}, \(message: DisplayMessage\) => (message\.[a-zA-Z]+)\)/)?.[1];
assert.ok(keyExpression, 'history uses the saved row key generator');
const source = `class ChatMessage { id = ''; role = ''; text = ''; phase = ''; timestamp = ''; }
${rowSource}
class Harness {
  constructor() {
    Object.assign(this, { pageVisible: true, nearBottom: true, messages: [], messageData: new MessageDataSource(),
      totalMessages: 0, lastRevision: '', lastPendingFingerprint: '', hasNewMessages: false,
      detail: {}, questionDrafts: [], controlFresh: false, showingCache: false, scrolls: 0 });
  }
  showLatestMessages() { this.scrolls++; this.hasNewMessages = false; }
  cacheHistory() {}
  ${method('replaceMessages')}
  ${method('applyLatest')}
}
const rowKey = message => ${keyExpression};
export { Harness, MessageDataSource, rowKey };`;
const { Harness, MessageDataSource, rowKey } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));

const message = (id, text, extra = {}) => ({ id, text, role: 'assistant', phase: '', timestamp: '', ...extra });

test('cached progress and tools are hidden while replies, images and question text remain visible', () => {
  const data = new MessageDataSource();
  data.replace(['commentary','analysis','plan','activity'].map(phase=>message(phase,'Hidden',{phase})).concat([
    message('reply','Reply',{phase:'final_answer'}), message('ask','Choose',{phase:'question'}),
    message('image','',{images:[{id:'a'.repeat(64),label:'Screenshot'}]})]));
  assert.equal(data.totalCount(),3);
  assert.deepEqual([0,1,2].map(i=>data.getData(i).id),['reply','ask','image']);
});
const detail = (messages, revision = 'revision', totalMessages = messages.length) => ({
  page: { messages, revision, totalMessages, olderCursor: -1 }, pendingRequests: []
});

// Model the documented ArkUI key contract: an existing generated key reuses
// its rendered component. Data notifications alone do not rebuild that row.
class LazyRows {
  constructor(data) {
    this.data = data; this.components = new Map(); this.rows = []; this.changed = []; this.reloads = 0;
    data.registerDataChangeListener({ onDataChange: index => { this.changed.push(index); this.render(); },
      onDataReloaded: () => { this.reloads++; this.render(); } });
  }
  render() {
    this.rows = Array.from({ length: this.data.totalCount() }, (_, index) => {
      const item = this.data.getData(index), key = rowKey(item);
      if (!this.components.has(key)) this.components.set(key, { key, text: item.text, phase: item.phase, role: item.role });
      return this.components.get(key);
    });
  }
}

test('an existing streaming response visibly updates while unchanged rows retain their generated keys', () => {
  const state = new Harness(); const list = new LazyRows(state.messageData);
  state.applyLatest(detail([message('old', 'Earlier answer'), message('active', 'Start')], 'first'));
  const oldKey = list.rows[0].key, activeKey = list.rows[1].key;
  state.applyLatest(detail([message('old', 'Earlier answer'), message('active', 'Start and continue')], 'second'));
  assert.equal(list.rows[1].text, 'Start and continue');
  assert.equal(list.rows[0].key, oldKey);
  assert.notEqual(list.rows[1].key, activeKey);
  assert.deepEqual(list.changed, [1]);
  assert.equal(list.reloads, 1, 'streaming text must not reload the whole list');
});

test('same-revision text updates and metadata changes still reach their visible rows', () => {
  const state = new Harness(); const list = new LazyRows(state.messageData);
  state.applyLatest(detail([message('active', 'Draft')], 'repeated'));
  state.applyLatest(detail([message('active', 'Final', { phase: 'final_answer', timestamp: 'now' })], 'repeated'));
  assert.equal(list.rows[0].text, 'Final');
  assert.equal(list.rows[0].phase, 'final_answer');
  state.applyLatest(detail([message('active', 'Final', { phase: 'final_answer', timestamp: 'now', role: 'user' })], 'repeated'));
  assert.equal(list.rows[0].role, 'user');
});

test('tool-only revisions cause no row notifications, new-message flag or reading-position jump', () => {
  const state = new Harness(); const list = new LazyRows(state.messageData);
  state.applyLatest(detail([message('same', 'Visible answer')], 'first'));
  const firstKey = list.rows[0].key, scrolls = state.scrolls;
  state.nearBottom = false;
  state.applyLatest(detail([message('same', 'Visible answer')], 'tool-only'));
  assert.equal(list.rows[0].key, firstKey);
  assert.equal(state.hasNewMessages, false);
  assert.equal(state.scrolls, scrolls);
  assert.deepEqual(list.changed, []);
  assert.equal(list.reloads, 1);
});

test('new tail pages preserve earlier loaded rows and advertise actual new content to a reader above the end', () => {
  const state = new Harness(); const list = new LazyRows(state.messageData);
  state.applyLatest(detail([message('older', 'Earlier page'), message('tail', 'Draft')], 'first', 3));
  const olderKey = list.rows[0].key;
  state.nearBottom = false;
  state.applyLatest(detail([message('tail', 'Updated'), message('new', 'New answer')], 'second', 4));
  assert.deepEqual(list.rows.map(row => row.text), ['Earlier page', 'Updated', 'New answer']);
  assert.equal(list.rows[0].key, olderKey);
  assert.equal(state.hasNewMessages, true);
});

test('explicit delta removals replace only the latest window and preserve earlier pages', () => {
  const state = new Harness();
  state.applyLatest(detail([message('older', 'Earlier'), message('a', 'Old'), message('b', 'Removed')], 'one', 5));
  const next = detail([message('c', 'New'), message('a', 'Updated')], 'two', 5); next.page.removedMessageIds = ['b'];
  state.applyLatest(next);
  assert.deepEqual(state.messages.map(item => item.id), ['older', 'c', 'a']);
});

test('source object mutation cannot erase a row change before it is compared', () => {
  const data = new MessageDataSource(); const list = new LazyRows(data);
  const source = message('active', 'Before');
  data.replace([source]); const previousKey = list.rows[0].key;
  source.text = 'After'; data.replace([source]);
  assert.equal(list.rows[0].text, 'After'); assert.notEqual(list.rows[0].key, previousKey);
});

test('empty-to-visible updates and smaller authoritative histories replace the displayed window', () => {
  const state = new Harness(); const list = new LazyRows(state.messageData);
  state.applyLatest(detail([message('empty', '')], 'first', 1));
  assert.equal(list.rows.length, 0);
  state.applyLatest(detail([message('empty', 'Now visible')], 'first', 1));
  assert.equal(list.rows[0].text, 'Now visible');
  state.applyLatest(detail([], 'removed', 0));
  assert.equal(list.rows.length, 0);
});

test('image-only messages remain visible and image revisions rebuild just their row', () => {
  const data = new MessageDataSource();
  const image = message('image', '', { images: [{ id: 'a'.repeat(64), label: 'Screenshot' }] });
  const text = message('text', 'Unchanged');
  data.replace([image, text]);
  assert.equal(data.totalCount(), 2);
  const original = data.getData(0).renderKey, other = data.getData(1).renderKey;
  image.images[0].id = 'b'.repeat(64);
  assert.equal(data.getData(0).images[0].id, 'a'.repeat(64), 'display snapshots do not share mutable references');
  data.replace([image, text]);
  assert.notEqual(data.getData(0).renderKey, original);
  assert.equal(data.getData(1).renderKey, other);
});
