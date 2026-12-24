'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { createInterface } = require('node:readline');
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function psEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  return env;
}

function connectPipe(helper = path.join(__dirname, 'pipe.ps1')) {
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', '& $env:HAPI_PIPE_HELPER'], {
    env: psEnv({ HAPI_PIPE_HELPER: helper }),
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const lines = createInterface({ input: child.stderr });
  lines.once('line', line => {
    if (line === 'READY') socket.emit('connect');
    else socket.destroy(new Error('unverified-desktop-ipc'));
  });
  child.once('error', () => socket.destroy(new Error('desktop-pipe-helper-unavailable')));
  child.once('exit', () => { if (!socket.destroyed) socket.destroy(new Error('desktop-ipc-disconnected')); });
  socket.once('close', () => { lines.close(); if (child.exitCode === null) child.kill(); });
  return socket;
}
module.exports = { connectPipe, powershell, psEnv };
