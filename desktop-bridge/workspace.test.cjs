'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('./workspace-store.cjs');
const { createBridge } = require('./server.cjs');
const { AuthError } = require('./auth.cjs');
async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-workspace-'));
  const root = path.join(base, 'project'); await fs.mkdir(root);
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return { base, root, thread: { id: randomUUID(), cwd: root }, ws: new WorkspaceStore() };
}
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1' } });
async function repo(t) {
  const f = await fixture(t); git(f.root, 'init', '-q'); git(f.root, 'config', 'user.email', 'fixture@example.invalid'); git(f.root,'config','user.name','Fixture');
  await fs.writeFile(path.join(f.root, 'tracked.txt'), 'original\n');
  await fs.writeFile(path.join(f.root, 'deleted.txt'), 'delete me\n');
  await fs.writeFile(path.join(f.root, '.env'), 'secret=fixture\n');
  git(f.root,'add','.'); git(f.root,'commit','-qm','fixture'); return f;
}
test('a directory outside a repository reports an actionable Git error without confusing it with a failed read', async t => {
  const { thread, ws } = await fixture(t);
  await assert.rejects(ws.status(thread), e => e.code === 'not_git_repository' && e.statusCode === 409 && /选择 Git 项目/.test(e.message));
});
test('directory and text preview remain inside the thread root, hide sensitive paths and symlinks', async t => {
  const { root, base, thread, ws } = await fixture(t);
  await fs.mkdir(path.join(root, '目录')); await fs.writeFile(path.join(root, '目录', '源代码.ts'), 'const 中文 = "你好";\n');
  await fs.writeFile(path.join(root, '.env.local'), 'secret'); await fs.mkdir(path.join(root,'.git'));
  await fs.writeFile(path.join(base,'outside.txt'),'outside'); await fs.symlink(base,path.join(root,'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const listing = await ws.list(thread);
  assert.deepEqual(listing.entries.map(x => x.name), ['目录']);
  assert.match((await ws.file(thread,'目录/源代码.ts')).content, /你好/);
  for (const name of ['../outside.txt','/etc/passwd','.env.local','.git/config','目录/../../outside.txt','a\\b']) {
    await assert.rejects(ws.file(thread,name), e => e.code === 'invalid_path');
  }
  await assert.rejects(ws.file(thread,'escape/outside.txt'),e => e.code === 'symlink_blocked');
  await assert.rejects(ws.list({cwd:path.parse(root).root}),e => e.statusCode === 403);
});
test('file preview rejects binary, invalid UTF-8, oversized files, devices and directories', async t => {
  const { root, thread, ws } = await fixture(t);
  await fs.writeFile(path.join(root,'binary'),Buffer.from([0,1])); await fs.writeFile(path.join(root,'invalid'),Buffer.from([255]));
  await fs.writeFile(path.join(root,'big'),Buffer.alloc(262145,65));
  for (const file of ['binary','invalid']) await assert.rejects(ws.file(thread,file),e => e.statusCode === 415);
  await assert.rejects(ws.file(thread,'big'),e => e.statusCode === 413);
  await assert.rejects(ws.file(thread,''),e => e.statusCode === 415);
  if (process.platform === 'win32') {
    for (const file of ['CON', 'AUX.txt', 'binary:stream', 'NUL', 'x.', 'C:local']) {
      await assert.rejects(ws.file(thread,file), e => e.code === 'invalid_path');
    }
  } else {
    execFileSync('mkfifo',[path.join(root,'pipe')]);
    await assert.rejects(ws.file(thread,'pipe'),e=>e.statusCode===415);
  }
});
test('large directory scans are bounded and indicate incomplete results', async t => {
  const { root, thread } = await fixture(t);
  for (let i=0;i<6;i++) await fs.writeFile(path.join(root,'file'+i),'');
  const result = await new WorkspaceStore({maxEntries:3}).list(thread);
  assert.equal(result.entries.length,3);assert.equal(result.truncated,true);
});
test('Git differentiates staged, unstaged, deleted, untracked and hostile filenames without writes', async t => {
  const { root, thread, ws } = await repo(t);
  await fs.writeFile(path.join(root,'tracked.txt'),'staged change\n');git(root,'add','tracked.txt');
  await fs.appendFile(path.join(root,'tracked.txt'),'unstaged change\n');await fs.unlink(path.join(root,'deleted.txt'));
  await fs.appendFile(path.join(root,'.env'),'secret-new');
  const hostileName = process.platform === 'win32' ? '--中文 [x].txt' : '--中文 [*].txt';
  await fs.writeFile(path.join(root,hostileName),'new content\n');
  const before = git(root,'status','--porcelain=v1','-z');const stat = await fs.stat(path.join(root,'.git/index'));
  const status = await ws.status(thread);
  assert.equal(status.files.find(x=>x.path==='tracked.txt').index,'M');assert.equal(status.files.find(x=>x.path==='tracked.txt').worktree,'M');
  assert.ok(!status.files.some(x=>x.path==='.env'));
  assert.match((await ws.diff(thread,'tracked.txt',true)).content,/\+staged change/);
  assert.doesNotMatch((await ws.diff(thread,'tracked.txt',true)).content,/\+unstaged change/);
  assert.match((await ws.diff(thread,'tracked.txt',false)).content,/\+unstaged change/);
  assert.match((await ws.diff(thread,'deleted.txt')).content,/-delete me/);
  const newFile=await ws.diff(thread,hostileName);assert.equal(newFile.untracked,true);assert.equal(newFile.content,'new content\n');
  await assert.rejects(ws.diff(thread,'.env'),e=>e.code==='invalid_path');
  assert.equal((await fs.stat(path.join(root,'.git/index'))).mtimeMs,stat.mtimeMs);
  assert.equal(git(root,'status','--porcelain=v1','-z'),before);
});
test('Git viewers do not execute external diff or text conversion and do not expose parent repositories', async t => {
  const { root, base, thread, ws } = await repo(t);
  const marker=path.join(base,'executed');const tool=path.join(base,'unsafe.sh');
  await fs.writeFile(tool,'#!/bin/sh\ntouch "'+marker+'"\n');await fs.chmod(tool,0o700);
  git(root,'config','diff.external',tool);git(root,'config','diff.test.textconv',tool);
  await fs.writeFile(path.join(root,'.gitattributes'),'*.txt diff=test\n');await fs.appendFile(path.join(root,'tracked.txt'),'change\n');
  assert.match((await ws.diff(thread,'tracked.txt')).content,/\+change/);
  await assert.rejects(fs.stat(marker),e=>e.code==='ENOENT');
  await fs.mkdir(path.join(root,'nested'));
  await assert.rejects(ws.status({cwd:path.join(root,'nested')}),e=>e.code==='git_root_required');
});
test('workspace API authenticates every read and rejects write methods, invalid queries and unknown threads', async t => {
  const { thread, root } = await fixture(t);await fs.writeFile(path.join(root,'readme.md'),'fixture');
  const server=createBridge({store:{get:id=>id===thread.id?thread:null},ipc:{},authenticate:async req=>{
    if(req.headers.authorization!=='Bearer fixture')throw new AuthError(401,'auth_required','Login');return {userId:'fixture',namespace:'fixture'};
  }});server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const base=`http://127.0.0.1:${server.address().port}/desktop/api/threads/${thread.id}/workspace/`;
  const headers={authorization:'Bearer fixture'};
  assert.equal((await fetch(base+'files')).status,401);
  assert.equal((await fetch(base+'files',{headers,method:'POST',body:'{}'})).status,405);
  assert.equal((await fetch(base+'files?path=..%2Foutside',{headers})).status,400);
  assert.equal((await fetch(base+'files?path=a&path=b',{headers})).status,400);
  assert.equal((await fetch(base+'diff?path=readme.md&staged=maybe',{headers})).status,400);
  const response=await fetch(base+'file?path=readme.md',{headers});assert.equal(response.status,200);assert.equal((await response.json()).content,'fixture');
  assert.equal((await fetch(base.replace(thread.id,randomUUID())+'files',{headers})).status,404);
});
