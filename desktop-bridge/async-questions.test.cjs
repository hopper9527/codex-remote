'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pendingRequests, desktopStatus } = require('./server.cjs');
const TURN = '00000000-0000-4000-8000-000000000003';
function state(items, status = 'inProgress') {
 return { threadRuntimeStatus:{type:status==='inProgress'?'active':'idle'}, turns:[{turnId:TURN,status,items}],requests:[] };
}
const ask = {type:'agentMessage',id:'call_test',text:'',questions:[{title:'选择节点',options:['自动（推荐）','备用']},{title:'补充说明'}]};
const qid = n => JSON.stringify(['request_user_input_async',ask.id,n]);
const answer = n => ({type:'userMessage',content:[{type:'text',text:'<send_user_message_question_reply>\n'+JSON.stringify([{questionItemId:qid(n),question:'选择节点',answer:'备用'}])+'\n</send_user_message_question_reply>'}]});
test('desktop async questions become answerable pending cards, including free text',()=>{
 const s=state([ask]); const pending=pendingRequests(s);
 assert.equal(pending.length,1);assert.equal(desktopStatus(s),'needsApproval');
 assert.equal(pending[0].method,'item/tool/requestUserInput');assert.equal(pending[0].answerTransport,'async-message');
 assert.deepEqual(pending[0].questions.map(q=>[q.id,q.question,q.isOther,q.options.map(o=>o.label)]),[[qid(0),'选择节点',true,['自动（推荐）','备用']],[qid(1),'补充说明',true,[]]]);
});
test('accepted answers remove only answered questions; queued or failed steering does not',()=>{
 assert.deepEqual(pendingRequests(state([ask,answer(0)]))[0].questions.map(q=>q.id),[qid(1)]);
 for(const status of ['pending','failed']) {const a=answer(0);a.type='steeringUserMessage';a.input=a.content;a.status=status;assert.equal(pendingRequests(state([ask,a]))[0].questions.length,2);}
 const a=answer(0);a.type='steeringUserMessage';a.input=a.content;a.status='accepted';
 assert.equal(pendingRequests(state([ask,a]))[0].questions.length,1);
 assert.equal(pendingRequests(state([ask,answer(0),answer(1)])).length,0);
});
test('completed turns and malformed or secret questions are never actionable',()=>{
 assert.equal(pendingRequests(state([ask],'completed')).length,0);
 for(const questions of [[{title:'x',options:[{}]}],[{title:'x',isSecret:true}],[{title:''}]]) assert.equal(pendingRequests(state([{...ask,questions}])).length,0);
});

test('question and structured answer history remains readable without raw protocol wrappers',()=>{
 const { projectRecord } = require('./thread-store.cjs');
 const q=projectRecord({type:'event_msg',payload:{type:'item_completed',item:{...ask,type:'AgentMessage',content:[]}}});
 assert.equal(q.text,'选择节点\n• 自动（推荐）\n• 备用\n\n补充说明');
 const a=projectRecord({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'reply',content:answer(0).content}}});
 assert.equal(a.text,'选择节点\n回答：备用');
});

test('canonical ordering chooses current turn, never a stale in-progress entity',()=>{
 const s=state([]);s.turnHistory={kind:'canonical',history:{entitiesByKey:{new:{turnId:TURN,status:'inProgress',items:[ask]},old:{turnId:'old',status:'inProgress',items:[{...ask,id:'old'}]}},islands:[{entries:[{value:'old'},{value:'new'}]}]}};
 assert.equal(pendingRequests(s)[0].turnId,TURN);
});

