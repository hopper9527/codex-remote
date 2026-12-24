import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { loadCore } from '../scripts/load-core.mjs';

const core = await loadCore(); after(core.cleanup);
const { BridgeClient } = core;
const THREAD = '11111111-2222-3333-4444-555555555555';
const IMAGE = 'a'.repeat(64);
const ORIGIN = 'https://synthetic.example';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=';
const data = 'data:image/png;base64,' + PNG;
const imageReply = { id: IMAGE, mime: 'image/png', base64: PNG };
function reply(body, status = 200) { return { status, body: JSON.stringify(body) }; }
function fixture(handler) {
  const calls = [];
  const client = new BridgeClient(ORIGIN, 'synthetic-key', { request: async request => {
    calls.push(request);
    if (request.url.endsWith('/api/auth')) return reply({ token: 'header.synthetic.signature', expiresIn: 3600 });
    assert.equal(request.bearer, 'header.synthetic.signature');
    return handler(request);
  } });
  return { client, calls };
}
function view(images) {
  return { id: THREAD, title: 'Synthetic', cwd: '/synthetic', archived: false, canControl: false, status: 'offline',
    messages: [{ id: 'image', role: 'assistant', text: '', images }], pendingRequests: [],
    totalMessages: 1, revision: 'one', olderCursor: null, controlToken: null };
}

test('image metadata survives chat projection and old servers remain compatible', async () => {
  let current = [{ id: IMAGE, label: 'Screenshot' }];
  const { client } = fixture(() => reply(view(current)));
  assert.deepEqual((await client.readThread(THREAD)).page.messages[0].images.map(item => ({ ...item })), current);
  current = undefined;
  assert.deepEqual((await client.readThread(THREAD)).page.messages[0].images, []);
});

test('image requests use authenticated same-origin reads and return only validated inline data', async () => {
  const { client, calls } = fixture(request => {
    assert.equal(request.url, ORIGIN + '/desktop/api/threads/' + THREAD + '/images/' + IMAGE);
    assert.equal(request.method, 'GET'); return reply(imageReply);
  });
  assert.equal(await client.readImage(THREAD, IMAGE), data);
  await assert.rejects(client.readImage(THREAD, '../secrets'));
  await assert.rejects(client.readImage('../thread', IMAGE));
  assert.equal(calls.length, 2, 'invalid IDs never reach transport');
});

test('GIF and WebP animation bytes use the same authenticated inline image flow', async () => {
  for (const [file, mime] of [['two-frame.gif', 'image/gif'], ['two-frame.webp', 'image/webp'], ['two-frame-apng.png', 'image/png']]) {
    const bytes = await readFile(new URL('../../test-fixtures/media/' + file, import.meta.url));
    const { client } = fixture(() => reply({ id: IMAGE, mime, base64: bytes.toString('base64') }));
    assert.equal(await client.readImage(THREAD, IMAGE), 'data:' + mime + ';base64,' + bytes.toString('base64'));
  }
});

test('malformed image metadata or payload cannot inject a URL or oversized image', async () => {
  for (const images of [null, [{ id: 'https://evil.example', label: 'Bad' }], [{ id: IMAGE, label: 2 }],
    [{ id: IMAGE, label: 'Duplicate' }, { id: IMAGE, label: 'Duplicate again' }],
    Array.from({ length: 7 }, () => ({ id: IMAGE, label: 'Many' }))]) {
    const { client } = fixture(() => reply(view(images)));
    await assert.rejects(client.readThread(THREAD), /不兼容/);
  }
  for (const body of [{ ...imageReply, id: 'b'.repeat(64) }, { ...imageReply, mime: 'image/svg+xml' },
    { ...imageReply, base64: 'https://evil.example' }, { ...imageReply, base64: 'A'.repeat(2796208) },
    { ...imageReply, base64: '' }]) {
    const { client } = fixture(() => reply(body));
    await assert.rejects(client.readImage(THREAD, IMAGE), /图片格式或大小/);
  }
});

test('temporary image GET failures recover once, while missing images stay a visible error', async () => {
  let count = 0;
  const { client, calls } = fixture(() => ++count === 1 ? reply({}, 503) : reply(imageReply));
  assert.equal(await client.readImage(THREAD, IMAGE), data);
  assert.equal(calls.filter(value => value.method === 'GET').length, 2);
  const missing = fixture(() => reply({}, 404));
  await assert.rejects(missing.client.readImage(THREAD, IMAGE), /图片不可用/);
  assert.equal(missing.calls.filter(value => value.method === 'GET').length, 1);
});

