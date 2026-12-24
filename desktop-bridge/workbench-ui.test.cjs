'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
class Node {
 constructor(){this.children=[];this.listeners={};this.open=false;this.hidden=false;this.attributes={};this._text='';this.disabled=false;}
 set textContent(s){this._text=String(s);this.children=[];}get textContent(){return this._text+this.children.map(x=>x.textContent).join('');}
 append(...n){this.children.push(...n);}replaceChildren(...n){this._text='';this.children=n;}
 setAttribute(k,v){this.attributes[k]=String(v);}addEventListener(n,f){(this.listeners[n]??=[]).push(f);}
 dispatch(n){for(const f of this.listeners[n]||[])f({preventDefault(){}});}showModal(){this.open=true;}close(){this.open=false;this.dispatch('close');}
}
const settle=async()=>{for(let i=0;i<6;i++)await new Promise(r=>setImmediate(r));};
function setup(handler){
 const ids=new Map([...fs.readFileSync(path.join(__dirname,'public/index.html'),'utf8').matchAll(/\bid="([^"]+)"/g)].map(x=>[x[1],new Node()]));
 const document=new Node();document.hidden=false;document.getElementById=id=>ids.get(id);document.createElement=()=>new Node();
 const window=new Node(),timers=new Map();let count=0;const calls=[],selected=[];
 const context=vm.createContext({window,document,Date,Map,Set,JSON,encodeURIComponent,setTimeout:f=>{timers.set(++count,f);return count;},clearTimeout:id=>timers.delete(id)});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'public/activity-model.js'),'utf8'),context);
 vm.runInContext(fs.readFileSync(path.join(__dirname,'public/workbench.js'),'utf8'),context);
 const feed={threads:[]};const api=async route=>{calls.push(route);return route==='/activity'?feed:handler(route);};
 const workbench=window.CodexWorkbench.mount({api,selectThread:thread=>selected.push(thread),getSelected:()=>({id:'fixture',title:'Synthetic'}),filterThreads(){}});
 return{ui:Object.fromEntries(ids),calls,selected,feed,timers,workbench,document};
}
const clickText=(parent,text)=>{const node=parent.children.find(x=>x.textContent.includes(text));assert.ok(node,'button '+text);node.dispatch('click');};
test('workbench refresh preserves the current nested directory',async()=>{
 const app=setup(route=>({path:new URL('https://fixture'+route).searchParams.get('path')||'',entries:[{kind:'directory',name:'src',path:'src'}]}));await settle();
 app.ui['workspace-open'].dispatch('click');await settle();clickText(app.ui['workbench-list'],'src');await settle();
 app.ui['workbench-refresh'].dispatch('click');await settle();assert.ok(app.calls.at(-1).endsWith('path=src'));
});
test('retry keeps a failed file selected and can recover its content',async()=>{
 let reads=0;const app=setup(route=>{if(route.includes('/file?')){if(++reads===1)throw Error('temporary');return{path:'a.ts',content:'recovered',size:9};}return{path:'',entries:[{kind:'file',name:'a.ts',path:'a.ts'}]};});await settle();
 app.ui['workspace-open'].dispatch('click');await settle();clickText(app.ui['workbench-list'],'a.ts');await settle();
 app.ui['workbench-refresh'].dispatch('click');await settle();assert.equal(reads,2);assert.equal(app.ui['workbench-preview'].textContent,'recovered');
});
test('closing the workbench clears preview content and ignores an unfinished read',async()=>{
 let resolve;const app=setup(()=>new Promise(r=>resolve=r));await settle();app.ui['workspace-open'].dispatch('click');await settle();
 app.ui['workbench-preview'].textContent='previous private content';app.ui['workbench-close'].dispatch('click');
 resolve({path:'',entries:[]});await settle();assert.equal(app.ui['workbench-preview'].textContent,'');assert.equal(app.ui['workbench-dialog'].open,false);
});
test('unread events still open their original conversation when it leaves the recent feed',async()=>{
 const app=setup(()=>({}));await settle();
 const row={id:'original',title:'Synthetic',turnId:'turn',status:'running',turnStatus:'inProgress'};
 app.feed.threads=[row];app.ui['activity-open'].dispatch('click');await settle();
 app.feed.threads=[{...row,status:'idle',turnStatus:'completed'}];app.ui['workbench-refresh'].dispatch('click');await settle();
 app.feed.threads=[];app.ui['workbench-refresh'].dispatch('click');await settle();
 clickText(app.ui['workbench-list'],'任务完成');await settle();
 assert.equal(app.selected[0]?.id,'original');assert.equal(app.ui['workbench-dialog'].open,false);
});
test('hidden browser pages stop activity polling and foreground return schedules one poll',async()=>{
 const app=setup(()=>({}));await settle();assert.equal(app.timers.size,1);
 app.document.hidden=true;app.document.dispatch('visibilitychange');assert.equal(app.timers.size,0);
 const before=app.calls.length;app.document.hidden=false;app.document.dispatch('visibilitychange');await settle();
 assert.equal(app.calls.length,before+1);assert.equal(app.timers.size,1);
});
