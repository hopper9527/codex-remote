import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../entry/src/main/ets');
const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-presentation-'));
after(() => rm(outputRoot, { recursive: true, force: true }));
for (const relative of ['model/Types', 'presentation/ConversationView']) {
  const source = await readFile(join(sourceRoot, relative + '.ts'), 'utf8');
  const javascript = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
    /from\s+(['"])(\.[^'"]+)\1/g,
    (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`
  );
  const output = join(outputRoot, relative + '.mjs');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, javascript, 'utf8');
}
const { messageBlocks, textBytes, timeLabel, HistoryMemoryCache } =
  await import(pathToFileURL(join(outputRoot, 'presentation/ConversationView.mjs')).href);
const { ChatMessage, MessagePage } = await import(pathToFileURL(join(outputRoot, 'model/Types.mjs')).href);

function message(text = 'hello', id = 'message') {
  return Object.assign(new ChatMessage(), { id, role: 'assistant', text, timestamp: '2026-01-01T00:01:00Z', phase: 'final' });
}
function page(messages, extra = {}) {
  return Object.assign(new MessagePage(), { messages, olderCursor: -1, totalMessages: messages.length, revision: 'revision' }, extra);
}
function cachePut(cache, computer, thread, messages = [message()], extra = {}, cursor = -1) {
  cache.put(computer, thread, messages, page(messages, extra), cursor);
}

test('formatter leaves HTML, links and images as inert text', () => {
  const text = '<img src="https://example.invalid/image" onerror="run()">\n[link](javascript:run())\n![image](https://example.invalid/image)';
  assert.deepEqual(messageBlocks(text).map(block => [block.kind, block.text]), [['paragraph', text]]);
});
test('formatter separates local headings, lists, quotes and fenced code', () => {
  const blocks = messageBlocks('# Title\r\n\r\nParagraph\r\nsecond line\r\n- first\r\n2. next\r\n> quote\r\n```ts\r\nconst a = "<script>";\r\n```');
  assert.deepEqual(blocks.map(block => block.kind), ['heading', 'paragraph', 'list', 'list', 'quote', 'code']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].text, 'Paragraph\nsecond line');
  assert.equal(blocks[4].text, 'quote');
  assert.equal(blocks[5].language, 'ts');
  assert.equal(blocks[5].text, 'const a = "<script>";');
});
test('formatter retains unclosed code and accepts empty text', () => {
  assert.deepEqual(messageBlocks(''), []);
  assert.deepEqual(messageBlocks('```\nkeep this').map(block => [block.kind, block.text]), [['code', 'keep this']]);
});
for (const value of ['', 'ASCII', '中文', 'é', '😀', 'a中😀', '\ud800', '\udc00']) {
  test(`UTF-8 byte count matches transport for ${JSON.stringify(value)}`, () => {
    assert.equal(textBytes(value), Buffer.byteLength(value, 'utf8'));
  });
}
test('invalid dates produce no display label', () => {
  assert.equal(timeLabel(''), ''); assert.equal(timeLabel('not-a-date'), '');
});
test('cache isolates same thread on separate computers and delimiter-like names', () => {
  const cache = new HistoryMemoryCache();
  cachePut(cache, 'first', 'shared', [message('one')]);
  cachePut(cache, 'second', 'shared', [message('two')]);
  cachePut(cache, 'a:b', 'c', [message('three')]);
  cachePut(cache, 'a', 'b:c', [message('four')]);
  assert.equal(cache.get('first', 'shared').messages[0].text, 'one');
  assert.equal(cache.get('second', 'shared').messages[0].text, 'two');
  assert.equal(cache.get('a:b', 'c').messages[0].text, 'three');
  assert.equal(cache.get('a', 'b:c').messages[0].text, 'four');
});
test('forgetting a deleted thread keeps other threads, computers and delimiter-like identities', () => {
  const cache = new HistoryMemoryCache();
  cachePut(cache, 'a', 'b:c'); cachePut(cache, 'a', 'other');
  cachePut(cache, 'a:b', 'c'); cachePut(cache, 'second', 'b:c');
  cache.forgetThread('a', 'b:c');
  assert.equal(cache.get('a', 'b:c'), undefined);
  assert.ok(cache.get('a', 'other')); assert.ok(cache.get('a:b', 'c')); assert.ok(cache.get('second', 'b:c'));
  cache.forgetThread('a', 'missing'); assert.ok(cache.get('a', 'other'));
});
test('cache stores history only and copies both source and returned messages', () => {
  const cache = new HistoryMemoryCache();
  const source = message('original');
  source.controlToken = 'fixture-control'; source.jwt = 'fixture-jwt';
  cachePut(cache, 'computer', 'thread', [source], { controlToken: 'fixture-control', canControl: true, pendingRequests: [{ id: 'fixture-pending' }] });
  source.text = 'changed';
  const first = cache.get('computer', 'thread');
  assert.equal(first.messages[0].text, 'original');
  assert.deepEqual(Object.keys(first).sort(), ['bytes', 'messages', 'olderCursor', 'revision', 'savedAt', 'totalMessages']);
  assert.deepEqual(Object.keys(first.messages[0]).sort(), ['id', 'images', 'phase', 'role', 'text', 'timestamp']);
  first.messages[0].text = 'mutated returned data'; first.messages.push(message('more'));
  assert.equal(cache.get('computer', 'thread').messages[0].text, 'original');
  assert.equal(cache.get('computer', 'thread').messages.length, 1);
});
test('cache count bound evicts least recently used history', () => {
  const cache = new HistoryMemoryCache(2);
  cachePut(cache, 'computer', 'one'); cachePut(cache, 'computer', 'two');
  cache.get('computer', 'one'); cachePut(cache, 'computer', 'three');
  assert.ok(cache.get('computer', 'one')); assert.ok(cache.get('computer', 'three'));
  assert.equal(cache.get('computer', 'two'), undefined);
});
test('cache byte bound counts all message fields and evicts older history', () => {
  const size = textBytes('x'.repeat(120)) + textBytes('message') + textBytes('assistant') + textBytes('2026-01-01T00:01:00Z') + textBytes('final') + textBytes('[]') + 160;
  const cache = new HistoryMemoryCache(6, size + 1);
  cachePut(cache, 'computer', 'one', [message('x'.repeat(120))]);
  cachePut(cache, 'computer', 'two', [message('x'.repeat(120))]);
  assert.equal(cache.get('computer', 'one'), undefined);
  assert.equal(cache.get('computer', 'two').bytes, size);
});
test('large accumulated history falls back to latest page with its own cursor', () => {
  const cache = new HistoryMemoryCache();
  const latest = [message('latest', 'last')];
  cache.put('computer', 'thread', [message('x'.repeat(768 * 1024), 'old'), ...latest],
    page(latest, { olderCursor: 500, totalMessages: 999 }), 100);
  const snapshot = cache.get('computer', 'thread');
  assert.deepEqual(snapshot.messages.map(item => item.id), ['last']);
  assert.equal(snapshot.olderCursor, 500); assert.equal(snapshot.totalMessages, 999);
});
test('oversized latest page and disabled cache are not retained', () => {
  const cache = new HistoryMemoryCache();
  cachePut(cache, 'computer', 'thread', [message('x'.repeat(768 * 1024))]);
  assert.equal(cache.get('computer', 'thread'), undefined);
  const disabled = new HistoryMemoryCache(0);
  cachePut(disabled, 'computer', 'thread'); assert.equal(disabled.get('computer', 'thread'), undefined);
});
test('forgetting a computer clears only its history, including delimiter-like names', () => {
  const cache = new HistoryMemoryCache();
  cachePut(cache, 'a', 'thread'); cachePut(cache, 'a:b', 'thread');
  cache.forgetComputer('a');
  assert.equal(cache.get('a', 'thread'), undefined); assert.ok(cache.get('a:b', 'thread'));
});

test('history copies image references without retaining image bytes or extra fields', () => {
  const cache = new HistoryMemoryCache();
  const item = message('Screenshot');
  item.images = [{ id: 'a'.repeat(64), label: 'First', base64: 'private-image-bytes' }];
  cachePut(cache, 'computer', 'thread', [item]);
  item.images[0].label = 'Changed';
  const copy = cache.get('computer', 'thread');
  assert.deepEqual(copy.messages[0].images.map(ref => ({ ...ref })), [{ id: 'a'.repeat(64), label: 'First' }]);
  copy.messages[0].images[0].label = 'Mutated copy';
  assert.equal(cache.get('computer', 'thread').messages[0].images[0].label, 'First');
  assert.ok(copy.bytes > 160 + 64);
});
