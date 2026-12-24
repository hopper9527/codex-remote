'use strict';

const fs = require('node:fs');
const { localPath } = require('./platform.cjs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHmac, randomBytes } = require('node:crypto');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES = 6;
const MAX_ANIMATION_FRAMES = 120;
const MAX_ANIMATION_PIXELS = 48000000;
class ImageError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.code = 'image_unavailable'; }
}

// Only explicit assistant image embeds, outside code, can publish local files.
// Remote URLs and ordinary file links are not fetched or promoted to images.
function imageReferences(text) {
  const found = [];
  let fenced = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset; offset += line.length + 1;
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const prose = line.replace(/`+[^`]*`+/g, value => ' '.repeat(value.length));
    for (const match of prose.matchAll(/!\[([^\]\n]{0,160})\]\((?:<([^>\n]+)>|([^\s)]+))\)/g)) {
      const file = localPath(match[2] || match[3]);
      if (file && path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file) && /\.(png|jpe?g|webp|gif)$/i.test(file)) {
        found.push({ file, label: match[1] || '截图', start: start + match.index, end: start + match.index + match[0].length });
        if (found.length >= MAX_IMAGES) return found;
      }
    }
  }
  return found;
}

function within(file, root) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function malformedImage() { throw new ImageError(415, '图片格式不完整或不支持，请使用 PNG、JPEG、WebP 或 GIF。'); }
function dimensions(width, height, mime) {
  if (!width || !height || width > 16384 || height > 16384 || width * height > 24000000) {
    throw new ImageError(413, '图片尺寸过大，请在电脑缩小后重新发送。');
  }
  return mime;
}
function animationSize(width, height, frames) {
  dimensions(width, height);
  // Charge the full composited canvas for every frame, including animations
  // whose individual patches are small. Byte size alone cannot bound decoding.
  if (frames > MAX_ANIMATION_FRAMES || width * height * frames > MAX_ANIMATION_PIXELS) {
    throw new ImageError(413, '动画帧数或总尺寸过大，请在电脑缩短、缩小后重新发送。');
  }
}
function rectangle(width, height, x, y, frameWidth, frameHeight) {
  dimensions(frameWidth, frameHeight);
  if (x + frameWidth > width || y + frameHeight > height) malformedImage();
}

function pngMime(bytes) {
  let offset = 8, width, height, declared = null, frames = 0, hasData = false, poster = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8), data = offset + 8;
    if (data + size + 4 > bytes.length) malformedImage();
    if (offset === 8) {
      if (type !== 'IHDR' || size !== 13) malformedImage();
      width = bytes.readUInt32BE(data); height = bytes.readUInt32BE(data + 4);
      dimensions(width, height);
    } else if (type === 'IHDR') malformedImage();
    if (type === 'acTL') {
      if (size !== 8 || declared !== null || hasData) malformedImage();
      declared = bytes.readUInt32BE(data);
      if (!declared) malformedImage();
      animationSize(width, height, declared);
    } else if (type === 'fcTL') {
      if (declared === null || size !== 26) malformedImage();
      if (hasData && frames === 0) poster = true;
      frames++;
      rectangle(width, height, bytes.readUInt32BE(data + 12), bytes.readUInt32BE(data + 16),
        bytes.readUInt32BE(data + 4), bytes.readUInt32BE(data + 8));
      animationSize(width, height, frames + (poster ? 1 : 0));
    } else if (type === 'fdAT') {
      if (!frames || size < 5) malformedImage();
    } else if (type === 'IDAT') hasData = true;
    else if (type === 'IEND') {
      if (size !== 0 || !hasData || (declared !== null && frames !== declared)) malformedImage();
      return 'image/png';
    }
    offset = data + size + 4;
  }
  malformedImage();
}

function gifMime(bytes) {
  if (bytes.length < 13) malformedImage();
  const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
  dimensions(width, height);
  let offset = 13 + (bytes[10] & 0x80 ? 3 * (1 << ((bytes[10] & 7) + 1)) : 0), frames = 0;
  const blocks = () => {
    let count = 0;
    for (;;) {
      if (offset >= bytes.length) malformedImage();
      const size = bytes[offset++];
      if (!size) return count;
      if (offset + size > bytes.length) malformedImage();
      offset += size; count += size;
    }
  };
  while (offset < bytes.length) {
    const type = bytes[offset++];
    if (type === 0x3b) { if (!frames) malformedImage(); return 'image/gif'; }
    if (type === 0x21) {
      if (offset >= bytes.length) malformedImage();
      offset++; blocks();
    } else if (type === 0x2c) {
      if (offset + 9 > bytes.length) malformedImage();
      rectangle(width, height, bytes.readUInt16LE(offset), bytes.readUInt16LE(offset + 2),
        bytes.readUInt16LE(offset + 4), bytes.readUInt16LE(offset + 6));
      animationSize(width, height, ++frames);
      const packed = bytes[offset + 8];
      offset += 9 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
      if (offset >= bytes.length || bytes[offset] < 2 || bytes[offset] > 8) malformedImage();
      offset++;
      if (!blocks()) malformedImage();
    } else malformedImage();
  }
  malformedImage();
}

function webpDimensions(bytes, type, data, size) {
  if (type === 'VP8 ' && size >= 10 && bytes.subarray(data + 3, data + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
    return [bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff];
  }
  if (type === 'VP8L' && size >= 5 && bytes[data] === 0x2f) {
    const packed = bytes.readUInt32LE(data + 1);
    return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
  }
  malformedImage();
}
function webpMime(bytes) {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) malformedImage();
  let offset = 12, width = null, height = null, extended = false, animated = false, animationHeader = false, frames = 0, still = false;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4), size = bytes.readUInt32LE(offset + 4), data = offset + 8;
    const end = data + size, next = end + (size % 2);
    if (next > bytes.length) malformedImage();
    if (type === 'VP8X') {
      if (offset !== 12 || extended || size !== 10) malformedImage();
      extended = true; animated = Boolean(bytes[data] & 2);
      width = 1 + bytes.readUIntLE(data + 4, 3); height = 1 + bytes.readUIntLE(data + 7, 3);
      dimensions(width, height);
    } else if (type === 'ANIM') {
      if (!animated || animationHeader || frames || size !== 6) malformedImage();
      animationHeader = true;
    } else if (type === 'ANMF') {
      if (!animated || !animationHeader || size < 16 || still) malformedImage();
      const x = bytes.readUIntLE(data, 3) * 2, y = bytes.readUIntLE(data + 3, 3) * 2;
      const frameWidth = 1 + bytes.readUIntLE(data + 6, 3), frameHeight = 1 + bytes.readUIntLE(data + 9, 3);
      rectangle(width, height, x, y, frameWidth, frameHeight);
      animationSize(width, height, ++frames);
      let inner = data + 16, encoded = false;
      while (inner + 8 <= end) {
        const kind = bytes.toString('ascii', inner, inner + 4), length = bytes.readUInt32LE(inner + 4), start = inner + 8;
        if (start + length + (length % 2) > end) malformedImage();
        if (kind === 'VP8 ' || kind === 'VP8L') {
          if (encoded) malformedImage();
          const [w, h] = webpDimensions(bytes, kind, start, length);
          if (w !== frameWidth || h !== frameHeight) malformedImage();
          encoded = true;
        }
        inner = start + length + (length % 2);
      }
      if (!encoded || inner !== end) malformedImage();
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (animated || still) malformedImage();
      const [w, h] = webpDimensions(bytes, type, data, size);
      dimensions(w, h);
      if (extended && (w !== width || h !== height)) malformedImage();
      width = w; height = h; still = true;
    }
    offset = next;
  }
  if (offset !== bytes.length || (animated ? !frames : !still)) malformedImage();
  return 'image/webp';
}

function imageMime(bytes) {
  if (!Buffer.isBuffer(bytes)) malformedImage();
  if (bytes.length > MAX_BYTES) throw new ImageError(413, '图片超过 2 MiB，请在电脑压缩后重新发送。');
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return pngMime(bytes);
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return gifMime(bytes);
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 8) {
        return dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3), 'image/jpeg');
      }
      offset += size;
    }
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return webpMime(bytes);
  malformedImage();
}

class ImageStore {
  constructor({ extraRoots = [], now = Date.now } = {}) {
    this.extraRoots = extraRoots; this.now = now; this.secret = randomBytes(32); this.entries = new Map();
  }

  async resolve(file, cwd) {
    const real = await fsp.realpath(file);
    const roots = await Promise.all([cwd, ...this.extraRoots].filter(value => typeof value === 'string' && !!localPath(value))
      .map(root => fsp.realpath(root).catch(() => null)));
    if (!roots.some(root => root && root !== path.parse(root).root && within(real, root) &&
      !path.relative(root, real).split(path.sep).some(part => part.startsWith('.')))) {
      throw new ImageError(403, '图片不在当前项目的可分享目录中，请复制到项目目录后重新发送。');
    }
    const stat = await fsp.stat(real);
    if (process.platform === 'win32' && stat.nlink !== 1) throw new ImageError(403, '请在电脑查看具有多个硬链接的图片。');
    if (!stat.isFile()) throw new ImageError(404, '图片文件不存在。');
    if (stat.size > MAX_BYTES) throw new ImageError(413, '图片超过 2 MiB，请在电脑压缩后重新发送。');
    return { real, stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` };
  }

  scope(identity, threadId) { return JSON.stringify([identity.namespace, identity.userId, threadId]); }

  async project(identity, row, messages) {
    for (const [id, value] of this.entries) if (value.expires < this.now()) this.entries.delete(id);
    const scope = this.scope(identity, row.id);
    return Promise.all(messages.map(async message => {
      if (message.role !== 'assistant' || typeof message.text !== 'string') return message;
      const refs = imageReferences(message.text);
      if (!refs.length) return message;
      const images = [];
      // Registration never reads the image body. Missing files still get a card
      // whose explicit load reports the problem without breaking chat history.
      for (const ref of refs) {
        let stamp = 'unavailable';
        try { stamp = (await this.resolve(ref.file, row.cwd)).stamp; } catch { /* surfaced on image request */ }
        const id = createHmac('sha256', this.secret).update(JSON.stringify([scope, ref.file, stamp])).digest('hex');
        this.entries.delete(id);
        this.entries.set(id, { scope, file: ref.file, cwd: row.cwd, stamp, expires: this.now() + 30 * 60 * 1000 });
        while (this.entries.size > 512) this.entries.delete(this.entries.keys().next().value);
        if (!images.some(image => image.id === id)) images.push({ id, label: ref.label });
      }
      // Existing text-only clients get an understandable placeholder. Local
      // paths are never used as a remotely supplied image URL on the phone.
      let text = message.text;
      for (const ref of refs.slice().reverse()) text = text.slice(0, ref.start) + '[图片：' + ref.label + ']' + text.slice(ref.end);
      return { ...message, text, images };
    }));
  }

  async read(identity, threadId, id) {
    const entry = this.entries.get(id);
    if (!entry || entry.scope !== this.scope(identity, threadId) || entry.expires < this.now()) {
      throw new ImageError(404, '图片引用已过期，请刷新会话后重试。');
    }
    let handle;
    try {
      const resolved = await this.resolve(entry.file, entry.cwd);
      if (resolved.stamp !== entry.stamp) throw new ImageError(409, '图片已更新，请刷新会话后查看。');
      // Open the validated canonical file without following a swapped symlink.
      handle = await fsp.open(resolved.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await handle.stat();
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (!stat.isFile() || stamp !== entry.stamp) throw new ImageError(409, '图片已更新，请刷新会话后查看。');
      const bytes = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const result = await handle.read(bytes, used, bytes.length - used, used);
        if (!result.bytesRead) break;
        used += result.bytesRead;
      }
      const after = await handle.stat();
      if (used !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
        throw new ImageError(409, '图片已更新，请刷新会话后查看。');
      }
      const body = bytes.subarray(0, used);
      return { id, mime: imageMime(body), base64: body.toString('base64') };
    } catch (error) {
      if (error instanceof ImageError) throw error;
      throw new ImageError(404, '图片已移除或无法读取，请在电脑重新发送。');
    } finally { await handle?.close(); }
  }
}

module.exports = { ImageStore, ImageError, imageReferences, imageMime, MAX_BYTES, MAX_ANIMATION_FRAMES, MAX_ANIMATION_PIXELS };
