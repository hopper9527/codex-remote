import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

// Execute the saved page's real draft and submit methods with deferred writes.
// No ArkUI rendering, computer connection, or model invocation is involved.
const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
function method(name) {
  const line = page.split('\n').find(line => line.startsWith('  private ' + name + '('));
  if (line && line.trim().endsWith('}')) return line;
  const value = page.match(new RegExp('^  private (?:async )?' + name + '[(][^]*?^  [}]', 'm'))?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const names = ['draftKey', 'isCurrentChat', 'saveCurrentDraft', 'updateDraft', 'canSend', 'clearSubmittedDraft',
  'sendMessage', 'queueDraft'];
const source = `
class Harness {
  constructor(client) {
    Object.assign(this, {client,currentComputer:{id:'computer'},detail:{id:'thread',controlToken:'send-token',queueToken:'queue-token'},
      draft:'First requirement',draftVersion:4,drafts:new Map([['computer:thread','First requirement'],['other:thread','Other computer draft'],
        ['computer:other','Other thread draft']]),clearedDrafts:new Map([['computer:thread','Older draft']]),canUndoClear:true,
      screen:'chat',pageVisible:true,busy:false,viewVersion:0,readEpoch:0,composerExpanded:true,composerTools:'presets',
      applied:[],scrolls:0,errorText:'',infoText:'',markedUncertain:false});
  }
  composerStatus() {return {allowed:!this.busy,canQueue:!this.busy};}
  clearNotice() {this.errorText='';this.infoText='';}
  applyLatest(value) {this.applied.push(value);}
  showLatestMessages() {this.scrolls++;}
  reportError(error) {this.errorText=error.message;}
  markUncertain() {this.markedUncertain=true;}
  ${names.map(method).join('\n')}
}
export {Harness};`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function pending(kind, read = async () => ({marker:'fresh'})) {
  const write=deferred(),calls=[];
  const method=kind==='send'?'sendMessage':'queueMessage';
  const ui=new Harness({[method]:(...args)=>{calls.push(args);return write.promise;},readThread:read});
  const action=kind==='send'?()=>ui.sendMessage():()=>ui.queueDraft();
  return {ui,write,calls,action};
}

for (const kind of ['send','queue']) {
  test(kind+': typing while submission waits preserves the next requirement and its stored draft', async () => {
    const {ui,write,calls,action}=pending(kind);
    const submitted=action();
    assert.equal(ui.busy,true);
    ui.updateDraft('Next requirement typed during submission');
    write.resolve(); await submitted;
    assert.equal(calls.length,1);assert.equal(calls[0][2],'First requirement');
    assert.equal(ui.draft,'Next requirement typed during submission');
    assert.equal(ui.drafts.get('computer:thread'),'Next requirement typed during submission');
    assert.equal(ui.composerExpanded,true);assert.equal(ui.composerTools,'presets');
    assert.equal(ui.busy,false);
    assert.equal(ui.drafts.get('other:thread'),'Other computer draft');
    assert.equal(ui.drafts.get('computer:other'),'Other thread draft');
  });

  test(kind+': editing away and back still counts as a new draft generation', async () => {
    const {ui,write,action}=pending(kind);const submitted=action();
    ui.updateDraft('Changed requirement');ui.updateDraft('First requirement');
    write.resolve();await submitted;
    assert.equal(ui.draft,'First requirement');assert.equal(ui.drafts.get('computer:thread'),'First requirement');
    assert.equal(ui.composerExpanded,true);
  });

  test(kind+': an unchanged acknowledged draft clears only its exact computer and thread', async () => {
    const {ui,write,action}=pending(kind);const submitted=action();write.resolve();await submitted;
    assert.equal(ui.draft,'');assert.equal(ui.draftVersion,5);assert.equal(ui.drafts.has('computer:thread'),false);
    assert.equal(ui.clearedDrafts.has('computer:thread'),false);assert.equal(ui.canUndoClear,false);
    assert.equal(ui.composerExpanded,false);assert.equal(ui.busy,false);
    assert.equal(ui.drafts.get('other:thread'),'Other computer draft');
    assert.equal(ui.drafts.get('computer:other'),'Other thread draft');
  });

  test(kind+': typing during the post-submit refresh also stays in the editor', async () => {
    const read=deferred();const {ui,write,action}=pending(kind,()=>read.promise);
    const submitted=action();write.resolve();await tick();
    assert.equal(ui.draft,'');assert.equal(ui.busy,true);
    ui.updateDraft('Next requirement while history refreshes');
    read.resolve({marker:'fresh'});await submitted;
    assert.equal(ui.draft,'Next requirement while history refreshes');
    assert.equal(ui.drafts.get('computer:thread'),'Next requirement while history refreshes');
    assert.equal(ui.busy,false);assert.deepEqual(ui.applied,[{marker:'fresh'}]);
  });

  test(kind+': an uncertain write preserves new text and never submits it or retries', async () => {
    const {ui,write,calls,action}=pending(kind);const submitted=action();
    ui.updateDraft('Keep this next draft');write.reject(new Error('操作结果未确认'));await submitted;
    assert.equal(calls.length,1);assert.equal(calls[0][2],'First requirement');
    assert.equal(ui.draft,'Keep this next draft');assert.equal(ui.drafts.get('computer:thread'),'Keep this next draft');
    assert.equal(ui.markedUncertain,true);assert.equal(ui.busy,false);assert.deepEqual(ui.applied,[]);
  });

  test(kind+': a second submit stays locked while the first request is pending', async () => {
    const {ui,write,calls,action}=pending(kind);const submitted=action();
    ui.updateDraft('Next requirement');await action();
    assert.equal(calls.length,1);write.resolve();await submitted;
    assert.equal(ui.draft,'Next requirement');
  });

  for (const destination of ['thread','computer']) {
    test(kind+': a late acknowledgement cannot clear a different '+destination+' draft', async () => {
      const {ui,write,action}=pending(kind);const submitted=action();
      if(destination==='thread')ui.detail={...ui.detail,id:'other'};
      else ui.currentComputer={id:'other'};
      ui.draft=destination==='thread'?'Other thread draft':'Other computer draft';
      write.resolve();await submitted;
      assert.equal(ui.draft,destination==='thread'?'Other thread draft':'Other computer draft');
      assert.equal(ui.drafts.get('computer:thread'),'First requirement');
      assert.equal(ui.drafts.get('other:thread'),'Other computer draft');
      assert.equal(ui.drafts.get('computer:other'),'Other thread draft');
      assert.deepEqual(ui.applied,[]);assert.equal(ui.infoText,'');assert.equal(ui.busy,false);
    });
  }
}
