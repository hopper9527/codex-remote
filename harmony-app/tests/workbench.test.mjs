import assert from 'node:assert/strict';
import {after,test} from 'node:test';
import {loadCore} from '../scripts/load-core.mjs';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {resolve,join,dirname} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';
import {stripTypeScriptTypes} from 'node:module';
const {BridgeClient,cleanup}=await loadCore();after(cleanup);
const id='11111111-2222-3333-4444-555555555555', turn='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
function harness(handler){const calls=[];const client=new BridgeClient('https://fixture.example','synthetic-key',{async request(input){
 calls.push(input);if(input.url.endsWith('/api/auth'))return {status:200,body:JSON.stringify({token:'header.payload.signature',expiresIn:3600})};
 return handler(input);
}});return {client,calls};}
const ok=body=>({status:200,body:JSON.stringify(body)});
for (const [status,error,expected] of [
 [409,'not_git_repository','当前会话目录不在 Git 仓库中，请选择 Git 项目会话。'],
 [409,'git_root_required','请打开以 Git 仓库根目录为工作目录的会话。'],
 [409,'git_unavailable','无法读取 Git 信息；请确认仓库可访问，且输出未超过 1 MB。'],
 [413,'file_too_large','文件超过 256 KB，请在电脑上查看。'],
 [415,'not_text','此文件不是可预览的 UTF-8 文本。'],
 [404,'file_unavailable','该文件或目录不存在，或无法访问。'],
 [403,'symlink_blocked','符号链接请在电脑上查看。']
]) test('workspace read explains '+error+' without exposing arbitrary response text',async()=>{
 const {client,calls}=harness(()=>({status,body:JSON.stringify({error,message:'private-server-details'})}));
 await assert.rejects(client.readWorkspaceGit(id),e=>e.message===expected);
 assert.equal(calls.filter(x=>!x.url.endsWith('/api/auth')).length,1);
});
test('workspace error explanations never change action conflicts or trust unknown error text',async()=>{
 const {client}=harness(()=>({status:409,body:JSON.stringify({error:'not_git_repository',message:'private-server-details'})}));
 await assert.rejects(client.readThread(id),/会话状态已改变/);
 for(const body of ['not JSON',JSON.stringify({error:'unrecognized',message:'private-server-details'})]){
  const {client:other}=harness(()=>({status:409,body}));
  await assert.rejects(other.readWorkspaceGit(id),e=>e.message==='会话状态已改变，请刷新历史后再操作。');
 }
});
test('native workbench calls use authenticated GET, preserve encoded filenames and never dispatch user actions',async()=>{
 const file='目录/--[*].ts';const {client,calls}=harness(input=>{
  const url=new URL(input.url);assert.equal(input.method,'GET');assert.equal(input.bearer,'header.payload.signature');
  if(url.pathname.endsWith('/files'))return ok({path:'',entries:[{name:'目录',path:'目录',kind:'directory'}],truncated:false});
  if(url.pathname.endsWith('/file')){assert.equal(url.searchParams.get('path'),file);return ok({path:file,content:'你好',size:6});}
  if(url.pathname.endsWith('/git'))return ok({branch:'main',files:[{path:file,previousPath:'',index:'M',worktree:' ',untracked:false}],truncated:false});
  if(url.pathname.endsWith('/diff')){assert.equal(url.searchParams.get('staged'),'1');return ok({path:file,content:'+new',staged:true,untracked:false});}
  if(url.pathname.endsWith('/activity'))return ok({observedAt:100,truncated:false,threads:[{id,title:'Fixture',project:'fixture',cwd:'/fixture',status:'running',turnId:turn,turnStatus:'inProgress',canControl:true}]});
  throw Error('unexpected path');
 });
 assert.equal((await client.listWorkspace(id)).entries[0].name,'目录');
 assert.equal((await client.readWorkspaceFile(id,file)).content,'你好');
 assert.equal((await client.readWorkspaceGit(id)).files[0].index,'M');
 assert.equal((await client.readWorkspaceDiff(id,file,true)).staged,true);
 assert.equal((await client.readActivity()).threads[0].status,'running');
 assert.equal(calls.filter(x=>x.method==='POST'&&!x.url.endsWith('/api/auth')).length,0);
});
test('invalid native paths and malformed file, Git or activity replies are rejected',async()=>{
 const {client,calls}=harness(()=>ok({}));
 for(const path of ['../outside','/etc/passwd','a\\b'])await assert.rejects(client.readWorkspaceFile(id,path));
 assert.equal(calls.length,0);
 await assert.rejects(client.listWorkspace(id));await assert.rejects(client.readWorkspaceFile(id,'file'));
 await assert.rejects(client.readWorkspaceGit(id));await assert.rejects(client.readWorkspaceDiff(id,'file',false));await assert.rejects(client.readActivity());
});
const sourceRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../entry/src/main/ets');
const out=await mkdtemp(join(tmpdir(),'phone-activity-'));after(()=>rm(out,{recursive:true,force:true}));
for(const name of ['model/Types','presentation/ActivityMonitor']){
 const text=stripTypeScriptTypes(await readFile(join(sourceRoot,name+'.ts'),'utf8')).replace(/from\s+(['"])(\.[^'"]+)\1/g,(_m,q,p)=>`from ${q}${p}.mjs${q}`);
 const file=join(out,name+'.mjs');await mkdir(dirname(file),{recursive:true});await writeFile(file,text);
}
const {ActivityMonitor}=await import(pathToFileURL(join(out,'presentation/ActivityMonitor.mjs')).href);
for(const outcome of ['completed','failed','interrupted'])test('native monitor distinguishes '+outcome+' from offline and different turns',()=>{
 const m=new ActivityMonitor(),item={id,title:'Fixture',status:'running',turnId:turn,turnStatus:'inProgress'};
 assert.equal(m.observe([item],1).length,0);assert.equal(m.observe([{...item,status:'idle',turnStatus:outcome}],2)[0].kind,outcome);
 assert.equal(m.observe([{...item,status:'idle',turnStatus:outcome}],3).length,0);m.markRead(id);assert.equal(m.events[0].read,true);
 const n=new ActivityMonitor();n.observe([item],1);assert.equal(n.observe([{...item,status:'offline',turnId:'',turnStatus:''}],2).length,0);
 assert.equal(n.observe([{...item,status:'idle',turnStatus:'completed'}],3).length,0);
 const p=new ActivityMonitor();p.observe([item],1);assert.equal(p.observe([{...item,turnId:id,status:'idle',turnStatus:'completed'}],2).length,0);
});
test('native monitor separately reminds about distinct approval requests in the same turn',()=>{
 const m=new ActivityMonitor(),item={id,title:'Task',status:'running',turnId:turn,turnStatus:'inProgress',attentionKey:''};
 m.observe([item],1);assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-one'}],2).length,1);
 assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-two'}],3).length,1);
 assert.equal(m.observe([{...item,status:'needsApproval',attentionKey:'request-two'}],4).length,0);
});
