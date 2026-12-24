import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { loadCore } from '../scripts/load-core.mjs';

const { BridgeClient, cleanup } = await loadCore();
after(cleanup);
const THREAD = '11111111-2222-4333-8444-555555555555';
const REQUEST = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const settings = (overrides = {}) => ({ model:'model-a', effort:'medium', models:[
  {id:'model-a',name:'Model A',description:'Current available model',efforts:['medium'],defaultEffort:'medium'},
  {id:'model-b',name:'Model B',description:'Another available model',efforts:['medium','high'],defaultEffort:'medium'}
],canUpdate:true,updateToken:'displayed-token',reason:'',...overrides});
const reply = (body,status=200) => ({status,body:JSON.stringify(body)});
function fixture() {
  const wire={calls:[],view:settings(),handler:null,async request(req) {
    this.calls.push({...req});
    const custom=await this.handler?.(req);
    if(custom!==undefined)return custom;
    if(req.url.endsWith('/api/auth')) return reply({token:'synthetic.login.signature',expiresIn:3600});
    if(req.url.endsWith('/model-settings')&&req.method==='GET')return reply(this.view);
    if(req.url.endsWith('/desktop/api/threads/'+THREAD)&&req.method==='GET')return reply({id:THREAD,title:'Synthetic',cwd:'/synthetic',project:'synthetic',
      updatedAt:1,archived:false,status:'running',canControl:true,activeTurnId:'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',interruptToken:'shown-stop-token',
      controlToken:'',queue:{source:'bridge',messages:[],paused:false},pendingRequests:[],messages:[],revision:'view',olderCursor:null,totalMessages:0});
    if(req.url.endsWith('/model-settings')&&req.method==='POST'){
      this.view=settings({model:'model-b',updateToken:'readback-token'});
      return reply({accepted:true,model:'model-b',effort:'medium'});
    }
    throw new Error('Unexpected synthetic request');
  }};
  return {wire,client:new BridgeClient('https://synthetic.example','synthetic-key',wire)};
}
const posts=wire=>wire.calls.filter(call=>call.method==='POST'&&!call.url.endsWith('/api/auth'));

test('model switch uses the displayed token and confirms desktop readback without settings overrides',async()=>{
  const {wire,client}=fixture();
  const shown=await client.readModelSettings(THREAD);
  const result=await client.updateModelSettings(THREAD,'model-b',shown.updateToken,REQUEST);
  assert.equal(result.model,'model-b');assert.equal(result.updateToken,'readback-token');
  assert.deepEqual(JSON.parse(posts(wire)[0].body),{requestId:REQUEST,updateToken:'displayed-token',model:'model-b'});
  assert.equal(posts(wire).length,1);
  assert.deepEqual(wire.calls.filter(call=>call.url.endsWith('/model-settings')).map(call=>call.method),['GET','POST','GET']);
});

test('old or malformed model endpoints never become a fabricated model list',async()=>{
  for(const view of [settings({models:[settings().models[0],settings().models[0]]}),settings({canUpdate:true,updateToken:''}),
    settings({models:[{...settings().models[0],efforts:'high'}]})]) {
    const {wire,client}=fixture();wire.view=view;
    await assert.rejects(client.readModelSettings(THREAD),/不兼容/);
    assert.equal(posts(wire).length,0);
  }
  const {wire,client}=fixture();wire.handler=req=>req.url.endsWith('/model-settings')?reply({},404):undefined;
  await assert.rejects(client.readModelSettings(THREAD),/尚未支持模型设置/);
  assert.equal(posts(wire).length,0);
});

test('a stale token gets one explicit rejection and allows a fresh reviewed attempt',async()=>{
  const {wire,client}=fixture();
  wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?reply({},409):undefined;
  await assert.rejects(client.updateModelSettings(THREAD,'model-b','expired-token',REQUEST),/状态已改变/);
  assert.equal((await client.readModelSettings(THREAD)).canUpdate,true);
  assert.equal(posts(wire).length,1);
  wire.handler=null;
  await client.updateModelSettings(THREAD,'model-b','fresh-reviewed-token','bbbbbbbb-cccc-4ddd-8eee-ffffffffffff');
  assert.equal(posts(wire).length,2);
});

test('lost model switch result remains uncertain and never sends another POST',async()=>{
  const {wire,client}=fixture();
  wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?reply({},504):undefined;
  await assert.rejects(client.updateModelSettings(THREAD,'model-b','displayed-token',REQUEST),/未确认/);
  const current=await client.readModelSettings(THREAD);
  assert.equal(current.canUpdate,false);assert.equal(current.updateToken,'');
  await assert.rejects(client.updateModelSettings(THREAD,'model-b','another-token',REQUEST),/上一项操作尚未确认/);
  assert.equal(posts(wire).length,1);
});

