#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { AuthError, createAuthenticator } = require('./auth.cjs');
const { DesktopIpcClient, validateThreadId } = require('./ipc-client.cjs');
const { navigateDesktopThread, discoverNavigationEndpoint } = require('./desktop-navigator.cjs');
const { ThreadStore } = require('./thread-store.cjs');
const { textContent, isVisibleReply } = require('./thread-store.cjs');
const { ActionLedger } = require('./action-ledger.cjs');
const { ThreadCreator, projectDirectory, CreationError } = require('./thread-creator.cjs');
const { ThreadManager, ManagementError } = require('./thread-manager.cjs');
const { QueueStore, settingsFingerprint } = require('./queue-store.cjs');
const { ImageStore, ImageError } = require('./image-store.cjs');
const { ModelCatalog } = require('./model-catalog.cjs');
const { ModelUpdateStore } = require('./model-update-store.cjs');
const { WorkspaceStore, WorkspaceError } = require('./workspace-store.cjs');
const { ActivityFeed } = require('./activity-feed.cjs');
const { ThreadSync, waitForThreadChange } = require('./thread-sync.cjs');
const { environmentId: loadEnvironmentId, accountScope } = require('./environment.cjs');
const { ASYNC_METHOD, orderedTurns, asyncRequests, displayText, validQuestions } = require('./async-questions.cjs');

class BridgeError extends Error {
  constructor(status, code, message) { super(message); this.statusCode = status; this.code = code; }
}
function failure(status, code, message) { throw new BridgeError(status, code, message); }

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

async function readJson(req) {
  const chunks = []; let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 100000) failure(413, 'message_too_large', '消息过长，请缩短后发送。');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body;
  } catch { failure(400, 'invalid_json', '请求格式不正确。'); }
}

function pendingRequests(state) {
  const requests = Array.isArray(state?.requests) ? state.requests : Object.values(state?.requests || {});
  return requests.map(r => {
    const p = r.params || {};
    const base = { id: r.id, method: r.method, kind: 'unsupported', summary: '请在电脑上查看并确认此操作。', canAccept: false, canDecline: false };
    if (r.method === 'item/commandExecution/requestApproval') {
      const command = Array.isArray(p.command) ? p.command.join(' ') : p.command;
      const complete = typeof command === 'string' && command.length > 0 && command.length <= 16384;
      return { ...base, kind: 'command', summary: String(p.reason || '请求运行以下命令。').slice(0, 2000),
        command: typeof command === 'string' ? command.slice(0, 16384) : '', cwd: typeof p.cwd === 'string' ? p.cwd : '',
        canAccept: complete && (!Array.isArray(p.availableDecisions) || p.availableDecisions.includes('accept')),
        canDecline: !Array.isArray(p.availableDecisions) || p.availableDecisions.includes('decline') };
    }
    if (r.method === 'item/fileChange/requestApproval') {
      // A decision needs a complete diff. Until the bridge renders it, it can
      // decline but cannot approve a file change or persistent write scope.
      return { ...base, kind: 'file', summary: String(p.reason || '文件变更需要确认，请在电脑查看完整差异。').slice(0, 2000),
        canDecline: !Array.isArray(p.availableDecisions) || p.availableDecisions.includes('decline') };
    }
    if (r.method === 'item/tool/requestUserInput' && Array.isArray(p.questions) && p.questions.length > 0 &&
        p.questions.length <= 20 && p.questions.every(q => q.isSecret !== true && typeof q.id === 'string' &&
          !['__proto__', 'prototype', 'constructor'].includes(q.id))) {
      return { ...base, kind: 'questions', summary: '需要你补充以下信息。', questions: p.questions.map(q => ({
        id: q.id, header: String(q.header || ''), question: String(q.question || ''), isOther: q.isOther === true,
        options: Array.isArray(q.options) ? q.options.map(o => ({ label: String(o.label), description: String(o.description || '') })) : [],
      })) };
    }
    return base;
  }).concat(asyncRequests(state));
}

function desktopStatus(state) {
  if (!state) return 'offline';
  if (pendingRequests(state).length) return 'needsApproval';
  return state.threadRuntimeStatus?.type === 'active' ? 'running' : 'idle';
}

function activeTurnId(state) {
  if (state?.threadRuntimeStatus?.type !== 'active') return null;
  const turns = orderedTurns(state);
  const turn = turns.findLast(value => value?.status === 'inProgress' && typeof value.turnId === 'string');
  try { validateThreadId(turn?.turnId); return turn.turnId; } catch { return null; }
}

function hasUserMessage(state, requestId) {
  const turns = orderedTurns(state);
  return turns.some(turn => (turn.items || []).some(item =>
    (item.type === 'userMessage' && item.clientId === requestId) ||
    (item.type === 'steeringUserMessage' && item.status === 'accepted' && item.clientUserMessageId === requestId)));
}

function liveMessages(state) {
  const turns = orderedTurns(state);
  // Keep the most recent completed text visible while its rollout append is
  // still pending. Streaming and completion must use the same message IDs.
  const recent = turns.slice(-2);
  const visible = turns.filter(t => t?.status === 'inProgress' || recent.includes(t));
  return visible.flatMap(t => (t.items || []).flatMap(item => {
    if (!['userMessage', 'agentMessage'].includes(item.type)) return [];
    const role = item.type === 'agentMessage' ? 'assistant' : 'user';
    if (!isVisibleReply(role, item.phase, item.questions)) return [];
    const text = displayText(item.type === 'agentMessage' ? item.text : textContent(item.content), item.type === 'agentMessage' ? item.questions : null);
    const time = t.agentMessageCompletedAtMsById?.[item.id] ??
      (item.phase === 'final_answer' ? t.finalAssistantStartedAtMs : null);
    const timestamp = typeof time === 'number' && time > 0 && Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : null;
    return typeof text === 'string' && text ? [{ id: item.id, role,
      text, phase: role === 'assistant' && validQuestions(item.questions) ? 'question' : item.phase || null, timestamp }] : [];
  }));
}

function pendingFingerprint(request) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

