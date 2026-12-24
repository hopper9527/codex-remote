'use strict';

// This client only follows the existing desktop owner. User actions are opt-in
// and delegate to that owner; it never resumes a thread, registers an owner,
// starts another app-server, or edits Codex storage.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ASYNC_METHOD, asyncRequests, replyText } = require('./async-questions.cjs');

const MAX_FRAME = 256 * 1024 * 1024;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateThreadId(id) {
  if (typeof id !== 'string' || !THREAD_ID.test(id)) throw new Error('invalid-thread-id');
  return id;
}

function applyPatches(state, patches) {
  let result = structuredClone(state);
  for (const patch of patches ?? []) {
    if (!['add', 'remove', 'replace'].includes(patch.op) || !Array.isArray(patch.path)) {
      throw new Error('unsupported-desktop-patch');
    }
    if (patch.path.some(key => FORBIDDEN_KEYS.has(String(key)))) throw new Error('unsafe-desktop-patch');
    if (patch.path.length === 0) {
      if (patch.op === 'remove') throw new Error('invalid-root-patch');
      result = structuredClone(patch.value);
      continue;
    }
    let target = result;
    for (const key of patch.path.slice(0, -1)) {
      if (target == null || typeof target !== 'object' || !Object.hasOwn(target, key)) {
        throw new Error('missing-desktop-patch-target');
      }
      target = target[key];
    }
    const key = patch.path.at(-1);
    if (target == null || typeof target !== 'object') throw new Error('invalid-desktop-patch-target');
    if (Array.isArray(target)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index > target.length) throw new Error('invalid-array-patch');
      if (patch.op === 'remove') target.splice(index, 1);
      else if (patch.op === 'add') target.splice(index, 0, structuredClone(patch.value));
      else target[index] = structuredClone(patch.value);
    } else if (patch.op === 'remove') delete target[key];
    else target[key] = structuredClone(patch.value);
  }
  return result;
}

class DesktopIpcClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.socketPath = options.socketPath ?? path.join(options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'ipc', 'ipc.sock');
    this.transport = options.transport ?? (process.platform === 'win32' ? require('../windows-deployment/transport.cjs').connectPipe : null);
    this.retryAfter = 0;
    this.clientType = options.clientType ?? 'hapi-desktop-reader';
    this.allowUserActions = options.allowUserActions === true;
    this.timeoutMs = options.timeoutMs ?? 6000;
    this.clientId = 'initializing-client';
    this.socket = null;
    this.pending = new Map();
    this.subscriptions = new Map();
    this.buffer = Buffer.alloc(0);
    this.connecting = null;
    this.closed = false;
  }

  async connect() {
    if (this.closed) throw new Error('desktop-reader-closed');
    if (this.clientId !== 'initializing-client' && this.socket?.writable) return this;
    if (this.connecting) return this.connecting;
    if (Date.now() < this.retryAfter) throw new Error('desktop-ipc-unavailable');
    this.connecting = this.#connect();
    try { return await this.connecting; }
    catch (error) {
      this.socket?.destroy();
      if (this.transport) this.retryAfter = Date.now() + 5000;
      throw error;
    } finally { this.connecting = null; }
  }

  #unixSocket() {
    const directory = fs.lstatSync(path.dirname(this.socketPath));
    const endpoint = fs.lstatSync(this.socketPath);
    const uid = process.getuid?.();
    if (uid == null || directory.uid !== uid || endpoint.uid !== uid || !directory.isDirectory() || !endpoint.isSocket() || (directory.mode & 0o077) || (endpoint.mode & 0o077)) {
      throw new Error('unsafe-desktop-ipc-permissions');
    }
    return net.createConnection({ path: this.socketPath });
  }

  async #connect() {
    const socket = this.transport ? this.transport() : this.#unixSocket();
    this.socket = socket;
    socket.on('data', chunk => { if (this.socket === socket) this.#receive(chunk); });
    socket.on('error', () => this.emit('connection-error', new Error('desktop-ipc-connection-error')));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.clientId = 'initializing-client';
      this.buffer = Buffer.alloc(0);
      this.subscriptions.clear();
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('desktop-ipc-disconnected'));
      }
      this.pending.clear();
      this.emit('disconnected');
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('desktop-ipc-connect-timeout')); }, this.timeoutMs);
      const fail = () => { clearTimeout(timer); reject(new Error('desktop-ipc-connect-failed')); };
      socket.once('close', fail);
      socket.once('error', fail);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('close', fail);
        socket.off('error', fail);
        resolve();
      });
    });
    const response = await this.#request('initialize', 0, { clientType: this.clientType });
    if (typeof response.result?.clientId !== 'string') throw new Error('invalid-desktop-initialize-response');
    this.clientId = response.result.clientId;
    return this;
  }

  #send(message) {
    if (!this.socket?.writable) throw new Error('desktop-ipc-not-connected');
    const body = Buffer.from(JSON.stringify(message));
    if (body.length === 0 || body.length > MAX_FRAME) throw new Error('desktop-ipc-frame-too-large');
    const frame = Buffer.allocUnsafe(body.length + 4);
    frame.writeUInt32LE(body.length);
    body.copy(frame, 4);
    this.socket.write(frame);
  }

  #request(method, version, params, { targetClientId, timeoutMs = this.timeoutMs } = {}) {
    const requestId = randomUUID();
    const message = { type: 'request', requestId, sourceClientId: this.clientId, version, method, params, timeoutMs, ...(targetClientId ? { targetClientId } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('desktop-ipc-request-timeout')); }, timeoutMs + 250);
      this.pending.set(requestId, { resolve, reject, timer });
      try { this.#send(message); } catch (error) { clearTimeout(timer); this.pending.delete(requestId); reject(error); }
    });
  }

  #receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE(0);
      if (size === 0 || size > MAX_FRAME) { this.socket.destroy(); return; }
      if (this.buffer.length < size + 4) return;
      let message;
      try { message = JSON.parse(this.buffer.subarray(4, size + 4).toString()); }
      catch { this.socket.destroy(); return; }
      this.buffer = this.buffer.subarray(size + 4);
      this.#message(message);
    }
  }

  #message(message) {
    // A socket can deliver an already buffered discovery frame after end().
    // The reader has retired and must not write a reply into that socket.
    if (this.closed) return;
    if (message.type === 'client-discovery-request') {
      // Never volunteer to own or execute any request from the desktop.
      this.#send({ type: 'client-discovery-response', requestId: message.requestId, response: { canHandle: false } });
      return;
    }
    if (message.type === 'response') {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      clearTimeout(pending.timer);
      if (message.resultType === 'error') pending.reject(new Error(message.error ?? 'desktop-ipc-request-failed'));
      else pending.resolve(message);
      return;
    }
    if (message.type !== 'broadcast' || message.method !== 'thread-stream-state-changed' || message.version !== 11) return;
    if (message.targetClientIds && !message.targetClientIds.includes(this.clientId)) return;
    const params = message.params;
    const subscription = params?.hostId === 'local' ? this.subscriptions.get(params.conversationId) : null;
    if (!subscription || message.sourceClientId !== subscription.ownerClientId) return;
    const change = params.change;
    try {
      if (change?.type === 'snapshot') subscription.state = structuredClone(change.conversationState);
      else if (change?.type === 'patches' && subscription.state && change.baseRevision === subscription.revision) subscription.state = applyPatches(subscription.state, change.patches);
      else { this.#following(params.conversationId, subscription.ownerClientId, true); return; }
      subscription.revision = change.revision;
      this.emit('state', { conversationId: params.conversationId, ownerClientId: subscription.ownerClientId, revision: subscription.revision, state: subscription.state });
    } catch { this.#following(params.conversationId, subscription.ownerClientId, true); }
  }

  async discoverOwner(conversationId) {
    validateThreadId(conversationId);
    await this.connect();
    try {
      const response = await this.#request('thread-owner-discovery', 1, { hostId: 'local', conversationId });
      return { ownerClientId: response.handledByClientId, supportsUntrustedAppInput: response.result?.supportsUntrustedAppInput === true };
    } catch (error) { if (error.message === 'no-client-found') return null; throw error; }
  }

  #following(conversationId, ownerClientId, following) {
    this.#send({ type: 'broadcast', sourceClientId: this.clientId, version: 1, method: 'thread-stream-following-changed', params: { hostId: 'local', conversationId, following }, targetClientIds: [ownerClientId] });
  }

  async subscribe(conversationId) {
    validateThreadId(conversationId);
    await this.connect();
    const existing = this.subscriptions.get(conversationId);
    if (existing) { existing.references += 1; return this.#subscriptionHandle(conversationId, existing); }
    const owner = await this.discoverOwner(conversationId);
    if (!owner) throw new Error('desktop-thread-has-no-owner');
    const shared = this.subscriptions.get(conversationId);
    if (shared) { shared.references += 1; return this.#subscriptionHandle(conversationId, shared); }
    const subscription = { ...owner, state: null, revision: null, references: 1 };
    this.subscriptions.set(conversationId, subscription);
    this.#following(conversationId, owner.ownerClientId, true);
    return this.#subscriptionHandle(conversationId, subscription);
  }

  #subscriptionHandle(conversationId, subscription) {
    let closed = false;
    return {
      conversationId,
      ownerClientId: subscription.ownerClientId,
      getState: () => subscription.state,
      getRevision: () => subscription.revision,
      close: () => {
        if (closed) return;
        closed = true;
        if (--subscription.references > 0) return;
        if (this.subscriptions.get(conversationId) !== subscription) return;
        this.subscriptions.delete(conversationId);
        if (this.socket?.writable) this.#following(conversationId, subscription.ownerClientId, false);
      },
    };
  }

  #waitState(conversationId, predicate, timeoutMs, requireEvent = false) {
    const current = this.subscriptions.get(conversationId);
    if (!requireEvent && current?.state && predicate(current.revision)) return Promise.resolve(current.state);
    return new Promise((resolve, reject) => {
      const onState = event => { if (event.conversationId === conversationId && predicate(event.revision)) { cleanup(); resolve(event.state); } };
      const onClose = () => { cleanup(); reject(new Error('desktop-ipc-disconnected')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('desktop-snapshot-timeout')); }, timeoutMs);
      const cleanup = () => { clearTimeout(timer); this.off('state', onState); this.off('disconnected', onClose); };
      this.on('state', onState);
      this.on('disconnected', onClose);
    });
  }

  async readSnapshot(conversationId, { completeHistory = false, refresh = false, timeoutMs = this.timeoutMs } = {}) {
    const handle = await this.subscribe(conversationId);
    try {
      const ready = this.#waitState(conversationId, () => true, timeoutMs, refresh);
      if (refresh) this.#following(conversationId, handle.ownerClientId, true);
      await ready;
      if (completeHistory) return await this.loadCompleteHistory(conversationId, { timeoutMs });
      return handle.getState();
    } finally { handle.close(); }
  }

  async readModelSettings(conversationId, { expectedOwnerClientId } = {}) {
    validateThreadId(conversationId);
    const owner = await this.discoverOwner(conversationId);
    if (!owner) throw new Error('desktop-thread-has-no-owner');
    if (expectedOwnerClientId !== undefined && owner.ownerClientId !== expectedOwnerClientId) throw new Error('desktop-owner-changed');
    const response = await this.#request('thread-follower-read-model-settings', 1, { conversationId }, { targetClientId: owner.ownerClientId });
    if (expectedOwnerClientId !== undefined) {
      const after = await this.discoverOwner(conversationId);
      if (after?.ownerClientId !== expectedOwnerClientId) throw new Error('desktop-owner-changed');
    }
    return response.result?.settings ?? null;
  }

  async updateModelFromUser(conversationId, model, { expectedOwnerClientId, expectedModel, expectedEffort, effort } = {}) {
    const validModel = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value);
    const validEffort = value => value === null || (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value));
    if (!validModel(model) || !validModel(expectedModel) || !validEffort(effort) || !validEffort(expectedEffort)) throw new Error('invalid-model-settings');
    const { state, ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    if ((Array.isArray(state.requests) ? state.requests.length : Object.keys(state.requests || {}).length) || asyncRequests(state).length)
      throw new Error('desktop-model-settings-pending-input');
    // Model and effort only; the original owner atomically compares the old
    // values inside its settings-update queue. No activeTurnId means next turn.
    const response = await this.#request('thread-follower-update-thread-settings', 2, {
      conversationId, threadSettings: { model, effort },
      condition: { ifModelEquals: expectedModel, ifEffortEquals: expectedEffort },
    }, { targetClientId: ownerClientId });
    if (typeof response.result?.applied !== 'boolean') throw new Error('invalid-model-update-response');
    return { applied: response.result.applied };
  }

  async loadCompleteHistory(conversationId, { timeoutMs = 300000 } = {}) {
    validateThreadId(conversationId);
    const handle = await this.subscribe(conversationId);
    try {
      await this.#waitState(conversationId, () => true, Math.min(timeoutMs, this.timeoutMs));
      const response = await this.#request('thread-follower-load-complete-history', 1, { conversationId }, { targetClientId: handle.ownerClientId, timeoutMs });
      const revision = response.result?.revision;
      if (!Number.isInteger(revision)) throw new Error('invalid-complete-history-response');
      return await this.#waitState(conversationId, value => value >= revision, timeoutMs);
    } finally { handle.close(); }
  }

  async #userActionContext(conversationId, expectedOwnerClientId) {
    if (!this.allowUserActions) throw new Error('desktop-user-actions-disabled');
    validateThreadId(conversationId);
    if (typeof expectedOwnerClientId !== 'string' || !THREAD_ID.test(expectedOwnerClientId)) throw new Error('desktop-expected-owner-required');
    const state = await this.readSnapshot(conversationId, { refresh: true });
    const owner = await this.discoverOwner(conversationId);
    if (!owner || owner.ownerClientId !== expectedOwnerClientId) throw new Error('desktop-owner-changed');
    if (!owner.supportsUntrustedAppInput) throw new Error('desktop-owner-does-not-support-user-input');
    return { state, ownerClientId: owner.ownerClientId };
  }

  #userInput(text, clientUserMessageId) {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 65536) throw new Error('invalid-user-message');
    if (!THREAD_ID.test(clientUserMessageId)) throw new Error('invalid-user-message-id');
    return [{ type: 'text', text, text_elements: [] }];
  }

  async startTurnFromUser(conversationId, text, { expectedOwnerClientId, clientUserMessageId = randomUUID() } = {}) {
    const input = this.#userInput(text, clientUserMessageId);
    const { state, ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    if (state.threadRuntimeStatus?.type === 'active') throw new Error('desktop-turn-already-active');
    // No model, cwd, permissions, sandbox, or provider can be supplied by callers.
    // The desktop owner resolves those from this exact conversation's settings.
    const response = await this.#request('thread-follower-start-turn', 2, {
      conversationId,
      turnStart: {
        request: { threadId: conversationId, input, clientUserMessageId },
        context: { inheritThreadSettings: true },
      },
    }, { targetClientId: ownerClientId });
    return { result: response.result?.result, clientUserMessageId, ownerClientId };
  }

  async steerTurnFromUser(conversationId, text, { expectedOwnerClientId, expectedTurnId, clientUserMessageId = randomUUID() } = {}) {
    const input = this.#userInput(text, clientUserMessageId);
    const { state, ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    return this.#steerWithContext(conversationId, text, input, clientUserMessageId, expectedTurnId, state, ownerClientId);
  }

  async #steerWithContext(conversationId, text, input, clientUserMessageId, expectedTurnId, state, ownerClientId) {
    const history = state.turnHistory?.kind === 'canonical' ? state.turnHistory.history : null;
    const ordered = history?.islands?.flatMap(island => (island.entries || []).map(entry => history.entitiesByKey?.[entry.value]).filter(Boolean));
    const canonical = ordered?.length ? ordered : Object.values(history?.entitiesByKey || {});
    const turns = canonical.some(turn => typeof turn?.turnId === 'string') ? canonical : state.turns || [];
    const active = turns.findLast(turn => turn?.status === 'inProgress' && typeof turn.turnId === 'string');
    if (!THREAD_ID.test(expectedTurnId ?? '') || state.threadRuntimeStatus?.type !== 'active' || active?.turnId !== expectedTurnId) {
      throw new Error('desktop-active-turn-changed');
    }
    if (typeof state.cwd !== 'string' || !path.isAbsolute(state.cwd) || state.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(state.cwd))
      throw new Error('desktop-thread-cwd-unavailable');
    // The owner needs its ordinary draft restoration shape to render steering
    // input. It is derived only from this snapshot and this exact text; model,
    // permission, provider and workspace-root overrides are never constructed.
    const restoreMessage = { id: clientUserMessageId, text, cwd: state.cwd, createdAt: Date.now(),
      context: { prompt: text, addedFiles: [], fileAttachments: [], ideContext: null, imageAttachments: [], commentAttachments: [] } };
    // The desktop follower protocol has no atomic expectedTurnId for steering.
    // This preflight detects changes already visible in the snapshot; callers
    // must not automatically retry an ambiguous failure. The desktop owner
    // itself targets the currently active turn and handles its own turn race.
    const response = await this.#request('thread-follower-steer-turn', 1, { conversationId, input, clientUserMessageId, restoreMessage }, { targetClientId: ownerClientId });
    return { result: response.result?.result, clientUserMessageId, ownerClientId };
  }

  async interruptFromUser(conversationId, { expectedOwnerClientId, expectedTurnId } = {}) {
    if (!THREAD_ID.test(expectedTurnId ?? '')) throw new Error('desktop-expected-turn-required');
    const { ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    const response = await this.#request('thread-follower-interrupt-turn', 4, { conversationId, mode: 'user-stop', expectedTurnId }, { targetClientId: ownerClientId });
    return { ...(response.result ?? {}), ownerClientId };
  }

  #pendingRequest(state, requestId, method) {
    if (!((typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 300) || (typeof requestId === 'number' && Number.isSafeInteger(requestId)))) throw new Error('invalid-desktop-request-id');
    const request = state.requests?.find(value => value.id === requestId && value.method === method);
    if (!request || request.params?.threadId !== state.id) throw new Error('desktop-request-no-longer-pending');
    return request;
  }

  async approveFromUser(conversationId, { expectedOwnerClientId, requestId, method, decision } = {}) {
    const methods = {
      'item/commandExecution/requestApproval': 'thread-follower-command-approval-decision',
      'item/fileChange/requestApproval': 'thread-follower-file-approval-decision',
    };
    if (!Object.hasOwn(methods, method ?? '') || !['accept', 'decline'].includes(decision)) throw new Error('unsupported-desktop-approval');
    const { state, ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    const request = this.#pendingRequest(state, requestId, method);
    if (Array.isArray(request.params.availableDecisions) && !request.params.availableDecisions.includes(decision)) throw new Error('desktop-decision-not-available');
    // grantRoot is documented as a possible session-wide write grant. This
    // bridge only accepts individual approvals, never new persistent scopes.
    if (decision === 'accept' && method === 'item/fileChange/requestApproval' && request.params.grantRoot != null) throw new Error('desktop-session-scope-approval-not-supported');
    const response = await this.#request(methods[method], 1, { conversationId, requestId, decision }, { targetClientId: ownerClientId });
    return { ...(response.result ?? {}), ownerClientId };
  }

  async answerQuestionsFromUser(conversationId, { expectedOwnerClientId, requestId, answers, method, expectedQuestions, clientUserMessageId = randomUUID() } = {}) {
    const { state, ownerClientId } = await this.#userActionContext(conversationId, expectedOwnerClientId);
    if (method === ASYNC_METHOD) {
      const pending = asyncRequests(state).find(r => r.id === requestId);
      if (!pending || JSON.stringify(pending.questions) !== JSON.stringify(expectedQuestions)) throw new Error('desktop-request-no-longer-pending');
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length !== pending.questions.length) throw new Error('invalid-desktop-answers');
      const replies = pending.questions.map(q => {
        const value = Object.hasOwn(answers, q.id) ? answers[q.id] : null;
        if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string' || !value[0].trim()) throw new Error('invalid-desktop-answer');
        return { questionItemId: q.id, question: q.question, answer: value[0] };
      });
      const text = replyText(replies);
      const input = this.#userInput(text, clientUserMessageId);
      return this.#steerWithContext(conversationId, text, input, clientUserMessageId, pending.turnId, state, ownerClientId);
    }
    const request = this.#pendingRequest(state, requestId, 'item/tool/requestUserInput');
    const questions = request.params.questions;
    if (!Array.isArray(questions) || !questions.length || questions.length > 20 || questions.some(question => question.isSecret === true)) throw new Error('unsupported-desktop-questions');
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length !== questions.length) throw new Error('invalid-desktop-answers');
    const validated = Object.create(null);
    let totalBytes = 0;
    for (const question of questions) {
      const id = question.id;
      if (typeof id !== 'string' || FORBIDDEN_KEYS.has(id) || !Object.hasOwn(answers, id)) throw new Error('invalid-desktop-question-id');
      const value = answers[id];
      if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string' || !value[0].trim()) throw new Error('invalid-desktop-answer');
      totalBytes += Buffer.byteLength(value[0], 'utf8');
      if (totalBytes > 65536) throw new Error('desktop-answers-too-large');
      if (Array.isArray(question.options) && question.options.length && question.isOther !== true && !question.options.some(option => option.label === value[0])) throw new Error('desktop-answer-not-an-option');
      validated[id] = { answers: [value[0]] };
    }
    const response = await this.#request('thread-follower-submit-user-input', 1, { conversationId, requestId, response: { answers: validated } }, { targetClientId: ownerClientId });
    return { ...(response.result ?? {}), ownerClientId };
  }

  close() {
    this.closed = true;
    for (const [conversationId, subscription] of this.subscriptions) {
      if (this.socket?.writable) this.#following(conversationId, subscription.ownerClientId, false);
    }
    this.subscriptions.clear();
    if (this.transport) this.socket?.destroy(); else this.socket?.end();
  }
}

module.exports = { DesktopIpcClient, applyPatches, validateThreadId };
