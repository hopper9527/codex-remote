'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { projectRecord } = require('./thread-store.cjs');
const { createBridge } = require('./server.cjs');
const ID = '11111111-1111-4111-8111-111111111111';
const stamp = '2026-10-23T04:00:00.000Z';

test('phone history includes replies and questions, excluding progress, reasoning and tool output', () => {
  const record = item => projectRecord({ type:'event_msg', timestamp:stamp, payload:{ type:'item_completed', item } });
  for (const phase of ['commentary', 'analysis', 'plan', 'activity'])
    assert.equal(record({ type:'AgentMessage', id:'hidden', phase, content:[{type:'Text',text:'process'}] }), null);
  assert.equal(record({ type:'CommandExecution', id:'cmd', command:'echo private', aggregated_output:'output' }), null);
  assert.equal(record({ type:'AgentMessage', id:'reply', phase:'final_answer', content:[{type:'Text',text:'Reply'}] }).timestamp, stamp);
  const question = record({ type:'AgentMessage', id:'ask', phase:'commentary', questions:[{title:'Choose',options:['Yes']}], content:[] });
  assert.equal(question.phase, 'question'); assert.match(question.text, /Choose/);
  assert.equal(projectRecord({type:'response_item', timestamp:stamp, payload:{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'process'}]}},'legacy'), null);
});

test('live replies preserve saved times and use real completion timestamps; tools and progress stay absent', async t => {
  const items = [{type:'agentMessage',id:'saved',text:'Final saved',phase:'final_answer'},
    {type:'agentMessage',id:'live',text:'Final live',phase:'final_answer'},
    {type:'agentMessage',id:'progress',text:'Progress',phase:'commentary'},
    {type:'commandExecution',id:'cmd',command:'echo tool output',status:'completed'},
    {type:'agentMessage',id:'ask',phase:'commentary',text:'',questions:[{title:'Choose',options:['Yes']}]}];
  const state = {threadRuntimeStatus:{type:'active'},requests:[],turns:[{turnId:ID,status:'inProgress',items,agentMessageCompletedAtMsById:{live:Date.parse(stamp)}}]};
  const app = createBridge({store:{get:()=>({id:ID,cwd:'/synthetic'}),history:async()=>({id:ID,messages:[{id:'saved',role:'assistant',text:'Saved',timestamp:stamp}],revision:'r',totalMessages:1,olderCursor:null})},ipc:{discoverOwner:async()=>({ownerClientId:ID,supportsUntrustedAppInput:true}),readSnapshot:async()=>state},authenticate:async()=>({userId:1,namespace:'synthetic'})});
  app.listen(0,'127.0.0.1'); await once(app,'listening'); t.after(()=>new Promise(r=>{app.closeAllConnections();app.close(r)}));
  const view = await(await fetch(`http://127.0.0.1:${app.address().port}/desktop/api/threads/${ID}`)).json();
  assert.deepEqual(view.messages.map(m=>m.id), ['saved','live','ask']);
  assert.equal(view.messages[0].timestamp,stamp); assert.equal(view.messages[1].timestamp,stamp);
  assert.equal(view.messages[2].timestamp,null); assert.equal(view.pendingRequests.length,1);
});
