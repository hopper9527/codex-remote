import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const page=await readFile(new URL('../entry/src/main/ets/pages/Index.ets',import.meta.url),'utf8');
function method(name,optional=false){
 const one=page.split('\n').find(x=>x.startsWith('  private '+name+'(')&&x.trim().endsWith('}'));
 const value=one||page.match(new RegExp('^  private (?:async )?'+name+'[(][^]*?^  [}]','m'))?.[0];
 if(!optional)assert.ok(value,name);return value||'';
}
const code=`class Harness {
 constructor(client){Object.assign(this,{client,currentComputer:{id:'computer'},detail:{id:'thread'},pageVisible:true,screen:'chat',
  toolEpoch:0,toolPage:'',toolLoading:false,toolFailed:false,toolPath:'',toolNotice:'',toolContent:'',toolEntries:[],toolChanges:[],
  toolRequestMode:'files',toolRequestPath:'',toolRequestStaged:false,
  activityBusy:false,activityRequest:0,activityComputer:'',activityMonitors:new Map(),activityThreads:[],activityEvents:[],readEpoch:0,activityAlerts:false});}
 ${['loadWorkbench','closeWorkbench','goBack','refreshActivity'].map(n=>method(n)).join('\n')}
 ${['backWorkbench','retryWorkbench'].map(n=>method(n,true)).join('\n')}
} class ActivityMonitor {events=[];observe(items){this.items=items;return[];}}
function activityLabel(x){return x;}
export {Harness};`;
const {Harness}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(code)).toString('base64'));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
test('system back from a file returns to its directory and keeps the workbench open',async()=>{
 const calls=[];const ui=new Harness({readWorkspaceFile:async()=>({path:'src/nested/a.ts',content:'hello'}),listWorkspace:async(_c,_t,path)=>{calls.push(path);return{path,entries:[],truncated:false};}});
 await ui.loadWorkbench('file','src/nested/a.ts');ui.goBack();await new Promise(r=>setImmediate(r));
 assert.equal(ui.toolPage,'files');assert.equal(calls.at(-1),'src/nested');
});
test('refresh retries exactly the failed diff and its staged selection',async()=>{
 const calls=[];const ui=new Harness({readWorkspaceDiff:async(_c,_t,path,staged)=>{calls.push({path,staged});if(calls.length===1)throw Error('temporary');return{path,staged,content:'+recovered'};}});
 await ui.loadWorkbench('diff','nested/a.ts',true);assert.equal(ui.toolFailed,true);
 await ui.retryWorkbench();assert.equal(calls.length,2);assert.deepEqual(calls[1],{path:'nested/a.ts',staged:true});assert.equal(ui.toolContent,'+recovered');
});
test('manual activity refresh supersedes a stalled read and late results never replace the retry',async()=>{
 const old=deferred(),fresh=deferred();let calls=0;
 const ui=new Harness({readActivity:()=>++calls===1?old.promise:fresh.promise});
 const first=ui.refreshActivity();const retry=ui.refreshActivity(true);assert.equal(calls,2);
 fresh.resolve({threads:[{id:'current'}],partial:false,truncated:false});await retry;
 old.resolve({threads:[{id:'stale'}],partial:false,truncated:false});await first;
 assert.equal(ui.activityThreads[0].id,'current');assert.equal(ui.activityBusy,false);
});
test('switching computers does not wait for a previous computer activity request',async()=>{
 const old=deferred();const ui=new Harness({readActivity:computer=>computer==='computer'?old.promise:Promise.resolve({threads:[{id:'other'}]})});
 const first=ui.refreshActivity();ui.currentComputer={id:'other'};await ui.refreshActivity();assert.equal(ui.activityThreads[0]?.id,'other');
 old.resolve({threads:[{id:'stale'}]});await first;assert.equal(ui.activityThreads[0].id,'other');
});
