'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { discoverNavigationEndpoint, navigateDesktopThread } = require('./desktop-navigator.cjs');

const ID = '11111111-1111-4111-8111-111111111111';
const navigationTool = { namespace: 'codex_app', name: 'navigate_to_codex_page' };
const accepted = { success: true, contentItems: [{ type: 'inputText', text: '{"navigated":true}' }] };

async function endpoint(t, handle) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-nav-'));
  const target = process.platform === 'win32' ? '\\\\.\\pipe\\codex-nav-' + require('node:crypto').randomUUID() : path.join(root, ID + '.sock'), sockets = new Set(), requests = [];
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const length = buffer.readUInt32LE(0);
        const request = JSON.parse(buffer.subarray(4, length + 4));
        buffer = buffer.subarray(length + 4); requests.push(request);
        const respond = (result, { split = false, id = request.id } = {}) => {
          const body = Buffer.from(JSON.stringify({ id, jsonrpc: '2.0', result }));
          const frame = Buffer.alloc(body.length + 4); frame.writeUInt32LE(body.length); body.copy(frame, 4);
          if (split) { socket.write(frame.subarray(0, 2)); setImmediate(() => socket.write(frame.subarray(2))); }
          else socket.write(frame);
        };
        handle(request, respond, socket);
      }
    });
  }).listen(target);
  await once(server, 'listening'); if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
  });
  return { target, requests, root, discover: () => target };
}

test('uses only fixed native navigation and accepts fragmented responses', async t => {
  const app = await endpoint(t, (request, reply) => reply(request.method === 'tools/list' ? { tools: [navigationTool] } : accepted, { split: true }));
  assert.equal(await navigateDesktopThread(ID, { discover: app.discover }), true);
  assert.deepEqual(app.requests.map(r => r.method), ['tools/list', 'tools/call']);
  const params = app.requests[1].params;
  assert.equal(params.namespace, 'codex_app'); assert.equal(params.tool, 'navigate_to_codex_page');
  assert.deepEqual(params.arguments, { threadId: ID }); assert.equal(params.hostId, 'local');
  assert.equal(params.threadId, ID); assert.match(params.callId, /^mobile-open-/);
  assert.equal(params.callId, params.turnId);
});

test('no native listener or unsupported catalog permits the existing OS path without calling a tool', async t => {
  assert.equal(await navigateDesktopThread(ID, { discover: () => null }), false);
  const app = await endpoint(t, (request, reply) => reply({ tools: [] }));
  assert.equal(await navigateDesktopThread(ID, { discover: app.discover }), false);
  assert.deepEqual(app.requests.map(r => r.method), ['tools/list']);
});

test('failed native navigation is reported and is never repeated', async t => {
  const app = await endpoint(t, (request, reply) => reply(request.method === 'tools/list' ? { tools: [navigationTool] } : { success: false, contentItems: [] }));
  await assert.rejects(navigateDesktopThread(ID, { discover: app.discover }), /navigation-not-confirmed/);
  assert.equal(app.requests.filter(r => r.method === 'tools/call').length, 1);
});

test('lost navigation response fails within the deadline without replaying the action', async t => {
  const app = await endpoint(t, (request, reply) => { if (request.method === 'tools/list') reply({ tools: [navigationTool] }); });
  await assert.rejects(navigateDesktopThread(ID, { discover: app.discover, timeoutMs: 150 }), /navigation-timeout/);
  assert.equal(app.requests.filter(r => r.method === 'tools/call').length, 1);
});

test('rejects an unexpected response id before any navigation', async t => {
  const app = await endpoint(t, (request, reply) => reply({ tools: [navigationTool] }, { id: 77 }));
  await assert.rejects(navigateDesktopThread(ID, { discover: app.discover }), /navigation-rejected/);
  assert.equal(app.requests.length, 1);
});

test('requires explicit navigation confirmation even after a successful tool result', async t => {
  const app = await endpoint(t, (request, reply) => reply(request.method === 'tools/list' ? { tools: [navigationTool] } : { success: true, contentItems: [] }));
  await assert.rejects(navigateDesktopThread(ID, { discover: app.discover }), /navigation-not-confirmed/);
});

test('malformed catalog entries and navigation content fail without crashing the bridge', async t => {
  const app = await endpoint(t, (request, reply) => reply(request.method === 'tools/list'
    ? { tools: [null, navigationTool] } : { success: true, contentItems: [null] }));
  await assert.rejects(navigateDesktopThread(ID, { discover: app.discover }), /navigation-not-confirmed/);
  assert.equal(app.requests.filter(r => r.method === 'tools/call').length, 1);
});

