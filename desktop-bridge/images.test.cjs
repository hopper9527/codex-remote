'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { ImageStore, imageReferences, imageMime, MAX_BYTES, MAX_ANIMATION_FRAMES } = require('./image-store.cjs');
const { createBridge } = require('./server.cjs');
const { AuthError } = require('./auth.cjs');
const THREAD = '11111111-1111-1111-1111-111111111111';
const identity = { namespace: 'default', userId: 'one' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=', 'base64');
const mediaDirectory = path.join(__dirname, '../test-fixtures/media');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-image-test-'));
  const cwd = path.join(root, 'project'); await fs.mkdir(cwd);
  const file = path.join(cwd, 'screen shot.png'); await fs.writeFile(file, png);
  const row = { id: THREAD, cwd, archived: false };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const message = { id: 'reply', role: 'assistant', text: `Result\n![Screenshot](<${file}>)`, timestamp: null, phase: 'final' };
  return { root, cwd, file, row, message, images: new ImageStore() };
}

test('image embeds exclude code, links, remote addresses and unsupported formats', () => {
  const drive = process.platform === 'win32' ? 'C:' : '';
  const text = '```md\n![code](' + drive + '/work/code.png)\n```\n`![inline](' + drive + '/work/inline.png)`\n' +
    '[file](' + drive + '/work/plain.png) ![remote](https://example.com/a.png) ![vector](' + drive + '/work/a.svg)\n' +
    '![valid](<' + drive + '/work/a b.png>)';
  const refs = imageReferences(text);
  assert.equal(refs.length, 1); assert.equal(refs[0].file, drive + '/work/a b.png');
  assert.equal(text.slice(refs[0].start, refs[0].end), '![valid](<' + drive + '/work/a b.png>)');
  assert.equal(imageReferences(('![many](' + drive + '/work/a.png) ').repeat(20)).length, 6);
});

test('image IDs are scoped, stable for unchanged content, and expose no file URL', async t => {
  const { row, message, images } = await fixture(t);
  const [projected] = await images.project(identity, row, [message]);
  const id = projected.images[0].id;
  assert.match(id, /^[a-f0-9]{64}$/); assert.doesNotMatch(JSON.stringify(projected), /screen shot\.png|file:|\/tmp\//);
  assert.equal((await images.project(identity, row, [message]))[0].images[0].id, id);
  const image = await images.read(identity, THREAD, id);
  assert.equal(image.mime, 'image/png'); assert.deepEqual(Buffer.from(image.base64, 'base64'), png);
  await assert.rejects(images.read({ ...identity, userId: 'two' }, THREAD, id), { statusCode: 404 });
  await assert.rejects(images.read({ ...identity, namespace: 'other' }, THREAD, id), { statusCode: 404 });
  await assert.rejects(images.read(identity, 'other-thread', id), { statusCode: 404 });
  const [user] = await images.project(identity, row, [{ ...message, role: 'user' }]);
  assert.equal(user.images, undefined, 'a user-supplied path cannot publish a local file');
});

test('changed files produce new IDs and old URLs cannot silently serve new bytes', async t => {
  const { row, message, images, file } = await fixture(t);
  const oldId = (await images.project(identity, row, [message]))[0].images[0].id;
  await fs.writeFile(file, Buffer.concat([png, Buffer.from('changed')]));
  await assert.rejects(images.read(identity, THREAD, oldId), { statusCode: 409 });
  const newId = (await images.project(identity, row, [message]))[0].images[0].id;
  assert.notEqual(newId, oldId);
  assert.equal((await images.read(identity, THREAD, newId)).id, newId);
});

test('outside roots, hidden files, symlink escapes and replacements are refused', async t => {
  const { root, cwd, row, message, images, file } = await fixture(t);
  const outside = path.join(root, 'private.png'); await fs.writeFile(outside, png);
  const hidden = path.join(cwd, '.private.png'); await fs.writeFile(hidden, png);
  const link = path.join(cwd, 'link.png'); await (process.platform === 'win32' ? fs.link : fs.symlink)(outside, link);
  for (const forbidden of [outside, hidden, link]) {
    const id = (await images.project(identity, row, [{ ...message, text: `![test](${forbidden})` }]))[0].images[0].id;
    await assert.rejects(images.read(identity, THREAD, id), { statusCode: 403 });
  }
  const id = (await images.project(identity, row, [message]))[0].images[0].id;
  await fs.unlink(file); await (process.platform === 'win32' ? fs.link : fs.symlink)(outside, file);
  await assert.rejects(images.read(identity, THREAD, id), { statusCode: 403 });
});

test('missing, oversized and disguised files fail without failing message loading', async t => {
  const { row, message, images, file } = await fixture(t);
  for (const [body, status] of [[null, 404], [Buffer.alloc(MAX_BYTES + 1), 413], [Buffer.from('<svg>not raster</svg>'), 415]]) {
    if (body === null) await fs.unlink(file); else await fs.writeFile(file, body);
    const id = (await images.project(identity, row, [message]))[0].images[0].id;
    await assert.rejects(images.read(identity, THREAD, id), { statusCode: status });
  }
});

test('pixel limits cover PNG, JPEG and WebP before phone decoding', async () => {
  assert.equal(imageMime(png), 'image/png');
  const huge = Buffer.from(png); huge.writeUInt32BE(100000, 16);
  assert.throws(() => imageMime(huge), { statusCode: 413 });
  const jpg = Buffer.from([255,216,255,192,0,8,8,0,1,0,1,1]);
  assert.equal(imageMime(jpg), 'image/jpeg'); jpg.writeUInt16BE(65535, 7);
  assert.throws(() => imageMime(jpg), { statusCode: 413 });
  const webp = await fs.readFile(path.join(mediaDirectory, 'two-frame.webp'));
  assert.equal(imageMime(webp), 'image/webp'); webp.writeUIntLE(100000,24,3);
  assert.throws(() => imageMime(webp), { statusCode: 413 });
});

function webpChunks(bytes) {
  const chunks = [];
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4), next = offset + 8 + size + size % 2;
    chunks.push({ type: bytes.toString('ascii', offset, offset + 4), bytes: bytes.subarray(offset, next) });
    offset = next;
  }
  return chunks;
}
function webpContainer(chunks) {
  const header = Buffer.alloc(12); header.write('RIFF'); header.write('WEBP', 8);
  const result = Buffer.concat([header, ...chunks]); result.writeUInt32LE(result.length - 8, 4); return result;
}

