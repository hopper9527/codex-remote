'use strict';

const os = require('node:os');
const { spawn } = require('node:child_process');
const { validateThreadId } = require('./ipc-client.cjs');

class ManagementError extends Error {
  constructor(statusCode, code, message) { super(message); this.statusCode = statusCode; this.code = code; }
}

// Explicit deletion only. The caller authenticates and checks the user's
// selected thread and current activity first. This process does not resume a
// thread, take ownership, archive as a substitute, or start a model turn.
class ThreadManager {
  constructor({ codexHome, binary = '/usr/lib/chatgpt/resources/codex', spawnProcess = spawn, timeoutMs = 22000 } = {}) {
    this.codexHome = codexHome;
    this.binary = binary;
    this.spawnProcess = spawnProcess;
    this.timeoutMs = timeoutMs;
    this.busy = false;
  }

  async delete(threadId) {
    try { validateThreadId(threadId); }
    catch { throw new ManagementError(400, 'invalid_thread_id', '会话标识无效，请刷新列表。'); }
    if (this.busy) throw new ManagementError(409, 'management_in_progress', '上一项会话操作仍在处理，请稍后查看。');
    this.busy = true;
    let child, timer, grace, buffer = '', sequence = 0;
    let dispatched = false, completed = false, shuttingDown = false, terminalError = null, rejectFatal;
    const pending = new Map();
    const fatal = new Promise((_resolve, reject) => { rejectFatal = reject; });
    fatal.catch(() => {});
    const kill = signal => { try { child?.kill(signal); } catch { /* Best effort after transport failure. */ } };
    const failure = () => {
      if (terminalError) return;
      terminalError = new Error('management-transport-closed');
      for (const { reject } of pending.values()) reject(terminalError);
      pending.clear(); rejectFatal(terminalError);
    };
    try {
      child = this.spawnProcess(this.binary, ['app-server', '--listen', 'stdio://'], {
        cwd: this.codexHome || os.homedir(),
        env: { ...process.env, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) },
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.on('error', failure);
      child.on('close', () => { if (!shuttingDown) failure(); });
      child.stdin.on('error', failure); child.stdout.on('error', failure);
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
          if (!message || typeof message !== 'object' || Array.isArray(message)) { failure(); kill('SIGKILL'); return; }
          if (!Object.hasOwn(message, 'id')) {
            if (typeof message.method === 'string') continue;
            failure(); kill('SIGKILL'); return;
          }
          if (!(Number.isSafeInteger(message.id) || (typeof message.id === 'string' && message.id.length > 0))) { failure(); kill('SIGKILL'); return; }
          const operation = pending.get(message.id);
          if (!operation) continue;
          if (Object.hasOwn(message, 'error') === Object.hasOwn(message, 'result')) { failure(); kill('SIGKILL'); return; }
          pending.delete(message.id);
          if (Object.hasOwn(message, 'error')) operation.reject(new Error('management-rpc-rejected'));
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
        const id = ++sequence; pending.set(id, { resolve, reject });
        write({ id, method, params }).catch(failure);
      });
      timer = setTimeout(() => { failure(); kill('SIGKILL'); }, this.timeoutMs); timer.unref?.();
      const initialized = await request('initialize', { clientInfo: { name: 'codex-remote-thread-manager', version: '0.4.2' },
        capabilities: { experimentalApi: true, requestAttestation: false } });
      if (!initialized || typeof initialized !== 'object' || Array.isArray(initialized)) throw new Error('invalid-initialize-result');
      await Promise.race([write({ method: 'initialized', params: {} }), fatal]);
      dispatched = true;
      const result = await request('thread/delete', { threadId });
      if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length) throw new Error('invalid-delete-result');
      shuttingDown = true; child.stdin.end();
      grace = setTimeout(() => kill('SIGTERM'), 1500); grace.unref?.();
      await Promise.race([closed, fatal]);
      completed = true;
      return { deleted: true };
    } catch {
      throw new ManagementError(dispatched ? 504 : 503, dispatched ? 'result_unknown' : 'management_unavailable',
        dispatched ? '删除结果尚未确认，请先刷新列表核对，避免重复操作。' : '暂时无法连接电脑的会话管理服务，请稍后再试。');
    } finally {
      clearTimeout(timer); clearTimeout(grace);
      if (child && !completed) { child.stdin?.destroy(); kill('SIGKILL'); }
      this.busy = false;
    }
  }
}

module.exports = { ThreadManager, ManagementError };
