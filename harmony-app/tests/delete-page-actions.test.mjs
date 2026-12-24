import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
function method(name) {
  const line = page.split('\n').find(line => line.startsWith('  private ' + name + '('));
  if (line && line.trim().endsWith('}')) return line;
  const value = page.match(new RegExp('^  private (?:async )?' + name + '[(][^]*?^  [}]', 'm'))?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const names = ['hasDeletePrompt', 'deletePromptFresh', 'canConfirmDeletion', 'cancelDeletePrompt',
  'prepareDeleteThread', 'finishDeletedThread', 'confirmDeleteThread'];
const source = `
class ThreadDetail {id='';title='';canDelete=false;deleteToken='';deleteReason='';}
class Harness {
  constructor(client) {
    Object.assign(this,{client,currentComputer:{id:'computer'},detail:{id:'other'},screen:'threads',
      busy:false,pageVisible:true,readEpoch:0,viewVersion:0,deleteReadRequest:0,deleteTarget:new ThreadDetail(),
      deleteComputerId:'',deleteOriginScreen:'',deleteOpen:false,deletePreparing:false,deleteUncertain:false,
      deleteEpoch:-1,deleteViewVersion:-1,deletePromptReason:'',draft:'Unsent draft',infoText:'',
      drafts:new Map([['computer:target','Target draft'],['computer:other','Other draft'],['second:target','Second draft']]),
      clearedDrafts:new Map([['computer:target','Target undo'],['computer:other','Other undo']]),
      threads:[{id:'target'},{id:'other'}],forgotten:[],selectedProjectId:'project',listMode:'projects',
      historyCache:{forgetThread:(computer,thread)=>this.forgotten.push([computer,thread])},queueEditContext:''});
  }
  draftKey(a,b){return a+':'+b;}
  clearNotice(){this.infoText='';}
  clearQueuedEditor(){this.queueEditContext='';}
  replaceMessages(value){this.messages=value;}
  ${names.map(method).join('\n')}
}
export {Harness};`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
const target = {id:'target',title:'Synthetic target'};
const readyDetail = overrides => ({...target,canDelete:true,deleteToken:'target-bound-token',...overrides});
function deferred() {
  let resolve,reject;
  const promise = new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}

test('delete preparation reads the displayed target instead of reusing another open thread token', async () => {
  const calls=[]; const ui=new Harness({readThread:async(...args)=>{calls.push(args);return readyDetail();}});
  await ui.prepareDeleteThread(target);
  assert.deepEqual(calls,[['computer','target']]); assert.equal(ui.deleteTarget.deleteToken,'target-bound-token');
  assert.equal(ui.detail.id,'other'); assert.equal(ui.canConfirmDeletion(),true);
});

test('late preparation for a different thread cannot authorize the newer delete target', async () => {
  const old=deferred(),next=deferred(); let reads=0;
  const ui=new Harness({readThread:()=>++reads===1?old.promise:next.promise});
  const first=ui.prepareDeleteThread({id:'first'}); const second=ui.prepareDeleteThread(target);
  old.resolve(readyDetail({id:'first',deleteToken:'first-token'})); await first;
  assert.equal(ui.deleteTarget.id,'target'); assert.equal(ui.canConfirmDeletion(),false);
  next.resolve(readyDetail()); await second;
  assert.equal(ui.canConfirmDeletion(),true); assert.equal(ui.deleteTarget.deleteToken,'target-bound-token');
});

test('background generation changes and cancellation invalidate pending delete preparation', async t => {
  for(const mode of ['background','cancel']) await t.test(mode,async()=>{
    const read=deferred(); const ui=new Harness({readThread:()=>read.promise});
    const action=ui.prepareDeleteThread(target);
    if(mode==='background') ui.readEpoch++; else ui.cancelDeletePrompt();
    read.resolve(readyDetail()); await action;
    assert.equal(ui.canConfirmDeletion(),false); assert.equal(ui.deleteTarget.deleteToken,'');
  });
});

test('computer denial retains its reason and cannot be submitted', async () => {
  let writes=0;
  const ui=new Harness({readThread:async()=>readyDetail({canDelete:false,deleteToken:'',deleteReason:'任务运行中'}),deleteThread:async()=>{writes++;}});
  await ui.prepareDeleteThread(target); await ui.confirmDeleteThread();
  assert.equal(ui.deletePromptReason,'任务运行中'); assert.equal(writes,0);
});

test('acknowledged deletion clears only its exact computer/thread caches and retains project navigation', async () => {
  const writes=[]; const ui=new Harness({readThread:async()=>readyDetail(),deleteThread:async(...args)=>writes.push(args)});
  await ui.prepareDeleteThread(target); await ui.confirmDeleteThread();
  assert.deepEqual(writes,[['computer','target','target-bound-token']]);
  assert.deepEqual(ui.threads,[{id:'other'}]); assert.equal(ui.drafts.has('computer:target'),false);
  assert.equal(ui.clearedDrafts.has('computer:target'),false); assert.equal(ui.drafts.get('computer:other'),'Other draft');
  assert.equal(ui.drafts.get('second:target'),'Second draft'); assert.deepEqual(ui.forgotten,[['computer','target']]);
  assert.equal(ui.selectedProjectId,'project'); assert.equal(ui.listMode,'projects'); assert.equal(ui.deleteOpen,false);
});

test('an unknown delete result keeps the target and cached drafts without reporting success or retrying', async () => {
  let writes=0; const ui=new Harness({readThread:async()=>readyDetail(),deleteThread:async()=>{writes++;throw new Error('删除结果未确认');}});
  await ui.prepareDeleteThread(target); await ui.confirmDeleteThread(); await ui.confirmDeleteThread();
  assert.equal(writes,1); assert.equal(ui.deleteTarget.id,'target'); assert.equal(ui.deleteUncertain,true);
  assert.equal(ui.deleteOpen,true); assert.equal(ui.canConfirmDeletion(),false); assert.equal(ui.infoText,'');
  assert.equal(ui.drafts.get('computer:target'),'Target draft'); assert.deepEqual(ui.forgotten,[]);
  assert.deepEqual(ui.threads,[{id:'target'},{id:'other'}]);
});

test('deleting the current chat returns to the same project list only after acknowledgement', async () => {
  const write=deferred(); const ui=new Harness({readThread:async()=>readyDetail(),deleteThread:()=>write.promise});
  ui.screen='chat'; ui.detail.id='target';
  await ui.prepareDeleteThread(target); const action=ui.confirmDeleteThread();
  assert.equal(ui.screen,'chat'); assert.equal(ui.draft,'Unsent draft');
  write.resolve(); await action;
  assert.equal(ui.screen,'threads'); assert.equal(ui.selectedProjectId,'project'); assert.equal(ui.draft,'');
});
