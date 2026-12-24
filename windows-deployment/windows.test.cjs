'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { findBinary, ps } = require('./paths.cjs');
const { start, origin } = require('./run.cjs');
const { localPath } = require('../desktop-bridge/platform.cjs');
const windows = process.platform === 'win32' ? test : test.skip;

windows('Windows rejects external/device paths, accepts local extended-length files and exact HTTPS origins', () => {
  for (const file of ['\\\\server\\share\\a', '\\\\.\\pipe\\name', 'C:relative', 'C:\\work\\a:meta', 'C:\\work\\CON', '//remote/a'])
    assert.equal(localPath(file), null);
  assert.equal(localPath('\\\\?\\C:\\中文路径\\源代码.ts'), 'C:\\中文路径\\源代码.ts');
  for (const url of ['http://example.test', 'https://example.test/', 'https://abc@example.test', 'https://example.test/a'])
    assert.throws(() => origin(url));
  assert.equal(origin('https://phone.example.test:8443'), 'https://phone.example.test:8443');
});

windows('real Windows HAPI, proxy and bridge authenticate and read an isolated SQLite fixture', { timeout: 65000 }, async t => {
  const binary = findBinary();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-远程 test-'));
  const home = path.join(root, 'codex');
  const old = process.env;
  process.env = { ...old, USERPROFILE: root, HOME: root, LOCALAPPDATA: root, APPDATA: root,
    CODEX_HOME: home, HAPI_DESKTOP_CODEX_BIN: binary, CODEX_REMOTE_INDEPENDENT_ONLY: '1' };
  let service;
  t.after(async () => {
    process.env = old;
    if (service) {
      const done = [...service.children].map(child => once(child, 'close'));
      service.stop();
      await Promise.all(done);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  fs.mkdirSync(home);
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, rollout_path TEXT, history_mode TEXT, source TEXT)');
  const id = randomUUID();
  const file = path.join(home, 'sessions', 'one.jsonl');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed',
    item: { id: 'one', type: 'UserMessage', content: [{ type: 'text', text: '隔离测试' }] } } }) + '\n');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)').run(id, '', '临时会话', root, 20, 0, file, 'paginated', 'cli');
  db.close();
  const url = 'https://phone.example.test';
  const base = 20000 + Math.floor(Math.random() * 19000);
  service = await start(url, { base, onExit: name => t.diagnostic('unexpected exit ' + name) });
  const dir = service.hubHome;
  const allowed = ps("$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:FIXTURE_PATH; ($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -notin @($sid, 'S-1-5-18') } | Measure-Object).Count", { FIXTURE_PATH: dir });
  assert.equal(allowed, '0');
  assert.equal(ps('(Get-Acl -LiteralPath $env:FIXTURE_PATH).AreAccessRulesProtected', { FIXTURE_PATH: dir }), 'True');
  const send = (route, options = {}) => fetch('http://127.0.0.1:' + base + route, options);
  assert.equal((await send('/desktop/')).status, 200);
  assert.equal((await send('/desktop/api/threads')).status, 401);
  const accessToken = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).cliApiToken;
  assert.ok(accessToken);
  const login = await send('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ accessToken }) });
  assert.equal(login.status, 200);
  const headers = { authorization: 'Bearer ' + (await login.json()).token, origin: url };
  const list = await send('/desktop/api/threads', { headers });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).threads.map(row => row.id), [id]);
  const detail = await send('/desktop/api/threads/' + id, { headers });
  assert.equal((await detail.json()).messages[0].text, '隔离测试');
  const bad = await send('/desktop/api/threads', { headers: { ...headers, origin: 'https://wrong.example.test' } });
  assert.equal(bad.status, 403);
});
