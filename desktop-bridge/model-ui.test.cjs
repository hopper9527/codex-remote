'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Node {
  constructor(id = '') {
    this.id = id; this.children = []; this.listeners = new Map(); this.attributes = {};
    this.hidden = false; this.disabled = false; this.value = ''; this.dataset = {}; this.className = ''; this._text = '';
    this.scrollTop = 0; this.scrollHeight = 500; this.clientHeight = 500; this.classList = { toggle() {} };
  }
  set innerHTML(_) { throw new Error('HTML rendering forbidden'); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
  append(...nodes) { for (const node of nodes) this.children.push(...(node.fragment ? node.children : [node])); }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); }
  dispatch(name, event = {}) { for (const fn of this.listeners.get(name) || []) fn({ preventDefault() {}, ...event }); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  close() { this.open = false; this.dispatch('close'); }
  showModal() { this.open = true; }
}
async function settle() { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); }
function descendants(node) { return node.children.flatMap(child => [child, ...descendants(child)]); }
function settings(model = 'model-a', extra = {}) {
  return { model, effort: 'medium', models: [
    { id: 'model-a', name: '模型 A', description: '<script>description</script>', efforts: ['medium'], defaultEffort: 'medium' },
    { id: 'model-b', name: '模型 B', description: '适合复杂任务', efforts: ['medium', 'high'], defaultEffort: 'high' }
  ], canUpdate: true, updateToken: 'displayed-settings-token', reason: '', ...extra };
}
function setup(handler = null) {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const nodes = new Map();
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = new Node(match[1]); node.hidden = /\bhidden\b/.test(match[0]); nodes.set(node.id, node);
  }
  const document = new Node(); document.hidden = false;
  document.getElementById = id => nodes.get(id);
  document.createElement = tag => { const node = new Node(); node.tagName = tag; return node; };
  document.createDocumentFragment = () => { const node = new Node(); node.fragment = true; return node; };
  const calls = []; const timers = new Map(); let timerId = 0; let model = 'model-a';
  const token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.test`;
  const threads = ['a', 'b'].map(id => ({ id, title: id, project: 'Project', cwd: '/project', updatedAt: Date.now(), archived: false, canControl: true, status: 'idle' }));
  const context = vm.createContext({ document, window: new Node(), location: { origin: 'https://example.test' },
    localStorage: { getItem: () => 'test-access-token' }, crypto: require('node:crypto').webcrypto,
    AbortController, Uint8Array, atob, Date, Map, Set, Number, String,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(fn) { fn(); },
    async fetch(url, options) {
      calls.push({ url, options });
      let body, status = 200;
      if (url === '/api/auth') body = { token };
      else {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        if (url.endsWith('/model-settings')) {
          const custom = handler && await handler({ url, options, model });
          if (custom) { body = custom.body; status = custom.status || 200; }
          else if (options.method === 'POST') {
            model = JSON.parse(options.body).model; body = { accepted: true, model, effort: 'medium' };
          } else body = settings(model);
        } else if (url.includes('/threads?')) body = { threads };
        else {
          const id = url.split('/').at(-1); body = { ...threads.find(thread => thread.id === id), messages: [], olderCursor: null,
            totalMessages: 0, revision: 'r1', pendingRequests: [], controlToken: 'thread-control-token' };
        }
      }
      return { ok: status >= 200 && status < 300, status, async json() { return body; } };
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8'), context);
  return { ui: Object.fromEntries(nodes), calls, timers, document };
}
async function open(app) {
  await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  app.ui['composer-plus'].dispatch('click'); assert.equal(app.ui['composer-menu'].hidden, false);
  app.ui['model-settings'].dispatch('click'); await settle();
}
function choose(app, id = 'model-b') {
  const radio = descendants(app.ui['model-options']).find(node => node.type === 'radio' && node.value === id);
  assert.ok(radio); radio.checked = true; radio.dispatch('change');
}
function posts(app) { return app.calls.filter(call => call.url.endsWith('/model-settings') && call.options.method === 'POST'); }

test('plus opens real catalogue with text-only rendering and never switches without apply', async () => {
  const app = setup(); await open(app);
  assert.equal(app.ui['model-dialog'].open, true);
  assert.match(app.ui['model-current'].textContent, /模型 A/);
  assert.match(app.ui['model-options'].textContent, /<script>description<\/script>/);
  assert.equal(descendants(app.ui['model-options']).some(node => node.tagName === 'script'), false);
  assert.equal(app.ui['model-apply'].disabled, true); assert.equal(posts(app).length, 0);
  choose(app); assert.equal(app.ui['model-apply'].disabled, false);
  app.ui['model-close'].dispatch('click'); assert.equal(app.ui['model-dialog'].open, false); assert.equal(posts(app).length, 0);
});

test('apply sends displayed token once and confirms readback while preserving unsent draft', async () => {
  const app = setup(); await open(app);
  app.ui.message.value = '不要丢失这个草稿'; choose(app);
  app.ui['model-apply'].dispatch('click'); app.ui['model-apply'].dispatch('click'); await settle();
  assert.equal(posts(app).length, 1);
  const payload = JSON.parse(posts(app)[0].options.body);
  assert.deepEqual(Object.keys(payload).sort(), ['model', 'requestId', 'updateToken']);
  assert.equal(payload.model, 'model-b'); assert.equal(payload.updateToken, 'displayed-settings-token');
  assert.match(payload.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(app.calls.filter(call => call.url.endsWith('/model-settings') && call.options.method === 'GET').length, 2);
  assert.match(app.ui['model-status'].textContent, /已切换为 模型 B/);
  assert.equal(app.ui.message.value, '不要丢失这个草稿'); assert.equal(app.ui['model-apply'].disabled, true);
});

test('desktop capability refusal stays visible and cannot dispatch a model update', async () => {
  const app = setup(() => ({ body: settings('model-a', { canUpdate: false, updateToken: '', reason: '请先清空待发队列。' }) }));
  await open(app);
  assert.match(app.ui['model-status'].textContent, /清空待发队列/);
  assert.ok(descendants(app.ui['model-options']).filter(node => node.type === 'radio').every(node => node.disabled));
  app.ui['model-apply'].dispatch('click'); await settle(); assert.equal(posts(app).length, 0);
});

test('ambiguous write never retries and only clears after explicit matching writable settings refresh', async () => {
  let refreshedModel = 'model-a', canUpdate = true;
  const app = setup(({ options }) => {
    if (options.method === 'POST') throw new Error('connection lost');
    return { body: settings(refreshedModel, { canUpdate, updateToken: canUpdate ? 'displayed-settings-token' : '' }) };
  });
  await open(app); app.ui.message.value = '草稿'; choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.equal(posts(app).length, 1); assert.match(app.ui['model-status'].textContent, /结果尚未确认/);
  assert.equal(app.ui.send.disabled, true); app.ui['model-apply'].dispatch('click'); await settle(); assert.equal(posts(app).length, 1);
  const poll = [...app.timers.values()].find(timer => timer.delay >= 5000); await poll.fn(); await settle();
  assert.equal(posts(app).length, 1); assert.equal(app.ui.send.disabled, true);
  app.ui['model-refresh'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /结果仍未确认/); assert.equal(app.ui.send.disabled, true);
  refreshedModel = 'model-b'; canUpdate = false;
  app.ui['model-refresh'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /结果仍未确认/); assert.equal(app.ui.send.disabled, true);
  canUpdate = true; app.ui['model-refresh'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /已确认上次模型切换/);
  assert.equal(app.ui.send.disabled, false); assert.equal(app.ui.message.value, '草稿'); assert.equal(posts(app).length, 1);
});

test('success acknowledgement with mismatching readback is never displayed as switched', async () => {
  const app = setup(({ options }) => options.method === 'POST'
    ? { body: { accepted: true, model: 'model-b', effort: 'medium' } } : { body: settings() });
  await open(app); choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /结果尚未确认/);
  assert.doesNotMatch(app.ui['model-status'].textContent, /已切换/); assert.equal(posts(app).length, 1);
});

test('readback effort must also match the acknowledged settings before reporting success', async () => {
  let reads = 0;
  const app = setup(({ options }) => options.method === 'POST'
    ? { body: { accepted: true, model: 'model-b', effort: 'high' } }
    : { body: settings(++reads === 1 ? 'model-a' : 'model-b', { effort: 'medium' }) });
  await open(app); choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /结果尚未确认/);
  assert.doesNotMatch(app.ui['model-status'].textContent, /已切换/); assert.equal(posts(app).length, 1);
});

test('HTTP 408 from a model write remains an unknown result and never retries automatically', async () => {
  const app = setup(({ options }) => options.method === 'POST'
    ? { status: 408, body: { message: 'request timed out' } } : { body: settings() });
  await open(app); app.ui.message.value = '草稿'; choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.match(app.ui['model-status'].textContent, /结果尚未确认/); assert.equal(app.ui.send.disabled, true);
  const poll = [...app.timers.values()].find(timer => timer.delay >= 5000); await poll.fn(); await settle();
  assert.equal(posts(app).length, 1); assert.equal(app.ui.send.disabled, true);
});

test('stale model reads cannot populate a different conversation', async () => {
  let resolve;
  const app = setup(() => new Promise(done => { resolve = done; }));
  await open(app); assert.equal(app.ui['model-refresh'].disabled, true);
  app.ui.threads.children[1].dispatch('click'); await settle();
  resolve({ body: settings() }); await settle();
  assert.equal(app.ui['model-dialog'].open, false); assert.equal(app.ui['model-options'].children.length, 0);
  assert.equal(app.ui['thread-title'].textContent, 'b'); assert.equal(posts(app).length, 0);
});

test('expired selection token requires refresh and never silently substitutes a fresh token', async () => {
  let read = 0;
  const app = setup(({ options }) => options.method === 'POST'
    ? { status: 409, body: { message: '模型设置已变化，请刷新。' } }
    : { body: settings('model-a', { updateToken: ++read === 1 ? 'old-token' : 'new-token' }) });
  await open(app); choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.equal(read, 1); assert.equal(JSON.parse(posts(app)[0].options.body).updateToken, 'old-token');
  assert.match(app.ui['model-status'].textContent, /设置已变化/); assert.equal(app.ui['model-apply'].disabled, true);
  app.ui['model-refresh'].dispatch('click'); await settle(); choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  assert.equal(posts(app).length, 2); assert.equal(JSON.parse(posts(app)[1].options.body).updateToken, 'new-token');
});

test('readback disconnection after acceptance keeps an unknown outcome until explicit refresh', async () => {
  let reads = 0;
  const app = setup(({ options }) => {
    if (options.method === 'POST') return { body: { accepted: true, model: 'model-b', effort: 'medium' } };
    if (++reads === 2 || reads === 3) throw new Error('read connection lost');
    return { body: settings(reads === 1 ? 'model-a' : 'model-b') };
  });
  await open(app); app.ui.message.value = '仍然保留的草稿'; choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  const retry = [...app.timers.entries()].find(([, timer]) => timer.delay === 250); assert.ok(retry);
  app.timers.delete(retry[0]); retry[1].fn(); await settle();
  assert.match(app.ui['model-status'].textContent, /结果尚未确认/); assert.equal(app.ui['model-current'].textContent, '');
  assert.equal(app.ui.send.disabled, true); assert.equal(posts(app).length, 1);
  app.ui['model-refresh'].dispatch('click'); await settle();
  assert.match(app.ui['model-current'].textContent, /模型 B/); assert.equal(app.ui.send.disabled, false);
  assert.equal(app.ui.message.value, '仍然保留的草稿'); assert.equal(posts(app).length, 1);
});

test('navigation during a save hides its old model result and never writes in the new conversation', async () => {
  let resolve, applied = false;
  const app = setup(({ options }) => {
    if (options.method === 'POST') return new Promise(done => { resolve = () => { applied = true; done({ body: { accepted: true, model: 'model-b', effort: 'medium' } }); }; });
    return { body: settings(applied ? 'model-b' : 'model-a') };
  });
  await open(app); choose(app); app.ui['model-apply'].dispatch('click'); await settle();
  app.ui['model-apply'].dispatch('click'); assert.equal(posts(app).length, 1);
  app.ui.threads.children[1].dispatch('click'); await settle(); resolve(); await settle();
  assert.equal(app.ui['thread-title'].textContent, 'b'); assert.equal(app.ui['model-dialog'].open, false);
  assert.equal(app.ui['model-options'].children.length, 0); assert.equal(posts(app).length, 1);
  assert.match(posts(app)[0].url, /\/threads\/a\/model-settings$/);
});