const loaderSource = await readFile(new URL('../entry/src/main/ets/services/ImageLoader.ts', import.meta.url), 'utf8');
const { ImageLoader } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(loaderSource)).toString('base64'));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test('image loader shares reads, limits concurrency and isolates computer keys', async () => {
  const loader = new ImageLoader(); const one = deferred(), two = deferred(), three = deferred(); let calls = 0;
  const a = loader.read('computer-a:thread:image', () => { calls++; return one.promise; });
  const duplicate = loader.read('computer-a:thread:image', () => { throw new Error('duplicate'); });
  assert.equal(a, duplicate);
  const b = loader.read('computer-b:thread:image', () => { calls++; return two.promise; });
  const c = loader.read('computer-c:thread:image', () => { calls++; return three.promise; });
  assert.equal(calls, 2);
  one.resolve('first'); assert.equal(await a, 'first'); await tick(); assert.equal(calls, 3);
  two.resolve('second'); three.resolve('third'); await Promise.all([b, c]);
  assert.equal(await loader.read('computer-b:thread:image', () => { throw new Error('cached'); }), 'second');
  loader.close();
});

test('clear rejects old image completions and pending jobs without repopulating cache', async () => {
  const loader = new ImageLoader(); const one = deferred(), two = deferred();
  const a = loader.read('a', () => one.promise), b = loader.read('b', () => two.promise);
  const queued = loader.read('c', () => { throw new Error('must not start'); });
  const rejected = Promise.all([a, b, queued].map(promise => assert.rejects(promise, /连接已改变/)));
  loader.clear(); one.resolve('old'); two.resolve('old'); await rejected;
  assert.equal(await loader.read('a', async () => 'fresh'), 'fresh');
  loader.close(); await assert.rejects(loader.read('a', async () => 'no'), /已关闭/);
});

test('failed loads can retry and image memory is bounded by count and bytes', async () => {
  const loader = new ImageLoader();
  await assert.rejects(loader.read('failed', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(await loader.read('failed', async () => 'recovered'), 'recovered');
  assert.equal(await loader.read('failed', async () => 'forced', true), 'forced');
  for (let i = 0; i < 8; i++) await loader.read('entry-' + i, async () => 'value');
  assert.equal(await loader.read('entry-0', async () => 'evicted'), 'evicted');
  const large = 'x'.repeat(2796204);
  for (let i = 0; i < 4; i++) await loader.read('large-' + i, async () => large);
  assert.equal(await loader.read('large-0', async () => 'evicted-by-bytes'), 'evicted-by-bytes');
  await assert.rejects(loader.read('oversize', async () => 'x'.repeat(2800001)), /图片过大/);
  loader.close();
});

// Exercise saved component lifecycle methods without claiming ArkUI rendering.
const component = await readFile(new URL('../entry/src/main/ets/components/MessageImage.ets', import.meta.url), 'utf8');
const methods = ['reset', 'fetchImage'].map(name => component.match(new RegExp('^  private (?:async )?' + name + '\\([^]*?^  \\}', 'm'))[0]);
const harnessSource = `export class Harness {
  constructor(load) { Object.assign(this, { load, source:'', error:'', generation:0, visible:true, loading:false }); }
  ${methods.join('\n')}
}`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(harnessSource)).toString('base64'));

test('a hidden or replaced image ignores late completion, and repeated clicks share one load', async () => {
  const old = deferred(), fresh = deferred(); let calls = 0;
  const ui = new Harness(() => (++calls === 1 ? old : fresh).promise);
  const first = ui.fetchImage(false); await ui.fetchImage(true); assert.equal(calls, 1);
  ui.visible = false; ui.reset(); ui.visible = true;
  const second = ui.fetchImage(false);
  old.resolve('old-image'); await first; assert.equal(ui.source, ''); assert.equal(ui.loading, true);
  fresh.resolve(data); await second; assert.equal(ui.source, data); assert.equal(ui.loading, false);
});

test('a failed image displays an error and manual retry clears it only after success', async () => {
  let calls = 0;
  const ui = new Harness(async () => { if (++calls === 1) throw new Error('offline'); return data; });
  await ui.fetchImage(false); assert.equal(ui.error, 'offline'); assert.equal(ui.loading, false);
  await ui.fetchImage(true); assert.equal(ui.error, ''); assert.equal(ui.source, data);
});
