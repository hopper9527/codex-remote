import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../entry/src/main/ets');
const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-composer-'));
after(() => rm(outputRoot, { recursive: true, force: true }));
for (const relative of ['model/Types', 'presentation/ConversationView', 'presentation/ComposerState']) {
  const source = await readFile(join(sourceRoot, relative + '.ts'), 'utf8');
  const javascript = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
    /from\s+(['"])(\.[^'"]+)\1/g,
    (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`
  );
  const output = join(outputRoot, relative + '.mjs');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, javascript, 'utf8');
}
const { ComposerInput, composerState, appendDraft, quoteDraft, codeDraft, presetText } =
  await import(pathToFileURL(join(outputRoot, 'presentation/ComposerState.mjs')).href);

function ready(overrides = {}) {
  return Object.assign(new ComposerInput(), {
    pageVisible: true, controlFresh: true, canControl: true, status: 'idle',
    controlToken: 'synthetic-displayed-token', draft: 'Synthetic request', ...overrides
  });
}

test('an unread default conversation is never sendable', () => {
  assert.equal(composerState(new ComposerInput()).allowed, false);
});

test('a fresh idle conversation with a valid draft is sendable without mutating its state', () => {
  const input = Object.freeze(ready());
  const result = composerState(input);
  assert.equal(result.allowed, true);
  assert.equal(result.label, '发送');
  assert.equal(result.action, 'none');
  assert.match(result.reason, /原会话/);
  assert.equal(input.controlToken, 'synthetic-displayed-token');
});

test('every existing send gate continues to block independently', async t => {
  for (const [label, overrides] of [
    ['background page', { pageVisible: false }],
    ['stale control state', { controlFresh: false }],
    ['write in progress', { busy: true }],
    ['detail loading', { loadingDetail: true }],
    ['older history loading', { loadingOlder: true }],
    ['display cache', { showingCache: true }],
    ['archived', { archived: true }],
    ['no desktop control', { canControl: false }],
    ['missing owner token', { controlToken: '' }],
    ['running turn', { status: 'running' }],
    ['approval status', { status: 'needsApproval' }],
    ['unopened', { status: 'offline' }],
    ['list status', { status: 'connected' }],
    ['unknown future status', { status: 'future-status' }],
    ['pending request', { hasPending: true }],
    ['uncertain notice', { notice: '操作结果未确认。' }],
    ['empty draft', { draft: '' }],
    ['whitespace draft', { draft: ' \n\t\r\u3000' }],
    ['draft above byte budget', { draft: '中'.repeat(21846) }],
  ]) await t.test(label, () => assert.equal(composerState(ready(overrides)).allowed, false));
});

test('uncertain results take priority over running, loading and connection explanations', () => {
  for (const overrides of [
    { notice: '操作结果未确认。', status: 'running', controlToken: '' },
    { errorText: '发送结果未确认。', controlFresh: false, loadingDetail: true },
    { notice: '操作结果未确认。', status: 'offline', canControl: false, busy: true },
  ]) {
    const state = composerState(ready(overrides));
    assert.equal(state.allowed, false);
    assert.equal(state.action, 'reconnect');
    assert.match(state.reason, /先核对电脑原会话/);
    assert.match(state.reason, /不要重复发送/);
  }
});

test('running without a send token explains the active task rather than a broken connection', () => {
  const state = composerState(ready({ status: 'running', controlToken: '', draft: '' }));
  assert.equal(state.label, '任务进行中');
  assert.equal(state.action, 'refresh');
  assert.match(state.reason, /草稿/);
});

test('an unopened conversation offers its original desktop conversation instead of a send action', () => {
  const state = composerState(ready({ status: 'offline', canControl: false, controlToken: '' }));
  assert.equal(state.action, 'open');
  assert.match(state.reason, /原会话/);
});

test('archived conversations never offer opening or reconnection as a way to send', () => {
  const state = composerState(ready({ archived: true, status: 'offline', canControl: false }));
  assert.equal(state.action, 'none');
  assert.match(state.reason, /电脑恢复/);
});

test('pending requests direct the user to review before sending', () => {
  for (const overrides of [{ hasPending: true }, { status: 'needsApproval' }]) {
    const state = composerState(ready(overrides));
    assert.equal(state.allowed, false);
    assert.equal(state.action, 'review');
  }
});

test('active loading and a failed state refresh have distinct explanations', () => {
  const loading = composerState(ready({ controlFresh: false, loadingDetail: true }));
  const failed = composerState(ready({ controlFresh: false, errorText: '连接失败。' }));
  assert.equal(loading.action, 'none');
  assert.match(loading.reason, /正在读取/);
  assert.equal(failed.action, 'refresh');
  assert.match(failed.reason, /尚未取得/);
  assert.doesNotMatch(failed.reason, /正在/);
  const cached = composerState(ready({ controlFresh: false, showingCache: true }));
  assert.equal(cached.allowed, false);
  assert.match(cached.reason, /缓存/);
});

test('a non-uncertain notice does not disable otherwise valid control', () => {
  assert.equal(composerState(ready({ notice: 'Synthetic informational notice.' })).allowed, true);
});

test('send byte limit accepts the exact UTF-8 boundary and blocks one byte more', () => {
  const full = '中'.repeat(21844) + '😀';
  assert.equal(Buffer.byteLength(full), 65536);
  assert.equal(composerState(ready({ draft: full })).allowed, true);
  const over = composerState(ready({ draft: full + 'a' }));
  assert.equal(over.allowed, false);
  assert.match(over.reason, /64 KiB/);
});

function running(overrides = {}) {
  return ready({ status: 'running', canControl: true, controlToken: '', activeTurnId: 'synthetic-active-turn',
    interruptToken: 'synthetic-interrupt-token', queueToken: 'synthetic-queue-token', queueSource: 'bridge', ...overrides });
}

test('running has independent interrupt and queue capabilities without enabling direct sending', () => {
  const state = composerState(running());
  assert.equal(state.allowed, false);
  assert.equal(state.primaryMode, 'queue');
  assert.equal(state.canInterrupt, true);
  assert.equal(state.canQueue, true);
  assert.equal(state.canManageQueue, true);
  assert.match(state.reason, /电脑待发队列/);
  assert.match(state.reason, /中断当前轮/);
});

test('each shared freshness gate blocks all new writes independently', async t => {
  for (const [name, overrides] of [
    ['hidden', { pageVisible: false }], ['stale', { controlFresh: false }], ['busy', { busy: true }],
    ['detail loading', { loadingDetail: true }], ['older loading', { loadingOlder: true }],
    ['cache', { showingCache: true }], ['archive', { archived: true }],
  ]) await t.test(name, () => {
    const state = composerState(running(overrides));
    assert.equal(state.allowed, false);
    assert.equal(state.canInterrupt, false);
    assert.equal(state.canQueue, false);
    assert.equal(state.canManageQueue, false);
    assert.equal(state.canResumeQueue, false);
  });
});

test('interrupt requires its own token and current turn, independently of the draft', async t => {
  for (const overrides of [{ interruptToken: '' }, { activeTurnId: '' }]) {
    assert.equal(composerState(running(overrides)).canInterrupt, false);
  }
  for (const [name, draft] of [['empty', ''], ['too long', 'x'.repeat(65537)]]) await t.test(name, () => {
    const state = composerState(running({ draft }));
    assert.equal(state.canInterrupt, true);
    assert.equal(state.canQueue, false);
  });
  const independent = composerState(running({ queueToken: '' }));
  assert.equal(independent.canInterrupt, true);
  assert.equal(independent.canQueue, false);
  assert.equal(composerState(running({ status: 'needsApproval', hasPending: true })).canInterrupt, true);
  assert.equal(composerState(running({ canControl: false })).canInterrupt, true);
});

test('queue needs an explicit bridge capability, valid draft and eligible runtime state', async t => {
  for (const [name, overrides] of [
    ['missing queue token', { queueToken: '' }], ['legacy source', { queueSource: '' }],
    ['no owner control', { canControl: false }],
    ['sending or unknown queued entry', { queueHasUnconfirmed: true }],
    ['unknown source', { queueSource: 'unknown' }], ['empty', { draft: '' }], ['whitespace', { draft: ' \n\t' }],
    ['over bytes', { draft: '中'.repeat(21846) }], ['pending', { hasPending: true }],
    ['approval', { status: 'needsApproval' }], ['offline', { status: 'offline' }], ['future', { status: 'future' }],
  ]) await t.test(name, () => assert.equal(composerState(running(overrides)).canQueue, false));
  assert.equal(composerState(running({ draft: 'x'.repeat(65536) })).canQueue, true);
  assert.equal(composerState(running({ interruptToken: '', activeTurnId: '' })).canQueue, true);
});

test('an existing queue cannot be overtaken by direct idle sending and a paused queue stays explicit', () => {
  const state = composerState(ready({ queueSource: 'bridge', queueCount: 2, queueToken: 'queue-token' }));
  assert.equal(state.allowed, false);
  assert.equal(state.primaryMode, 'queue');
  assert.equal(state.canQueue, true);
  assert.equal(state.canInterrupt, false);
  assert.match(state.reason, /按顺序/);
  const paused = composerState(ready({ queueSource: 'bridge', queueCount: 2, queuePaused: true, queueToken: 'queue-token' }));
  assert.equal(paused.allowed, false);
  assert.equal(paused.canQueue, true);
  assert.match(paused.reason, /暂停/);
  assert.match(paused.reason, /加入队尾/);
});

test('an uncertain message locks queue writes but preserves the independent turn-bound stop capability', () => {
  const input = Object.freeze(running({ queuePaused: true, queueCount: 1, notice: '操作结果未确认。' }));
  const state = composerState(input);
  assert.equal(state.canQueue, false);
  assert.equal(state.canInterrupt, true);
  assert.equal(state.canManageQueue, false);
  assert.equal(state.action, 'reconnect');
  assert.match(state.reason, /先核对/);
  assert.equal(input.queueCount, 1);
  const error = composerState(running({ errorText: '请求结果未确认。', canControl: false }));
  assert.equal(error.canInterrupt, true);
  assert.equal(error.canQueue, false);
});

test('resuming a paused queue requires fresh owner control, a queue token and only confirmed waiting items', async t => {
  assert.equal(composerState(running({ queuePaused: true, queueCount: 2 })).canResumeQueue, true);
  for (const [name, overrides] of [
    ['not paused', { queuePaused: false }], ['no owner', { canControl: false }], ['missing token', { queueToken: '' }],
    ['pending approval', { hasPending: true }], ['sending or unknown entry', { queueHasUnconfirmed: true }],
    ['stale', { controlFresh: false }], ['hidden', { pageVisible: false }], ['archive', { archived: true }],
    ['uncertain', { notice: '操作结果未确认。' }], ['unsupported source', { queueSource: '' }],
  ]) await t.test(name, () => {
    assert.equal(composerState(running({ queuePaused: true, queueCount: 2, ...overrides })).canResumeQueue, false);
  });
});

test('draft insertion preserves text and supplies exactly the missing paragraph boundary', () => {
  for (const [draft, insertion, expected] of [
    ['', 'hello', 'hello'], ['hello', '', 'hello'],
    ['one', 'two', 'one\n\ntwo'], ['one\n', 'two', 'one\n\ntwo'],
    ['one', '\ntwo', 'one\n\ntwo'], ['one\n', '\ntwo', 'one\n\ntwo'],
    ['one\n\n', 'two', 'one\n\ntwo'], ['one', '\n\ntwo', 'one\n\ntwo'],
    ['one\n\n\n', 'two', 'one\n\n\ntwo'],
  ]) assert.equal(appendDraft(draft, insertion), expected);
});

test('an oversized insertion fails atomically and never truncates a Unicode pair or original text', () => {
  const draft = 'a'.repeat(65530);
  const full = appendDraft(draft, '😀');
  assert.equal(Buffer.byteLength(full), 65536);
  assert.equal(full.slice(-2), '😀');
  assert.throws(() => appendDraft(draft, '😀x'), /草稿未改变/);
  assert.equal(draft.length, 65530);
  assert.throws(() => appendDraft('x'.repeat(65537), ''), /64 KiB/);
});

test('draft boundaries count malformed surrogates as UTF-8 replacement characters', () => {
  assert.equal(Buffer.byteLength(appendDraft('', 'a'.repeat(65533) + '\ud800')), 65536);
  assert.throws(() => appendDraft('', 'a'.repeat(65534) + '\ud800'), /64 KiB/);
});

test('quoting retains all lines as inert editable text with a blank line for the reply', () => {
  assert.equal(quoteDraft('Reply', 'first\r\n\r\n<script>\r\n```'),
    'Reply\n\n> first\n>\n> <script>\n> ```\n\n');
  assert.equal(quoteDraft('unchanged', ''), 'unchanged');
  assert.throws(() => quoteDraft('a'.repeat(65530), 'quote'), /草稿未改变/);
});

test('code insertion makes an empty editable fence and respects the same total budget', () => {
  assert.equal(codeDraft(''), '```\n\n```\n');
  assert.equal(codeDraft('Context'), 'Context\n\n```\n\n```\n');
  assert.throws(() => codeDraft('a'.repeat(65530)), /草稿未改变/);
});

test('the five presets are distinct suggestions, and an unknown key changes nothing', () => {
  const keys = ['continue', 'plan', 'review', 'test', 'summary'];
  const suggestions = keys.map(key => presetText(key));
  assert.equal(new Set(suggestions).size, 5);
  for (const suggestion of suggestions) {
    assert.ok(suggestion.trim());
    assert.equal(appendDraft('', suggestion), suggestion);
  }
  assert.match(presetText('plan'), /验证/);
  assert.match(presetText('review'), /回归/);
  assert.match(presetText('test'), /测试/);
  assert.equal(presetText('unknown'), '');
  assert.equal(appendDraft('Keep my draft', presetText('unknown')), 'Keep my draft');
});
