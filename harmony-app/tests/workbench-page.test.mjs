import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const page=await readFile(new URL('../entry/src/main/ets/pages/Index.ets',import.meta.url),'utf8');
function method(name){
 const line=page.split('\n').find(x=>x.startsWith('  private '+name+'(')&&x.trim().endsWith('}'));
 if(line)return line;
 const value=page.match(new RegExp('^  private (?:async )?'+name+'[(][^]*?^  [}]','m'))?.[0];assert.ok(value,name);return value;
}
const code=`class Harness {
 constructor(client){Object.assign(this,{client,currentComputer:{id:'computer'},detail:{id:'thread'},pageVisible:true,
  toolEpoch:0,toolPage:'',toolLoading:false,toolPath:'',toolNotice:'',toolContent:'',toolEntries:[],toolChanges:[]});}
 ${['loadWorkbench','closeWorkbench'].map(method).join('\n')}
} export {Harness};`;
const {Harness}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(code)).toString('base64'));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
test('a late file response cannot overwrite a newly opened Git view or a closed workbench',async()=>{
 const file=deferred(),git=deferred();const ui=new Harness({readWorkspaceFile:()=>file.promise,readWorkspaceGit:()=>git.promise});
 const first=ui.loadWorkbench('file','source.ts');const second=ui.loadWorkbench('git');
 git.resolve({branch:'main',files:[{path:'current'}],truncated:false});await second;
 file.resolve({path:'source.ts',content:'STALE CONTENT'});await first;
 assert.equal(ui.toolPage,'git');assert.equal(ui.toolContent,'');assert.equal(ui.toolChanges[0].path,'current');
 const late=deferred();ui.client.readWorkspaceFile=()=>late.promise;const pending=ui.loadWorkbench('file','other');ui.closeWorkbench();
 late.resolve({path:'other',content:'CLOSED CONTENT'});await pending;assert.equal(ui.toolPage,'');assert.equal(ui.toolContent,'');
});
test('responses from another computer or a hidden page never populate the workbench',async()=>{
 for(const change of [ui=>ui.currentComputer={id:'other'},ui=>ui.pageVisible=false]){
  const read=deferred();const ui=new Harness({listWorkspace:()=>read.promise});const pending=ui.loadWorkbench('files');change(ui);
  read.resolve({path:'',entries:[{name:'private-old-computer'}],truncated:false});await pending;assert.deepEqual(ui.toolEntries,[]);
 }
});
test('failed reads clear old file content and expose an actionable error without sending actions',async()=>{
 const ui=new Harness({readWorkspaceFile:async()=>{throw Error('文件超过 256 KB，请在电脑上查看。');}});ui.toolContent='previous';
 await ui.loadWorkbench('file','large');assert.equal(ui.toolContent,'');assert.match(ui.toolNotice,/256 KB/);assert.equal(ui.toolLoading,false);
});
