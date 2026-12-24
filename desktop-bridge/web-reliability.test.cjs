'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
class Node {
  constructor() { this.children = []; this.listeners = new Map(); this.value = ''; this.hidden = false; this.dataset = {}; this._text = ''; this.classList = { toggle() {} }; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 300; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(x => x.textContent).join(''); }
  append(...items) { for (const x of items) this.children.push(...(x.fragment ? x.children : [x])); }
  replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
  addEventListener(name, callback) { this.listeners.set(name, [...this.listeners.get(name) || [], callback]); }
  dispatch(name, event = {}) { for (const callback of this.listeners.get(name) || []) callback({ preventDefault() {}, ...event }); }
  setAttribute() {} removeAttribute() {} showModal() {} close() { this.dispatch('close'); }
}
const T = '11111111-1111-4111-8111-111111111111', E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', cursor = c => E + '.' + c.repeat(64);
const draftKey = 'codex_remote_drafts_v1::' + E + ':' + 'a'.repeat(64);
const thread = { id: T, title: 'Fixture', cwd: '/fixture', project: 'Fixture', updatedAt: 0, archived: false, canControl: true, status: 'idle' };
const reply = (extra = {}) => ({ ...thread, messages: [{ id: 'a', role: 'assistant', text: 'first' }, { id: 'b', role: 'user', text: 'remove' }],
  totalMessages: 2, olderCursor: null, revision: '1', pendingRequests: [], controlToken: 'fresh', ...extra });
function setup({ storage = new Map(), handler, account = 'a'.repeat(64), quota = false } = {}) {
  const nodes = new Map(), document = new Node(), window = new Node(), calls = [], timers = new Map(); let timer = 0;
  for (const item of fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) { const node = new Node(); node.hidden = /\bhidden\b/.test(item[0]); nodes.set(item[1], node); }
  document.getElementById = id => nodes.get(id); document.createElement = tag => Object.assign(new Node(), { tagName: tag }); document.createDocumentFragment = () => Object.assign(new Node(), { fragment: true });
  const token = 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.fixture';
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8'), { document, window, location: { origin: 'https://fixture.test' },
    localStorage: { getItem: key => key.startsWith('hapi_access_token::') ? 'fixture-key' : storage.get(key) || null, setItem(key, value) { if (quota) throw Error('quota'); storage.set(key, value); } },
    crypto: require('node:crypto').webcrypto, AbortController, Uint8Array, atob, Date, Map, Set, Number, String,
    setTimeout(fn, delay) { timers.set(++timer, { fn, delay }); return timer; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(fn) { fn(); },
    async fetch(url, options) {
      calls.push({ url, options });
      let result = await handler?.(url, options);
      if (!result) result = { body: url === '/api/auth' ? { token } : url.includes('/threads?') ? { threads: [thread], environmentId: E, accountScope: account, capabilities: ['thread-sync-v1', 'action-receipts-v1'] } : reply() };
      return { ok: !result.status || result.status < 400, status: result.status || 200, json: async () => structuredClone(result.body) };
    } });
  return { ui: Object.fromEntries(nodes), window, document, calls, timers, storage, async fire(delay) { const found = [...timers].find(([, value]) => value.delay === delay); assert.ok(found, 'timer ' + delay); timers.delete(found[0]); await found[1].fn(); await settle(); } };
}
async function settle() { for (let n = 0; n < 12; n++) await new Promise(done => setImmediate(done)); }
async function open(f) { await settle(); f.ui.threads.children[0].dispatch('click'); await settle(); }
function type(f, text) { f.ui.message.value = text; f.ui.message.dispatch('input'); }

