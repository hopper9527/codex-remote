import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

// Run the saved page's actual navigation handlers. The synthetic controller
// rejects networking and work calls; local saved-route/draft access is allowed.
const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
function method(name) {
  const line = page.split('\n').find(line => line.startsWith('  private ' + name + '('));
  if (line && line.trim().endsWith('}')) return line;
  const value = page.match(new RegExp('^  private (?:async )?' + name + '[(][^]*?^  [}]', 'm'))?.[0];
  assert.ok(value, 'saved page method exists: ' + name);
  return value;
}
const names = ['draftKey', 'saveCurrentDraft', 'threadMenuIdentity', 'toggleThreadMenu',
  'toggleComputerPicker', 'toggleMessageMenu', 'toggleListOptions', 'goBack'];
const source = `
class Harness {
  constructor() {
    Object.assign(this, {currentComputer:{id:'computer'},detail:{id:'thread'},screen:'chat',busy:false,
      draft:'Unsent working requirement',draftVersion:9,drafts:new Map([['computer:thread','Unsent working requirement'],
        ['other:thread','Other computer draft']]),clearedDrafts:new Map([['computer:thread','Undo draft']]),canUndoClear:true,
      composerTools:'',composerExpanded:false,threadMenuKey:'',messageMenuId:'',computerPicker:false,listOptions:false,
      listMode:'all',selectedProjectId:'',selectedProjectName:'',search:'',deleteOpen:false,deleteCancels:0,
      viewVersion:10,loadingDetail:false,loadingOlder:false,loadingProjects:false,controlFresh:true,editKey:'',noticesCleared:0,
      requestCalls:[],focusClears:0});
    this.client=new Proxy({}, {get:(_target,name)=>{
      if (name === 'groupedComputers' || name === 'verifiedRoutes') return () => [];
      if (name === 'activeRouteId') return () => 'computer';
      if (name === 'saveDraft') return () => {};
      if (name === 'draftWarning') return '';
      return (...args)=>{
      this.requestCalls.push([name,args]);throw new Error('Local panel navigation submitted a request');
    };}});
  }
  hasDeletePrompt() {return this.deleteOpen;}
  getUIContext() {return {getFocusController:()=>({clearFocus:()=>{this.focusClears++;}})};}
  cancelDeletePrompt() {this.deleteOpen=false;this.deleteCancels++;}
  clearNotice() {this.noticesCleared++;}
  ${names.map(method).join('\n')}
}
export {Harness};`;
const { Harness } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
function draftSnapshot(ui) {
  return {draft:ui.draft,draftVersion:ui.draftVersion,drafts:[...ui.drafts],undo:[...ui.clearedDrafts],canUndoClear:ui.canUndoClear};
}
function unchangedDraftAndRequests(ui, before) {
  assert.deepEqual(draftSnapshot(ui),before);
  assert.deepEqual(ui.requestCalls,[]);
}

test('computer selection opens and closes locally while dismissing both message and thread menus', () => {
  const ui=new Harness(),before=draftSnapshot(ui);
  ui.messageMenuId='message';ui.threadMenuKey='computer:chat:thread';ui.listOptions=true;
  ui.toggleComputerPicker();
  assert.equal(ui.computerPicker,true);assert.equal(ui.messageMenuId,'');assert.equal(ui.threadMenuKey,'');assert.equal(ui.listOptions,false);
  assert.equal(ui.focusClears,1);
  assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);
  ui.toggleComputerPicker();assert.equal(ui.computerPicker,false);assert.equal(ui.focusClears,1);
  unchangedDraftAndRequests(ui,before);
});

test('list options dismiss the other navigation panels and toggle without submitting work', () => {
  const ui=new Harness(),before=draftSnapshot(ui);ui.screen='threads';
  ui.messageMenuId='message';ui.threadMenuKey='computer:threads:thread';ui.computerPicker=true;
  ui.toggleListOptions();assert.equal(ui.listOptions,true);assert.equal(ui.messageMenuId,'');
  assert.equal(ui.threadMenuKey,'');assert.equal(ui.computerPicker,false);
  ui.toggleListOptions();assert.equal(ui.listOptions,false);
  assert.equal(ui.screen,'threads');assert.equal(ui.viewVersion,10);unchangedDraftAndRequests(ui,before);
});

