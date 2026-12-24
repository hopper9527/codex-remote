'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Node {
  constructor(id = '') { this.id=id;this.children=[];this.listeners=new Map();this.attributes={};this.dataset={};this.hidden=false;
    this.disabled=false;this.value='';this.className='';this._text='';this.scrollTop=0;this.scrollHeight=500;this.clientHeight=500;this.classList={toggle(){}}; }
  set innerHTML(_) { throw new Error('HTML forbidden'); }
  set textContent(value) { this._text=String(value);this.children=[]; }
  get textContent() { return this._text+this.children.map(node=>node.textContent).join(''); }
  append(...nodes) { for(const node of nodes)this.children.push(...(node.fragment?node.children:[node])); }
  replaceChildren(...nodes) { this._text='';this.children=[];this.append(...nodes); }
  addEventListener(name,fn) { this.listeners.set(name,[...(this.listeners.get(name)||[]),fn]); }
  dispatch(name,event={}) { for(const fn of this.listeners.get(name)||[])fn({preventDefault(){},...event}); }
  setAttribute(key,value) { this.attributes[key]=String(value); } removeAttribute(key) { delete this.attributes[key]; }
  close() { this.open=false;this.dispatch('close'); } showModal() { this.open=true; }
}
async function settle() { for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve)); }
function descendants(node) { return node.children.flatMap(child=>[child,...descendants(child)]); }
function setup({ handler=null, queue=false, pending=false }={}) {
  const html=fs.readFileSync(path.join(__dirname,'public/index.html'),'utf8'),nodes=new Map();
  for(const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)){const node=new Node(match[1]);node.hidden=/\bhidden\b/.test(match[0]);nodes.set(node.id,node);}
  const document=new Node();document.hidden=false;document.getElementById=id=>nodes.get(id);
  document.createElement=tag=>{const node=new Node();node.tagName=tag;return node;};document.createDocumentFragment=()=>{const node=new Node();node.fragment=true;return node;};
  const calls=[],timers=new Map();let timerId=0;
  const token=`e30.${Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')}.test`;
  const threads=['a','b'].map(id=>({id,title:id,cwd:'/project',project:'Project',updatedAt:Date.now(),archived:false,canControl:true,status:'idle'}));
  const context=vm.createContext({document,window:new Node(),location:{origin:'https://example.test'},localStorage:{getItem:()=> 'test-token'},
    crypto:require('node:crypto').webcrypto,AbortController,Uint8Array,atob,Date,Map,Set,Number,String,
    setTimeout(fn,delay){timers.set(++timerId,{fn,delay});return timerId;},clearTimeout(id){timers.delete(id);},requestAnimationFrame(fn){fn();},
    async fetch(url,options){calls.push({url,options});let result;
      if(url==='/api/auth')result={body:{token}};
      else {
        assert.equal(options.headers.authorization,`Bearer ${token}`);
        result=handler&&await handler({url,options,calls});
        if(!result){
          if(url.includes('/threads?'))result={body:{threads}};
          else {
            const id=url.split('/').at(-1);result={body:{...threads.find(thread=>thread.id===id),messages:[],olderCursor:null,totalMessages:0,
              revision:'r1',controlToken:'old-control-token',sendNowToken:'old-send-token',queueToken:'old-queue-token',
              pendingRequests:pending?[{id:'command',kind:'command',method:'item/commandExecution/requestApproval',command:'synthetic',canAccept:true,canDecline:true}]:[],
              queue:{source:'bridge',paused:false,messages:queue?[{id:'11111111-1111-4111-8111-111111111111',revision:'a'.repeat(64),text:'Synthetic queued text',status:'queued',reason:''}]:[]}}};
          }
        }
      }
      const status=result.status||200;return{ok:status>=200&&status<300,status,async json(){
        if(result.bodyError==='TypeError')throw new TypeError('synthetic body stream disconnected');
        if(result.bodyError==='AbortError')throw new DOMException('synthetic body stream aborted','AbortError');
        if(result.bodyError==='SyntaxError')throw new SyntaxError('synthetic invalid JSON');
        if(result.bodyError==='Error')throw new Error('synthetic other error');
        if(result.badJson)throw new Error('not json');return result.body;
      }};
    }});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8'),context);
  return{ui:Object.fromEntries(nodes),calls,timers};
}
async function open(app){await settle();app.ui.threads.children[0].dispatch('click');await settle();}
async function retry(app){const entry=[...app.timers].find(([,timer])=>timer.delay===250);assert.ok(entry,'one short retry must be scheduled');app.timers.delete(entry[0]);entry[1].fn();await settle();}
const reads=app=>app.calls.filter(call=>call.url==='/desktop/api/threads/a'&&call.options.method==='GET');