test('real PNG, two-frame GIF, animated WebP and APNG survive authenticated image transport', async t => {
  const { row, message, images, cwd } = await fixture(t);
  const formats = [['static-preview.png', 'image/png'], ['static-preview.jpg', 'image/jpeg'],
    ['static-lossy.webp', 'image/webp'], ['static-lossless.webp', 'image/webp'], ['static-alpha.webp', 'image/webp'],
    ['two-frame.gif', 'image/gif'], ['two-frame.webp', 'image/webp'], ['two-frame-lossy.webp', 'image/webp'], ['two-frame-apng.png', 'image/png']];
  for (const [name, mime] of formats) {
    const body = await fs.readFile(path.join(mediaDirectory, name)), file = path.join(cwd, name);
    await fs.writeFile(file, body);
    assert.equal(imageMime(body), mime);
    const projected = (await images.project(identity, row, [{ ...message, text: `![Media](${file})` }]))[0];
    assert.equal(projected.images.length, 1);
    const image = await images.read(identity, THREAD, projected.images[0].id);
    assert.equal(image.mime, mime); assert.deepEqual(Buffer.from(image.base64, 'base64'), body);
    await assert.rejects(images.read({ ...identity, userId: 'other' }, THREAD, image.id), { statusCode: 404 });
  }
});

test('GIF frame counts and full composited canvas cost are bounded, including small frame patches', () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal(imageMime(gif), 'image/gif');
  const start = gif.indexOf(Buffer.from([0x2c,0,0,0,0,1,0,1,0,0])); assert.ok(start > 0);
  const header = gif.subarray(0, start), frame = gif.subarray(start, gif.length - 1), trailer = Buffer.from([0x3b]);
  const many = Buffer.concat([header, ...Array(MAX_ANIMATION_FRAMES + 1).fill(frame), trailer]);
  assert.throws(() => imageMime(many), { statusCode: 413 });
  const composite = Buffer.concat([header, frame, frame, frame, frame, trailer]);
  composite.writeUInt16LE(4000, 6); composite.writeUInt16LE(4000, 8);
  assert.ok(composite.length < 200, 'a tiny file can still request too much decoded animation');
  assert.throws(() => imageMime(composite), { statusCode: 413 });
  const outOfBounds = Buffer.from(gif); outOfBounds.writeUInt16LE(1, start + 1);
  assert.throws(() => imageMime(outOfBounds), { statusCode: 415 });
  assert.throws(() => imageMime(gif.subarray(0, gif.length - 2)), { statusCode: 415 });
});