test('authenticated HTTP answer route preserves exact questions, rejects changed content, and deduplicates writes',async t=>{
 const { createBridge }=require('./server.cjs');const { once }=require('node:events');const {randomUUID}=require('node:crypto');
 const id=randomUUID(),owner=randomUUID();const s=state([structuredClone(ask)]);s.id=id;
 const writes=[];const ipc={discoverOwner:async()=>({ownerClientId:owner,supportsUntrustedAppInput:true}),readSnapshot:async()=>s,answerQuestionsFromUser:async(thread,args)=>{writes.push({thread,args})}};
 const store={get:()=>({id,cwd:'/synthetic'}),history:async()=>({id,messages:[],revision:'x',totalMessages:0,olderCursor:null})};
 const app=createBridge({store,ipc,authenticate:async()=>({userId:1,namespace:'synthetic'})});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>new Promise(r=>{app.closeAllConnections();app.close(r)}));
 const base=`http://127.0.0.1:${app.address().port}/desktop/api/threads/${id}`;
 const get=async()=>(await fetch(base)).json();const post=body=>fetch(base+'/answers',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 let view=await get();assert.equal(view.status,'needsApproval');assert.ok(view.controlToken);assert.equal(view.messages[0].text.includes('选择节点'),true);
 let body={requestId:randomUUID(),pendingRequestId:view.pendingRequests[0].id,controlToken:view.controlToken,answers:{[qid(0)]:['备用'],[qid(1)]:['测试']}};
 assert.equal((await post(body)).status,200);assert.equal((await post(body)).status,200);assert.equal(writes.length,1);
 assert.equal(writes[0].args.method,'item/tool/requestUserInputAsync');assert.equal(writes[0].args.clientUserMessageId,body.requestId);
 assert.deepEqual(writes[0].args.expectedQuestions,view.pendingRequests[0].questions);
 view=await get();body={...body,requestId:randomUUID(),controlToken:view.controlToken};s.turns[0].items[0].questions[0].title='Changed';
 assert.equal((await post(body)).status,409);assert.equal(writes.length,1);
});

test('a long live turn does not append older activity after the latest history page',async t=>{
 const {createBridge}=require('./server.cjs');const {once}=require('node:events');const {randomUUID}=require('node:crypto');const id=randomUUID();
 const items=Array.from({length:80},(_,n)=>({type:'agentMessage',id:'m'+n,text:'message '+n}));
 const app=createBridge({store:{get:()=>({id,cwd:'/synthetic'}),history:async()=>({id,messages:items.slice(-60).map(i=>({id:i.id,role:'assistant',text:i.text})),revision:'r',totalMessages:80,olderCursor:20})},ipc:{discoverOwner:async()=>({ownerClientId:'owner',supportsUntrustedAppInput:true}),readSnapshot:async()=>state(items)},authenticate:async()=>({userId:1,namespace:'test'})});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>new Promise(r=>{app.closeAllConnections();app.close(r)}));
 const view=await(await fetch(`http://127.0.0.1:${app.address().port}/desktop/api/threads/${id}`)).json();
 assert.deepEqual(view.messages.map(m=>m.id),items.slice(-60).map(i=>i.id));assert.equal(view.totalMessages,80);
});

test('out-of-order live anchors update persisted messages without duplicating or rewinding history',async t=>{
 const {createBridge}=require('./server.cjs');const {once}=require('node:events');const {randomUUID}=require('node:crypto');const id=randomUUID();
 const persisted=['a','b','c','d'].map(id=>({id,role:'assistant',text:'saved '+id}));
 const items=['b','a','new','d','c','new'].map(id=>({type:'agentMessage',id,text:'live '+id}));
 const app=createBridge({store:{get:()=>({id,cwd:'/synthetic'}),history:async()=>({id,messages:structuredClone(persisted),revision:'r',totalMessages:4,olderCursor:null})},ipc:{discoverOwner:async()=>({ownerClientId:'owner',supportsUntrustedAppInput:true}),readSnapshot:async()=>state(items)},authenticate:async()=>({userId:1,namespace:'test'})});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>new Promise(r=>{app.closeAllConnections();app.close(r)}));
 const view=await(await fetch(`http://127.0.0.1:${app.address().port}/desktop/api/threads/${id}`)).json();
 assert.deepEqual(view.messages.map(m=>m.id),['a','b','c','new','d']);
 assert.ok(view.messages.every(m=>m.text==='live '+m.id));assert.equal(view.totalMessages,5);
});