test('GET retries a network disconnect or Abort exactly once with an independent controller',async()=>{
  for(const aborted of [false,true]){
    let count=0;const app=setup({handler:({url})=>{if(url==='/desktop/api/threads/a'&&++count===1)throw Object.assign(new Error('synthetic disconnect'),{name:aborted?'AbortError':'Error'});}});
    await open(app);assert.equal(reads(app).length,1);await retry(app);assert.equal(reads(app).length,2);
    assert.notEqual(reads(app)[0].options.signal,reads(app)[1].options.signal);assert.equal(app.ui.send.disabled,true);
    app.ui.message.value='after recovery';app.ui.message.dispatch('input');assert.equal(app.ui.send.disabled,false);
  }
});

test('GET retries only selected transient HTTP statuses including non-JSON gateways',async()=>{
  for(const status of [408,502,503,504])for(const badJson of [false,true]){
    let count=0;const app=setup({handler:({url})=>url==='/desktop/api/threads/a'&&++count===1?{status,badJson,body:{message:'transient'}}:null});
    await open(app);await retry(app);assert.equal(reads(app).length,2);assert.equal(app.ui['thread-title'].textContent,'a');
  }
});

test('a persistent transient GET failure stops after the second attempt',async()=>{
  const app=setup({handler:({url})=>url==='/desktop/api/threads/a'?{status:503,badJson:true}:null});
  await open(app);await retry(app);assert.equal(reads(app).length,2);
  assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);assert.match(app.ui.notice.textContent,/无法读取|刷新/);
});

test('a 200 GET interrupted while reading its body retries TypeError or AbortError once',async()=>{
  for(const bodyError of ['TypeError','AbortError']){
    let count=0;const app=setup({handler:({url})=>url==='/desktop/api/threads/a'&&++count===1?{status:200,bodyError}:null});
    await open(app);assert.equal(reads(app).length,1);await retry(app);assert.equal(reads(app).length,2);
    assert.notEqual(reads(app)[0].options.signal,reads(app)[1].options.signal);
    app.ui.message.value='recovered draft';app.ui.message.dispatch('input');assert.equal(app.ui.send.disabled,false);
  }
});

test('200 body SyntaxError and other Error do not retry, and two body stream failures exhaust one retry',async()=>{
  for(const bodyError of ['SyntaxError','Error','TypeError','AbortError']){
    const app=setup({handler:({url})=>url==='/desktop/api/threads/a'?{status:200,bodyError}:null});await open(app);
    if(bodyError==='TypeError'||bodyError==='AbortError')await retry(app);
    assert.equal(reads(app).length,bodyError==='TypeError'||bodyError==='AbortError'?2:1);
    assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);
    app.ui.message.value='read only';app.ui.message.dispatch('input');assert.equal(app.ui.send.disabled,true);
  }
  for(const status of [400,401,403,404,409,422,429])for(const bodyError of ['TypeError','AbortError']){
    const app=setup({handler:({url})=>url==='/desktop/api/threads/a'?{status,bodyError}:null});await open(app);
    assert.equal(reads(app).length,1);assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);
  }
});

test('200 POST body stream failures stay unknown and never replay the write',async()=>{
  for(const bodyError of ['TypeError','AbortError']){
    const app=setup({handler:({url,options})=>url.endsWith('/messages')&&options.method==='POST'?{status:200,bodyError}:null});
    await open(app);app.ui.message.value='synthetic request';app.ui.message.dispatch('input');app.ui.composer.dispatch('submit');await settle();
    assert.equal(app.calls.filter(call=>call.url.endsWith('/messages')).length,1);
    assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);
    assert.match(app.ui.notice.textContent,/无法读取|确认/);assert.equal(app.ui.message.value,'synthetic request');
  }
});