test('an accepted POST without matching model and effort readback cannot show success',async()=>{
  for(const mismatched of [settings(),settings({model:'model-b',effort:'high'})]) {
    const {wire,client}=fixture();wire.view={...mismatched,canUpdate:false,updateToken:''};
    wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?reply({accepted:true,model:'model-b',effort:'medium'}):undefined;
    await assert.rejects(client.updateModelSettings(THREAD,'model-b','displayed-token',REQUEST),/未确认/);
    assert.equal((await client.readModelSettings(THREAD)).canUpdate,false);assert.equal(posts(wire).length,1);
  }
});

test('an explicitly refreshed applied model clears only the model receipt and allows a new reviewed switch',async()=>{
  const {wire,client}=fixture();
  wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?reply({},504):undefined;
  await assert.rejects(client.updateModelSettings(THREAD,'model-b','shown-token',REQUEST),/未确认/);
  wire.view=settings({model:'model-b',updateToken:'resolved-token'});
  const resolved=await client.readModelSettings(THREAD);assert.equal(resolved.canUpdate,true);assert.equal(resolved.updateToken,'resolved-token');
  wire.handler=req=>{
    if(req.method==='POST'&&req.url.endsWith('/model-settings')){
      wire.view=settings({model:'model-a'});return reply({accepted:true,model:'model-a',effort:'medium'});
    }
  };
  assert.equal((await client.updateModelSettings(THREAD,'model-a',resolved.updateToken,'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff')).model,'model-a');
  assert.equal(posts(wire).length,2);
});

test('refresh keeps an unapplied model or unresolved server receipt blocked',async()=>{
  for(const current of [settings(),settings({model:'model-b',canUpdate:false,updateToken:'',reason:'Still reconciling'})]){
    const {wire,client}=fixture();
    wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?reply({},504):undefined;
    await assert.rejects(client.updateModelSettings(THREAD,'model-b','shown-token',REQUEST),/未确认/);
    wire.view=current;
    assert.equal((await client.readModelSettings(THREAD)).canUpdate,false);
    await assert.rejects(client.updateModelSettings(THREAD,'model-b','another-token',REQUEST),/上一项操作尚未确认/);
    assert.equal(posts(wire).length,1);
  }
});

test('a settings refresh cannot resolve an in-flight model POST',async()=>{
  const {wire,client}=fixture();let finish;
  wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?new Promise(resolve=>finish=resolve):undefined;
  const pending=client.updateModelSettings(THREAD,'model-b','shown-token',REQUEST);await new Promise(resolve=>setImmediate(resolve));
  wire.view=settings({model:'model-b'});
  assert.equal((await client.readModelSettings(THREAD)).canUpdate,false);
  finish(reply({},504));await assert.rejects(pending,/未确认/);
  await assert.rejects(client.updateModelSettings(THREAD,'model-a','another-token',REQUEST),/上一项操作尚未确认/);
  assert.equal((await client.readModelSettings(THREAD)).canUpdate,true);assert.equal(posts(wire).length,1);
});

test('resolving a model receipt cannot clear an independent uncertain stop',async()=>{
  const {wire,client}=fixture();
  wire.handler=req=>req.method==='POST'&&!req.url.endsWith('/api/auth')?reply({},504):undefined;
  await assert.rejects(client.updateModelSettings(THREAD,'model-b','shown-token',REQUEST),/未确认/);
  await assert.rejects(client.interruptThread(THREAD,'shown-stop-token','bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'),/未确认/);
  wire.view=settings({model:'model-b'});
  assert.equal((await client.readModelSettings(THREAD)).canUpdate,false);
  assert.equal((await client.readThread(THREAD)).canControl,false);
  await assert.rejects(client.updateModelSettings(THREAD,'model-a','new-token',REQUEST),/上一项操作尚未确认/);
  assert.equal(posts(wire).length,2);
});

test('concurrent model writes share the conversation action lock',async()=>{
  const {wire,client}=fixture();let finish;
  wire.handler=req=>req.method==='POST'&&req.url.endsWith('/model-settings')?new Promise(resolve=>finish=resolve):undefined;
  const pending=client.updateModelSettings(THREAD,'model-b','shown-token',REQUEST);
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(client.updateModelSettings(THREAD,'model-a','shown-token',REQUEST),/上一项操作尚未确认/);
  wire.view=settings({model:'model-b'});finish(reply({accepted:true,model:'model-b',effort:'medium'}));await pending;
  assert.equal(posts(wire).length,1);
});

