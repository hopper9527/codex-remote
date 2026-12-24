'use strict';

const { spawn } = require('node:child_process');
const { projectDirectory } = require('./thread-creator.cjs');

class ModelCatalogError extends Error {
  constructor() {
    super('暂时无法读取电脑可用模型，请稍后刷新。');
    this.statusCode = 503;
    this.code = 'models_unavailable';
  }
}

const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value);
function providerId(value) {
  if (value === undefined || value === null || value === '') return 'openai';
  if (!identifier(value)) throw new Error('invalid-model-provider');
  return value;
}
const effortName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(value);
const label = (value, fallback, limit) => (typeof value === 'string' ? value : fallback).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit);
const copy = models => models.map(model => ({ ...model, efforts: [...model.efforts] }));

function projectModel(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-model');
  if (value.hidden === true || value.model === 'codex-auto-review' || value.modelSpecialty != null) return null;
  if (!identifier(value.model) || !Array.isArray(value.supportedReasoningEfforts) ||
      value.supportedReasoningEfforts.length === 0 || value.supportedReasoningEfforts.length > 32 ||
      !value.supportedReasoningEfforts.every(entry => entry && effortName(entry.reasoningEffort))) throw new Error('invalid-model');
  const efforts = [...new Set(value.supportedReasoningEfforts.map(entry => entry.reasoningEffort))];
  if (!efforts.includes(value.defaultReasoningEffort)) throw new Error('invalid-default-effort');
  return { id: value.model, name: label(value.displayName, value.model, 120) || value.model,
    description: label(value.description, '', 600), efforts, defaultEffort: value.defaultReasoningEffort };
}

// The official process is used for read-only catalogue discovery. It never
// starts/resumes a thread, updates config or dispatches a model turn.
class ModelCatalog {
  constructor({ codexHome, binary = '/usr/lib/chatgpt/resources/codex', spawnProcess = spawn,
    timeoutMs = 18000, now = Date.now, cacheMs = 60000 } = {}) {
    this.codexHome = codexHome;
    this.binary = binary;
    this.spawnProcess = spawnProcess;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.cacheMs = cacheMs;
    this.cache = new Map();
    this.inflight = new Map();
  }

  async list(inputCwd, { modelProvider } = {}) {
    let cwd, expectedProvider;
    try { cwd = await projectDirectory(inputCwd); expectedProvider = providerId(modelProvider); } catch { throw new ModelCatalogError(); }
    const key = JSON.stringify([cwd, expectedProvider]);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return copy(cached.models);
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.read(cwd, expectedProvider).then(models => {
        this.cache.delete(key);
        this.cache.set(key, { models, expiresAt: this.now() + this.cacheMs });
        if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value);
        return models;
      }).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return copy(await pending);
  }

  async read(cwd, expectedProvider = 'openai') {
    let child, timer, grace, sequence = 0, buffer = '', bytes = 0, shuttingDown = false, completed = false;
    let terminalError = null, rejectFatal;
    const pending = new Map();
    const fatal = new Promise((_resolve, reject) => { rejectFatal = reject; });
    fatal.catch(() => {});
    const kill = signal => { try { child?.kill(signal); } catch { /* Transport cleanup is best effort. */ } };
    const fail = () => {
      if (terminalError) return;
      terminalError = new Error('model-catalog-transport-failed');
      for (const operation of pending.values()) operation.reject(terminalError);
      pending.clear();
      rejectFatal(terminalError);
    };
    try {
      child = this.spawnProcess(this.binary, ['app-server', '--listen', 'stdio://'], {
        cwd, env: { ...process.env, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) },
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.on('error', fail);
      child.on('close', () => { if (!shuttingDown) fail(); });
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (terminalError) return;
        bytes += Buffer.byteLength(chunk);
        buffer += chunk;
        if (bytes > 8 * 1024 * 1024 || Buffer.byteLength(buffer) > 4 * 1024 * 1024) { fail(); kill('SIGKILL'); return; }
        let at;
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          let message;
          try { message = JSON.parse(line); } catch { fail(); kill('SIGKILL'); return; }
          if (!message || typeof message !== 'object' || Array.isArray(message)) { fail(); return; }
          if (!Object.hasOwn(message, 'id')) {
            if (typeof message.method === 'string') continue;
            fail(); return;
          }
          const operation = pending.get(message.id);
          if (!operation || Object.hasOwn(message, 'error') === Object.hasOwn(message, 'result')) { fail(); return; }
          pending.delete(message.id);
          if (Object.hasOwn(message, 'error')) operation.reject(new Error('catalog-rpc-rejected'));
          else operation.resolve(message.result);
        }
      });
      const write = message => new Promise((resolve, reject) => {
        if (terminalError) return reject(terminalError);
        try {
          child.stdin.write(JSON.stringify(message) + '\n', error => {
            if (error) { fail(); reject(terminalError); } else resolve();
          });
        } catch { fail(); reject(terminalError); }
      });
      const request = (method, params) => new Promise((resolve, reject) => {
        if (terminalError) return reject(terminalError);
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        write({ id, method, params }).catch(fail);
      });
      timer = setTimeout(() => { fail(); kill('SIGKILL'); }, this.timeoutMs);
      const initialized = await request('initialize', { clientInfo: { name: 'codex-remote-model-reader', version: '0.5.1' },
        capabilities: { experimentalApi: true, requestAttestation: false } });
      if (!initialized || typeof initialized !== 'object' || Array.isArray(initialized)) throw new Error('invalid-initialize');
      await Promise.race([write({ method: 'initialized', params: {} }), fatal]);
      // Resolve project layers in this same reader before accepting its model
      // catalogue. A different provider's models must never authorize a switch.
      const effective = await request('config/read', { cwd, includeLayers: false });
      if (!effective || !effective.config || typeof effective.config !== 'object' || Array.isArray(effective.config) ||
          providerId(effective.config.model_provider) !== expectedProvider) throw new Error('model-provider-mismatch');
      const models = new Map(), cursors = new Set();
      let cursor = null;
      for (let page = 0; ; page++) {
        if (page >= 10) throw new Error('catalog-too-many-pages');
        const result = await request('model/list', { includeHidden: false, cursor, limit: 100 });
        if (!result || !Array.isArray(result.data) || result.data.length > 100) throw new Error('invalid-catalog');
        for (const value of result.data) {
          const model = projectModel(value);
          if (model) models.set(model.id, model);
        }
        cursor = result.nextCursor;
        if (cursor == null) break;
        if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 4096 || cursors.has(cursor)) throw new Error('invalid-cursor');
        cursors.add(cursor);
      }
      if (models.size === 0) throw new Error('empty-catalog');
      shuttingDown = true;
      child.stdin.end();
      grace = setTimeout(() => kill('SIGTERM'), 1000);
      await Promise.race([closed, fatal]);
      completed = true;
      return [...models.values()];
    } catch { throw new ModelCatalogError(); }
    finally {
      clearTimeout(timer);
      clearTimeout(grace);
      if (child && !completed) { child.stdin?.destroy(); kill('SIGKILL'); }
    }
  }
}

module.exports = { ModelCatalog, ModelCatalogError };
