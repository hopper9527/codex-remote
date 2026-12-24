'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { localPath, samePath } = require('./platform.cjs');
const { spawn } = require('node:child_process');
const { validateThreadId } = require('./ipc-client.cjs');

class CreationError extends Error {
  constructor(statusCode, code, message) { super(message); this.statusCode = statusCode; this.code = code; }
}

async function projectDirectory(cwd) {
  if (typeof cwd !== 'string' || !cwd || cwd.length > 4096 || !localPath(cwd) || /[\x00-\x1f\x7f]/.test(cwd)) {
    throw new CreationError(400, 'invalid_directory', '请填写电脑上的绝对目录。');
  }
  try {
    const canonical = await fs.realpath(localPath(cwd));
    if (!(await fs.stat(canonical)).isDirectory()) throw new Error();
    await fs.access(canonical, fs.constants.R_OK | fs.constants.X_OK);
    return canonical;
  } catch { throw new CreationError(400, 'invalid_directory', '电脑上找不到该目录，或当前用户无法访问。'); }
}

// This short-lived process creates NEW empty threads only. It never resumes
// existing work, starts a turn, sends a prompt, or changes model/permissions.
// After its stdin closes, the existing desktop opens the saved thread.
class ThreadCreator {
  constructor({ codexHome, binary = '/usr/lib/chatgpt/resources/codex', spawnProcess = spawn, timeoutMs = 22000 } = {}) {
    this.codexHome = codexHome;
    this.binary = binary;
    this.spawnProcess = spawnProcess;
    this.timeoutMs = timeoutMs;
    this.busy = false;
  }

  async create(inputCwd, { projectId = null } = {}) {
    if (projectId !== null && (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)))
      throw new CreationError(400, 'invalid_project', '项目标识无效，请刷新项目列表。');
    if (this.busy) throw new CreationError(409, 'creation_in_progress', '正在创建会话，请稍候查看列表。');
    const cwd = await projectDirectory(inputCwd);
    if (this.busy) throw new CreationError(409, 'creation_in_progress', '正在创建会话，请稍候查看列表。');
    this.busy = true;
    let child;
    let dispatched = false;
    let completed = false;
    let buffer = '';
    let sequence = 0;
    const pending = new Map();
    let timer;
    let grace;
    let terminalError = null;
    let shuttingDown = false;
    let rejectFatal;
    const fatal = new Promise((_resolve, reject) => { rejectFatal = reject; });
    // A close/error can arrive in the gap between RPCs. Keep its rejection
    // observed until the next operation races it or checks terminalError.
    fatal.catch(() => {});
    const kill = signal => { try { child?.kill(signal); } catch { /* Best effort after transport failure. */ } };
    const failure = () => {
      if (terminalError) return;
      terminalError = new Error('creator-transport-closed');
      for (const { reject } of pending.values()) reject(terminalError);
      pending.clear();
      rejectFatal(terminalError);
    };
    try {
      child = this.spawnProcess(this.binary, ['app-server', '--listen', 'stdio://'], {
        cwd, env: { ...process.env, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) },
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.on('error', failure);
      child.on('close', () => { if (!shuttingDown) failure(); });
      child.stdin.on('error', failure);
      child.stdout.on('error', failure);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (terminalError) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) { failure(); kill('SIGKILL'); return; }
        let at;
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          let message;
          try { message = JSON.parse(line); } catch { failure(); kill('SIGKILL'); return; }
          if (!message || typeof message !== 'object' || Array.isArray(message)) {
            failure(); kill('SIGKILL'); return;
          }
          if (!Object.hasOwn(message, 'id')) {
            if (typeof message.method === 'string') continue; // Server notification.
            failure(); kill('SIGKILL'); return;
          }
          if (!(Number.isSafeInteger(message.id) || (typeof message.id === 'string' && message.id.length > 0))) {
            failure(); kill('SIGKILL'); return;
          }
          const operation = pending.get(message.id);
          if (!operation) continue;
          if (Object.hasOwn(message, 'error') === Object.hasOwn(message, 'result')) {
            failure(); kill('SIGKILL'); return;
          }
          pending.delete(message.id);
          if (Object.hasOwn(message, 'error')) operation.reject(new Error('creator-rpc-rejected'));
          else operation.resolve(message.result);
        }
      });
      const write = message => new Promise((resolve, reject) => {
        if (terminalError) return reject(terminalError);
        try {
          child.stdin.write(JSON.stringify(message) + '\n', error => {
            if (error) { failure(); reject(terminalError); } else resolve();
          });
        } catch { failure(); reject(terminalError); }
      });
      const request = (method, params) => new Promise((resolve, reject) => {
        if (terminalError) return reject(terminalError);
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        write({ id, method, params }).catch(failure);
      });
      timer = setTimeout(() => { failure(); kill('SIGKILL'); }, this.timeoutMs);
      timer.unref?.();
      const initialized = await request('initialize', { clientInfo: { name: 'codex-remote-thread-creator', version: '0.4.1' },
        capabilities: { experimentalApi: true, requestAttestation: false } });
      if (!initialized || typeof initialized !== 'object' || Array.isArray(initialized)) throw new Error('invalid-initialize-result');
      await Promise.race([write({ method: 'initialized', params: {} }), fatal]);
      dispatched = true;
      const result = await request('thread/start', { cwd, ephemeral: false, projectId });
      if (!result?.thread || result.thread.ephemeral !== false || !samePath(result.thread.cwd, cwd) ||
          (result.thread.projectId ?? null) !== projectId) throw new Error('invalid-created-thread');
      validateThreadId(result.thread.id);
      const threadId = result.thread.id;
      // Empty saved threads are materialized by metadata, not by a model turn.
      // Naming it makes the new conversation persist in the official store
      // before the creating app-server releases ownership.
      await request('thread/name/set', { threadId, name: '新会话' });
      // EOF asks the creating app-server to release ownership before the
      // desktop is invited to load this new empty thread.
      shuttingDown = true;
      child.stdin.end();
      grace = setTimeout(() => kill('SIGTERM'), 1500); grace.unref?.();
      // The same total deadline also covers shutdown. Killing a process does
      // not itself prove it emitted close or released thread ownership.
      await Promise.race([closed, fatal]);
      completed = true;
      return { threadId, cwd };
    } catch {
      throw new CreationError(dispatched ? 504 : 503, dispatched ? 'result_unknown' : 'creation_unavailable',
        dispatched ? '新建结果未确认，请先刷新列表核对，避免重复创建。' : '暂时无法启动新会话，请确认电脑上的 Codex 安装完整。');
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      if (child && !completed) { child.stdin?.destroy(); kill('SIGKILL'); }
      this.busy = false;
    }
  }
}

module.exports = { ThreadCreator, projectDirectory, CreationError };