test('normal 200 bad JSON and non-transient 4xx responses do not retry',async()=>{
  for(const status of [200,400,401,403,404,409,422,429]){
    const app=setup({handler:({url})=>url==='/desktop/api/threads/a'?{status,badJson:status===200,body:{message:'explicit failure'}}:null});
    await open(app);assert.equal(reads(app).length,1);assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);
    app.ui.message.value='must remain read only';app.ui.message.dispatch('input');assert.equal(app.ui.send.disabled,true);
  }
});

test('POST network errors, transient statuses and non-JSON responses always dispatch once',async()=>{
  for(const variant of ['network',408,502,503,504,'bad-json']){
    const app=setup({handler:({url,options})=>{
      if(url.endsWith('/messages')&&options.method==='POST'){
        if(variant==='network')throw new Error('synthetic disconnect');
        return{status:variant==='bad-json'?502:variant,badJson:variant==='bad-json',body:{message:'unconfirmed'}};
      }
    }});await open(app);app.ui.message.value='synthetic input';app.ui.message.dispatch('input');app.ui.composer.dispatch('submit');await settle();
    assert.equal(app.calls.filter(call=>call.url.endsWith('/messages')).length,1);assert.equal([...app.timers.values()].some(timer=>timer.delay===250),false);
  }
});

