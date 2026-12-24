'use strict';
// The desktop protocol remains the only writer to existing conversations.
// Only explicit start/fork operations can create a local, bridge-owned thread.
// No thread/resume, file rewriting, model, provider or permission overrides.
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { DesktopIpcClient, validateThreadId } = require('../desktop-bridge/ipc-client.cjs');
const { projectDirectory, CreationError } = require('../desktop-bridge/thread-creator.cjs');
const { ASYNC_METHOD, asyncRequests, replyText } = require('../desktop-bridge/async-questions.cjs');
const { samePath } = require('../desktop-bridge/platform.cjs');

class Worker {
  constructor({ binary, codexHome, cwd, spawnProcess = spawn, changed, ended }) {
    this.owner = randomUUID();
    this.state = { cwd, threadRuntimeStatus: { type: 'idle' }, turns: [], requests: [] };
    this.changed = changed;
    this.ended = ended;
    this.pending = new Map();
    this.sequence = 0;
    const child = this.child = spawnProcess(binary, ['app-server', '--listen', 'stdio://'], {
      cwd, env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    for (const stream of [child, child.stdin, child.stdout]) stream.on('error', () => this.close());
    child.once('close', () => this.close());
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.closed) return;
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return this.close();
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try { this.receive(JSON.parse(line)); } catch { this.close(); return; }
      }
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(Error('app-server-closed')); }
    this.pending.clear();
    this.child.stdin.end();
    if (this.child.exitCode === null) {
      const timer = setTimeout(() => this.child.kill(), 2000);
      timer.unref();
      this.child.once('exit', () => clearTimeout(timer));
    }
    this.ended(this);
  }
  write(message) {
    if (this.closed || !this.child.stdin.writable) throw Error('app-server-closed');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('app-server-timeout'));
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  async create(projectId, source) {
    await this.call('initialize', { clientInfo: { name: 'codex-remote-windows', version: '0.5.9' },
      capabilities: { experimentalApi: true, requestAttestation: false } });
    this.write({ method: 'initialized', params: {} });
    const { cwd } = this.state;
    const result = source ? await this.call('thread/fork', {
      threadId: validateThreadId(source), cwd, ephemeral: false, excludeTurns: true, deferGoalContinuation: true,
    }) : await this.call('thread/start', { cwd, ephemeral: false, projectId });
    const thread = result?.thread;
    const id = validateThreadId(thread?.id);
    if (id === source || thread.ephemeral !== false || !samePath(thread.cwd, cwd) ||
        (source ? thread.forkedFromId !== source : (thread.projectId ?? null) !== projectId))
      throw Error('unexpected-thread');
    this.state.id = id;
    this.settings = { model: result.model, modelProvider: result.modelProvider, reasoningEffort: result.reasoningEffort ?? null };
    await this.call('thread/name/set', { threadId: id, name: source ? '手机分支' : '手机新会话' });
    if (source) {
      // Windows Codex may store fork ancestry by reference. Ask Codex for the
      // branch's own saved page; never read later turns from the source.
      try {
        const page = await this.call('thread/turns/list', { threadId: id, sortDirection: 'desc', limit: 8, itemsView: 'summary', deferImages: true });
        this.state.inherited = page.data.slice().reverse().map(turn => {
          const projected = { items: [] };
          for (const item of turn.items || []) this.addItem(projected, item);
          return projected;
        });
      } catch { /* The saved branch remains usable on older app servers. */ }
    }
    return { threadId: id, cwd };
  }
  receive(message) {
    const { id, method, params: p } = message;
    if (id != null && !method) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error || !Object.hasOwn(message, 'result')) pending.reject(Error('app-server-request-rejected'));
      else pending.resolve(message.result);
      return;
    }
    const state = this.state;
    if (id != null) {
      if (state.id && p?.threadId === state.id && ['item/commandExecution/requestApproval',
        'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(method)) {
        state.requests.push({ id, method, params: p });
        this.changed(state.id);
      } else this.write({ id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    if (!state.id || p?.threadId !== state.id) return;
    if (method === 'turn/started' || method === 'turn/completed') this.turn(p.turn);
    else if (method === 'serverRequest/resolved') state.requests = state.requests.filter(r => r.id !== p.requestId);
    else if (method === 'thread/closed') return this.close();
    else {
      const turn = state.turns.find(t => t.turnId === p.turnId);
      if (!turn) return;
      if (method === 'item/started' || method === 'item/completed') this.addItem(turn, p.item);
      else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        const item = turn.items.find(value => value.id === p.itemId && value.type === 'agentMessage');
        if (item) item.text = (item.text || '') + p.delta;
      } else return;
    }
    this.changed(state.id);
  }
  addItem(turn, item) {
    if (!['userMessage', 'agentMessage'].includes(item?.type) || typeof item.id !== 'string') return;
    const existing = turn.items.findIndex(value => value.id === item.id);
    if (existing >= 0) turn.items[existing] = item;
    else turn.items.push(item);
  }
  turn(data) {
    const turnId = validateThreadId(data.id);
    const state = this.state;
    let turn = state.turns.find(value => value.turnId === turnId);
    if (turn && turn.status !== 'inProgress' && data.status === 'inProgress') return;
    if (!turn) {
      turn = { turnId, items: [] };
      state.turns.push(turn);
      if (state.turns.length > 2) state.turns.shift();
    }
    turn.status = data.status;
    for (const item of data.items || []) this.addItem(turn, item);
    if (data.status !== 'inProgress') state.requests = state.requests.filter(r => r.params.turnId !== turnId);
    state.threadRuntimeStatus.type = state.turns.at(-1).status === 'inProgress' ? 'active' : 'idle';
    state.failed = state.turns.at(-1).status === 'failed';
  }
  check(options, turn = false) {
    if (this.closed || options.expectedOwnerClientId !== this.owner) throw Error('desktop-owner-changed');
    if (turn && (!options.expectedTurnId || this.state.turns.at(-1)?.turnId !== options.expectedTurnId ||
        this.state.threadRuntimeStatus.type !== 'active')) throw Error('desktop-active-turn-changed');
  }
  async send(text, options, steer) {
    this.check(options, steer);
    if (!steer && (this.state.threadRuntimeStatus.type === 'active' || this.sending)) throw Error('desktop-turn-already-active');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) throw Error('invalid-user-message');
    const params = { threadId: this.state.id, clientUserMessageId: validateThreadId(options.clientUserMessageId),
      input: [{ type: 'text', text, text_elements: [] }] };
    this.sending = true;
    try {
      if (steer) return await this.call('turn/steer', { ...params, expectedTurnId: options.expectedTurnId });
      const result = await this.call('turn/start', params);
      this.turn(result.turn);
      this.changed(this.state.id);
      return result;
    } finally { this.sending = false; }
  }
  respond(options, approval) {
    this.check(options);
    if (!approval && options.method === ASYNC_METHOD) {
      const request = asyncRequests(this.state).find(r => r.id === options.requestId);
      if (!request || JSON.stringify(request.questions) !== JSON.stringify(options.expectedQuestions))
        throw Error('desktop-request-no-longer-pending');
      const answers = request.questions.map(question => {
        const values = options.answers?.[question.id];
        if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== 'string' || !values[0].trim())
          throw Error('invalid-desktop-answer');
        return { questionItemId: question.id, question: question.question, answer: values[0] };
      });
      return this.send(replyText(answers), { ...options, expectedTurnId: request.turnId }, true);
    }
    const index = this.state.requests.findIndex(r => r.id === options.requestId);
    const request = this.state.requests[index];
    if (!request) throw Error('desktop-request-no-longer-pending');
    let result;
    if (approval) {
      if (options.method !== request.method || !['accept', 'decline'].includes(options.decision) ||
          !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method) ||
          (request.method === 'item/fileChange/requestApproval' && options.decision !== 'decline') ||
          (request.params.availableDecisions && !request.params.availableDecisions.includes(options.decision)))
        throw Error('unsupported-desktop-approval');
      result = { decision: options.decision };
    } else {
      if (request.method !== 'item/tool/requestUserInput' || !Array.isArray(request.params.questions)) throw Error('unsupported-desktop-questions');
      const answers = Object.create(null);
      for (const q of request.params.questions) {
        const value = options.answers?.[q.id];
        if (q.isSecret || !Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string' || !value[0].trim() ||
            (q.options?.length && !q.isOther && !q.options.some(choice => choice.label === value[0]))) throw Error('invalid-desktop-answer');
        answers[q.id] = { answers: value };
      }
      result = { answers };
    }
    this.write({ id: request.id, result });
    this.state.requests.splice(index, 1);
    this.changed(this.state.id);
  }
}