const page=await readFile(new URL('../entry/src/main/ets/pages/Index.ets',import.meta.url),'utf8');
function method(name) {
  const found=page.match(new RegExp('^  private (?:async )?'+name+'[(][^]*?^  [}]','m'))?.[0];
  assert.ok(found,'saved model method: '+name);return found;
}
const source=`class ModelSettings {model='';effort='';models=[];canUpdate=false;updateToken='';reason='';}
class Harness {
  constructor(client) {Object.assign(this,{client,busy:false,screen:'chat',composerTools:'',currentComputer:{id:'computer'},detail:{id:'thread'},
    pageVisible:true,viewVersion:0,readEpoch:0,modelReadRequest:0,loadingModels:false,modelSettings:new ModelSettings(),selectedModel:'',modelError:'',
    draft:'Keep main draft',infoText:'',errorText:'',markedUncertain:false});}
  isCurrentChat(computer,thread){return this.screen==='chat'&&this.currentComputer.id===computer&&this.detail.id===thread;}
  clearNotice(){this.infoText='';this.errorText='';}
  markUncertain(){this.markedUncertain=true;}
  ${['modelContextMatches','openModelSettings','closeModelSettings','loadModelChoices','modelName','canApplyModel','applySelectedModel'].map(method).join('\n')}
}
export {Harness};`;
const {Harness}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
function deferred(){let resolve;const promise=new Promise(done=>resolve=done);return{promise,resolve};}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('plus menu exposes model settings and the panel is bound to actual computer data',()=>{
  assert.match(page,/Button\('模型设置'[^]*?this\.openModelSettings\(\)/);
  assert.match(page,/ForEach\(this\.modelSettings\.models/);
  assert.match(page,/下一条消息使用；当前回复继续使用原模型/);
});

test('late model reads are ignored after closing, switching computer/thread, or backgrounding',async()=>{
  for(const invalidate of [ui=>ui.closeModelSettings(),ui=>ui.currentComputer={id:'another'},ui=>ui.detail={id:'another'},ui=>ui.readEpoch++,ui=>ui.pageVisible=false]){
    const read=deferred();const ui=new Harness({readModelSettings:()=>read.promise});
    const pending=ui.openModelSettings();await tick();invalidate(ui);read.resolve(settings());await pending;
    assert.equal(ui.modelSettings.model,'');assert.equal(ui.selectedModel,'');assert.equal(ui.draft,'Keep main draft');
  }
});

test('model apply waits for confirmed response, blocks repeated clicks, and preserves the draft',async()=>{
  const change=deferred();const calls=[];
  const ui=new Harness({readModelSettings:async()=>settings(),updateModelSettings:(...args)=>{calls.push(args);return change.promise;}});
  await ui.openModelSettings();ui.selectedModel='model-b';const pending=ui.applySelectedModel();await tick();
  assert.equal(ui.busy,true);assert.equal(ui.infoText,'');await ui.applySelectedModel();assert.equal(calls.length,1);
  assert.deepEqual(calls[0],['computer','thread','model-b','displayed-token']);
  change.resolve(settings({model:'model-b',updateToken:'new-token'}));await pending;
  assert.match(ui.infoText,/已确认使用 Model B/);assert.equal(ui.draft,'Keep main draft');assert.equal(ui.busy,false);
});

test('a failed apply invalidates its token and requires an explicit refresh',async()=>{
  const ui=new Harness({readModelSettings:async()=>settings(),updateModelSettings:async()=>{throw new Error('会话状态已改变，请刷新');}});
  await ui.openModelSettings();ui.selectedModel='model-b';await ui.applySelectedModel();
  assert.equal(ui.canApplyModel(),false);assert.equal(ui.modelSettings.updateToken,'');assert.equal(ui.markedUncertain,false);
  assert.equal(ui.draft,'Keep main draft');await ui.loadModelChoices();assert.equal(ui.modelSettings.model,'model-a');
});

test('a late model apply cannot report success in a different foreground generation',async()=>{
  const change=deferred();const ui=new Harness({readModelSettings:async()=>settings(),updateModelSettings:()=>change.promise});
  await ui.openModelSettings();ui.selectedModel='model-b';const pending=ui.applySelectedModel();await tick();ui.readEpoch++;
  change.resolve(settings({model:'model-b'}));await pending;assert.equal(ui.infoText,'');assert.equal(ui.busy,false);
});