test('web drafts survive recreation, remain account scoped and preserve corrupt or quota-limited data', async () => {
  const storage = new Map(), first = setup({ storage }); await open(first); type(first, 'unsent fixture'); first.window.dispatch('pagehide');
  assert.equal(JSON.parse(storage.get(draftKey)).entries[0].text, 'unsent fixture');
  const next = setup({ storage }); await open(next); assert.equal(next.ui.message.value, 'unsent fixture');
  const other = setup({ storage, account: 'b'.repeat(64) }); await open(other); assert.equal(other.ui.message.value, '');
  const full = setup({ storage, quota: true }); await open(full); type(full, 'newest'); full.window.dispatch('pagehide');
  assert.match(full.ui.notice.textContent, /尚未保存/); assert.equal(full.ui.message.value, 'newest');
  storage.set(draftKey, 'invalid'); const damaged = setup({ storage }); await open(damaged); type(damaged, 'keep'); damaged.window.dispatch('pagehide');
  assert.equal(storage.get(draftKey), 'invalid'); assert.match(damaged.ui.notice.textContent, /原数据已保留/);
});
test('web incremental polling reconstructs edits, order and removals without stale pending cards', async () => {
  let polls = 0; const f = setup({ handler(url) {
    if (!url.includes('?since=')) return;
    return { body: ++polls === 1 ? reply({ sync: { mode: 'snapshot', cursor: cursor('a') } }) : reply({ revision: '2',
      messages: [{ id: 'a', role: 'assistant', text: 'updated' }, { id: 'c', role: 'assistant', text: 'new' }],
      sync: { mode: 'delta', baseCursor: cursor('a'), cursor: cursor('b'), order: ['c', 'a'] } }) };
  } }); await open(f); await f.fire(1500); await f.fire(1500);
  assert.match(f.calls.at(-1).url, /wait=10000/); assert.match(f.ui.messages.textContent, /new.*updated/); assert.doesNotMatch(f.ui.messages.textContent, /remove|first/);
  assert.equal(f.ui['pending-panel'].hidden, true);
});
test('web lost sends query a matching receipt once; unknown results retain the draft and lock', async () => {
  for (const accepted of [true, false]) {
    let requestId; const f = setup({ handler(url, options) {
      if (url.endsWith('/messages')) { requestId = JSON.parse(options.body).requestId; throw Error('fixture lost response'); }
      if (url.includes('/actions/')) return { body: { requestId, kind: 'messages', status: accepted ? 'accepted' : 'unknown' } };
    } }); await open(f); type(f, 'unsent'); f.ui.composer.dispatch('submit'); await settle();
    assert.equal(f.calls.filter(x => x.url.endsWith('/messages')).length, 1); assert.equal(f.calls.filter(x => x.url.includes('/actions/')).length, 1);
    assert.equal(f.ui.message.value, accepted ? '' : 'unsent');
    if (!accepted) assert.equal(f.ui.send.disabled, true);
  }
});
test('a late accepted send keeps edits typed while the original request was in flight', async () => {
  let complete; const f = setup({ handler: url => url.endsWith('/messages') ? new Promise(done => { complete = done; }) : undefined });
  await open(f); type(f, 'original'); f.ui.composer.dispatch('submit'); await settle(); type(f, 'latest');
  complete({ body: { accepted: true } }); await settle(); f.window.dispatch('pagehide');
  assert.equal(f.ui.message.value, 'latest'); assert.equal(JSON.parse(f.storage.get(draftKey)).entries[0].text, 'latest');
});

test('foreground recovery starts a fresh poll even while the old background poll remains stalled', async () => {
  let polls = 0, finish;
  const f = setup({ handler(url) {
    if (!url.includes('?since=')) return;
    if (++polls === 2) return new Promise(done => { finish = done; });
    return { body: reply({ sync: { mode: 'snapshot', cursor: cursor('c') } }) };
  } }); await open(f); await f.fire(1500); const old = f.fire(1500); await settle();
  f.document.hidden = true; f.document.dispatch('visibilitychange'); f.document.hidden = false; f.document.dispatch('visibilitychange'); await settle();
  await f.fire(1500); assert.equal(polls, 3);
  finish({ body: reply({ messages: [], sync: { mode: 'delta', baseCursor: cursor('c'), cursor: cursor('b'), order: [] } }) }); await old;
  assert.match(f.ui.messages.textContent, /first/);
});

test('Windows offers explicit independent work, preserves the source draft and targets stop to the new turn', async () => {
  const branchId = '22222222-2222-4222-8222-222222222222';
  const f = setup({ handler: async (url, options) => {
    if (url.includes('/threads?')) return { body: { threads: [thread], environmentId: E, accountScope: 'a'.repeat(64),
      capabilities: ['thread-sync-v1', 'local-threads-v1'] } };
    if (url.endsWith('/branch')) return { body: { thread: { ...thread, id: branchId } } };
    if (url.endsWith('/interrupt')) return { body: { accepted: true } };
    if (url.includes(branchId)) return { body: reply({ id: branchId, localThread: true, status: 'running', canInterrupt: true, interruptToken: 'turn-token' }) };
    if (url.includes(T)) return { body: reply({ canControl: false, status: 'offline' }) };
  } });
  await open(f);
  type(f, 'do not copy this draft');
  assert.equal(f.ui['local-fork'].hidden, false);
  assert.equal(f.ui['local-new'].hidden, false);
  f.ui['local-fork'].dispatch('click'); await settle();
  const creation = f.calls.find(call => call.url.endsWith('/branch'));
  assert.ok(creation.url.endsWith(T + '/branch'));
  assert.equal(JSON.parse(creation.options.body).mode, 'fork');
  assert.equal(f.ui.message.value, '');
  assert.equal(f.ui['open-panel'].hidden, true);
  assert.equal(f.ui['composer-plus'].disabled, true);
  assert.equal(f.ui['stop-turn'].hidden, false);
  f.ui['stop-turn'].dispatch('click'); await settle();
  const stops = f.calls.filter(call => call.url.endsWith('/interrupt'));
  assert.equal(stops.length, 1);
  assert.ok(stops[0].url.endsWith(branchId + '/interrupt'));
  assert.equal(JSON.parse(stops[0].options.body).interruptToken, 'turn-token');
});
