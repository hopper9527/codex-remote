import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

// Run the saved page's queue actions with a synthetic controller, without
// rendering ArkUI or connecting to a computer or model.
const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
const helpers = (await readFile(new URL('../entry/src/main/ets/presentation/QueuePresentation.ts', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/export /g, '');
function method(name) {
  const value = page.match(new RegExp('^  private (?:async )?' + name + '[(][^]*?^  [}]', 'm'))?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const names = ['hasQueueEditor', 'queueEditedMessage', 'canSaveQueuedEdit', 'beginQueuedEdit', 'clearQueuedEditor',
  'saveQueuedEdit', 'sendQueuedImmediately', 'canCancelQueued', 'removeQueuedMessage'];
const source = `
const textBytes = text => new TextEncoder().encode(text).length;
${helpers}
class QueuedMessage { id=''; text=''; status=''; revision=''; }
class Harness {
  constructor(client) {
    Object.assign(this, {client, currentComputer:{id:'computer'}, detail:{id:'thread',queue:{messages:[]}},
      draft:'Unsent main draft', screen:'chat', pageVisible:true, controlFresh:true, busy:false, viewVersion:0, readEpoch:0,
      queueEditId:'', queueEditText:'', queueEditRevision:'', queueEditOriginal:'', queueEditContext:'', applied:[],
      errorText:'', infoText:'', markedUncertain:false });
  }
  draftKey(a,b) { return a+':'+b; }
  queuedItemActions() { return {canEdit:this.controlFresh&&!this.busy,canSendNow:this.controlFresh&&!this.busy}; }
  composerStatus() {return {canManageQueue:this.controlFresh&&!this.busy};}
  clearNotice() {this.errorText='';this.infoText='';}
  isCurrentChat(computer,id) {return this.screen==='chat'&&this.currentComputer.id===computer&&this.detail.id===id;}
  applyLatest(value) {this.applied.push(value);if(value.queue)this.detail.queue=value.queue;}
  reportError(error) {this.errorText=error.message;}
  markUncertain() {this.markedUncertain=true;}
  ${names.map(method).join('\n')}
}
export {Harness};`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
const message = Object.freeze({id:'queued-id',revision:'original-revision',status:'queued',text:'Original queued request'});
function state(client = {}) {
  const result = new Harness(client);
  result.detail.queue.messages = [message];
  return result;
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve=yes; reject=no;});
  return {promise,resolve,reject};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('editing is isolated from the main draft and a changed queue disables save while retaining text', () => {
  const ui = state(); ui.beginQueuedEdit(message); ui.queueEditText='Edited queued request';
  assert.equal(ui.canSaveQueuedEdit(), true);
  assert.equal(ui.draft, 'Unsent main draft');
  ui.detail.queue.messages = [{...message,revision:'changed-remotely'}];
  assert.equal(ui.canSaveQueuedEdit(), false);
  assert.equal(ui.queueEditText, 'Edited queued request');
  assert.equal(ui.draft, 'Unsent main draft');
});

test('saving updates the original queue identity without submitting or clearing the main draft', async () => {
  const calls=[];
  const ui=state({editQueued:async (...args)=>calls.push(args),readThread:async()=>({marker:'latest'})});
  ui.beginQueuedEdit(message); ui.queueEditText='Saved queue edit'; await ui.saveQueuedEdit();
  assert.equal(calls.length,1);
  assert.equal(calls[0][2].id,message.id); assert.equal(calls[0][2].revision,message.revision);
  assert.equal(calls[0][3],'Saved queue edit');
  assert.equal(ui.draft,'Unsent main draft'); assert.equal(ui.queueEditId,''); assert.equal(ui.busy,false);
});

test('a rejected stale save keeps the edit and original queue instead of creating another message', async () => {
  let attempts=0;
  const ui=state({editQueued:async()=>{attempts++;throw new Error('待发消息已变化');}});
  ui.beginQueuedEdit(message); ui.queueEditText='Retained edit'; await ui.saveQueuedEdit();
  assert.equal(attempts,1); assert.equal(ui.queueEditText,'Retained edit');
  assert.equal(ui.detail.queue.messages[0],message); assert.equal(ui.draft,'Unsent main draft');
  assert.equal(ui.controlFresh,false); assert.equal(ui.busy,false);
});

test('immediate sending waits for computer state and never optimistically removes a queue item', async () => {
  const read=deferred(); let attempts=0;
  const ui=state({sendQueuedNow:async()=>{attempts++;},readThread:()=>read.promise});
  const action=ui.sendQueuedImmediately(message); await tick();
  assert.equal(attempts,1); assert.equal(ui.detail.queue.messages[0],message);
  assert.equal(ui.draft,'Unsent main draft'); assert.equal(ui.busy,true);
  read.resolve({marker:'computer-confirmed'}); await action;
  assert.deepEqual(ui.applied,[{marker:'computer-confirmed'}]); assert.equal(ui.busy,false);
});

test('an unknown immediate-send result preserves queue and draft and never retries', async () => {
  let attempts=0;
  const ui=state({sendQueuedNow:async()=>{attempts++;throw new Error('操作结果未确认');}});
  await ui.sendQueuedImmediately(message);
  assert.equal(attempts,1); assert.equal(ui.markedUncertain,true); assert.equal(ui.controlFresh,false);
  assert.equal(ui.detail.queue.messages[0],message); assert.equal(ui.draft,'Unsent main draft');
});

test('a queue action cannot apply a late follow-up read across a foreground generation change', async () => {
  const read=deferred();
  const ui=state({sendQueuedNow:async()=>{},readThread:()=>read.promise});
  const action=ui.sendQueuedImmediately(message); await tick(); ui.readEpoch++;
  read.resolve({marker:'stale'}); await action;
  assert.deepEqual(ui.applied,[]); assert.equal(ui.draft,'Unsent main draft'); assert.equal(ui.busy,false);
});


test('editing requires saving before immediate sending and uses the returned revision', async () => {
  const calls=[]; const edited={...message,text:'Edited queued request',revision:'updated-revision'};
  const ui=state({
    editQueued:async (...args)=>calls.push(['edit',...args]),
    removeQueued:async (...args)=>calls.push(['cancel',...args]),
    sendQueuedNow:async (...args)=>calls.push(['send',...args]),
    readThread:async()=>({queue:{messages:[edited]}}),
  });
  ui.beginQueuedEdit(message);ui.queueEditText=edited.text;
  await ui.sendQueuedImmediately(message);await ui.removeQueuedMessage(message);
  assert.deepEqual(calls,[],'editing cannot dispatch the older queued text or discard an unsaved edit');
  await ui.saveQueuedEdit();
  assert.equal(calls.length,1);assert.equal(calls[0][0],'edit');assert.equal(calls[0][3].revision,message.revision);
  assert.equal(ui.queueEditId,'');assert.equal(ui.detail.queue.messages[0].revision,edited.revision);
  await ui.sendQueuedImmediately(ui.detail.queue.messages[0]);
  assert.equal(calls.length,2);assert.equal(calls[1][0],'send');assert.equal(calls[1][3].revision,edited.revision);
  assert.equal(calls[1][3].text,edited.text);assert.equal(ui.draft,'Unsent main draft');
});

test('cancel sending removes only the selected queued identity and never interrupts the current task', async () => {
  const calls=[];const read=deferred();const second={...message,id:'second-item',revision:'second-revision'};
  const ui=state({removeQueued:async(...args)=>calls.push(['remove',...args]),
    interruptThread:async()=>{throw new Error('Cancellation must never interrupt');},
    sendQueuedNow:async()=>{throw new Error('Cancellation must never send');},readThread:()=>read.promise});
  ui.detail.queue.messages=[message,second];
  const pending=ui.removeQueuedMessage(second);await tick();
  assert.deepEqual(calls,[['remove','computer','thread',second.id]]);
  assert.equal(ui.detail.queue.messages.length,2,'wait for authoritative queue read');
  assert.equal(ui.draft,'Unsent main draft');
  read.resolve({queue:{messages:[message]}});await pending;
  assert.deepEqual(ui.detail.queue.messages,[message]);assert.equal(ui.infoText,'已取消这条待发消息。');assert.equal(ui.busy,false);
});

test('sending, unknown, changed and removed entries cannot be canceled, edited or immediately sent', async () => {
  for(const current of [{...message,status:'sending'},{...message,status:'unknown'},{...message,revision:'changed'},null]){
    const calls=[];const ui=state({removeQueued:async()=>calls.push('remove'),sendQueuedNow:async()=>calls.push('send')});
    ui.detail.queue.messages=current?[current]:[];
    assert.equal(ui.canCancelQueued(message),false);
    ui.beginQueuedEdit(message);await ui.removeQueuedMessage(message);await ui.sendQueuedImmediately(message);
    assert.deepEqual(calls,[]);assert.equal(ui.queueEditId,'');assert.equal(ui.draft,'Unsent main draft');
  }
});

test('canceling an edit restores the original row without mutating its queued message or main draft', () => {
  const ui=state();ui.beginQueuedEdit(message);ui.queueEditText='Unsaved edit';ui.clearQueuedEditor();
  assert.equal(ui.queueEditId,'');assert.equal(ui.queueEditText,'');assert.equal(ui.detail.queue.messages[0],message);
  assert.equal(ui.canCancelQueued(message),true);assert.equal(ui.draft,'Unsent main draft');
});

test('an unknown cancel result keeps the selected item and never automatically repeats removal', async () => {
  let attempts=0;const ui=state({removeQueued:async()=>{attempts++;throw new Error('操作结果未确认');}});
  await ui.removeQueuedMessage(message);await ui.removeQueuedMessage(message);
  assert.equal(attempts,1);assert.equal(ui.markedUncertain,true);assert.equal(ui.controlFresh,false);
  assert.equal(ui.detail.queue.messages[0],message);assert.equal(ui.draft,'Unsent main draft');
});

test('a cancel completion from an old foreground cannot replace the new queue view', async () => {
  const read=deferred();const ui=state({removeQueued:async()=>{},readThread:()=>read.promise});
  const pending=ui.removeQueuedMessage(message);await tick();ui.readEpoch++;
  read.resolve({queue:{messages:[]}});await pending;
  assert.deepEqual(ui.applied,[]);assert.equal(ui.detail.queue.messages[0],message);assert.equal(ui.infoText,'');
});
