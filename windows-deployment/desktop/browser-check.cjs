'use strict';
// Local only: a disposable TLS endpoint, fake conversation and clean browser profile.
const { test } = require('node:test');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, X509Certificate, createHash } = require('node:crypto');
const { chromium } = require('playwright-core');
const { createPairing } = require('../pairing.cjs');
const { createBridge } = require('../../desktop-bridge/server.cjs');
const readQr = require('jsqr');
const { PNG } = require('pngjs');

test('rendered Windows QR opens a real mobile viewport; confirm on desktop and send test text', { timeout: 45000 }, async t => {
  const build = path.join(__dirname, '..', 'build');
  const dir = fs.mkdtempSync(path.join(build, 'browser-test-'));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  const openssl = process.env.OPENSSL || 'openssl';
  const chrome = process.env.CHROME || path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }));
  execFileSync(openssl, ['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], { stdio: 'ignore', windowsHide: true });
  const spki = new X509Certificate(fs.readFileSync(cert)).publicKey.export({format:'der',type:'spki'});
  const pin = createHash('sha256').update(spki).digest('base64');
  const id = randomUUID(), ownerClientId = randomUUID();
  const messages = [], events = [], paths = [];
  const thread = { id, title:'手机扫码测试', cwd: 'C:\\项目', updatedAt:Date.now(), archived:false };
  const pairing = createPairing({ notify: (type,value) => events.push({type,value}) });
  const bridge = createBridge({
    pairing, authenticate:pairing.authenticate,
    store: { list:() => [thread], get: () => thread, history: async () => ({...thread,messages:messages.slice(),totalMessages:messages.length,revision:String(messages.length)}) },
    ipc: { discoverOwner:async () => ({ownerClientId,supportsUntrustedAppInput:true}), readSnapshot:async () => ({id,turns:[],requests:[],threadRuntimeStatus:{type:'idle'}}),
      startTurnFromUser:async (_,text) => {messages.push({id:randomUUID(),role:'user',text},{id:randomUUID(),role:'assistant',text:'手机连接成功'});} }
  });
  const server = require('node:https').createServer({ key:fs.readFileSync(key),cert:fs.readFileSync(cert) },(req,res)=>{
    paths.push(req.url); bridge.emit('request',req,res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  t.after(() => {pairing.close();server.closeAllConnections();server.close();});
  pairing.open(origin);
  const scan = path.join(dir,'scan.png');
  fs.writeFileSync(scan+'.matrix',events.at(-1).value);
  execFileSync(path.join(build,'Preview.exe'),[scan],{windowsHide:true});
  const img = PNG.sync.read(fs.readFileSync(scan));
  const url = readQr(new Uint8ClampedArray(img.data),img.width,img.height).data;
  assert.equal(new URL(url).origin,origin);
  const browser = await chromium.launch({executablePath:chrome,headless:true,args:['--ignore-certificate-errors-spki-list='+pin]});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url);
  await page.locator('#code').waitFor({state:'visible'});
  const [challenge,code]=events.at(-1).value.split(':');
  assert.equal((await page.locator('#code').innerText()).replace(/\s/g,''),code);
  assert.equal(page.url(),origin + '/');
  assert.equal(await page.evaluate(async()=> (await fetch('/desktop/api/threads')).status),401);
  await page.screenshot({path:path.join(build,'phone-approval.png')});
  pairing.decide(challenge,true);
  await page.waitForURL(origin+'/desktop/');
  await page.getByText(thread.title,{exact:true}).first().click();
  await page.locator('#message').fill('只回复手机连接成功');
  await page.locator('#send').click();
  await page.getByText('手机连接成功',{exact:true}).first().waitFor({state:'visible'});
  await page.screenshot({path:path.join(build,'phone-connected.png')});
  assert.equal(messages.length,2);
  assert.deepEqual(errors,[]);
  assert.ok(!paths.some(p=>p.includes('pair=')||p.includes('/api/auth')));
  assert.equal(await page.evaluate(()=>document.cookie),'');
  assert.ok((await context.cookies()).some(c=>c.name==='__Host-cr'&&c.httpOnly&&c.secure));
  pairing.close();
  assert.equal(await page.evaluate(async()=> (await fetch('/desktop/api/threads')).status),404);
});
