'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validateThreadId } = require('./ipc-client.cjs');

const MAX_FRAME = 8 * 1024 * 1024;

// Prefer the app-tools listener owned by the canonical router's process.
// Restricted services may not inspect another process; in that case require
// one listening private app-tools socket and one canonical router. Never use
// a stale file, another user's socket, or an endpoint from a previous launch.
function discoverNavigationEndpoint({
  ipcPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'ipc', 'ipc.sock'),
  pipeDirectory = '/tmp/codex-app-tools', procRoot = '/proc',
  desktopExecutable = '/usr/lib/chatgpt/ChatGPT', uid = process.getuid?.(),
  onDiagnostic = () => {},
} = {}) {
  const result = (endpoint, reason, details = {}) => {
    onDiagnostic({ reason, ...details });
    return endpoint;
  };
  if (uid == null) return result(null, 'missing-local-user');
  const safeSocket = name => {
    try {
      const stat = fs.lstatSync(name);
      return stat.isSocket() && stat.uid === uid && !(stat.mode & 0o077);
    } catch { return false; }
  };
  try {
    const directory = fs.lstatSync(pipeDirectory);
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o002)) return result(null, 'unsafe-native-directory');
    if (!safeSocket(ipcPath)) return result(null, 'unavailable-router-socket');
    const rows = fs.readFileSync(path.join(procRoot, 'net', 'unix'), 'utf8').split('\n').flatMap(line => {
      const fields = line.trim().split(/\s+/);
      return fields.length === 8 && fields[3] === '00010000' && fields[4] === '0001'
        ? [{ inode: fields[6], name: fields[7] }] : [];
    });
    const routers = rows.filter(row => row.name === ipcPath);
    if (routers.length !== 1) return result(null, 'ambiguous-router', { routerCount: routers.length });
    const pipes = rows.filter(row => path.dirname(row.name) === pipeDirectory &&
      /^[a-f0-9-]{36}\.sock$/i.test(path.basename(row.name)) && safeSocket(row.name));
    const endpoints = [];
    let desktopProcesses = 0, routerOwners = 0, processError = '', inspectionDenied = false;
    for (const entry of fs.readdirSync(procRoot, { withFileTypes: true })) {
      if (!/^\d+$/.test(entry.name) || !entry.isDirectory()) continue;
      const root = path.join(procRoot, entry.name);
      try {
        if (fs.statSync(root).uid !== uid || fs.realpathSync(path.join(root, 'exe')) !== desktopExecutable) continue;
        desktopProcesses++;
        const sockets = new Set(fs.readdirSync(path.join(root, 'fd')).flatMap(fd => {
          try { return [fs.readlinkSync(path.join(root, 'fd', fd))]; } catch { return []; }
        }));
        if (!sockets.has(`socket:[${routers[0].inode}]`)) continue;
        routerOwners++;
        endpoints.push(...pipes.filter(row => sockets.has(`socket:[${row.inode}]`)).map(row => row.name));
      } catch (error) {
        processError = error.code || 'process-unavailable';
        if (error.code === 'EACCES' || error.code === 'EPERM') inspectionDenied = true;
      }
    }
    if (!endpoints.length && !routerOwners && inspectionDenied && pipes.length === 1) {
      return result(pipes[0].name, 'unique-private-listener', { routerCount: routers.length, nativeListeners: pipes.length });
    }
    return result(endpoints.length === 1 ? endpoints[0] : null,
      endpoints.length === 1 ? 'native-endpoint-found' : 'native-endpoint-unavailable',
      { desktopProcesses, routerOwners, nativeListeners: pipes.length, endpointCount: endpoints.length, processError });
  } catch (error) { return result(null, 'discovery-unavailable', { errorCode: error.code || 'read-failed' }); }
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  if (!body.length || body.length > MAX_FRAME) throw new Error('invalid-navigation-frame');
  const value = Buffer.allocUnsafe(body.length + 4);
  value.writeUInt32LE(body.length);
  body.copy(value, 4);
  return value;
}

// Only one fixed navigation operation is exposed. The phone cannot supply a
// tool name, caller context, prompt, arbitrary URL, or an executable.
async function navigateDesktopThread(id, { discover = discoverNavigationEndpoint, timeoutMs = 5000 } = {}) {
  validateThreadId(id);
  const endpoint = discover();
  if (!endpoint) return false; // Older desktop builds can still use the OS handler.
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = Buffer.alloc(0), stage = 'catalog', finished = false;
    const timer = setTimeout(() => finish(new Error('desktop-navigation-timeout')), timeoutMs);
    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(result);
    }
    socket.once('error', () => finish(new Error('desktop-navigation-disconnected')));
    socket.once('close', () => finish(new Error('desktop-navigation-disconnected')));
    socket.once('connect', () => {
      if (discover() !== endpoint) return finish(new Error('desktop-navigation-endpoint-changed'));
      socket.write(frame({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { threadStartKind: 'all' } }));
    });
    socket.on('data', chunk => {
      if (finished) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && !finished) {
        const length = buffer.readUInt32LE(0);
        if (!length || length > MAX_FRAME) return finish(new Error('invalid-navigation-frame'));
        if (buffer.length < length + 4) return;
        let reply;
        try { reply = JSON.parse(buffer.subarray(4, length + 4).toString()); }
        catch { return finish(new Error('invalid-navigation-response')); }
        buffer = buffer.subarray(length + 4);
        if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.jsonrpc !== '2.0' ||
            reply.id !== (stage === 'catalog' ? 1 : 2) || Object.hasOwn(reply, 'error')) {
          return finish(new Error('desktop-navigation-rejected'));
        }
        if (stage === 'catalog') {
          if (!Array.isArray(reply.result?.tools)) return finish(new Error('invalid-navigation-catalog'));
          const supported = reply.result.tools.some(tool => tool?.namespace === 'codex_app' && tool.name === 'navigate_to_codex_page');
          if (!supported) return finish(null, false);
          stage = 'navigation';
          const operation = 'mobile-open-' + randomUUID();
          socket.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
            arguments: { threadId: id }, callerSource: 'codex', callId: operation,
            hostId: 'local', namespace: 'codex_app', threadId: id,
            tool: 'navigate_to_codex_page', turnId: operation,
          } }));
        } else {
          const result = reply.result;
          if (result?.success !== true || !Array.isArray(result.contentItems)) return finish(new Error('desktop-navigation-not-confirmed'));
          const confirmed = result.contentItems.some(item => {
            if (item?.type !== 'inputText' || typeof item.text !== 'string') return false;
            try { return JSON.parse(item.text)?.navigated === true; } catch { return false; }
          });
          finish(confirmed ? null : new Error('desktop-navigation-not-confirmed'), true);
        }
      }
    });
  });
}

module.exports = { discoverNavigationEndpoint, navigateDesktopThread };
