'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {projectActivity}=require('./visible-activity.cjs');const {projectRecord}=require('./thread-store.cjs');
test('known execution display fields are projected and bounded, without arbitrary arguments',()=>{
 const item={id:'c',type:'CommandExecution',status:'completed',command:['git','status'],aggregated_output:'clean',exit_code:0,arguments:{token:'private'}};
 const p=projectActivity(item);assert.match(p.text,/git status/);assert.match(p.text,/clean/);assert.match(p.text,/退出码 0/);assert.ok(!JSON.stringify(p).includes('private'));
 assert.ok(projectActivity({...item,aggregated_output:'x'.repeat(100000)}).text.length<16200);
 assert.equal(projectRecord({type:'event_msg',payload:{type:'item_completed',item}}),null);
});
test('file diffs, plans and errors have readable output; reasoning and unknown payloads stay excluded',()=>{
 assert.match(projectActivity({id:'f',type:'fileChange',status:'completed',changes:[{path:'main.ts',diff:'-old\n+new'}]}).text,/main.ts[\s\S]*-old/);
 assert.match(projectActivity({id:'f',type:'FileChange',status:'completed',changes:{'main.ts':{type:'add',content:'new'}}}).text,/main.ts[\s\S]*new/);
 assert.equal(projectActivity({id:'p',type:'plan',text:'1. Check'}).phase,'plan');
 assert.equal(projectActivity({id:'r',type:'reasoning',content:'private',summary:'private'}),null);
 assert.equal(projectActivity({id:'x',type:'unknown',result:'private'}),null);
 const p=projectActivity({id:'t',type:'mcpToolCall',tool:'read',server:'files',status:'completed',result:{token:'private'},arguments:{key:'secret'}});
 assert.match(p.text,/files.read/);assert.ok(!JSON.stringify(p).includes('private'));assert.ok(!JSON.stringify(p).includes('secret'));
});

test('malformed activity display fields cannot take the conversation offline',()=>{
 for(const item of [{id:'x',type:4},{id:'x',type:'fileChange',changes:[null,4,{}]},{id:'x',type:'FileChange',changes:{x:null,y:4}}])assert.doesNotThrow(()=>projectActivity(item));
});
