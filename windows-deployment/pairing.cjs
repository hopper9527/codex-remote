'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { AuthError, validateRequest } = require('../desktop-bridge/auth.cjs');
const qrcode = require('qrcode-generator');

const assets = new Map([
  ['/', ['pair.html', 'text/html']],
  ['/pair.js', ['pair.js', 'text/javascript']],
  ['/pair.css', ['pair.css', 'text/css']],
].map(([route, [name, mime]]) => [route, { mime, body: fs.readFileSync(path.join(__dirname, 'phone', name)) }]));
const key = () => randomBytes(32).toString('base64url');
const match = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  /^[a-zA-Z0-9_-]{43}$/.test(a) && /^[a-zA-Z0-9_-]{43}$/.test(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const QR_MS = 120000, SESSION_MS = 8 * 3600000;

function qrMatrix(url) {
  const qr = qrcode(0, 'M');
  qr.addData(url, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  return Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => qr.isDark(y, x) ? '1' : '0').join('')).join('/');
}

function readCookie(req, name) {
  const tokens = String(req.headers.cookie || '').split(/;\s*/).filter(part => part.startsWith(name + '='));
  return tokens.length === 1 ? tokens[0].slice(name.length + 1) : null;
}
function cookie(name, value, seconds) {
  return name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + seconds;
}
function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
  return false;
}
async function readInvite(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString())?.invite; } catch { return null; }
}

// A single paired device per window. Only the native process can approve.
// No long-lived HAPI credentials, browser tokens or QR payloads on disk.
function createPairing({ notify = () => {}, now = Date.now } = {}) {
  let origin = '', invitation = null, pending = null, phone = null;
  function reset() { invitation = pending = phone = null; }
  function issue() {
    if (!origin || phone || pending || invitation) return;
    invitation = { id: key(), until: now() + QR_MS };
    notify('qr', qrMatrix(origin + '/#pair=' + invitation.id));
  }
  function tick() {
    if (invitation && now() >= invitation.until) { invitation = null; issue(); }
    if (pending && now() >= pending.until) { pending = null; notify('expired'); }
    if (phone && now() >= phone.until) { phone = null; notify('expired'); }
  }
  function valid(req) {
    return phone && phone.until > now() && match(readCookie(req, '__Host-cr'), phone.id);
  }
  function authenticate(req) {
    if (!origin || !valid(req)) throw new AuthError(401, 'unpaired', '请在电脑上重新扫码连接。');
    validateRequest(req, origin);
    return { namespace: 'qr', userId: 1, expiresAt: phone.until };
  }
  async function route(req, res) {
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (!origin || req.headers.host !== new URL(origin).host || !/^\/(?!\/)/.test(req.url) || req.url.includes('\\'))
      return reply(res, 404, {});
    tick();
    const page = assets.get(req.url);
    if (page && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': page.mime + '; charset=utf-8' });
      res.end(page.body);
      return false;
    }
    if (req.url === '/pair/start' && req.method === 'POST') {
      validateRequest(req, origin);
      const invite = await readInvite(req);
      if (!invitation || invitation.until <= now() || !match(invite, invitation.id)) return reply(res, 410, {});
      invitation = null;
      pending = { id: key(), challenge: randomBytes(12).toString('hex'), until: now() + QR_MS,
        code: randomInt(1000000).toString().padStart(6, '0'), approved: false };
      notify('confirm', pending.challenge + ':' + pending.code);
      res.setHeader('Set-Cookie', cookie('__Host-request', pending.id, QR_MS / 1000));
      return reply(res, 200, { code: pending.code });
    }
    if (req.url === '/pair/status' && req.method === 'POST') {
      validateRequest(req, origin);
      if (valid(req)) return reply(res, 200, { ready: true });
      if (!pending || !match(readCookie(req, '__Host-request'), pending.id)) return reply(res, 410, {});
      if (!pending.approved) return reply(res, 200, { ready: false, code: pending.code });
      pending = null;
      phone = { id: key(), until: now() + SESSION_MS };
      res.setHeader('Set-Cookie', [cookie('__Host-request', '', 0), cookie('__Host-cr', phone.id, SESSION_MS / 1000)]);
      notify('connected');
      return reply(res, 200, { ready: true });
    }
    if (!req.url.startsWith('/desktop/')) return reply(res, 404, {});
    if (!valid(req)) return reply(res, 401, { error: 'unpaired' });
    // Restrict the public tunnel to the phone UI and its API.
    if (req.url === '/desktop/descriptor' || req.url.includes('/delete')) return reply(res, 404, {});
    return true;
  }
  return {
    route, authenticate, tick,
    open(url) {
      if (origin || new URL(url).origin !== url || !url.startsWith('https://')) throw Error('invalid-origin');
      origin = url;
      issue();
    },
    decide(challenge, accept) {
      tick();
      if (!pending || challenge !== pending.challenge || pending.approved) return;
      if (accept) { pending.approved = true; notify('approved'); }
      else { pending = null; issue(); }
    },
    refresh() { if (!phone) { reset(); issue(); } },
    close() { origin = ''; reset(); },
  };
}
module.exports = { createPairing, qrMatrix, QR_MS, SESSION_MS };