async function openDesktopThread(id) {
  validateThreadId(id);
  if (process.platform === 'win32') {
    // The ID is a validated UUID. No shell, custom URI arguments or prompts.
    const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    return new Promise((resolve, reject) => {
      const child = require('node:child_process').spawn(file, ['codex://threads/' + id], { windowsHide: true, stdio: 'ignore' });
      child.once('error', () => reject(new BridgeError(503, 'open_failed', '无法在这台电脑上打开会话。')));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }
  try {
    if (await navigateDesktopThread(id, { discover: () => discoverNavigationEndpoint({
      onDiagnostic: value => console.log('Desktop navigation: ' + JSON.stringify(value)),
    }) })) return;
  } catch {
    failure(503, 'open_failed', '电脑内部导航暂不可用，请稍后重新连接。');
  }
  return new Promise((resolve, reject) => {
    // Registered desktop URL handler; no prompt, shell, CLI resume or new task.
    execFile('/usr/bin/xdg-open', ['codex://threads/' + id], { timeout: 8000, maxBuffer: 4096 }, error => {
      if (error) reject(new BridgeError(503, 'open_failed', '暂时无法在电脑打开会话。请确认 Codex 桌面端正在运行。'));
      else resolve();
    });
  });
}

function createBridge({ store, ipc, activityIpc = ipc, authenticate, pairing = null, openThread = openDesktopThread,
  publicDir = path.join(__dirname, 'public'), ledger = null, queue = null, creator = null, manager = null, catalog = null, modelUpdates = null, defaultCwd = os.homedir(), queueIntervalMs = 2000,
  openReadyTimeoutMs = 10000, openPollIntervalMs = 250, environmentId = randomUUID(), syncWaitMaxMs = 10000, now = Date.now } = {}) {
  const sync = new ThreadSync({ now });
  const hasLocal = creator === ipc && typeof ipc?.ownsThread === 'function';
  const local = id => hasLocal && ipc.ownsThread(id);
  const environment = identity => ({ environmentId, accountScope: accountScope(environmentId, identity), capabilities: ['thread-sync-v1', ...(hasLocal ? ['local-threads-v1'] : []), ...(ledger ? ['action-receipts-v1'] : [])] });
  const workspace = new WorkspaceStore();
  const activity = new ActivityFeed({ store, ipc: activityIpc, status: desktopStatus, pendingRequests, now });
  const owners = new Map();
  const controls = new Map();
  const submissions = new Map();
  const activeActions = new Set();
  const uncertainActions = new Map();
  const openings = new Map();
  const staticFiles = new Map();
  const images = new ImageStore({ extraRoots: store?.root ? [path.join(store.root, 'visualizations'), path.join(store.root, 'generated_images')] : [], now });
  for (const [url, name, mime] of [
    ['/desktop/', 'index.html', 'text/html; charset=utf-8'],
    ['/desktop/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/desktop/activity-model.js', 'activity-model.js', 'text/javascript; charset=utf-8'],
    ['/desktop/workbench.js', 'workbench.js', 'text/javascript; charset=utf-8'],
    ['/desktop/style.css', 'style.css', 'text/css; charset=utf-8'],
    ['/desktop/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
    ['/desktop/icon-192.png', 'icon-192.png', 'image/png'],
    ['/desktop/icon-512.png', 'icon-512.png', 'image/png'],
  ]) {
    const file = path.join(publicDir, name);
    if (fs.existsSync(file)) {
      let identity = fs.readFileSync(file);
      if (pairing && name === 'index.html') {
        identity = Buffer.from(identity.toString('utf8').replace('<html lang="zh-CN">', '<html lang="zh-CN" data-pairing="true">')
          .replace('返回 HAPI 首页', '连接状态').replace('先登录 HAPI', '请重新扫码')
          .replace('去 HAPI 首页登录', '查看连接状态').replace('已登录，重新连接', '重试'));
      }
      staticFiles.set(url, { identity, gzip: gzipSync(identity), mime });
    }
  }

  async function owner(id, force = false) {
    const cached = owners.get(id);
    if (!force && cached && cached.until > now()) return cached.value;
    let value; let known = true;
    try { value = await ipc.discoverOwner(id); }
    catch { value = null; known = false; }
    owners.set(id, { value, known, until: now() + 10000 });
    return value;
  }

  async function live(id) {
    const pendingModel = modelUpdates?.get(id);
    if (pendingModel && !uncertainActions.has(id)) uncertainActions.set(id, pendingModel);
    const currentOwner = await owner(id, true);
    if (!currentOwner) return { canControl: false, status: 'offline', pendingRequests: [], ownerClientId: null,
      deleteSafe: owners.get(id)?.known === true && !uncertainActions.has(id) && !(queue?.pending(id).length) };
    try {
      const state = await ipc.readSnapshot(id);
      const ownerAfterRead = await owner(id, true);
      if (!ownerAfterRead || ownerAfterRead.ownerClientId !== currentOwner.ownerClientId) throw new Error('desktop-owner-changed');
      const uncertain = uncertainActions.get(id);
      if (uncertain) {
        let observed = uncertain.kind === 'delete' ? !store.get(id) : uncertain.kind === 'messages'
          ? hasUserMessage(state, uncertain.requestId)
          : uncertain.kind === 'interrupt' ? activeTurnId(state) !== uncertain.turnId
          : uncertain.kind === 'model-settings' ? false
          : !pendingRequests(state).some(r => r.id === uncertain.pendingRequestId);
        if (uncertain.kind === 'model-settings' && currentOwner.ownerClientId === uncertain.ownerClientId) {
          try {
            const settings = await ipc.readModelSettings(id, { expectedOwnerClientId: currentOwner.ownerClientId });
            observed = settings?.model === uncertain.model && settings?.reasoningEffort === uncertain.effort;
          } catch { /* Keep ambiguous updates blocked until an owner read confirms them. */ }
        }
        if (observed) {
          if (uncertain.kind === 'model-settings') clearModelRecord(id, uncertain.requestId);
          uncertainActions.delete(id);
        }
      }
      // Observed native message IDs are the only evidence that an uncertain
      // queued write reached this exact conversation. Resolving it never resumes.
      for (const job of queue?.pending(id) || []) if (['sending', 'unknown'].includes(job.status) && hasUserMessage(state, job.id)) queue.sent(job.id);
      const hasUnconfirmedQueue = (queue?.pending(id) || []).some(job => ['sending', 'unknown'].includes(job.status));
      return { canControl: currentOwner.supportsUntrustedAppInput === true && !uncertainActions.has(id) && !hasUnconfirmedQueue,
        canInterrupt: currentOwner.supportsUntrustedAppInput === true && Boolean(activeTurnId(state)),
        status: desktopStatus(state), pendingRequests: pendingRequests(state),
        deleteSafe: !local(id) && state.threadRuntimeStatus?.type === 'idle' && pendingRequests(state).length === 0 &&
          !uncertainActions.has(id) && !(queue?.pending(id).length),
        activeTurnId: activeTurnId(state),
        ownerClientId: currentOwner.ownerClientId, liveMessages: local(id) && state.inherited
          ? [...state.inherited.flatMap(turn => liveMessages({ turns: [turn] })), ...liveMessages(state)] : liveMessages(state),
        ...(local(id) ? { localThread: true, ...(state.failed ? { notice: '本机 Codex 任务失败，请检查模型服务、登录和项目配置。' } : {}) } : {}),
        ...(uncertainActions.has(id) ? { notice: '上一项操作结果尚未确认，请先在电脑会话核对。' } : {}) };
    } catch { return { canControl: false, status: 'offline', pendingRequests: [], ownerClientId: null }; }
  }

  async function openAndConfirm(id) {
    const existing = openings.get(id);
    if (existing) return existing;
    if (local(id)) return { opened: true };
    const operation = (async () => {
      await openThread(id);
      owners.delete(id);
      let finished = false, timer;
      const ready = async () => {
        while (!finished) {
          const state = await live(id);
          if (finished) return;
          if (state.ownerClientId && state.status !== 'offline') return { opened: true };
          await new Promise(resolve => setTimeout(resolve, openPollIntervalMs));
        }
      };
      try {
        return await Promise.race([ready(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new BridgeError(503, 'thread_open_pending',
            '已请求电脑加载原会话，但尚未连接成功。历史仍可查看，请稍后重新连接。')), openReadyTimeoutMs);
        })]);
      } finally { finished = true; clearTimeout(timer); }
    })();
    openings.set(id, operation);
    try { return await operation; }
    finally { if (openings.get(id) === operation) openings.delete(id); }
  }

  function controlToken(identity, id, state) {
    for (const [key, item] of controls) if (item.until < now()) controls.delete(key);
    if (!state.canControl || !['idle', 'needsApproval'].includes(state.status)) return null;
    if (controls.size >= 256) controls.delete(controls.keys().next().value);
    const token = randomUUID();
    controls.set(token, { userId: identity.userId, namespace: identity.namespace, id,
      ownerClientId: state.ownerClientId, until: now() + 120000,
      pending: new Map(state.pendingRequests.map(r => [JSON.stringify(r.id), pendingFingerprint(r)])) });
    return token;
  }

  function actionToken(identity, id, state, purpose) {
    if (purpose === 'interrupt' ? !state.canInterrupt || !state.activeTurnId : !state.canControl || !queue) return null;
    if (purpose === 'send-now' && (state.pendingRequests.length || !['running', 'idle'].includes(state.status) ||
      (state.status === 'running' && (!state.activeTurnId || typeof ipc.steerTurnFromUser !== 'function')))) return null;
    for (const [key, item] of controls) if (item.until < now()) controls.delete(key);
    if (controls.size >= 256) controls.delete(controls.keys().next().value);
    const token = randomUUID();
    controls.set(token, { purpose, userId: identity.userId, namespace: identity.namespace, id,
      ownerClientId: state.ownerClientId, turnId: state.activeTurnId || null, until: now() + 120000 });
    return token;
  }

  function requireToken(identity, id, token, purpose) {
    const control = controls.get(token);
    if (!control || control.purpose !== purpose || control.until < now() || control.userId !== identity.userId ||
        control.namespace !== identity.namespace || control.id !== id) failure(409, 'state_expired', '会话状态已变化，请刷新后确认再操作。');
    return control;
  }

  async function modelSettings(id, expectedOwnerClientId) {
    let settings;
    try { settings = await ipc.readModelSettings(id, { expectedOwnerClientId }); }
    catch { failure(503, 'settings_unavailable', '暂时无法读取电脑的模型设置，请重新连接后刷新。'); }
    if (!settings || typeof settings.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(settings.model) ||
        !(settings.reasoningEffort === null || (typeof settings.reasoningEffort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(settings.reasoningEffort))))
      failure(503, 'settings_unavailable', '电脑返回了不兼容的模型设置，请在电脑上查看。');
    return settings;
  }

  function clearModelRecord(id, requestId) {
    modelUpdates?.clear(id, requestId);
    const current = uncertainActions.get(id);
    if (current?.kind === 'model-settings' && current.requestId === requestId) uncertainActions.delete(id);
  }

  function modelUpdateReason(row, state) {
    if (row.archived) return '这条会话已归档，请先在电脑上恢复。';
    if ((queue?.pending(row.id) || []).length) return '请先发送或移除待发消息，再切换模型。';
    if (state.pendingRequests.length) return '请先处理会话中的待确认操作，再切换模型。';
    if (!state.canControl || !['idle', 'running'].includes(state.status)) return state.notice || '电脑会话尚未连接或上一项操作未确认，请先刷新会话。';
    return '';
  }

  function modelUpdateToken(identity, id, state, settings) {
    for (const [key, value] of controls) if (value.until < now()) controls.delete(key);
    if (controls.size >= 256) controls.delete(controls.keys().next().value);
    const token = randomUUID();
    controls.set(token, { purpose: 'model-settings', userId: identity.userId, namespace: identity.namespace,
      id, ownerClientId: state.ownerClientId, settingsHash: settingsFingerprint(settings),
      model: settings.model, effort: settings.reasoningEffort, until: now() + 120000 });
    return token;
  }

  async function availableModels(row, settings) {
    if (!catalog || typeof ipc.updateModelFromUser !== 'function') failure(503, 'models_unavailable', '这台电脑尚未支持远程模型设置。');
    try { return await catalog.list(row.cwd || defaultCwd, { modelProvider: settings.modelProvider }); }
    catch { failure(503, 'models_unavailable', '暂时无法获取电脑可用的模型列表，请稍后刷新。'); }
  }

  function deletionFingerprint(row) {
    return createHash('sha256').update(JSON.stringify([row.id, row.title, row.cwd, row.updated_at ?? row.updatedAt, row.archived, row.rollout_path])).digest('hex');
  }

  function deletionToken(identity, row, state) {
    if (!manager || !state.deleteSafe) return null;
    for (const [key, item] of controls) if (item.until < now()) controls.delete(key);
    if (controls.size >= 256) controls.delete(controls.keys().next().value);
    const token = randomUUID();
    controls.set(token, { purpose: 'delete', userId: identity.userId, namespace: identity.namespace,
      id: row.id, ownerClientId: state.ownerClientId, fingerprint: deletionFingerprint(row), until: now() + 120000 });
    return token;
  }

  async function threadReply(identity, id, before = null) {
    const row = store.get(id);
    if (!row) failure(404, 'not_found', '请求的会话不存在。');
        const [history, state] = await Promise.all([store.history(id, { before }), live(id)]);
        const { ownerClientId, deleteSafe, liveMessages: currentMessages = [], ...safeState } = state;
        if (before === null) {
          const byId = new Map(history.messages.map((item, index) => [item.id, index]));
          // Live snapshots may contain more than one history page. Do not
          // append their older prefix after the newest persisted messages.
          const firstShared = currentMessages.findIndex(item => byId.has(item.id));
          const currentPage = history.olderCursor != null && firstShared >= 0 ? currentMessages.slice(firstShared) : currentMessages;
          const liveById = new Map(currentPage.map(item => [item.id, { ...item,
            timestamp: item.timestamp || history.messages[byId.get(item.id)]?.timestamp || null }]));
          const newIds = new Set();
          const merged = []; let historyIndex = 0; let pendingLive = [];
          for (const item of currentPage) {
            const index = byId.get(item.id);
            if (index !== undefined) {
              // Completion order can differ from desktop item order. Keep
              // persisted ordering and never revisit an already emitted anchor.
              if (index < historyIndex) continue;
              while (historyIndex < index) {
                const saved = history.messages[historyIndex++];
                merged.push(liveById.get(saved.id) || saved);
              }
              historyIndex = index + 1;
              merged.push(...pendingLive, liveById.get(item.id)); pendingLive = [];
            } else if (!newIds.has(item.id)) {
              newIds.add(item.id); history.totalMessages++; pendingLive.push(liveById.get(item.id));
            }
          }
          history.messages = merged.concat(history.messages.slice(historyIndex).map(item => liveById.get(item.id) || item), pendingLive);
          history.revision += ':' + createHash('sha256').update(JSON.stringify(currentMessages)).digest('hex').slice(0, 16);
        }
        const projectedMessages = await images.project(identity, row, history.messages);
        if (projectedMessages.some(message => message.images?.length)) {
          history.revision += ':images:' + createHash('sha256').update(JSON.stringify(projectedMessages.map(message => message.images || []))).digest('hex').slice(0, 16);
        }
        return { ...history, ...safeState, messages: projectedMessages, projectId: row.projectId ?? null, activeTurnId: state.activeTurnId || null,
          controlToken: controlToken(identity, id, state), interruptToken: actionToken(identity, id, state, 'interrupt'),
          queueToken: actionToken(identity, id, state, 'queue'),
          sendNowToken: actionToken(identity, id, state, 'send-now'),
          canDelete: Boolean(manager && deleteSafe), deleteToken: deletionToken(identity, row, state),
          deleteReason: !manager ? '这台电脑尚未启用删除会话。' : deleteSafe ? '' : '请先停止当前任务、处理待确认操作并清空待发队列，再删除会话。',
          queue: queue ? queue.list(identity, id) : { source: '', messages: [], paused: false } };
  }

  async function once(identity, requestId, fingerprint, action, target = null) {
    try { validateThreadId(requestId); } catch { failure(400, 'invalid_request_id', '请求标识无效。'); }
    const key = `${identity.namespace}:${identity.userId}:${requestId}`;
    for (const [id, item] of submissions) if (item.until < now()) submissions.delete(id);
    const existing = submissions.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) failure(409, 'request_conflict', '该请求标识已用于另一条消息。');
      return existing.promise;
    }
    if (submissions.size >= 256) failure(429, 'too_many_requests', '请稍后再试。');
    if (ledger) {
      const record = ledger.reserve(key, fingerprint, target);
      if (!record.created) {
        if (record.fingerprint !== fingerprint) failure(409, 'request_conflict', '该请求标识已用于另一项操作。');
        if (record.status === 'complete') return record.result;
        if (record.status === 'failed') throw new BridgeError(record.error.statusCode, record.error.code, record.error.message);
        failure(504, 'result_unknown', '上一项操作结果尚未确认，请查看电脑会话，避免重复提交。');
      }
    }
    const promise = (async () => {
      try {
        const result = await action();
        ledger?.complete(key, result);
        return result;
      } catch (error) {
        const safe = error instanceof BridgeError ? error : new BridgeError(504, 'result_unknown', '操作结果尚未确认，请查看电脑会话，避免重复提交。');
        try { ledger?.fail(key, { statusCode: safe.statusCode, code: safe.code, message: safe.message }); } catch { /* Durable pending remains fail-closed. */ }
        throw safe;
      }
    })();
    submissions.set(key, { fingerprint, promise, until: now() + 15 * 60 * 1000 });
    return promise;
  }

  async function threadAction(id, request, action, allowUncertain = false) {
    if (activeActions.has(id) || (!allowUncertain && uncertainActions.has(id))) failure(409, 'action_in_progress', '上一项操作仍在处理中，请先查看会话更新。');
    activeActions.add(id);
    try { return await action(); }
    catch (error) {
      if (error.code === 'result_unknown' && !uncertainActions.has(id)) uncertainActions.set(id, request);
      throw error;
    } finally { activeActions.delete(id); }
  }

  let draining = false;
  async function processQueue() {
    if (!queue || draining) return;
    draining = true;
    try {
      for (const { id } of queue.threads()) {
        if (activeActions.has(id)) continue;
        // Receipt reconciliation is read-only desktop work, even for a paused
        // queue. It must not require the phone to keep that conversation open.
        if (queue.pending(id).some(job => ['sending', 'unknown'].includes(job.status))) await live(id);
        if (queue.control(id).paused || activeActions.has(id) || uncertainActions.has(id)) continue;
        const job = queue.pending(id)[0];
        if (!job || job.status === 'unknown') continue;
        if (job.status === 'sending') {
          await live(id);
          if (queue.sendingExpired(job.id)) { queue.unknown(job.id); queue.pause(id, 'result_unknown'); }
          continue;
        }
        try {
          await threadAction(id, { kind: 'messages', requestId: job.id }, async () => {
            const row = store.get(id);
            if (!row || row.archived) { queue.pause(id, 'archived'); return; }
            const state = await live(id);
            if (!state.ownerClientId) { queue.pause(id, 'offline'); return; }
            if (state.ownerClientId !== job.ownerClientId) { queue.pause(id, 'owner_changed'); return; }
            if (!state.canControl || state.status !== 'idle') return;
            let settings;
            try { settings = await ipc.readModelSettings(id); } catch { queue.pause(id, 'offline'); return; }
            if (settings == null || settingsFingerprint(settings) !== job.settingsHash) { queue.pause(id, 'settings_changed'); return; }
            if (queue.control(id).paused || !queue.markSending(job.id)) return;
            try {
              await ipc.startTurnFromUser(id, job.text, { expectedOwnerClientId: job.ownerClientId, clientUserMessageId: job.id });
              // Keep the durable sending barrier until the native state shows
              // this client message ID. An accepted reply alone must not cause
              // the next queued entry to race a delayed turn-start broadcast.
            } catch (error) {
              if (['desktop-owner-changed', 'desktop-turn-already-active', 'desktop-owner-does-not-support-user-input'].includes(error.message)) {
                queue.rejected(job.id); queue.pause(id, 'dispatch_rejected'); return;
              }
              queue.unknown(job.id); queue.pause(id, 'result_unknown');
              failure(504, 'result_unknown', '排队消息的发送结果尚未确认，请查看电脑会话。');
            }
          });
        } catch { /* State and durable queue retain the failure; never retry writes. */ }
      }
    } finally { draining = false; }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      if (pairing && !(await pairing.route(req, res))) return;
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/desktop/descriptor') return json(res, 200, { protocol: 1, environmentId });
      if (req.method === 'GET' && url.pathname === '/desktop') {
        res.writeHead(302, { location: '/desktop/', 'cache-control': 'no-store' }); return res.end();
      }
      if (['GET', 'HEAD'].includes(req.method) && staticFiles.has(url.pathname)) {
        const file = staticFiles.get(url.pathname);
        const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        const body = gzip ? file.gzip : file.identity;
        res.writeHead(200, { 'content-type': file.mime, 'content-length': body.length, 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff', vary: 'Accept-Encoding', ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      if (!url.pathname.startsWith('/desktop/api/')) failure(404, 'not_found', '页面不存在。');
      const identity = await authenticate(req);
      const receipt = url.pathname.match(/^\/desktop\/api\/threads\/([0-9a-f-]{36})\/actions\/([0-9a-f-]{36})$/i);
      if (receipt) {
        if (req.method !== 'GET') failure(405, 'method_not_allowed', '操作结果仅支持读取。');
        validateThreadId(receipt[1]); validateThreadId(receipt[2]);
        const key = `${identity.namespace}:${identity.userId}:${receipt[2]}`;
        const record = ledger?.get(key);
        if (!record || record.threadId !== receipt[1]) return json(res, 200, { requestId: receipt[2], status: 'unknown' });
        const status = record.status === 'complete' ? 'accepted' : record.status === 'pending' ? 'pending'
          : record.error?.statusCode < 500 && record.error?.statusCode !== 408 ? 'rejected' : 'unknown';
        return json(res, 200, { requestId: receipt[2], status, kind: record.kind });
      }
      if (url.pathname === '/desktop/api/activity') {
        if (req.method !== 'GET') failure(405, 'method_not_allowed', '任务动态仅支持读取。');
        return json(res, 200, await activity.read());
      }
      const workspaceMatch = url.pathname.match(/^\/desktop\/api\/threads\/([0-9a-f-]{36})\/workspace\/(files|file|git|diff)$/i);
      if (workspaceMatch) {
        if (req.method !== 'GET') failure(405, 'method_not_allowed', '项目工作台仅支持读取。');
        const [, threadId, operation] = workspaceMatch; validateThreadId(threadId);
        const thread = store.get(threadId);
        if (!thread) failure(404, 'not_found', '请求的会话不存在。');
        const input = url.searchParams.get('path') || '';
        if (url.searchParams.getAll('path').length > 1 || url.searchParams.getAll('staged').length > 1 ||
            [...url.searchParams.keys()].some(key => !['path', 'staged'].includes(key)) ||
            (url.searchParams.has('staged') && !['0', '1'].includes(url.searchParams.get('staged')))) failure(400, 'invalid_request', '工作台参数无效。');
        const value = operation === 'files' ? await workspace.list(thread, input)
          : operation === 'file' ? await workspace.file(thread, input)
          : operation === 'git' ? await workspace.status(thread)
          : await workspace.diff(thread, input, url.searchParams.get('staged') === '1');
        return json(res, 200, value);
      }
      const imageMatch = url.pathname.match(/^\/desktop\/api\/threads\/([0-9a-f-]{36})\/images\/([a-f0-9]{64})$/i);
      if (imageMatch) {
        if (req.method !== 'GET') failure(405, 'method_not_allowed', '图片仅支持读取。');
        const [, threadId, imageId] = imageMatch;
        validateThreadId(threadId);
        if (!store.get(threadId)) failure(404, 'not_found', '请求的会话不存在。');
        return json(res, 200, await images.read(identity, threadId, imageId));
      }
      if (req.method === 'GET' && url.pathname === '/desktop/api/projects') {
        return json(res, 200, { projects: store.projects?.() || [] });
      }
      if (req.method === 'POST' && url.pathname === '/desktop/api/threads') {
        if (!creator) failure(503, 'creation_unavailable', '这台电脑尚未启用新建会话。');
        const body = await readJson(req);
        if (Object.keys(body).some(key => !['cwd', 'projectId', 'requestId'].includes(key)) ||
            (body.cwd !== undefined && typeof body.cwd !== 'string') ||
            (body.projectId !== undefined && body.projectId !== null &&
              (typeof body.projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.projectId))) ||
            (body.projectId === undefined && body.cwd === undefined))
          failure(400, 'invalid_request', '请选择普通新建或一个电脑项目。');
        // Keep the 0.4.0 fingerprint for old clients' retries after an upgrade.
        const fingerprint = createHash('sha256').update(JSON.stringify(body.projectId === undefined ?
          ['create', body.cwd] : ['create-v2', body.projectId, body.cwd ?? null])).digest('hex');
        const result = await once(identity, body.requestId, fingerprint, async () => {
          let created;
          try {
            const projectId = body.projectId ?? null;
            let cwd = body.cwd ?? defaultCwd;
            if (projectId !== null) {
              const project = (store.projects?.() || []).find(value => value.id === projectId);
              if (!project || !project.rootPaths?.length) failure(400, 'invalid_project', '这个项目已移除或没有可用目录，请刷新项目列表。');
              const roots = (await Promise.all(project.rootPaths.map(root => projectDirectory(root).catch(() => null)))).filter(Boolean);
              if (!roots.length) failure(400, 'invalid_project', '电脑上的项目目录不可访问，请先在电脑上检查。');
              cwd = await projectDirectory(body.cwd ?? project.cwd);
              if (!roots.some(root => {
                const relative = path.relative(root, cwd);
                return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
              })) failure(400, 'invalid_directory', '新会话目录必须位于所选项目内。');
            }
            created = await creator.create(cwd, { projectId });
          }
          catch (error) {
            if (error instanceof BridgeError) throw error;
            if (error instanceof CreationError) throw new BridgeError(error.statusCode, error.code, error.message);
            failure(504, 'result_unknown', '新建结果未确认，请先刷新列表核对，避免重复创建。');
          }
          const persisted = () => {
            const row = store.get(created.threadId);
            return row && (row.projectId ?? null) === (body.projectId ?? null);
          };
          for (let attempt = 0; attempt < 10 && !persisted(); attempt++)
            await new Promise(resolve => setTimeout(resolve, 100));
          if (!persisted()) failure(504, 'result_unknown', '新建结果未确认，请先刷新列表核对，避免重复创建。');
          // Creation is already durable. An unavailable desktop window must
          // not turn its successful creation into another create attempt.
          if (!local(created.threadId)) {
            try { await openThread(created.threadId); } catch { /* The user may open it explicitly later. */ }
          }
          return { accepted: true, threadId: created.threadId };
        });
        const row = store.get(result.threadId);
        if (!row) failure(409, 'thread_changed', '新建会话已被移除，请刷新列表。');
        return json(res, 200, { thread: { id: row.id, title: row.title || '新会话', cwd: row.cwd,
          project: path.basename(row.cwd), projectId: row.projectId ?? null, updatedAt: now(), archived: Boolean(row.archived), canControl: local(row.id), status: local(row.id) ? 'connected' : 'offline' } });
      }
      if (req.method === 'GET' && url.pathname === '/desktop/api/threads') {
        const threads = store.list({ archived: url.searchParams.get('archived') === '1' });
        const enriched = await Promise.all(threads.map(async row => {
          const currentOwner = await owner(row.id);
          return { ...row, projectId: row.projectId ?? null, canControl: currentOwner?.supportsUntrustedAppInput === true,
            status: currentOwner ? 'connected' : 'offline' };
        }));
        return json(res, 200, { threads: enriched, ...environment(identity) });
      }
      const match = url.pathname.match(/^\/desktop\/api\/threads\/([0-9a-f-]{36})(?:\/(messages|open|branch|decisions|answers|interrupt|delete|model-settings|queue(?:\/(?:remove|resume|edit|send))?))?$/i);
      if (!match) failure(404, 'not_found', '请求的会话不存在。');
      const [, id, action] = match;
      validateThreadId(id);
      const storedThread = store.get(id);
      if (!storedThread && action !== 'delete') failure(404, 'not_found', '请求的会话不存在。');
      if (action === 'model-settings' && local(id)) failure(409, 'local_settings', '独立会话沿用电脑端模型配置。');
      if (req.method === 'GET' && action === 'model-settings') {
        const state = await live(id);
        if (!state.ownerClientId) failure(503, 'settings_unavailable', '请先在电脑上打开这条会话，再刷新模型设置。');
        const settings = await modelSettings(id, state.ownerClientId);
        const models = await availableModels(storedThread, settings);
        const fresh = await live(id);
        if (fresh.ownerClientId !== state.ownerClientId) failure(409, 'state_expired', '电脑会话已变化，请刷新模型设置。');
        const after = await modelSettings(id, state.ownerClientId);
        if (settingsFingerprint(after) !== settingsFingerprint(settings)) failure(409, 'state_expired', '电脑模型设置已变化，请刷新后再选择。');
        const reason = modelUpdateReason(storedThread, fresh) || (!models.length ? '当前没有可切换的普通模型。' : '');
        return json(res, 200, { model: settings.model, effort: settings.reasoningEffort || '', models,
          canUpdate: !reason, updateToken: reason ? '' : modelUpdateToken(identity, id, fresh, settings), reason });
      }
      if (req.method === 'GET' && !action) {
        const beforeValue = url.searchParams.get('before');
        const before = beforeValue === null ? null : Number(beforeValue);
        if (before !== null && (!Number.isSafeInteger(before) || before < 0)) failure(400, 'invalid_cursor', '历史分页位置无效。');
        const since = url.searchParams.get('since') || '';
        const waiting = url.searchParams.get('wait') || '0';
        if (since.length > 120 || (since && !/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(since)) ||
            !/^\d{1,5}$/.test(waiting) || Number(waiting) > 10000 || (before !== null && url.searchParams.has('since')) ||
            (!url.searchParams.has('since') && Number(waiting)))
          failure(400, 'invalid_cursor', '同步位置无效。');
        let value = await threadReply(identity, id, before);
        if (!url.searchParams.has('since')) return json(res, 200, value);
        let result = sync.read(identity, id, value, since);
        const deadline = Date.now() + Math.min(Number(waiting), syncWaitMaxMs, Math.max(0, (identity.expiresAt || Infinity) - now() - 1000));
        let handle;
        try {
          if (result.sync.mode === 'delta' && result.sync.cursor === since && Date.now() < deadline) {
            try { handle = await ipc.subscribe?.(id); } catch { /* Offline histories still refresh periodically. */ }
          }
          while (result.sync.mode === 'delta' && result.sync.cursor === since && Date.now() < deadline && !res.destroyed) {
            await waitForThreadChange(ipc, id, Math.min(2000, deadline - Date.now()), res);
            if (res.destroyed) return;
            value = await threadReply(identity, id, before);
            result = sync.read(identity, id, value, since);
          }
          if (!res.destroyed) return json(res, 200, result);
        } finally { handle?.close(); }
      }
      if (req.method !== 'POST') failure(405, 'method_not_allowed', '不支持此操作。');
      const body = await readJson(req);
      if (action === 'delete') {
        if (!manager) failure(503, 'deletion_unavailable', '这台电脑尚未启用删除会话。');
        if (Object.keys(body).some(key => !['requestId', 'deleteToken'].includes(key))) failure(400, 'invalid_request', '不支持此请求字段。');
        const fingerprint = createHash('sha256').update(JSON.stringify([id, 'delete'])).digest('hex');
        const result = await once(identity, body.requestId, fingerprint, () => threadAction(id,
          { kind: 'delete', requestId: body.requestId }, async () => {
          const row = store.get(id);
          if (!row) failure(404, 'not_found', '这条会话已经不存在，请刷新列表。');
          const control = requireToken(identity, id, body.deleteToken, 'delete');
          const state = await live(id);
          const freshRow = store.get(id);
          if (!freshRow || !state.deleteSafe || state.ownerClientId !== control.ownerClientId || deletionFingerprint(freshRow) !== control.fingerprint)
            failure(409, 'thread_changed', '会话状态或内容已变化，请重新查看后确认删除。');
          controls.delete(body.deleteToken);
          try {
            const removed = await manager.delete(id);
            if (removed?.deleted !== true) throw new Error('unconfirmed-delete');
          } catch (error) {
            if (error instanceof ManagementError && error.statusCode < 500) throw new BridgeError(error.statusCode, error.code, error.message);
            if (error instanceof ManagementError && error.code === 'management_unavailable') throw new BridgeError(503, error.code, error.message);
            failure(504, 'result_unknown', '删除结果尚未确认，请刷新会话列表核对，不要重复删除。');
          }
          for (let attempt = 0; attempt < 10 && store.get(id); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
          if (store.get(id)) failure(504, 'result_unknown', '删除结果尚未确认，请刷新会话列表核对，不要重复删除。');
          owners.delete(id);
          return { accepted: true, deleted: true };
        }), { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (storedThread.archived) failure(409, 'archived_readonly', '这条会话已归档，请先在电脑上恢复后再继续。');
      if (action === 'branch') {
        if (!hasLocal) failure(404, 'not_found', '当前版本不支持创建独立会话。');
        if (!['fork', 'new'].includes(body.mode) || Object.keys(body).some(k => !['mode', 'requestId'].includes(k)))
          failure(400, 'invalid_request', '请选择新会话或分支。');
        const fingerprint = createHash('sha256').update(JSON.stringify(['branch', id, body.mode])).digest('hex');
        const result = await once(identity, body.requestId, fingerprint, async () => {
          let created;
          try {
            created = await creator.create(storedThread.cwd, { projectId: storedThread.projectId ?? null, source: body.mode === 'fork' ? id : null });
          } catch (error) {
            if (error instanceof CreationError) throw new BridgeError(error.statusCode, error.code, error.message);
            throw error;
          }
          for (let i = 0; i < 30 && !store.get(created.threadId); i++) await new Promise(resolve => setTimeout(resolve, 100));
          if (!store.get(created.threadId)) failure(504, 'result_unknown', '会话尚未写入历史库，请刷新列表核对。');
          return { accepted: true, threadId: created.threadId };
        });
        const row = store.get(result.threadId);
        if (!row) failure(409, 'thread_changed', '已找不到这条会话，请刷新列表。');
        return json(res, 200, { thread: { id: row.id, title: row.title, cwd: row.cwd, projectId: row.projectId ?? null,
          updatedAt: now(), archived: !!row.archived, canControl: local(row.id), status: local(row.id) ? 'connected' : 'offline' } });
      }
      if (action === 'model-settings') {
        if (Object.keys(body).some(key => !['requestId', 'updateToken', 'model'].includes(key)) ||
            typeof body.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(body.model))
          failure(400, 'invalid_model', '请选择电脑返回的可用模型。');
        const fingerprint = createHash('sha256').update(JSON.stringify([id, action, body.updateToken, body.model])).digest('hex');
        const request = { kind: 'model-settings', requestId: body.requestId, model: body.model, effort: null, ownerClientId: null };
        const result = await once(identity, body.requestId, fingerprint, () => threadAction(id, request, async () => {
          const control = requireToken(identity, id, body.updateToken, 'model-settings');
          const state = await live(id);
          const reason = modelUpdateReason(storedThread, state);
          if (reason) failure(409, 'session_not_ready', reason);
          if (state.ownerClientId !== control.ownerClientId) failure(409, 'state_expired', '电脑会话已变化，请刷新模型设置。');
          const settings = await modelSettings(id, control.ownerClientId);
          if (settingsFingerprint(settings) !== control.settingsHash) failure(409, 'settings_changed', '电脑模型或设置已变化，请刷新后重新选择。');
          const models = await availableModels(storedThread, settings);
          const selected = models.find(value => value.id === body.model);
          if (!selected) failure(400, 'invalid_model', '这个模型已不可用，请刷新模型列表。');
          request.ownerClientId = control.ownerClientId;
          request.effort = control.effort === null || selected.efforts.includes(control.effort) ? control.effort : selected.defaultEffort || null;
          controls.delete(body.updateToken);
          if (modelUpdates) {
            let recorded;
            try { recorded = modelUpdates.begin(id, request); }
            catch { failure(503, 'settings_unavailable', '暂时无法保存模型操作记录，请稍后刷新。'); }
            if (!recorded) failure(409, 'action_in_progress', '上一项模型切换结果未确认，请先刷新核对。');
          }
          let updated;
          try {
            updated = await ipc.updateModelFromUser(id, body.model, { expectedOwnerClientId: control.ownerClientId,
              expectedModel: control.model, expectedEffort: control.effort, effort: request.effort });
          } catch (error) {
            if (/^desktop-(owner-changed|owner-does-not-support-user-input|model-settings-pending-input)$/.test(error.message)) {
              clearModelRecord(id, request.requestId);
              failure(409, 'settings_changed', '电脑会话或设置已变化，请刷新后重新选择。');
            }
            failure(504, 'result_unknown', '模型切换结果未确认，请刷新查看实际模型，不要重复提交。');
          }
          if (updated?.applied === false) {
            clearModelRecord(id, request.requestId);
            failure(409, 'settings_changed', '电脑模型设置已被修改，请刷新后重新选择。');
          }
          if (updated?.applied !== true) failure(504, 'result_unknown', '模型切换结果未确认，请刷新查看实际模型。');
          let confirmed;
          try { confirmed = await modelSettings(id, control.ownerClientId); }
          catch { failure(504, 'result_unknown', '电脑已接收设置，但尚未确认实际模型，请刷新查看。'); }
          clearModelRecord(id, request.requestId);
          if (confirmed.model !== body.model || confirmed.reasoningEffort !== request.effort)
            failure(409, 'settings_changed', '电脑当前模型与选择不同，请刷新查看实际设置。');
          return { accepted: true };
        }), { threadId: id, kind: action || 'messages' });
        const currentOwner = await owner(id, true);
        if (!currentOwner) failure(503, 'settings_unavailable', '暂时无法确认电脑的实际模型，请刷新查看。');
        const confirmed = await modelSettings(id, currentOwner.ownerClientId);
        return json(res, 200, { ...result, model: confirmed.model, effort: confirmed.reasoningEffort || '' });
      }
      if (action === 'interrupt') {
        if (Object.keys(body).some(key => !['requestId', 'interruptToken'].includes(key))) failure(400, 'invalid_request', '不支持此请求字段。');
        const fingerprint = createHash('sha256').update(JSON.stringify([id, 'interrupt', body.interruptToken])).digest('hex');
        const request = { kind: 'interrupt', requestId: body.requestId, turnId: null };
        const result = await once(identity, body.requestId, fingerprint, () => threadAction(id,
          request, async () => {
          const control = requireToken(identity, id, body.interruptToken, 'interrupt');
          request.turnId = control.turnId;
          const state = await live(id);
          if (!state.canInterrupt || state.ownerClientId !== control.ownerClientId || state.activeTurnId !== control.turnId)
            failure(409, 'session_not_ready', '当前任务已结束或发生变化，请刷新后查看。');
          queue?.pause(id, 'stopped');
          controls.delete(body.interruptToken);
          let reply;
          try { reply = await ipc.interruptFromUser(id, { expectedOwnerClientId: control.ownerClientId, expectedTurnId: control.turnId }); }
          catch (error) {
            if (/owner-changed|expected-turn|active-turn-changed|does-not-support-user-input/.test(error.message)) failure(409, 'session_not_ready', '当前任务已变化，请刷新后查看。');
            failure(504, 'result_unknown', '停止结果尚未确认，请查看会话更新，避免重复操作。');
          }
          if (reply?.ok !== true || reply.interruptedTurnId !== control.turnId) failure(409, 'session_not_ready', '当前任务已结束或发生变化，请刷新后查看。');
          owners.delete(id);
          return { accepted: true };
        }, true), { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (action === 'queue/edit' || action === 'queue/send') {
        if (!queue) failure(503, 'queue_unavailable', '电脑排队服务尚未启用。');
        const allowed = action === 'queue/edit' ? ['requestId', 'queueId', 'revision', 'text'] : ['requestId', 'queueId', 'revision', 'sendNowToken'];
        if (Object.keys(body).some(key => !allowed.includes(key)) || !/^[a-f0-9]{64}$/.test(body.revision ?? '')) failure(400, 'invalid_request', '排队消息版本无效，请刷新后查看。');
        try { validateThreadId(body.queueId); } catch { failure(400, 'invalid_queue_id', '排队消息标识无效。'); }
        if (action === 'queue/edit' && (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 65536)) failure(400, 'invalid_message', '请填写有效消息。');
        const fingerprint = createHash('sha256').update(JSON.stringify([id, action, body.queueId, body.revision, body.text])).digest('hex');
        const request = { kind: action === 'queue/send' ? 'messages' : action, requestId: body.queueId };
        const result = await once(identity, body.requestId, fingerprint, () => threadAction(id, request, async () => {
          const job = queue.list(identity, id).messages.find(value => value.id === body.queueId);
          if (!job || job.status !== 'queued' || job.revision !== body.revision) failure(409, 'queue_changed', '这条待发消息已被修改、发送或移除，请刷新后查看。');
          if (action === 'queue/edit') {
            if (!queue.edit(identity, id, job.id, body.revision, body.text)) failure(409, 'queue_changed', '这条待发消息已经变化，请刷新后查看。');
            return { accepted: true };
          }
          const control = requireToken(identity, id, body.sendNowToken, 'send-now');
          const state = await live(id);
          const bound = queue.pending(id).find(value => value.id === job.id);
          if (!state.canControl || state.pendingRequests.length || !['running', 'idle'].includes(state.status) ||
            state.ownerClientId !== control.ownerClientId || !bound || state.ownerClientId !== bound.ownerClientId ||
            (state.activeTurnId || null) !== control.turnId) failure(409, 'session_not_ready', '当前任务或会话已变化，请刷新后再立即发送。');
          let settings;
          try { settings = await ipc.readModelSettings(id); } catch { failure(503, 'settings_unavailable', '暂时无法读取电脑会话设置。'); }
          if (settings == null || settingsFingerprint(settings) !== bound.settingsHash) failure(409, 'queue_binding_changed', '电脑会话设置已变化，请核对待发消息后重新排队。');
          controls.delete(body.sendNowToken);
          if (!queue.markSending(job.id)) failure(409, 'queue_changed', '这条待发消息已经变化，请刷新后查看。');
          try {
            const options = { expectedOwnerClientId: bound.ownerClientId, clientUserMessageId: job.id };
            if (state.status === 'running') await ipc.steerTurnFromUser(id, job.text, { ...options, expectedTurnId: state.activeTurnId });
            else await ipc.startTurnFromUser(id, job.text, options);
          } catch (error) {
            if (/desktop-owner-changed|desktop-turn-already-active|desktop-active-turn-changed|desktop-owner-does-not-support-user-input|desktop-thread-cwd-unavailable/.test(error.message)) {
              queue.rejected(job.id); failure(409, 'session_not_ready', '当前任务已变化，消息仍在待发区，请刷新后查看。');
            }
            queue.unknown(job.id); queue.pause(id, 'result_unknown');
            failure(504, 'result_unknown', '立即发送的结果尚未确认，请核对会话；不会自动重复发送。');
          }
          owners.delete(id);
          return { accepted: true };
        }), { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (action === 'queue' || action === 'queue/remove' || action === 'queue/resume') {
        if (!queue) failure(503, 'queue_unavailable', '电脑排队服务尚未启用。');
        const allowed = action === 'queue' ? ['requestId', 'queueToken', 'text'] : action === 'queue/remove' ? ['requestId', 'queueId'] : ['requestId', 'queueToken'];
        if (Object.keys(body).some(key => !allowed.includes(key))) failure(400, 'invalid_request', '不支持此请求字段。');
        if (action === 'queue' && (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 65536)) failure(400, 'invalid_message', '请填写有效消息。');
        if (action === 'queue/remove') { try { validateThreadId(body.queueId); } catch { failure(400, 'invalid_queue_id', '排队消息标识无效。'); } }
        const fingerprint = createHash('sha256').update(JSON.stringify([id, action, body.text, body.queueId])).digest('hex');
        const mutateQueue = async () => {
          if (action === 'queue/remove') {
            if (!queue.remove(identity, id, body.queueId)) failure(409, 'queue_changed', '这条排队消息已发送、正在发送或已移除。');
            return { accepted: true };
          }
          const control = requireToken(identity, id, body.queueToken, 'queue');
          const state = await live(id);
          if (!state.canControl || state.ownerClientId !== control.ownerClientId) failure(409, 'session_not_ready', '会话已断开或状态尚未确认，请刷新后查看。');
          let settings;
          try { settings = await ipc.readModelSettings(id); } catch { failure(503, 'settings_unavailable', '暂时无法读取电脑会话设置。'); }
          if (settings == null) failure(503, 'settings_unavailable', '暂时无法读取电脑会话设置。');
          const settingsHash = settingsFingerprint(settings);
          if (action === 'queue/resume') {
            const jobs = queue.pending(id);
            if (uncertainActions.has(id) || jobs.some(job => ['sending', 'unknown'].includes(job.status))) failure(409, 'result_unknown', '上一项操作结果尚未确认，请先核对电脑会话。');
            if (jobs.some(job => job.ownerClientId !== state.ownerClientId || job.settingsHash !== settingsHash)) failure(409, 'queue_binding_changed', '电脑会话或设置已变化，请移除旧排队消息后重新排队。');
            queue.resume(id);
          } else {
            try { queue.enqueue(identity, { id: body.requestId, threadId: id, ownerClientId: state.ownerClientId, settingsHash, text: body.text }); }
            catch (error) {
              if (error.message === 'queue-full') failure(429, 'queue_full', '排队消息已满，请先等待或移除部分消息。');
              if (error.message === 'queue-request-conflict') failure(409, 'request_conflict', '该请求标识已用于另一项操作。');
              throw error;
            }
          }
          controls.delete(body.queueToken);
          return { accepted: true };
        };
        const result = await once(identity, body.requestId, fingerprint, () =>
          threadAction(id, { kind: action, requestId: body.requestId }, mutateQueue, action === 'queue/remove'), { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (action === 'open') {
        if (Object.keys(body).some(k => k !== 'requestId')) failure(400, 'invalid_request', '不支持此请求字段。');
        const result = await once(identity, body.requestId || randomUUID(), createHash('sha256').update(`open:${id}`).digest('hex'), async () => {
          return openAndConfirm(id);
        }, { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (action === 'decisions' || action === 'answers') {
        const allowed = action === 'decisions'
          ? ['requestId', 'controlToken', 'pendingRequestId', 'method', 'decision']
          : ['requestId', 'controlToken', 'pendingRequestId', 'answers'];
        if (Object.keys(body).some(k => !allowed.includes(k))) failure(400, 'invalid_request', '不支持此请求字段。');
        const fingerprint = createHash('sha256').update(JSON.stringify([id, action, body.pendingRequestId, body.method, body.decision, body.answers])).digest('hex');
        const result = await once(identity, body.requestId, fingerprint, () => threadAction(id,
          { kind: action, requestId: body.requestId, pendingRequestId: body.pendingRequestId }, async () => {
          const control = controls.get(body.controlToken);
          if (!control || control.purpose || control.until < now() || control.userId !== identity.userId ||
              control.namespace !== identity.namespace || control.id !== id) failure(409, 'state_expired', '请刷新并重新查看待确认操作。');
          const state = await live(id);
          const pending = state.pendingRequests.find(r => r.id === body.pendingRequestId);
          if (!state.canControl || state.ownerClientId !== control.ownerClientId || !pending) failure(409, 'request_expired', '该操作已结束或会话状态发生变化。');
          if (control.pending.get(JSON.stringify(pending.id)) !== pendingFingerprint(pending)) failure(409, 'request_changed', '待确认内容已变化，请重新查看后再操作。');
          if (action === 'decisions' && (body.method !== pending.method ||
              (body.decision !== 'accept' && body.decision !== 'decline') ||
              !(body.decision === 'accept' ? pending.canAccept : pending.canDecline))) failure(400, 'unsupported_decision', '请在电脑上查看并确认此操作。');
          if (action === 'answers' && pending.kind !== 'questions') failure(400, 'unsupported_questions', '请在电脑上回答此问题。');
          controls.delete(body.controlToken);
          try {
            if (action === 'decisions') await ipc.approveFromUser(id, { expectedOwnerClientId: control.ownerClientId,
              requestId: body.pendingRequestId, method: pending.method, decision: body.decision });
            else await ipc.answerQuestionsFromUser(id, { expectedOwnerClientId: control.ownerClientId,
              requestId: body.pendingRequestId, answers: body.answers,
              ...(pending.answerTransport === 'async-message' ? { method: ASYNC_METHOD, expectedQuestions: pending.questions, clientUserMessageId: body.requestId } : {}) });
          } catch (error) {
            if (/no-longer-pending|invalid-desktop|unsupported-desktop|not-an-option|owner-changed|not-available|desktop-answers-too-large|invalid-user-message/.test(error.message)) {
              failure(409, 'request_changed', '待确认内容已变化或回答无效，请刷新后查看。');
            }
            failure(504, 'result_unknown', '操作结果暂未确认，请查看会话更新，避免重复提交。');
          }
          return { accepted: true };
        }), { threadId: id, kind: action || 'messages' });
        return json(res, 200, result);
      }
      if (action !== 'messages') failure(404, 'not_found', '不支持此操作。');
      if (Object.keys(body).some(k => !['text', 'requestId', 'controlToken', 'mode'].includes(k)) ||
          (body.mode !== undefined && body.mode !== 'start') || typeof body.text !== 'string' ||
          !body.text.trim() || Buffer.byteLength(body.text) > 65536) failure(400, 'invalid_message', '请填写有效消息。');
      const fingerprint = createHash('sha256').update(JSON.stringify([id, body.text])).digest('hex');
      const result = await once(identity, body.requestId, fingerprint, () => threadAction(id, { kind: 'messages', requestId: body.requestId }, async () => {
        const control = controls.get(body.controlToken);
        if (!control || control.purpose || control.until < now() || control.userId !== identity.userId ||
            control.namespace !== identity.namespace || control.id !== id) {
          failure(409, 'state_expired', '会话状态已变化，请刷新后确认再发送。');
        }
        controls.delete(body.controlToken);
        const state = await live(id);
        if (!state.canControl || state.ownerClientId !== control.ownerClientId || state.status !== 'idle' || (queue && queue.pending(id).length > 0)) {
          failure(409, 'session_not_ready', '此会话正在运行、等待确认或已断开。请等待更新后再发送。');
        }
        try {
          await ipc.startTurnFromUser(id, body.text, { expectedOwnerClientId: control.ownerClientId,
            clientUserMessageId: body.requestId });
        } catch (error) {
          if (['desktop-owner-changed', 'desktop-turn-already-active', 'desktop-owner-does-not-support-user-input'].includes(error.message)) {
            failure(409, 'session_not_ready', '会话状态已变化，未发送。请刷新确认。');
          }
          failure(504, 'result_unknown', '发送结果暂未确认。请先查看电脑会话中的消息，避免重复发送。');
        }
        owners.delete(id);
        return { accepted: true };
      }), { threadId: id, kind: action || 'messages' });
      return json(res, 200, result);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof AuthError || error instanceof BridgeError || error instanceof ImageError || error instanceof WorkspaceError) {
        return json(res, error.statusCode, { error: error.code, message: error.message });
      }
      return json(res, 503, { error: 'desktop_unavailable', message: '电脑会话暂时不可用，请确认 Codex 桌面端保持运行。' });
    }
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 45000;
  server.maxHeadersCount = 64;
  server.maxConnections = 48;
  server.processQueue = processQueue;
  let queueTimer;
  server.on('listening', () => {
    if (queue && queueIntervalMs > 0) { queueTimer = setInterval(() => { processQueue().catch(() => {}); }, queueIntervalMs); queueTimer.unref(); }
  });
  server.on('close', () => clearInterval(queueTimer));
  return server;
}

function createRuntime({ pairing = null } = {}) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const store = new ThreadStore({ codexHome });
  const auth = pairing || createAuthenticator();
  const stateDir = process.platform === 'win32' ? require('../windows-deployment/paths.cjs').stateDirectory() : path.join(__dirname, 'state');
  const ledger = new ActionLedger(path.join(stateDir, 'actions.sqlite'));
  const queue = new QueueStore(path.join(stateDir, 'queue.sqlite'));
  const binary = process.platform === 'win32' ? require('./platform.cjs').codexBinary() : process.env.HAPI_DESKTOP_CODEX_BIN || undefined;
  if (binary !== undefined && !path.isAbsolute(binary)) throw new Error('Expected an absolute Codex binary path');
  const windows = process.platform === 'win32';
  const Client = windows ? require('../windows-deployment/local-threads.cjs').WindowsThreads : DesktopIpcClient;
  const ipc = new Client({ codexHome, binary, allowUserActions: true,
    independentOnly: windows && process.env.CODEX_REMOTE_INDEPENDENT_ONLY === '1' });
  const activityIpc = windows ? {
    discoverOwner: id => ipc.discoverOwner(id), readSnapshot: id => ipc.readSnapshot(id), close() {},
  } : new DesktopIpcClient({ codexHome, timeoutMs: 1000, allowUserActions: false });
  const creator = windows ? ipc : new ThreadCreator({ codexHome, binary });
  const manager = pairing ? null : new ThreadManager({ codexHome, binary });
  const catalog = new ModelCatalog({ codexHome, binary });
  const modelUpdates = new ModelUpdateStore(path.join(stateDir, 'model-updates.sqlite'));
  const environmentId = loadEnvironmentId(path.join(stateDir, 'environment-id'));
  const server = createBridge({ store, ipc, activityIpc, ledger, queue, creator, manager, catalog, modelUpdates, environmentId, pairing, authenticate: auth.authenticate });
  function close() {
    activityIpc.close(); ipc.close(); store.close(); ledger.close(); queue.close(); modelUpdates.close();
  }
  return { server, close };
}

if (require.main === module) {
  const port = Number(process.env.HAPI_DESKTOP_PORT || 3018);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port');
  const { server, close } = createRuntime();
  server.listen(port, '127.0.0.1', () => console.log('Codex desktop mobile bridge listening on loopback port ' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    const stop = () => { close(); process.exit(0); };
    server.close(stop);
    setTimeout(stop, 5000).unref();
  });
}

module.exports = { createBridge, createRuntime, desktopStatus, pendingRequests, BridgeError };
