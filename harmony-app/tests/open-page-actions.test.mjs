import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
const method = page.match(/^  private async openOnComputer\([^]*?^  \}/m)?.[0];
assert.ok(method, 'the saved page connection action exists');
const source = `class Harness {
  constructor(client) {
    Object.assign(this, { client, currentComputer: { id: 'computer' },
      detail: { id: 'thread', archived: false, notice: '' }, pageVisible: true,
      busy: false, loadingDetail: false, loadingOlder: false, readEpoch: 0,
      viewVersion: 0, infoText: '', applied: [], errors: [], draft: 'Unsent draft' });
  }
  clearNotice() { this.infoText = ''; }
  applyLatest(value) { this.applied.push(value); }
  reportError(error) { this.errors.push(error.message); }
  ${method}
}
export { Harness };`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('connecting reads the exact conversation again and preserves the draft without submitting messages', async () => {
  const calls = [];
  const view = { status: 'idle', canControl: true };
  const ui = new Harness({ openThread: async (...args) => calls.push(['open', ...args]),
    readThread: async (...args) => { calls.push(['read', ...args]); return view; } });
  await ui.openOnComputer();
  assert.deepEqual(calls, [['open', 'computer', 'thread'], ['read', 'computer', 'thread']]);
  assert.deepEqual(ui.applied, [view]);
  assert.match(ui.infoText, /已连接原会话/);
  assert.equal(ui.draft, 'Unsent draft');
  assert.equal(ui.busy, false);
});

test('an unavailable or read-only result never announces that sending is ready', async t => {
  for (const view of [{ status: 'offline', canControl: false }, { status: 'idle', canControl: false }]) {
    await t.test(view.status, async () => {
      const ui = new Harness({ openThread: async () => {}, readThread: async () => view });
      await ui.openOnComputer();
      assert.doesNotMatch(ui.infoText, /可以在手机继续/);
      assert.deepEqual(ui.applied, [view]);
    });
  }
});

test('switching page context before opening finishes prevents any stale follow-up read', async t => {
  for (const mode of ['background', 'navigation']) await t.test(mode, async () => {
    const opening = deferred(); let reads = 0;
    const ui = new Harness({ openThread: () => opening.promise, readThread: async () => { reads++; } });
    const action = ui.openOnComputer();
    if (mode === 'background') { ui.readEpoch++; ui.pageVisible = false; }
    else { ui.viewVersion++; ui.currentComputer.id = 'other'; ui.detail.id = 'other'; }
    opening.resolve(); await action;
    assert.equal(reads, 0);
    assert.deepEqual(ui.applied, []);
    assert.equal(ui.infoText, '');
  });
});

test('late state or error cannot replace a newer conversation after the follow-up read starts', async t => {
  for (const failure of [false, true]) await t.test(String(failure), async () => {
    const read = deferred(); const started = deferred();
    const ui = new Harness({ openThread: async () => {}, readThread: () => { started.resolve(); return read.promise; } });
    const action = ui.openOnComputer(); await started.promise;
    ui.viewVersion++; ui.detail.id = 'other'; ui.infoText = 'Current page';
    if (failure) read.reject(new Error('Old failure'));
    else read.resolve({ status: 'idle', canControl: true });
    await action;
    assert.deepEqual(ui.applied, []); assert.deepEqual(ui.errors, []);
    assert.equal(ui.infoText, 'Current page');
    assert.equal(ui.busy, true, 'an older action cannot release a newer busy gate');
  });
});

test('repeated clicks share the active action and a pending connection reports failure once', async () => {
  const opening = deferred(); let opens = 0;
  const ui = new Harness({ openThread: () => { opens++; return opening.promise; },
    readThread: async () => { throw new Error('No follow-up expected'); } });
  const action = ui.openOnComputer(); await ui.openOnComputer();
  opening.reject(new Error('原会话尚未连接')); await action;
  assert.equal(opens, 1); assert.deepEqual(ui.errors, ['原会话尚未连接']);
  assert.equal(ui.infoText, ''); assert.equal(ui.busy, false);
});

test('archived or uncertain conversations and hidden or busy pages do not dispatch opening', async () => {
  for (const override of [{ pageVisible: false }, { busy: true }, { loadingDetail: true }, { loadingOlder: true },
    { detail: { id: 'thread', archived: true, notice: '' } },
    { detail: { id: 'thread', archived: false, notice: '结果未确认' } }]) {
    let opens = 0;
    const ui = new Harness({ openThread: async () => { opens++; } }); Object.assign(ui, override);
    await ui.openOnComputer(); assert.equal(opens, 0);
  }
});
