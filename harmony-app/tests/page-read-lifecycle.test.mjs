import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

// Exercise the saved page's actual asynchronous methods without rendering
// ArkUI. Requests are controllable promises, so ordering is deterministic.
const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
const recoverySource = await readFile(new URL('../entry/src/main/ets/presentation/ReadRecovery.ts', import.meta.url), 'utf8');
const recoveryJS = stripTypeScriptTypes(recoverySource).replace('export class', 'class');
function method(name) {
  const expression = new RegExp('^  (?:private )?(?:async )?' + name + '\\([^]*?^  \\}', 'm');
  const value = page.match(expression)?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const names = ['onPageShow', 'onPageHide', 'refreshVisible', 'connectComputer', 'changeArchive',
  'selectThread', 'loadEarlier', 'loadProjectChoices', 'retryConnection'];
const source = `${recoveryJS}
class ModelSettings { model=''; models=[]; canUpdate=false; updateToken=''; reason=''; }
class ThreadDetail { id = ''; page = { messages: [], totalMessages: 0 }; }
const recoverableReadFailure = () => true;
class Harness {
  constructor(client) {
    Object.assign(this, { client, readRecovery: new ReadRecovery(), readEpoch: 0, readBusy: false,
      pageVisible: true, busy: false, loadingDetail: false, loadingOlder: false, loadingProjects: false,
      controlFresh: false, showingCache: false, screen: 'threads', listMode: 'all', newThreadMode: 'general',
      viewVersion: 0, modelReadRequest: 0, modelSettings: new ModelSettings(), composerTools: '', projectReadRequest: 0, currentComputer: { id: 'computer' }, detail: new ThreadDetail(),
      threads: [], projects: [], messages: [], drafts: new Map(), clearedDrafts: new Map(),
      historyCache: { get: () => undefined }, applied: [], errors: [], olderCursor: 10,
      firstVisibleIndex: 0, pasteRequest: 0, projectDirectory: '', retryingConnection: false,
      messageScroller: { scrollToIndex() {} } });
  }
  startPolling() {} stopPolling() {} saveCurrentDraft() {} clearNotice() {} loadModelChoices() {}
  draftKey(a, b) { return a + ':' + b; }
  replaceMessages(value) { this.messages = value; }
  cacheHistory() {} showLatestMessages() {}
  reportError(error) { this.errors.push(error.message); }
  applyLatest(value) { this.applied.push(value.marker); this.controlFresh = this.pageVisible; }
  ${names.map(method).join('\n')}
}
export { Harness };`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const thread = { id: 'thread', title: 'Synthetic', cwd: '/synthetic', project: 'Synthetic', status: 'idle' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('foreground return bypasses an unfinished first detail read and ignores its late result', async () => {
  const old = deferred(); const current = deferred(); let reads = 0;
  const state = new Harness({ readThread: () => (++reads === 1 ? old : current).promise, prepareForResume() {} });
  const initial = state.selectThread(thread);
  assert.equal(state.loadingDetail, true);
  state.onPageHide();
  assert.equal(state.loadingDetail, false);
  state.onPageShow();
  assert.equal(reads, 2, 'resume starts a new GET before the old one finishes');
  old.resolve({ marker: 'old' }); await initial;
  assert.deepEqual(state.applied, []);
  assert.equal(state.controlFresh, false);
  current.resolve({ marker: 'current' }); await tick();
  assert.deepEqual(state.applied, ['current']);
  assert.equal(state.controlFresh, true);
});

test('manual retry supersedes a stalled poll, preserves drafts and ignores the old reply', async () => {
  const old = deferred(); const fresh = deferred(); let reads = 0; let rotations = 0;
  const state = new Harness({ readThread: () => (++reads === 1 ? old : fresh).promise,
    prepareForRetry(id) { assert.equal(id, 'computer'); rotations++; } });
  state.screen = 'chat'; state.detail.id = 'thread'; state.draft = 'unsent draft';
  const polling = state.refreshVisible(true);
  const retry = state.retryConnection();
  assert.equal(reads, 2); assert.equal(rotations, 1);
  assert.equal(state.retryingConnection, true);
  await state.retryConnection();
  assert.equal(reads, 2, 'repeat clicks cannot spawn more pools');
  old.resolve({ marker: 'stale' }); await polling;
  assert.deepEqual(state.applied, []);
  fresh.resolve({ marker: 'fresh' }); await retry;
  assert.deepEqual(state.applied, ['fresh']);
  assert.equal(state.draft, 'unsent draft');
  assert.equal(state.retryingConnection, false);
  assert.match(state.infoText, /已恢复连接/);
});

test('manual retry replaces a stalled first read but never releases a submitted write', async () => {
  const old = deferred(); let reads = 0;
  const state = new Harness({ listThreads: async () => ++reads === 1 ? old.promise : [{ marker: 'fresh' }],
    prepareForRetry() {} });
  const first = state.connectComputer({ id: 'computer' });
  assert.equal(state.readBusy, true);
  await state.retryConnection();
  assert.equal(reads, 2); assert.equal(state.busy, false);
  old.resolve([{ marker: 'stale' }]); await first;
  assert.deepEqual(state.threads, [{ marker: 'fresh' }]);
  state.busy = true; state.readBusy = false;
  await state.retryConnection();
  assert.equal(reads, 2); assert.equal(state.busy, true);
});

test('failed retry reports the failure and retains automatic recovery', async () => {
  const state = new Harness({ listThreads: async () => { throw new Error('synthetic network unavailable'); },
    prepareForRetry() {} });
  state.controlFresh = true;
  await state.retryConnection();
  assert.equal(state.retryingConnection, false);
  assert.equal(state.controlFresh, false);
  assert.deepEqual(state.errors, ['synthetic network unavailable']);
  assert.notEqual(state.infoText, '已恢复连接，内容已更新。');
  assert.equal(state.readRecovery.failures, 1);
});

test('backgrounding a retry prevents stale success and unlocks the foreground read', async () => {
  const old = deferred(); const fresh = deferred(); let reads = 0;
  const state = new Harness({ listThreads: () => (++reads === 1 ? old : fresh).promise,
    prepareForRetry() {}, prepareForResume() {} });
  const retry = state.retryConnection();
  state.onPageHide(); state.onPageShow();
  old.resolve([{ marker: 'stale' }]); await retry;
  assert.deepEqual(state.threads, []);
  assert.notEqual(state.infoText, '已恢复连接，内容已更新。');
  fresh.resolve([{ marker: 'fresh' }]); await tick();
  assert.deepEqual(state.threads, [{ marker: 'fresh' }]);
});

test('a late initial-read error cannot show a stale disconnect or release a newer detail gate', async () => {
  const old = deferred(); const current = deferred(); let reads = 0;
  const state = new Harness({ readThread: () => (++reads === 1 ? old : current).promise, prepareForResume() {} });
  const initial = state.selectThread(thread);
  state.onPageHide(); state.pageVisible = true;
  const next = state.selectThread(thread);
  old.reject(new Error('old disconnect')); await initial;
  assert.deepEqual(state.errors, []);
  assert.equal(state.loadingDetail, true);
  current.resolve({ marker: 'current' }); await next;
  assert.equal(state.loadingDetail, false);
});

test('an interrupted earlier-page read cannot prepend stale content after a foreground refresh', async () => {
  const old = deferred(); const current = deferred(); let reads = 0;
  const state = new Harness({ readThread: () => (++reads === 1 ? old : current).promise, prepareForResume() {} });
  state.screen = 'chat'; state.detail.id = thread.id;
  state.messages = [{ id: 'visible', text: 'Synthetic visible message' }];
  const earlier = state.loadEarlier();
  state.onPageHide(); state.onPageShow();
  assert.equal(reads, 2);
  old.resolve({ page: { messages: [{ id: 'stale', text: 'Synthetic stale message' }], olderCursor: 0 } });
  await earlier;
  assert.deepEqual(state.messages.map(item => item.id), ['visible']);
  current.resolve({ marker: 'current' }); await tick();
  assert.deepEqual(state.applied, ['current']);
});

test('backgrounding releases list GET gates while preserving a separately submitted write gate', async t => {
  for (const action of ['connect', 'archive']) await t.test(action, async () => {
    const old = deferred(); const current = deferred(); let reads = 0;
    const state = new Harness({ listThreads: () => (++reads === 1 ? old : current).promise, prepareForResume() {} });
    const initial = action === 'connect' ? state.connectComputer({ id: 'computer' }) : state.changeArchive(true);
    assert.equal(state.busy, true); state.onPageHide(); assert.equal(state.busy, false);
    state.onPageShow(); assert.equal(reads, 2);
    state.busy = true; state.readBusy = false; // A separately submitted action owns this gate now.
    old.resolve([{ marker: 'old' }]); await initial;
    assert.equal(state.busy, true, 'an old GET must not unlock the current write');
    assert.deepEqual(state.threads, []);
    current.resolve([]); await tick();
    assert.equal(state.busy, true);
    state.onPageHide();
    assert.equal(state.busy, true, 'backgrounding must never release a write-owned gate');
  });
});

test('project choices resume independently and an old completion cannot clear the new request gate', async () => {
  const old = deferred(); const current = deferred(); let reads = 0;
  const state = new Harness({ listProjects: () => (++reads === 1 ? old : current).promise, prepareForResume() {} });
  state.screen = 'newThread'; state.newThreadMode = 'project'; state.newProjectId = 'project';
  const initial = state.loadProjectChoices();
  state.onPageHide(); state.onPageShow();
  assert.equal(reads, 2);
  old.resolve([{ id: 'project', cwd: '/stale' }]); await initial;
  assert.deepEqual(state.projects, []); assert.equal(state.loadingProjects, true);
  current.resolve([{ id: 'project', cwd: '/current' }]); await tick();
  assert.equal(state.projectDirectory, '/current'); assert.equal(state.loadingProjects, false);
});
