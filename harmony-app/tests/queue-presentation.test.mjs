import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../entry/src/main/ets');
const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-queue-ui-'));
after(() => rm(outputRoot, { recursive: true, force: true }));
for (const relative of ['model/Types', 'presentation/ConversationView', 'presentation/QueuePresentation']) {
  const source = await readFile(join(sourceRoot, relative + '.ts'), 'utf8');
  const javascript = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
    /from\s+(['"])(\.[^'"]+)\1/g,
    (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`
  );
  const output = join(outputRoot, relative + '.mjs');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, javascript, 'utf8');
}
const { QueueUiInput, queuedActions, queueEditMatches, queueEditTextValid, queuePreview } =
  await import(pathToFileURL(join(outputRoot, 'presentation/QueuePresentation.mjs')).href);

const item = Object.freeze({ id: 'synthetic-queued-id', revision: 'synthetic-revision', status: 'queued', text: 'Synthetic request' });
const ready = (overrides = {}) => Object.assign(new QueueUiInput(), {
  pageVisible: true, controlFresh: true, canControl: true, queueSource: 'bridge', status: 'running',
  sendNowToken: 'synthetic-token', ...overrides,
});

test('unread queue defaults grant no editing or immediate sending', () => {
  assert.deepEqual({ ...queuedActions(new QueueUiInput(), item) }, { canEdit: false, canSendNow: false });
});

test('queued messages can be edited and sent now during a fresh running or idle conversation', () => {
  for (const status of ['running', 'idle']) assert.deepEqual(
    { ...queuedActions(ready({ status }), item) }, { canEdit: true, canSendNow: true });
});

test('every stale or uncertain state blocks both queued actions', async t => {
  for (const [name, overrides] of [
    ['hidden', { pageVisible: false }], ['stale', { controlFresh: false }], ['busy', { busy: true }],
    ['loading detail', { loadingDetail: true }], ['loading older', { loadingOlder: true }],
    ['cache', { showingCache: true }], ['archive', { archived: true }], ['unsupported queue', { queueSource: '' }],
    ['uncertain notice', { notice: '结果未确认' }], ['uncertain error', { errorText: '结果未确认' }],
  ]) await t.test(name, () => assert.deepEqual({ ...queuedActions(ready(overrides), item) }, { canEdit: false, canSendNow: false }));
});

test('editing capability does not grant immediate sending without its separate token and runtime gates', () => {
  for (const overrides of [
    { sendNowToken: '' }, { canControl: false }, { hasPending: true }, { queueHasUnconfirmed: true },
    { status: 'offline' }, { status: 'needsApproval' }, { status: 'unknown' },
  ]) assert.deepEqual({ ...queuedActions(ready(overrides), item) }, { canEdit: true, canSendNow: false });
});

test('sending, unknown or unversioned queue entries cannot be edited or sent now', () => {
  for (const overrides of [{ status: 'sending' }, { status: 'unknown' }, { revision: '' }]) {
    assert.deepEqual({ ...queuedActions(ready(), { ...item, ...overrides }) }, { canEdit: false, canSendNow: false });
  }
});

test('an editor matches only its original pending entry and exact revision', () => {
  assert.equal(queueEditMatches([item], item.id, item.revision), true);
  assert.equal(queueEditMatches([item], item.id, 'changed'), false);
  assert.equal(queueEditMatches([{ ...item, status: 'sending' }], item.id, item.revision), false);
  assert.equal(queueEditMatches([], item.id, item.revision), false);
  assert.equal(queueEditMatches([{ ...item, id: 'replacement' }], item.id, item.revision), false);
});

test('queue editing uses UTF-8 limits and never modifies the pending source text', () => {
  assert.equal(queueEditTextValid('  '), false);
  assert.equal(queueEditTextValid('中'.repeat(21845)), true);
  assert.equal(queueEditTextValid('中'.repeat(21846)), false);
  assert.equal(item.text, 'Synthetic request');
});

test('compact preview retains order and shows at most two rows without changing the full queue', () => {
  const messages = Object.freeze([item, { ...item, id: 'second' }, { ...item, id: 'third' }]);
  assert.deepEqual(queuePreview(messages).map(message => message.id), [item.id, 'second']);
  assert.equal(messages.length, 3);
});