test('does not use an endpoint that changes while connecting', async t => {
  const app = await endpoint(t, () => assert.fail('No request may reach a changed endpoint'));
  let calls = 0;
  await assert.rejects(navigateDesktopThread(ID, { discover: () => ++calls === 1 ? app.target : null }), /endpoint-changed/);
  assert.equal(app.requests.length, 0);
});

test('validates conversation ids before looking up an endpoint', async () => {
  await assert.rejects(navigateDesktopThread(ID + '?prompt=hello', { discover: () => assert.fail('Invalid input reached discovery') }), /invalid-thread-id/);
});

const linuxTest = process.platform === 'linux' ? test : test.skip;
async function discoveryFixture(t) {
  const app = await endpoint(t, () => {});
  fs.mkdirSync(path.join(app.root, 'ipc'));
  const router = net.createServer().listen(path.join(app.root, 'ipc', 'ipc.sock'));
  await once(router, 'listening'); fs.chmodSync(router.address(), 0o600);
  t.after(() => new Promise(resolve => router.close(resolve)));
  const procRoot = path.join(app.root, 'proc'), owner = path.join(procRoot, '123');
  fs.mkdirSync(path.join(procRoot, 'net'), { recursive: true }); fs.mkdirSync(path.join(owner, 'fd'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(owner, 'exe'));
  fs.symlinkSync('socket:[11]', path.join(owner, 'fd', '1'));
  fs.symlinkSync('socket:[12]', path.join(owner, 'fd', '2'));
  const row = (inode, name) => `0000: 00000002 00000000 00010000 0001 01 ${inode} ${name}`;
  const rows = [row(11, router.address()), row(12, app.target), row(13, path.join(app.root, 'old.sock'))];
  const unix = path.join(procRoot, 'net', 'unix'); fs.writeFileSync(unix, rows.join('\n'));
  const options = { ipcPath: router.address(), pipeDirectory: app.root, procRoot, desktopExecutable: fs.realpathSync(process.execPath) };
  return { ...app, options, rows, unix, owner, row };
}

linuxTest('discovers only the native socket owned by the process that owns the current router', async t => {
  const app = await discoveryFixture(t);
  assert.equal(discoverNavigationEndpoint(app.options), app.target);
  fs.unlinkSync(path.join(app.owner, 'fd', '2'));
  assert.equal(discoverNavigationEndpoint(app.options), null);
});

linuxTest('does not guess which router to use when the desktop is split', async t => {
  const app = await discoveryFixture(t); fs.appendFileSync(app.unix, '\n' + app.row(14, app.options.ipcPath));
  assert.equal(discoverNavigationEndpoint(app.options), null);
});

linuxTest('rejects public socket permissions and a writable-by-others native directory', async t => {
  const app = await discoveryFixture(t); fs.chmodSync(app.target, 0o666);
  assert.equal(discoverNavigationEndpoint(app.options), null);
  fs.chmodSync(app.target, 0o600); fs.chmodSync(app.root, 0o777);
  assert.equal(discoverNavigationEndpoint(app.options), null);
});

linuxTest('requires the known desktop executable and re-discovers after the desktop changes', async t => {
  const app = await discoveryFixture(t);
  assert.equal(discoverNavigationEndpoint({ ...app.options, desktopExecutable: '/wrong/desktop' }), null);
  assert.equal(discoverNavigationEndpoint(app.options), app.target);
  fs.writeFileSync(app.unix, app.rows.slice(0, 1).join('\n'));
  assert.equal(discoverNavigationEndpoint(app.options), null);
});

linuxTest('a service denied process inspection can use only a unique private listening app socket', async t => {
  const app = await discoveryFixture(t);
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', name => {
    if (String(name).endsWith('/exe')) throw Object.assign(new Error('Restricted process inspection'), { code: 'EACCES' });
    return realpath(name);
  });
  assert.equal(discoverNavigationEndpoint(app.options), app.target);
  const otherPath = path.join(app.root, '22222222-2222-4222-8222-222222222222.sock');
  const other = net.createServer().listen(otherPath); await once(other, 'listening'); fs.chmodSync(otherPath, 0o600);
  t.after(() => new Promise(resolve => other.close(resolve)));
  fs.appendFileSync(app.unix, '\n' + app.row(14, otherPath));
  assert.equal(discoverNavigationEndpoint(app.options), null);
});