test('exhausted record reads disable stale queue capabilities until a fresh read succeeds',async()=>{
  let fail=false;const app=setup({queue:true,handler:({url})=>{if(fail&&url==='/desktop/api/threads/a')throw new Error('synthetic disconnect');}});
  await open(app);let buttons=descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button');assert.ok(buttons.every(button=>!button.disabled));
  fail=true;app.ui['queue-refresh'].dispatch('click');await settle();await retry(app);
  buttons=descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button');assert.ok(buttons.every(button=>button.disabled));
  buttons[0].dispatch('click');await settle();assert.equal(app.calls.filter(call=>call.options.method==='POST'&&call.url.includes('/queue/')).length,0);
  fail=false;app.ui['queue-refresh'].dispatch('click');await settle();
  assert.ok(descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button').every(button=>!button.disabled));
});

test('a non-retried record rejection immediately disables previously displayed queue tokens',async()=>{
  let fail=false;const app=setup({queue:true,handler:({url})=>fail&&url==='/desktop/api/threads/a'?{status:409,body:{message:'changed'}}:null});
  await open(app);assert.ok(descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button').every(button=>!button.disabled));
  fail=true;app.ui['queue-refresh'].dispatch('click');await settle();
  assert.ok(descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button').every(button=>button.disabled));
});

test('failed record reads disable stale send and approval controls',async()=>{
  for(const pending of [false,true]){
    let fail=false;const app=setup({pending,handler:({url})=>url==='/desktop/api/threads/a'&&fail?{status:503,body:{message:'temporarily unavailable'}}:null});
    await open(app);app.ui.message.value='draft';app.ui.message.dispatch('input');
    fail=true;app.ui['refresh-list'].dispatch('click');await settle();await retry(app);
    assert.equal(app.ui.send.disabled,true);
    const approval=descendants(app.ui['pending-requests']).find(node=>node.textContent==='允许此命令');
    if(pending){assert.ok(approval);assert.equal(approval.disabled,true);}
    fail=false;app.ui['refresh-list'].dispatch('click');await settle();
    if(pending)assert.equal(approval.disabled,false);else assert.equal(app.ui.send.disabled,false);
  }
});

test('a stale failed read cannot disable a newly selected fresh conversation',async()=>{
  let reject;const app=setup({handler:({url})=>url==='/desktop/api/threads/a'?new Promise((_resolve,fail)=>{reject=fail;}):null});
  await open(app);app.ui.threads.children[1].dispatch('click');await settle();app.ui.message.value='new draft';app.ui.message.dispatch('input');assert.equal(app.ui.send.disabled,false);
  reject(new Error('old disconnect'));await settle();await retry(app);reject(new Error('old retry disconnect'));await settle();
  assert.equal(app.ui['thread-title'].textContent,'b');assert.equal(app.ui.send.disabled,false);assert.equal(app.ui.notice.hidden,true);
});

test('an older failed read in the same conversation cannot override a newer successful read',async()=>{
  let count=0,resolve;const app=setup({handler:({url})=>{
    if(url==='/desktop/api/threads/a'&&++count===2)return new Promise(done=>{resolve=done;});
  }});await open(app);app.ui.message.value='draft';app.ui.message.dispatch('input');
  app.ui['refresh-list'].dispatch('click');await settle();app.ui['queue-refresh'].dispatch('click');await settle();
  resolve({status:409,body:{message:'old failure'}});await settle();assert.equal(app.ui.send.disabled,false);assert.equal(app.ui.notice.hidden,true);
});

test('a failed thread read also disables a previously prepared model update',async()=>{
  let fail=false;const app=setup({handler:({url})=>{
    if(url.endsWith('/model-settings'))return{body:{model:'model-a',effort:'medium',models:[
      {id:'model-a',name:'A',description:'',efforts:['medium'],defaultEffort:'medium'},
      {id:'model-b',name:'B',description:'',efforts:['medium'],defaultEffort:'medium'}],canUpdate:true,updateToken:'old-model-token',reason:''}};
    if(fail&&url==='/desktop/api/threads/a')return{status:409,body:{message:'thread changed'}};
  }});await open(app);app.ui['model-settings'].dispatch('click');await settle();
  const radio=descendants(app.ui['model-options']).find(node=>node.value==='model-b');radio.checked=true;radio.dispatch('change');
  assert.equal(app.ui['model-apply'].disabled,false);fail=true;app.ui['refresh-list'].dispatch('click');await settle();
  assert.equal(app.ui['model-apply'].disabled,true);app.ui['model-apply'].dispatch('click');await settle();
  assert.equal(app.calls.filter(call=>call.url.endsWith('/model-settings')&&call.options.method==='POST').length,0);
});

test('successful record recovery clears its global and queue read errors',async()=>{
  let fail=false;const app=setup({queue:true,handler:({url})=>fail&&url==='/desktop/api/threads/a'?{status:409,body:{message:'synthetic read failure'}}:null});
  await open(app);fail=true;app.ui['refresh-list'].dispatch('click');await settle();app.ui['queue-refresh'].dispatch('click');await settle();
  assert.match(app.ui.notice.textContent,/synthetic read failure/);assert.match(app.ui['queue-status'].textContent,/synthetic read failure/);
  fail=false;app.ui['queue-refresh'].dispatch('click');await settle();
  assert.equal(app.ui.notice.hidden,true);assert.doesNotMatch(app.ui['queue-status'].textContent,/synthetic read failure/);
  assert.ok(descendants(app.ui['queue-messages']).filter(node=>node.tagName==='button').every(button=>!button.disabled));
});

test('read recovery preserves an unknown write notice even after a later record failure',async()=>{
  let fail=false;const app=setup({handler:({url,options})=>{
    if(url.endsWith('/messages')&&options.method==='POST')throw new Error('unconfirmed write');
    if(fail&&url==='/desktop/api/threads/a')return{status:409,body:{message:'synthetic read failure'}};
  }});await open(app);app.ui.message.value='synthetic request';app.ui.message.dispatch('input');app.ui.composer.dispatch('submit');await settle();
  assert.match(app.ui.notice.textContent,/不要重复提交/);
  fail=true;app.ui['refresh-list'].dispatch('click');await settle();fail=false;app.ui['refresh-list'].dispatch('click');await settle();
  assert.match(app.ui.notice.textContent,/不要重复提交/);assert.doesNotMatch(app.ui.notice.textContent,/synthetic read failure/);
});

test('queue read recovery preserves explicit queue write feedback',async()=>{
  let fail=false;const app=setup({queue:true,handler:({url,options})=>{
    if(url.endsWith('/queue/send')&&options.method==='POST')return{status:409,body:{message:'synthetic write refusal'}};
    if(fail&&url==='/desktop/api/threads/a')return{status:409,body:{message:'synthetic queue read failure'}};
  }});await open(app);const send=descendants(app.ui['queue-messages']).find(node=>node.tagName==='button'&&node.textContent==='立即发送');
  send.dispatch('click');await settle();assert.match(app.ui['queue-status'].textContent,/synthetic write refusal/);
  fail=true;app.ui['queue-refresh'].dispatch('click');await settle();fail=false;app.ui['queue-refresh'].dispatch('click');await settle();
  assert.match(app.ui['queue-status'].textContent,/synthetic write refusal/);assert.doesNotMatch(app.ui['queue-status'].textContent,/synthetic queue read failure/);
});
