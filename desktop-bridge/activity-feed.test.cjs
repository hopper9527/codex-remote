'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');
const {ActivityFeed}=require('./activity-feed.cjs');const {desktopStatus}=require('./server.cjs');
const {ActivityMonitor}=require('./public/activity-model.js');
function snapshot(status='inProgress',type='active'){return {threadRuntimeStatus:{type},turns:[{turnId:'turn',status,items:[]}]};}
test('activity reads actual snapshot status with bounded concurrency, owner verification, cached reads and no actions',async()=>{
 let now=100,reads=0,current=0,max=0;const rows=Array.from({length:8},()=>({id:randomUUID(),title:'Fixture',cwd:'/fixture'}));
 const feed=new ActivityFeed({store:{list:()=>rows},now:()=>now,limit:6,status:desktopStatus,ipc:{
  discoverOwner:async()=>({ownerClientId:'owner',supportsUntrustedAppInput:true}),
  readSnapshot:async()=>{reads++;current++;max=Math.max(max,current);await new Promise(r=>setImmediate(r));current--;return snapshot();}
 }});
 const [a,b]=await Promise.all([feed.read(),feed.read()]);assert.equal(a,b);assert.equal(a.threads.length,6);assert.equal(a.truncated,true);
 assert.equal(a.threads[0].status,'running');assert.equal(a.threads[0].turnStatus,'inProgress');assert.ok(max<=4);assert.equal(reads,6);
 await feed.read();assert.equal(reads,6);now+=4000;await feed.read();assert.equal(reads,12);
});
test('disconnection and owner changes never fabricate idle or completed state',async()=>{
 const row={id:randomUUID(),cwd:'/fixture'};let ownerCalls=0;
 const feed=new ActivityFeed({store:{list:()=>[row]},status:desktopStatus,ipc:{
  discoverOwner:async()=>({ownerClientId:String(++ownerCalls)}),readSnapshot:async()=>snapshot('completed','idle')
 }});
 const item=(await feed.read()).threads[0];assert.equal(item.status,'offline');assert.equal(item.turnId,'');assert.equal(item.canControl,false);
});
for(const outcome of ['completed','failed','interrupted'])test('web monitor labels confirmed '+outcome+' exactly once and never equates offline with completion',()=>{
 const m=new ActivityMonitor();const item={id:'fixture',turnId:'turn',title:'Task',status:'running',turnStatus:'inProgress'};
 assert.deepEqual(m.observe([item]),[]);
 assert.equal(m.observe([{...item,status:'idle',turnStatus:outcome}])[0].kind,outcome);
 assert.deepEqual(m.observe([{...item,status:'idle',turnStatus:outcome}]),[]);m.markRead('fixture');assert.equal(m.events[0].read,true);
 const n=new ActivityMonitor();n.observe([item]);assert.deepEqual(n.observe([{...item,status:'offline',turnId:'',turnStatus:''}]),[]);
 assert.deepEqual(n.observe([{...item,status:'idle',turnStatus:'completed'}]),[]);
});
test('web monitor does not flood on initial pending state or attach a different turn completion to the old turn',()=>{
 const m=new ActivityMonitor();const item={id:'fixture',turnId:'turn',title:'Task',status:'needsApproval',turnStatus:'inProgress'};
 assert.deepEqual(m.observe([item]),[]);assert.deepEqual(m.observe([{...item,status:'idle',turnId:'different',turnStatus:'completed'}]),[]);
 m.observe([{...item,status:'running',turnId:'different'}]);assert.equal(m.observe([{...item,turnId:'different'}])[0].kind,'approval');
 assert.equal(m.events.length,1);
});
test('activity stops scheduling slow reads after its budget and reports unknown rather than fake offline status',async()=>{
 let now=0,reads=0;const rows=Array.from({length:12},()=>({id:randomUUID(),cwd:'/fixture'}));
 const feed=new ActivityFeed({store:{list:()=>rows},now:()=>now,budgetMs:5,status:desktopStatus,ipc:{
  discoverOwner:async()=>{reads++;now+=3;return null;},readSnapshot:async()=>{throw Error('must not read');}
 }});
 const body=await feed.read();assert.equal(body.partial,true);assert.ok(reads<rows.length);assert.ok(body.threads.some(x=>x.status==='unknown'));
});
test('a failed read-only IPC connection is attempted once, never once per offline thread',async()=>{
 let connects=0;const feed=new ActivityFeed({store:{list:()=>Array.from({length:60},()=>({id:randomUUID(),cwd:'/fixture'}))},status:desktopStatus,ipc:{
 connect:async()=>{connects++;throw Error('offline');},discoverOwner:async()=>{throw Error('must not discover');}
 }});
 const body=await feed.read();assert.equal(connects,1);assert.ok(body.threads.every(x=>x.status==='offline'));assert.equal(body.partial,false);
});
test('web monitor separately reminds about distinct approval requests in the same turn',()=>{
 const m=new ActivityMonitor(),item={id:'fixture',turnId:'turn',title:'Task',status:'running',turnStatus:'inProgress',attentionKey:''};
 m.observe([item]);assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-one'}]).length,1);
 assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-two'}]).length,1);
 assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-two'}]).length,0);assert.equal(m.events.length,2);
});