test('animated WebP counts every ANMF, validates frame bounds and rejects malformed container sizes', async () => {
  const webp = await fs.readFile(path.join(mediaDirectory, 'two-frame.webp')), chunks = webpChunks(webp);
  const frames = chunks.filter(chunk => chunk.type === 'ANMF'), headers = chunks.filter(chunk => chunk.type !== 'ANMF');
  assert.equal(frames.length, 2);
  const many = webpContainer([...headers.map(chunk => chunk.bytes), ...Array(MAX_ANIMATION_FRAMES + 1).fill(frames[0].bytes)]);
  assert.throws(() => imageMime(many), { statusCode: 413 });
  const composite = webpContainer([...headers.map(chunk => chunk.bytes), ...Array(4).fill(frames[0].bytes)]);
  composite.writeUIntLE(3999, 24, 3); composite.writeUIntLE(3999, 27, 3);
  assert.throws(() => imageMime(composite), { statusCode: 413 });
  const outOfBounds = Buffer.from(webp), frameAt = webp.indexOf(Buffer.from('ANMF'));
  outOfBounds.writeUIntLE(1000, frameAt + 8, 3);
  assert.throws(() => imageMime(outOfBounds), { statusCode: 415 });
  const wrongEncodedSize = Buffer.from(webp); wrongEncodedSize.writeUIntLE(2, frameAt + 8 + 6, 3);
  assert.throws(() => imageMime(wrongEncodedSize), { statusCode: 415 });
  assert.throws(() => imageMime(webp.subarray(0, webp.length - 1)), { statusCode: 415 });
  const missingFrames = webpContainer(headers.map(chunk => chunk.bytes));
  assert.throws(() => imageMime(missingFrames), { statusCode: 415 });
});

test('APNG frame declaration is checked against frame controls and total canvas decode cost', async () => {
  const apng = await fs.readFile(path.join(mediaDirectory, 'two-frame-apng.png'));
  const control = apng.indexOf(Buffer.from('acTL')); assert.ok(control > 0);
  const tooMany = Buffer.from(apng); tooMany.writeUInt32BE(MAX_ANIMATION_FRAMES + 1, control + 4);
  assert.throws(() => imageMime(tooMany), { statusCode: 413 });
  const wrongCount = Buffer.from(apng); wrongCount.writeUInt32BE(3, control + 4);
  assert.throws(() => imageMime(wrongCount), { statusCode: 415 });
  const composite = Buffer.from(apng); composite.writeUInt32BE(4000, 16); composite.writeUInt32BE(4000, 20);
  composite.writeUInt32BE(4, control + 4);
  assert.throws(() => imageMime(composite), { statusCode: 413 });
  const outOfBounds = Buffer.from(apng), frame = apng.indexOf(Buffer.from('fcTL'));
  outOfBounds.writeUInt32BE(1000, frame + 4 + 12);
  assert.throws(() => imageMime(outOfBounds), { statusCode: 415 });
  assert.throws(() => imageMime(apng.subarray(0, apng.length - 4)), { statusCode: 415 });
});

test('media MIME sniffing rejects disguised HTML, SVG, incomplete images and byte-limit bypasses', () => {
  for (const bytes of [Buffer.from('<html>animation</html>'), Buffer.from('<svg/>'), Buffer.from('GIF89a'),
    Buffer.from('RIFF0000WEBP'), Buffer.from('89504e470d0a1a0a', 'hex')]) assert.throws(() => imageMime(bytes), { statusCode: 415 });
  assert.throws(() => imageMime(Buffer.alloc(MAX_BYTES + 1)), { statusCode: 413 });
});

test('image route requires authentication and a reference from an existing thread', async t => {
  const { row, message } = await fixture(t);
  let exists = true;
  const server = createBridge({ store: { get: id => exists && id === THREAD ? row : null,
    history: async () => ({ id: THREAD, messages: [message], totalMessages: 1, revision: '1' }) },
    ipc: { discoverOwner: async () => null }, authenticate: async req => {
      if (!req.headers.authorization) throw new AuthError(401, 'auth_required', 'Login');
      return req.headers.authorization === 'Bearer one' ? identity : { ...identity, userId: 'two' };
    } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/desktop/api/threads/${THREAD}`;
  const headers = { authorization: 'Bearer one' };
  const view = await (await fetch(base, { headers })).json();
  const url = base + '/images/' + view.messages[0].images[0].id;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer two' } })).status, 404);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).base64, png.toString('base64'));
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
  exists = false; assert.equal((await fetch(url, { headers })).status, 404);
});

test('expired references require refreshing the conversation', async t => {
  const { row, message } = await fixture(t); let now = 0;
  const images = new ImageStore({ now: () => now });
  const id = (await images.project(identity, row, [message]))[0].images[0].id;
  now = 1800001;
  await assert.rejects(images.read(identity, THREAD, id), { statusCode: 404 });
  await images.project(identity, row, [message]);
  assert.equal((await images.read(identity, THREAD, id)).mime, 'image/png');
});
