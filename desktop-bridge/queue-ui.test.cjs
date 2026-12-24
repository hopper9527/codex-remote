'use strict';

// Synthetic browser/HTTP state only; never sends or stops desktop model work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Node {
  constructor(id = '') {
    this.id = id; this.children = []; this.listeners = new Map(); this.attributes = {}; this.dataset = {};
    this.hidden = false; this.disabled = false; this.value = ''; this.className = ''; this._text = '';
    this.scrollTop = 0; this.scrollHeight = 500; this.clientHeight = 500; this.classList = { toggle() {} };
  }
  set innerHTML(_) { throw new Error('HTML rendering forbidden'); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
  append(...nodes) { for (const node of nodes) this.children.push(...(node.fragment ? node.children : [node])); }
  replaceChildren(...nodes) { this._text = ''; this.children = []; this.append(...nodes); }
  addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); }
  dispatch(name, event = {}) { for (const fn of this.listeners.get(name) || []) fn({ preventDefault() {}, ...event }); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  close() { this.open = false; this.dispatch('close'); }
  showModal() { this.open = true; }
}
async function settle() { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); }
function descendants(node) { return node.children.flatMap(child => [child, ...descendants(child)]); }
const job = (extra = {}) => ({ id: '11111111-1111-4111-8111-111111111111', text: '原来的待发消息', status: 'queued', reason: '', revision: 'a'.repeat(64), ...extra });
function setup({ handler = null, initial = {} } = {}) {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8'), nodes = new Map();
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = new Node(match[1]); node.hidden = /\bhidden\b/.test(match[0]); nodes.set(node.id, node);
  }
  const document = new Node(); document.hidden = false;
  document.getElementById = id => nodes.get(id);
  document.createElement = tag => { const node = new Node(); node.tagName = tag; return node; };
  document.createDocumentFragment = () => { const node = new Node(); node.fragment = true; return node; };
  const calls = [], timers = new Map(); let timerId = 0;
  const control = { status: 'running', canControl: true, queue: { source: 'bridge', messages: [job()], paused: false },
    sendNowToken: 'displayed-turn-token', queueToken: 'displayed-queue-token', pendingRequests: [], readError: false, ...initial };
  const token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.test`;
  const threads = ['a', 'b'].map(id => ({ id, title: id, cwd: '/project', project: 'Project', updatedAt: Date.now(), archived: false, canControl: true, status: 'running' }));
  const context = vm.createContext({ document, window: new Node(), location: { origin: 'https://example.test' },
    localStorage: { getItem: () => 'test-access-token' }, crypto: require('node:crypto').webcrypto,
    AbortController, Uint8Array, atob, Date, Map, Set, Number, String,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(fn) { fn(); },
    async fetch(url, options) {
      calls.push({ url, options }); let body, status = 200;
      if (url === '/api/auth') body = { token };
      else {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        if (options.method === 'POST') {
          assert.match(url, /\/queue\/(send|edit|remove|resume)$/);
          const payload = JSON.parse(options.body), kind = url.split('/').at(-1);
          const custom = handler && await handler({ url, options, payload, kind, control });
          if (custom) { body = custom.body; status = custom.status || 200; }
          else {
            if (kind === 'send' || kind === 'remove') control.queue.messages = control.queue.messages.filter(item => item.id !== payload.queueId);
            if (kind === 'edit') control.queue.messages = control.queue.messages.map(item => item.id === payload.queueId ? { ...item, text: payload.text, revision: 'b'.repeat(64) } : item);
            if (kind === 'resume') control.queue.paused = false;
            body = { accepted: true };
          }
        } else if (url.includes('/threads?')) body = { threads };
        else {
          if (control.readError) throw new Error('read disconnected');
          const id = url.split('/').at(-1); body = { ...threads.find(thread => thread.id === id), ...control, messages: [], olderCursor: null,
            totalMessages: 0, revision: 'r1', controlToken: 'thread-control-token', queue: id === 'b' ? { source: 'bridge', messages: [], paused: false } : control.queue };
        }
      }
      return { ok: status >= 200 && status < 300, status, async json() { return JSON.parse(JSON.stringify(body)); } };
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8'), context);
  return { ui: Object.fromEntries(nodes), calls, timers, control, document };
}
async function open(app) { await settle(); app.ui.threads.children[0].dispatch('click'); await settle(); }
function button(app, label) { return descendants(app.ui['queue-messages']).find(node => node.tagName === 'button' && node.textContent === label); }
function posts(app) { return app.calls.filter(call => call.url.includes('/queue/') && call.options.method === 'POST'); }
async function refresh(app) { app.ui['queue-refresh'].dispatch('click'); await settle(); }

test('queued entries directly show three compact actions and safely display their text', async () => {
  const app = setup({ initial: { queue: { source: 'bridge', paused: false, messages: [job({ text: '<script>queued</script>' })] } } }); await open(app);
  assert.equal(app.ui['queue-panel'].hidden, false); assert.match(app.ui['queue-summary'].textContent, /1 条/);
  for (const label of ['立即发送', '编辑', '取消发送']) assert.equal(button(app, label).disabled, false);
  assert.match(app.ui['queue-messages'].textContent, /<script>queued<\/script>/);
  assert.equal(descendants(app.ui['queue-messages']).some(node => node.tagName === 'script'), false); assert.equal(posts(app).length, 0);
});

test('small queue editor keeps the main draft and typed text through polling, and cancellation never posts', async () => {
  const app = setup(); await open(app); app.ui.message.value = '主草稿'; button(app, '编辑').dispatch('click');
  const input = app.ui['queue-edit-text']; input.value = '修改中的待发文本'; input.dispatch('input');
  assert.equal(app.ui['queue-editor'].hidden, false); assert.equal(app.ui['queue-save'].disabled, false);
  assert.equal(button(app, '立即发送').disabled, true); assert.equal(button(app, '编辑').disabled, true);
  await refresh(app); assert.equal(app.ui['queue-edit-text'], input); assert.equal(input.value, '修改中的待发文本');
  assert.equal(app.ui.message.value, '主草稿'); app.ui['queue-edit-cancel'].dispatch('click');
  assert.equal(app.ui['queue-editor'].hidden, true); assert.equal(app.ui.message.value, '主草稿'); assert.equal(posts(app).length, 0);
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  assert.match(css, /\.queue-editor textarea\{[^}]*height:52px;min-height:44px;max-height:56px/);
  assert.match(fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8'), /id="queue-edit-text" rows="2"/);
});

test('save uses original ID and displayed revision, sends once, and only clears editor after readback', async () => {
  const app = setup(); await open(app); app.ui.message.value = '保留主草稿'; button(app, '编辑').dispatch('click');
  app.ui['queue-edit-text'].value = '编辑后'; app.ui['queue-edit-text'].dispatch('input');
  app.ui['queue-editor'].dispatch('submit'); app.ui['queue-editor'].dispatch('submit'); await settle();
  assert.equal(posts(app).length, 1); const payload = JSON.parse(posts(app)[0].options.body);
  assert.equal(payload.queueId, job().id); assert.equal(payload.revision, job().revision); assert.equal(payload.text, '编辑后');
  assert.deepEqual(Object.keys(payload).sort(), ['queueId', 'requestId', 'revision', 'text']);
  assert.equal(app.ui['queue-editor'].hidden, true); assert.match(app.ui['queue-status'].textContent, /已保存/);
  assert.equal(app.ui.message.value, '保留主草稿'); assert.match(app.ui['queue-messages'].textContent, /编辑后/);
});

test('a changed queued revision preserves edit text but prevents overwriting the newer entry', async () => {
  const app = setup(); await open(app); button(app, '编辑').dispatch('click');
  app.ui['queue-edit-text'].value = '手机未保存编辑'; app.ui['queue-edit-text'].dispatch('input');
  app.control.queue.messages[0] = job({ text: '电脑的新文本', revision: 'c'.repeat(64) }); await refresh(app);
  assert.equal(app.ui['queue-edit-text'].value, '手机未保存编辑'); assert.equal(app.ui['queue-save'].disabled, true);
  assert.match(app.ui['queue-edit-status'].textContent, /已变化/); app.ui['queue-editor'].dispatch('submit'); await settle(); assert.equal(posts(app).length, 0);
});

test('send now uses displayed token/revision in both running and idle states without duplicate dispatch', async () => {
  for (const status of ['running', 'idle']) {
    const app = setup({ initial: { status } }); await open(app); app.ui.message.value = '主草稿'; const send = button(app, '立即发送');
    send.dispatch('click'); send.dispatch('click'); await settle(); assert.equal(posts(app).length, 1);
    assert.deepEqual(JSON.parse(posts(app)[0].options.body), { requestId: JSON.parse(posts(app)[0].options.body).requestId,
      queueId: job().id, revision: job().revision, sendNowToken: 'displayed-turn-token' });
    assert.equal(app.ui.message.value, '主草稿'); assert.equal(app.ui['queue-messages'].children.length, 0);
  }
});

test('ambiguous queue send never retries or unlocks while the original queued entry remains', async () => {
  const app = setup({ handler: () => { throw new Error('write disconnected'); } }); await open(app);
  button(app, '立即发送').dispatch('click'); await settle(); assert.equal(posts(app).length, 1);
  assert.match(app.ui['queue-status'].textContent, /结果尚未确认/);
  await refresh(app); for (const label of ['立即发送', '编辑', '取消发送']) assert.equal(button(app, label).disabled, true);
  button(app, '立即发送').dispatch('click'); await settle(); assert.equal(posts(app).length, 1);
  app.control.queue.messages = []; await refresh(app); assert.equal(app.ui['queue-panel'].hidden, true); assert.equal(posts(app).length, 1);
});

test('explicit refusal refreshes queue state and a later explicit click uses the new revision', async () => {
  let writes = 0;
  const app = setup({ handler: ({ control }) => {
    if (++writes === 1) { control.queue.messages[0] = job({ revision: 'c'.repeat(64), text: '电脑新文本' }); return { status: 409, body: { message: '这条消息已变化，请刷新。' } }; }
  } }); await open(app); button(app, '立即发送').dispatch('click'); await settle();
  assert.equal(posts(app).length, 1); assert.match(app.ui['queue-status'].textContent, /已变化/);
  assert.equal(button(app, '立即发送').disabled, false); button(app, '立即发送').dispatch('click'); await settle();
  assert.equal(posts(app).length, 2); assert.equal(JSON.parse(posts(app)[1].options.body).revision, 'c'.repeat(64));
});

test('cancel sending removes just that entry and closes its editor without changing the main draft', async () => {
  const app = setup(); await open(app); app.ui.message.value = '主草稿'; button(app, '编辑').dispatch('click');
  button(app, '取消发送').dispatch('click'); await settle(); assert.equal(posts(app).length, 1);
  const payload = JSON.parse(posts(app)[0].options.body); assert.deepEqual(Object.keys(payload).sort(), ['queueId', 'requestId']); assert.equal(payload.queueId, job().id);
  assert.equal(app.ui['queue-editor'].hidden, true); assert.equal(app.ui.message.value, '主草稿');
});

test('sending and unknown items cannot be sent, edited or cancelled, and pending requests prevent send now', async () => {
  for (const status of ['sending', 'unknown']) {
    const app = setup({ initial: { queue: { source: 'bridge', messages: [job({ status, reason: 'result_unknown' })], paused: true } } }); await open(app);
    for (const label of ['立即发送', '编辑', '取消发送']) assert.equal(button(app, label).disabled, true);
    assert.match(app.ui['queue-messages'].textContent, /未确认|确认/); assert.doesNotMatch(app.ui['queue-messages'].textContent, /result_unknown/);
  }
  const app = setup({ initial: { pendingRequests: [{ id: 'unsupported', kind: 'unsupported' }] } }); await open(app);
  assert.equal(button(app, '立即发送').disabled, true); assert.equal(posts(app).length, 0);
});

test('resume uses the displayed queue token and only clears pause after authoritative readback', async () => {
  const app = setup({ initial: { queue: { source: 'bridge', messages: [job({ reason: 'stopped' })], paused: true } } }); await open(app);
  assert.equal(app.ui['queue-resume'].hidden, false); app.ui['queue-resume'].dispatch('click'); await settle();
  assert.equal(posts(app).length, 1); assert.equal(JSON.parse(posts(app)[0].options.body).queueToken, 'displayed-queue-token');
  assert.equal(app.ui['queue-resume'].hidden, true); assert.match(app.ui['queue-status'].textContent, /已继续待发/);
});

test('queue write replies and stale buttons cannot affect another selected conversation', async () => {
  let resolve;
  const app = setup({ handler: () => new Promise(done => { resolve = done; }) }); await open(app);
  const oldButton = button(app, '立即发送'); oldButton.dispatch('click'); await settle();
  app.ui.threads.children[1].dispatch('click'); await settle(); resolve({ body: { accepted: true } }); await settle();
  assert.equal(app.ui['thread-title'].textContent, 'b'); assert.equal(app.ui['queue-panel'].hidden, true);
  oldButton.dispatch('click'); await settle(); assert.equal(posts(app).length, 1); assert.match(posts(app)[0].url, /\/threads\/a\/queue\/send$/);
});

test('accepted edit with lost readback keeps its text and blocks duplicate saves until observed', async () => {
  const app = setup({ handler: ({ control }) => { control.readError = true; return { body: { accepted: true } }; } }); await open(app);
  button(app, '编辑').dispatch('click'); app.ui['queue-edit-text'].value = '未确认的编辑'; app.ui['queue-edit-text'].dispatch('input');
  app.ui['queue-editor'].dispatch('submit'); await settle(); assert.equal(posts(app).length, 1);
  const retry = [...app.timers.entries()].find(([, timer]) => timer.delay === 250); assert.ok(retry);
  app.timers.delete(retry[0]); retry[1].fn(); await settle();
  assert.equal(app.ui['queue-edit-text'].value, '未确认的编辑'); assert.equal(app.ui['queue-save'].disabled, true);
  app.control.readError = false; await refresh(app); assert.equal(app.ui['queue-save'].disabled, true);
  app.control.queue.messages[0] = job({ text: '未确认的编辑', revision: 'b'.repeat(64) }); await refresh(app);
  assert.equal(app.ui['queue-editor'].hidden, true); assert.match(app.ui['queue-status'].textContent, /已保存/); assert.equal(posts(app).length, 1);
});
