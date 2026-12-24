'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

class FakeElement {
  constructor(id = '', fragment = false) {
    this.id = id; this.fragment = fragment; this.children = []; this.listeners = new Map();
    this.hidden = false; this.disabled = false; this.value = ''; this.dataset = {}; this.className = '';
    this.attributes = {}; this.scrollTop = 0; this.scrollHeight = 600; this.clientHeight = 300; this._text = '';
    this.classList = { toggle: (name, enabled) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      if (enabled) names.add(name); else names.delete(name);
      this.className = [...names].join(' ');
    } };
  }
  set innerHTML(_value) { throw new Error('Unsafe HTML rendering is forbidden'); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  append(...children) { for (const child of children) this.children.push(...(child.fragment ? child.children : [child])); }
  replaceChildren(...children) { this._text = ''; this.children = []; this.append(...children); }
  addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this.src = ''; }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
  dispatch(name, event = {}) { for (const fn of this.listeners.get(name) || []) fn({ preventDefault() {}, ...event }); }
}

async function settle() { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); }
function setup({ loggedIn = true, imageHandler = null } = {}) {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const elements = new Map();
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = new FakeElement(match[1]); node.hidden = /\bhidden\b/.test(match[0]); elements.set(node.id, node);
  }
  const document = new FakeElement();
  document.hidden = false;
  document.getElementById = id => elements.get(id);
  document.createElement = tag => { const node = new FakeElement(); node.tagName = tag; return node; };
  document.createDocumentFragment = () => new FakeElement('', true);
  const calls = [];
  const timers = new Map();
  let timerId = 0;
  let failWrite = false;
  let opened = false;
  let running = false;
  let pendingRequests = [];
  let revision = 1;
  const token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.fake`;
  const threads = [
    { id: 'thread-a', title: '<script>title</script>', project: 'Project A', cwd: '/work/a', updatedAt: Date.now(), archived: false, canControl: true, status: 'idle' },
    { id: 'thread-b', title: '旧的工作', cwd: '/work/b', updatedAt: Date.now(), archived: false, canControl: false, status: 'offline' }
  ];
  const history = [
    { id: 'm1', role: 'user', text: '较早的要求', timestamp: Date.now() - 2000 },
    { id: 'm2', role: 'assistant', text: '<img src=x onerror=alert(1)>', timestamp: Date.now() - 1000, phase: 'final_answer' },
    { id: 'm3', role: 'assistant', text: '之前的工作结果', timestamp: Date.now(), phase: 'final' }
  ];
  if (imageHandler) history[2].images = [{ id: 'a'.repeat(64), label: 'Synthetic screenshot' }];
  const context = vm.createContext({
    document, window: new FakeElement(), location: { origin: 'https://phone.example.test' },
    localStorage: { getItem(key) { assert.equal(key, 'hapi_access_token::https://phone.example.test'); return loggedIn ? 'fake-access-token' : null; } },
    crypto: require('node:crypto').webcrypto, AbortController, Uint8Array, atob, Date, Map, Set, Number, String,
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(fn) { fn(); },
    async fetch(url, options) {
      calls.push({ url, options });
      let body;
      if (url === '/api/auth') {
        assert.deepEqual(JSON.parse(options.body), { accessToken: 'fake-access-token' }); body = { token };
      } else {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        if (options.method === 'POST') {
          if (url.endsWith('/open')) { opened = true; body = { opened: true }; }
          else if (url.endsWith('/messages')) {
            if (failWrite) throw new Error('simulated ambiguous disconnect');
            const payload = JSON.parse(options.body);
            assert.equal(payload.mode, 'start'); assert.equal(payload.controlToken, 'short-lived-control-token');
            assert.match(payload.requestId, /^[0-9a-f-]{36}$/);
            history.push({ id: 'm4', role: 'user', text: payload.text, timestamp: Date.now() });
            revision++; body = { accepted: true };
          } else if (url.endsWith('/decisions') || url.endsWith('/answers')) {
            pendingRequests = []; revision++; body = { accepted: true };
          } else throw new Error(`Unexpected write ${url}`);
        } else if (url.includes('/images/')) body = await imageHandler();
        else if (/\/threads\?archived=/.test(url)) body = { threads: url.endsWith('=1') ? [] : threads };
        else {
          const id = url.includes('thread-b') ? 'thread-b' : 'thread-a';
          const owner = id === 'thread-a' || opened;
          const older = url.includes('?before=');
          body = { ...threads.find(thread => thread.id === id), id, canControl: owner, status: owner ? (pendingRequests.length ? 'needsApproval' : running ? 'running' : 'idle') : 'offline',
            messages: older ? history.slice(0, 1) : history.slice(1), olderCursor: older ? null : 1,
            totalMessages: history.length, revision, pendingRequests, ...(owner ? { controlToken: 'short-lived-control-token' } : {}) };
        }
      }
      return { ok: true, status: 200, async json() { return body; } };
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8'), context);
  return { ui: Object.fromEntries(elements), calls, timers, document,
    setMessages(messages) { history.splice(1,history.length-1,...messages);revision++; },
    setRunning(value) { running = value; revision++; }, setFailWrite(value) { failWrite = value; },
    setPending(value) { pendingRequests = value; revision++; } };
}
function descendants(node) { return node.children.flatMap(child => [child, ...descendants(child)]); }

test('fake API shows original history safely, pages older records and sends only an explicit idle submission', async () => {
  const app = setup(); await settle();
  assert.equal(app.ui.threads.children.length, 2);
  assert.match(app.ui.threads.textContent, /<script>title<\/script>/);
  assert.equal(app.calls.filter(call => call.options.method === 'POST').length, 1, 'only authentication posts on startup');
  app.ui.threads.children[0].dispatch('click'); await settle();
  assert.equal(app.ui.app.dataset.view, 'detail');
  assert.match(app.ui.messages.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.equal(app.ui.older.hidden, false);
  app.ui.older.dispatch('click'); await settle();
  assert.equal(app.ui.messages.children.length, 3); assert.equal(app.ui.older.hidden, true);
  app.ui.message.value = '请继续处理'; app.ui.message.dispatch('input');
  assert.equal(app.ui.send.disabled, false);
  app.ui.composer.dispatch('submit'); await settle();
  assert.equal(app.calls.filter(call => call.url.endsWith('/messages')).length, 1);
  assert.equal(app.ui.message.value, ''); assert.match(app.ui.messages.textContent, /请继续处理/);
});

test('running threads cannot send, hidden pages stop polling, and opening a thread never sends a message', async () => {
  const app = setup(); await settle();
  app.setRunning(true); app.ui.threads.children[0].dispatch('click'); await settle();
  assert.equal(app.ui.message.disabled, true); assert.match(app.ui['composer-hint'].textContent, /任务进行中/);
  app.ui.message.value = 'must not send'; app.ui.composer.dispatch('submit'); await settle();
  assert.equal(app.calls.filter(call => call.url.endsWith('/messages')).length, 0);
  assert.ok([...app.timers.values()].some(timer => timer.delay >= 5000));
  app.document.hidden = true; app.document.dispatch('visibilitychange');
  assert.equal(app.timers.size, 0);
  app.document.hidden = false; app.document.dispatch('visibilitychange');
  assert.ok([...app.timers.values()].some(timer => timer.delay >= 5000));
  app.setRunning(false); app.ui.threads.children[1].dispatch('click'); await settle();
  assert.equal(app.ui['open-panel'].hidden, false); assert.equal(app.ui.send.disabled, true);
  app.ui['open-thread'].dispatch('click'); await settle();
  assert.equal(app.calls.filter(call => call.url.endsWith('/open')).length, 1);
  assert.equal(app.calls.filter(call => call.url.endsWith('/messages')).length, 0);
  assert.equal(app.ui['open-panel'].hidden, true);
});

test('an ambiguous send keeps the draft and never retries automatically', async () => {
  const app = setup(); await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  app.setFailWrite(true);
  app.ui.message.value = '保留的要求'; app.ui.message.dispatch('input'); app.ui.composer.dispatch('submit'); await settle();
  assert.equal(app.ui.message.value, '保留的要求'); assert.match(app.ui.notice.textContent, /不要重复提交/);
  assert.equal(app.calls.filter(call => call.url.endsWith('/messages')).length, 1);
  const poll = [...app.timers.values()].find(timer => timer.delay >= 5000);
  await poll.fn(); await settle();
  assert.equal(app.calls.filter(call => call.url.endsWith('/messages')).length, 1);
});

test('missing login displays HAPI login links without making any API request', async () => {
  const app = setup({ loggedIn: false }); await settle();
  assert.equal(app.ui['login-panel'].hidden, false);
  assert.match(app.ui['login-message'].textContent, /HAPI 首页/);
  assert.equal(app.calls.length, 0);
});

test('command decisions require explicit clicks, preserve numeric request IDs, and file changes cannot be accepted', async () => {
  const app = setup(); await settle();
  app.setPending([{ id: 17, kind: 'command', method: 'item/commandExecution/requestApproval', summary: '检查项目状态',
    command: 'git status --short', cwd: '/work/a', canAccept: true, canDecline: true }]);
  app.ui.threads.children[0].dispatch('click'); await settle();
  assert.equal(app.ui['pending-panel'].hidden, false); assert.equal(app.ui.composer.hidden, true);
  assert.equal(app.calls.filter(call => call.url.endsWith('/decisions')).length, 0);
  const accept = descendants(app.ui['pending-requests']).find(node => node.textContent === '允许此命令');
  assert.ok(accept); assert.equal(accept.disabled, false); accept.dispatch('click'); await settle();
  const post = app.calls.find(call => call.url.endsWith('/decisions'));
  const payload = JSON.parse(post.options.body);
  assert.equal(payload.pendingRequestId, 17); assert.equal(payload.decision, 'accept');
  assert.equal(payload.method, 'item/commandExecution/requestApproval'); assert.equal(payload.controlToken, 'short-lived-control-token');
  app.setPending([{ id: 'file-1', kind: 'file', method: 'item/fileChange/requestApproval', summary: '修改文件', canAccept: true, canDecline: true }]);
  app.ui['refresh-list'].dispatch('click'); await settle();
  assert.equal(descendants(app.ui['pending-requests']).some(node => node.textContent === '允许此命令'), false);
  assert.match(app.ui['pending-requests'].textContent, /请到电脑查看/);
  assert.ok(descendants(app.ui['pending-requests']).some(node => node.textContent === '拒绝'));
});

test('question answers have no default submission and survive polling until explicitly submitted', async () => {
  const app = setup(); await settle();
  app.setPending([{ id: 'q-request', kind: 'questions', method: 'item/tool/requestUserInput', summary: '请选择下一步', questions: [
    { id: 'choice', header: '范围', question: '先处理哪部分？', options: [{ label: '界面', description: '检查手机展示' }, { label: '接口', description: '检查服务响应' }], isOther: true },
    { id: 'details', header: '补充', question: '还有哪些要求？', options: [] }
  ] }]);
  app.ui.threads.children[0].dispatch('click'); await settle();
  let nodes = descendants(app.ui['pending-requests']);
  const button = nodes.find(node => node.textContent === '提交回答');
  assert.equal(button.disabled, true); assert.equal(app.calls.filter(call => call.url.endsWith('/answers')).length, 0);
  const radio = nodes.find(node => node.type === 'radio' && node.value === '界面');
  radio.checked = true; radio.dispatch('change');
  const free = nodes.filter(node => node.className === 'question-free-text').at(-1);
  free.value = '保留现在的主题'; free.dispatch('input');
  assert.equal(button.disabled, false);
  const poll = [...app.timers.values()].find(timer => timer.delay >= 5000);
  await poll.fn(); await settle();
  nodes = descendants(app.ui['pending-requests']);
  assert.equal(nodes.filter(node => node.className === 'question-free-text').at(-1), free);
  assert.equal(free.value, '保留现在的主题'); assert.equal(radio.checked, true);
  nodes.find(node => node.className === 'question-form').dispatch('submit'); await settle();
  const post = app.calls.find(call => call.url.endsWith('/answers'));
  assert.deepEqual(JSON.parse(post.options.body).answers, { choice: ['界面'], details: ['保留现在的主题'] });
  assert.equal(JSON.parse(post.options.body).pendingRequestId, 'q-request');
  assert.equal(app.calls.filter(call => call.url.endsWith('/answers')).length, 1);
});

test('web image load is authenticated and explicit, supports enlargement, and performs no work writes', async () => {
  const app = setup({ imageHandler: async () => ({ id: 'a'.repeat(64), mime: 'image/png', base64: 'cGljdHVyZQ==' }) });
  await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  assert.equal(app.calls.filter(call => call.url.includes('/images/')).length, 0);
  const card = descendants(app.ui.messages).find(node => node.className === 'image-card');
  const [image, status, button] = card.children;
  button.dispatch('click'); button.dispatch('click'); await settle();
  assert.equal(app.calls.filter(call => call.url.includes('/images/')).length, 1);
  assert.equal(image.src, 'data:image/png;base64,cGljdHVyZQ==');
  assert.equal(status.textContent, ''); assert.equal(button.textContent, '查看大图');
  button.dispatch('click');
  assert.equal(app.ui['image-viewer'].open, true); assert.equal(app.ui['image-full'].src, image.src);
  app.ui['image-zoom'].dispatch('click'); assert.equal(app.ui['image-stage'].className, 'image-stage zoomed');
  app.ui['image-close'].dispatch('click'); assert.equal(app.ui['image-viewer'].open, false);
  assert.equal(app.ui['image-full'].src, '');
  assert.equal(app.calls.filter(call => call.options.method === 'POST' && call.url !== '/api/auth').length, 0);
});

test('web image failure stays local and retries without changing the draft', async () => {
  let attempts = 0;
  const app = setup({ imageHandler: async () => {
    if (++attempts <= 2) throw new Error('network failure');
    return { id: 'a'.repeat(64), mime: 'image/png', base64: 'cGljdHVyZQ==' };
  } });
  await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  app.ui.message.value = 'Unsent draft';
  const card = descendants(app.ui.messages).find(node => node.className === 'image-card');
  const [image, status, button] = card.children;
  button.dispatch('click'); await settle();
  const retry = [...app.timers.entries()].find(([, timer]) => timer.delay === 250); assert.ok(retry);
  app.timers.delete(retry[0]); retry[1].fn(); await settle();
  assert.equal(button.textContent, '重试图片'); assert.ok(status.textContent);
  assert.equal(app.ui.message.value, 'Unsent draft');
  button.dispatch('click'); await settle(); assert.equal(image.hidden, false); assert.equal(attempts, 3);
});

test('web image viewer accepts authenticated GIF payloads and rejects SVG', async () => {
  for (const mime of ['image/gif', 'image/svg+xml']) {
    const app = setup({ imageHandler: async () => ({ id: 'a'.repeat(64), mime, base64: 'R0lGODlh' }) });
    await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
    const card = descendants(app.ui.messages).find(node => node.className === 'image-card');
    const [image, status, button] = card.children; button.dispatch('click'); await settle();
    if (mime === 'image/gif') {
      assert.equal(image.hidden, false); assert.equal(image.src, 'data:image/gif;base64,R0lGODlh');
      button.dispatch('click'); assert.equal(app.ui['image-viewer'].open, true);
    } else { assert.equal(image.hidden, true); assert.match(status.textContent, /图片格式或大小无效/); }
    assert.equal(app.calls.filter(call => call.options.method === 'POST' && call.url !== '/api/auth').length, 0);
  }
});

test('web image replies cannot display after changing conversation', async () => {
  let resolve;
  const app = setup({ imageHandler: () => new Promise(done => { resolve = done; }) });
  await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  const card = descendants(app.ui.messages).find(node => node.className === 'image-card');
  card.children[2].dispatch('click'); await settle();
  app.ui.threads.children[1].dispatch('click'); await settle();
  resolve({ id: 'a'.repeat(64), mime: 'image/png', base64: 'cGljdHVyZQ==' }); await settle();
  assert.equal(card.children[0].hidden, true); assert.notEqual(app.ui['image-viewer'].open, true);
});

test('streaming text refresh keeps an in-flight image card attached until it finishes', async () => {
  let resolve;
  const app = setup({ imageHandler: () => new Promise(done => { resolve = done; }) });
  await settle(); app.ui.threads.children[0].dispatch('click'); await settle();
  const card = descendants(app.ui.messages).find(node => node.className === 'image-card');
  card.children[2].dispatch('click'); await settle();
  app.setRunning(true);
  const poll = [...app.timers.values()].find(timer => timer.delay >= 5000);
  await poll.fn(); await settle();
  const current = descendants(app.ui.messages).find(node => node.className === 'image-card');
  assert.equal(current, card, 'streaming text must not orphan the pending image');
  resolve({ id: 'a'.repeat(64), mime: 'image/png', base64: 'cGljdHVyZQ==' }); await settle();
  assert.equal(current.children[0].hidden, false);
});

test('async question cards submit original JSON question IDs, not ordinary chat messages', async()=>{
 const app=setup();await settle();const qid=JSON.stringify(['request_user_input_async','call_test',0]);
 app.setPending([{id:'async:test',kind:'questions',method:'item/tool/requestUserInputAsync',summary:'需要你的回答',questions:[{id:qid,header:'问题 1',question:'选择节点',isOther:true,options:[{label:'备用节点',description:''}]}]}]);
 app.ui.threads.children[0].dispatch('click');await settle();
 const nodes=descendants(app.ui['pending-requests']);const button=nodes.find(n=>n.textContent==='提交回答');assert.equal(button.disabled,true);
 const radio=nodes.find(n=>n.type==='radio'&&n.value==='备用节点');radio.checked=true;radio.dispatch('change');assert.equal(button.disabled,false);
 nodes.find(n=>n.className==='question-form').dispatch('submit');await settle();
 const posts=app.calls.filter(c=>c.url.endsWith('/answers'));assert.equal(posts.length,1);assert.deepEqual(JSON.parse(posts[0].options.body).answers,{[qid]:['备用节点']});
 assert.equal(app.calls.filter(c=>c.url.endsWith('/messages')).length,0);
});

test('rich text uses safe elements and execution logs remain hidden',async()=>{
 const app=setup();await settle();app.setMessages([{id:'text',role:'assistant',text:'# Heading\n\n**Strong** and `code` [Docs](https://example.com) [bad](javascript:alert(1))\n\n<script>evil</script>\n\n```js\nconst x = 1;\n```'},{id:'cmd',role:'assistant',phase:'activity',text:'运行命令 · 已完成\n\n```\nchecks passed\n```'}]);
 app.ui.threads.children[0].dispatch('click');await settle();let nodes=descendants(app.ui.messages);
 assert.ok(nodes.some(n=>n.tagName==='h2'&&n.textContent==='Heading'));assert.ok(nodes.some(n=>n.tagName==='strong'&&n.textContent==='Strong'));
 const links=nodes.filter(n=>n.tagName==='a');assert.equal(links.length,1);assert.equal(links[0].attributes.href,'https://example.com');assert.equal(links[0].attributes.rel,'noopener noreferrer');
 assert.match(app.ui.messages.textContent,/<script>evil<\/script>/);assert.ok(!nodes.some(n=>n.tagName==='script'));
 assert.ok(!nodes.some(n=>n.tagName==='details'));assert.ok(!app.ui.messages.textContent.includes('checks passed'));
 app.ui['refresh-list'].dispatch('click');await settle();assert.ok(!app.ui.messages.textContent.includes('checks passed'));
});

test('reply timestamps are below content and progress messages never render',async()=>{
 const app=setup();await settle();app.setMessages([{id:'reply',role:'assistant',text:'Final reply',timestamp:'2026-10-23T04:00:00Z',phase:'final_answer'},
 {id:'progress',role:'assistant',text:'Hidden progress',phase:'commentary'}]);
 app.ui.threads.children[0].dispatch('click');await settle();
 const article=app.ui.messages.children.find(n=>n.textContent.includes('Final reply'));
 assert.equal(article.children.at(-1).tagName,'time');assert.ok(article.children.at(-1).textContent.length>0);
 assert.ok(!app.ui.messages.textContent.includes('Hidden progress'));
});
test('the send shortcut waits for Chinese input composition to finish',async()=>{
 const app=setup();await settle();app.ui.threads.children[0].dispatch('click');await settle();
 app.ui.message.value='尚在输入的中文';app.ui.message.dispatch('input');
 for(const event of [{key:'Enter',ctrlKey:true,isComposing:true},{key:'Enter',metaKey:true,keyCode:229}])app.ui.message.dispatch('keydown',event);
 await settle();assert.equal(app.calls.filter(c=>c.url.endsWith('/messages')).length,0);assert.equal(app.ui.message.value,'尚在输入的中文');
 app.ui.message.dispatch('keydown',{key:'Enter',ctrlKey:true,isComposing:false,keyCode:13});await settle();
 assert.equal(app.calls.filter(c=>c.url.endsWith('/messages')).length,1);
});