class WindowsThreads extends DesktopIpcClient {
  constructor(options) {
    super(options);
    this.options = options;
    this.workers = new Map();
    this.starting = 0;
  }
  async create(cwd, { projectId = null, source = null } = {}) {
    if (!this.allowUserActions || this.closed || this.starting)
      throw new CreationError(409, 'creation_unavailable', '当前不能新建会话，请稍后再试。');
    if (this.workers.size >= 8)
      throw new CreationError(409, 'creation_unavailable', '已有 8 个独立会话。请先完成任务再重启服务，或继续使用已打开的会话。');
    this.starting++;
    let worker;
    try {
      cwd = await projectDirectory(cwd);
      worker = new Worker({ ...this.options, cwd, changed: conversationId => this.emit('state', { conversationId }),
        ended: w => { this.workers.delete(w.state.id); this.emit('disconnected'); } });
      const result = await worker.create(projectId, source);
      if (this.closed || worker.closed) throw Error('app-server-closed');
      this.workers.set(result.threadId, worker);
      return result;
    } catch (error) {
      worker?.close();
      if (error instanceof CreationError) throw error;
      throw new CreationError(503, 'creation_unavailable', '本机 Codex 未确认新会话，请刷新列表核对。');
    } finally { this.starting--; }
  }
  ownsThread(id) { return this.workers.has(id); }
  async discoverOwner(id) {
    const worker = this.workers.get(id);
    if (worker) return { ownerClientId: worker.owner, supportsUntrustedAppInput: true };
    if (this.options.independentOnly) throw Error('desktop-ipc-unavailable');
    return super.discoverOwner(id);
  }
  async readSnapshot(id, options) {
    return this.workers.has(id) ? structuredClone(this.workers.get(id).state) : super.readSnapshot(id, options);
  }
  async subscribe(id) { return this.workers.has(id) ? { close() {} } : super.subscribe(id); }
  async readModelSettings(id, options = {}) {
    const worker = this.workers.get(id);
    if (!worker) return super.readModelSettings(id, options);
    if (options.expectedOwnerClientId) worker.check(options);
    return worker.settings;
  }
  async startTurnFromUser(id, text, options) {
    return this.workers.has(id) ? this.workers.get(id).send(text, options, false) : super.startTurnFromUser(id, text, options);
  }
  async steerTurnFromUser(id, text, options) {
    return this.workers.has(id) ? this.workers.get(id).send(text, options, true) : super.steerTurnFromUser(id, text, options);
  }
  async interruptFromUser(id, options) {
    const worker = this.workers.get(id);
    if (!worker) return super.interruptFromUser(id, options);
    worker.check(options, true);
    await worker.call('turn/interrupt', { threadId: id, turnId: options.expectedTurnId });
    return { ok: true, interruptedTurnId: options.expectedTurnId };
  }
  async approveFromUser(id, options) {
    return this.workers.has(id) ? this.workers.get(id).respond(options, true) : super.approveFromUser(id, options);
  }
  async answerQuestionsFromUser(id, options) {
    return this.workers.has(id) ? this.workers.get(id).respond(options, false) : super.answerQuestionsFromUser(id, options);
  }
  close() {
    for (const worker of this.workers.values()) worker.close();
    super.close();
  }
}
module.exports = { WindowsThreads };