test('a message menu toggles its own target and excludes the thread menu and computer selection', () => {
  const ui=new Harness(),before=draftSnapshot(ui);
  ui.threadMenuKey='computer:chat:thread';ui.computerPicker=true;ui.listOptions=true;
  ui.toggleMessageMenu('first');
  assert.equal(ui.messageMenuId,'first');assert.equal(ui.threadMenuKey,'');assert.equal(ui.computerPicker,false);
  assert.equal(ui.listOptions,false);
  ui.toggleMessageMenu('second');assert.equal(ui.messageMenuId,'second');
  ui.toggleMessageMenu('second');assert.equal(ui.messageMenuId,'');
  assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);
  unchangedDraftAndRequests(ui,before);
});

test('thread menus use their exact computer, screen and target and exclude the other selectors', () => {
  const ui=new Harness(),before=draftSnapshot(ui);
  ui.messageMenuId='message';ui.computerPicker=true;ui.listOptions=true;
  ui.toggleThreadMenu({id:'first'});
  assert.equal(ui.threadMenuKey,'computer:chat:first');assert.equal(ui.messageMenuId,'');
  assert.equal(ui.computerPicker,false);assert.equal(ui.listOptions,false);
  ui.toggleThreadMenu({id:'second'});assert.equal(ui.threadMenuKey,'computer:chat:second');
  ui.toggleThreadMenu({id:'second'});assert.equal(ui.threadMenuKey,'');
  unchangedDraftAndRequests(ui,before);
});

for (const [property,opened,closed] of [
  ['messageMenuId','message',''],['threadMenuKey','computer:chat:thread',''],['listOptions',true,false],
  ['composerTools','presets',''],['composerExpanded',true,false],['computerPicker',true,false]
]) {
  test('back dismisses '+property+' before leaving the chat or changing its draft', () => {
    const ui=new Harness(),before=draftSnapshot(ui);ui[property]=opened;
    ui.goBack();assert.equal(ui[property],closed);
    assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);assert.equal(ui.noticesCleared,0);
    unchangedDraftAndRequests(ui,before);
  });
}

test('repeated back presses dismiss message, list options, tools, expanded editor and computer picker before navigation', () => {
  const ui=new Harness(),before=draftSnapshot(ui);
  ui.messageMenuId='message';ui.listOptions=true;ui.composerTools='presets';ui.composerExpanded=true;ui.computerPicker=true;
  for (const [property,closed] of [['messageMenuId',''],['listOptions',false],['composerTools',''],['composerExpanded',false],['computerPicker',false]]) {
    ui.goBack();assert.equal(ui[property],closed);assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);
    unchangedDraftAndRequests(ui,before);
  }
  ui.goBack();assert.equal(ui.screen,'threads');assert.equal(ui.viewVersion,11);
  assert.equal(ui.draft,'');assert.equal(ui.drafts.get('computer:thread'),before.draft);
  assert.deepEqual(ui.requestCalls,[]);
});

test('back from an open list menu stays on the same project list', () => {
  const ui=new Harness(),before=draftSnapshot(ui);
  ui.screen='threads';ui.listMode='projects';ui.selectedProjectId='project';ui.selectedProjectName='Project';ui.search='query';
  ui.listOptions=true;ui.goBack();
  assert.equal(ui.listOptions,false);assert.equal(ui.screen,'threads');assert.equal(ui.selectedProjectId,'project');
  assert.equal(ui.selectedProjectName,'Project');assert.equal(ui.search,'query');assert.equal(ui.viewVersion,10);
  unchangedDraftAndRequests(ui,before);
});

test('back cancels a delete confirmation before closing local panels or navigating', () => {
  const ui=new Harness(),before=draftSnapshot(ui);ui.deleteOpen=true;ui.messageMenuId='message';
  ui.goBack();assert.equal(ui.deleteOpen,false);assert.equal(ui.deleteCancels,1);assert.equal(ui.messageMenuId,'message');
  assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);
  unchangedDraftAndRequests(ui,before);
});

test('back during an in-flight action neither dismisses state nor navigates or resubmits', () => {
  const ui=new Harness(),before=draftSnapshot(ui);ui.busy=true;ui.messageMenuId='message';ui.computerPicker=true;
  ui.goBack();assert.equal(ui.messageMenuId,'message');assert.equal(ui.computerPicker,true);
  assert.equal(ui.screen,'chat');assert.equal(ui.viewVersion,10);
  unchangedDraftAndRequests(ui,before);
});
