'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { connectPipe } = require('./transport.cjs');
const windows = process.platform === 'win32' ? test : test.skip;

// Real Windows stream to a unique synthetic endpoint, never the desktop. Use
// the test runner executable as the expected image only in the fixture copy.
windows('Windows relay verifies the server process before passing any data', { timeout: 24000 }, async t => {
  const name = 'fixture-' + randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relay-'));
  const original = process.env.HAPI_DESKTOP_CODEX_BIN;
  process.env.HAPI_DESKTOP_CODEX_BIN = path.join(path.dirname(process.execPath), 'resources', 'codex.exe');
  const fixture = path.join(dir, 'relay.ps1');
  const source = fs.readFileSync(path.join(__dirname, 'pipe.ps1'), 'utf8').replace("'codex-ipc'", "'" + name + "'");
  const sockets = new Set();
  let received = 0;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', chunk => { received++; socket.write(chunk); });
  });
  server.listen('\\\\.\\pipe\\' + name);
  await once(server, 'listening');
  t.after(() => {
    if (original === undefined) delete process.env.HAPI_DESKTOP_CODEX_BIN; else process.env.HAPI_DESKTOP_CODEX_BIN = original;
    for (const stream of sockets) stream.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.writeFileSync(fixture, source);
  const denied = connectPipe(fixture);
  sockets.add(denied);
  await assert.rejects(once(denied, 'connect'));
  assert.equal(received, 0);
  fs.writeFileSync(fixture, source.replace("'ChatGPT.exe'", "'node.exe'"));
  const stream = connectPipe(fixture);
  sockets.add(stream);
  await once(stream, 'connect');
  const reply = once(stream, 'data');
  const bytes = Buffer.from([0, 1, 0, 4, 252, 255]);
  stream.write(bytes);
  assert.deepEqual((await reply)[0], bytes);
  const closed = new Promise(resolve => stream.once('close', resolve));
  stream.once('error', error => assert.equal(error.code, 'ABORT_ERR'));
  stream.destroy();
  await closed;
});
