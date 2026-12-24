import { WorkspaceDirectory, WorkspaceFile, WorkspaceGit, WorkspaceDiff, WorkspaceEntry, WorkspaceChange, ActivityFeed, ActivityThread, ChatImage, ChatMessage, MessagePage, PendingAnswer, PendingOption, PendingQuestion, PendingRequest, ThreadDetail, ThreadSummary, QueuedMessage, QueueState, ProjectDirectory, ModelOption, ModelSettings } from '../model/Types';
import { canSend, normalizeAddress, validThreadId } from './ConnectionRules';

export class WireRequest {
  url: string = '';
  method: string = 'GET';
  origin: string = '';
  bearer: string = '';
  body: string = '';
}

export class WireResponse {
  status: number = 0;
  body: string = '';
}

// A transport exposes only a safe category, never a native error message that
// could contain URLs, headers, or request content.
export class WireFailure extends Error {
  retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

class HttpFailure extends Error {
  status: number;
  retryable: boolean;

  constructor(message: string, status: number, retryable: boolean = false) {
    super(message);
    this.status = status; this.retryable = retryable;
  }
}

export function recoverableReadFailure(error: Error): boolean {
  return (error instanceof WireFailure || error instanceof HttpFailure) && error.retryable;
}

export interface Transport {
  request(input: WireRequest): Promise<WireResponse>;
  prepareForResume?(): void;
  close?(): void;
}

class ModelUpdateBody {
  requestId: string = '';
  updateToken: string = '';
  model: string = '';
}
class ModelUpdateReply {
  accepted: boolean = false;
  model: string = '';
  effort: string = '';
}
class LoginBody { accessToken: string = ''; }
class LoginReply { token: string = ''; expiresIn: number = 0; }
class FailureReply { error: string = ''; }
class ImageReply { id: string = ''; mime: string = ''; base64: string = ''; }
class ActionReply { accepted: boolean = false; opened: boolean = false; }
class ThreadListReply {
  threads: ThreadSummary[] = [];
  environmentId?: string;
  accountScope?: string;
  capabilities?: string[];
}
class SyncReply { mode: string = ''; cursor: string = ''; baseCursor?: string; order?: string[]; }
class ReceiptReply { requestId: string = ''; status: string = ''; kind?: string; }
class ProjectListReply { projects: ProjectDirectory[] = []; }
class NewThreadReply { thread: ThreadSummary = new ThreadSummary(); }
class CreateThreadBody { cwd?: string; projectId: string | null = null; requestId: string = ''; }
class ThreadActionBody {
  requestId: string = '';
  interruptToken?: string;
  queueToken?: string;
  sendNowToken?: string;
  queueId?: string;
  revision?: string;
  deleteToken?: string;
  text?: string;
}
class WireQuestion extends PendingQuestion { isSecret?: boolean; }
class WirePending {
  id: string | number = '';
  method: string = '';
  kind: string = '';
  summary: string = '';
  command: string = '';
  cwd: string = '';
  canAccept: boolean = false;
  canDecline: boolean = false;
  questions: WireQuestion[] = [];
  isSecret?: boolean;
}
class WireMessage {
  id: string = '';
  role: string = '';
  text: string = '';
  timestamp: string | number | null = null;
  phase: string | null = null;
  images?: ChatImage[];
}
class ThreadReply extends ThreadSummary {
  sync?: SyncReply;
  canDelete?: boolean;
  deleteToken?: string | null;
  deleteReason?: string;
  activeTurnId?: string | null;
  interruptToken?: string | null;
  queueToken?: string | null;
  sendNowToken?: string | null;
  queue?: QueueState;
  messages: WireMessage[] = [];
  olderCursor: number | null = null;
  totalMessages: number = 0;
  revision: string = '';
  controlToken: string | null = null;
  pendingRequests: WirePending[] = [];
  notice: string = '';
}
class MessageBody {
  text: string = '';
  requestId: string = '';
  controlToken: string = '';
  mode: string = 'start';
}
class DecisionBody {
  requestId: string = '';
  controlToken: string = '';
  pendingRequestId: string | number = '';
  method: string = '';
  decision: string = '';
}
class AnswerBody {
  requestId: string = '';
  controlToken: string = '';
  pendingRequestId: string | number = '';
  answers: Record<string, string[]> = {};
}

function validPendingId(id: string | number): boolean {
  return typeof id === 'string' ? id.length > 0 && id.length <= 300 : Number.isSafeInteger(id);
}

function safeQuestionId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 300 &&
    !['__proto__', 'prototype', 'constructor'].includes(id) && !/[\u0000-\u001f\u007f]/.test(id);
}

function unsupportedQuestions(pending: PendingRequest): PendingRequest {
  pending.summary = '请在电脑上查看并回答此问题。';
  return pending;
}

function projectPending(source: WirePending): PendingRequest {
  const pending = new PendingRequest();
  if (!source || typeof source !== 'object' || !validPendingId(source.id)) return pending;
  pending.id = source.id;
  // The marker covers the exact server-projected content that was reviewed.
  // It remains private to the in-memory card and is never sent to the server.
  pending.reviewFingerprint = JSON.stringify(source);
  if (typeof source.method !== 'string') return pending;
  pending.method = source.method;
  if (typeof source.summary === 'string') pending.summary = source.summary;
  if (source.kind === 'command' && source.method === 'item/commandExecution/requestApproval') {
    pending.kind = 'command';
    if (typeof source.command === 'string' && source.command.length <= 16384) pending.command = source.command;
    if (typeof source.cwd === 'string') pending.cwd = source.cwd;
    pending.canAccept = source.canAccept === true && pending.command.trim().length > 0;
    pending.canDecline = source.canDecline === true;
  } else if (source.kind === 'file' && source.method === 'item/fileChange/requestApproval') {
    pending.kind = 'file';
    // There is no complete diff projection. Only a single refusal is exposed.
    pending.canDecline = source.canDecline === true;
  } else if (source.kind === 'questions' && ['item/tool/requestUserInput', 'item/tool/requestUserInputAsync'].includes(source.method)) {
    if ((source.isSecret !== undefined && source.isSecret !== false) || !Array.isArray(source.questions) ||
      source.questions.length < 1 || source.questions.length > 20) return unsupportedQuestions(pending);
    const ids = new Set<string>();
    const questions: PendingQuestion[] = [];
    for (const value of source.questions) {
      if (!value || !safeQuestionId(value.id) || ids.has(value.id) ||
        (value.isSecret !== undefined && value.isSecret !== false) ||
        typeof value.header !== 'string' || typeof value.question !== 'string' ||
        typeof value.isOther !== 'boolean' || !Array.isArray(value.options) || value.options.length > 100 ||
        value.options.some((option: PendingOption) => !option || typeof option.label !== 'string' ||
          !option.label.trim() || typeof option.description !== 'string')) return unsupportedQuestions(pending);
      ids.add(value.id);
      const question = new PendingQuestion();
      question.id = value.id; question.header = value.header; question.question = value.question;
      question.isOther = value.isOther;
      question.options = value.options.map((value: PendingOption) => {
        const option = new PendingOption(); option.label = value.label; option.description = value.description;
        return option;
      });
      questions.push(question);
    }
    pending.kind = 'questions'; pending.answerable = true; pending.questions = questions;
  }
  return pending;
}

function validSummary(thread: ThreadSummary): boolean {
  return thread !== null && typeof thread === 'object' && validThreadId(thread.id) &&
    typeof thread.title === 'string' && typeof thread.cwd === 'string' &&
    (thread.projectId === undefined || thread.projectId === null || (typeof thread.projectId === 'string' &&
      thread.projectId.length <= 300 && !/[\u0000-\u001f\u007f]/.test(thread.projectId))) &&
    typeof thread.archived === 'boolean' && typeof thread.canControl === 'boolean' &&
    ['idle', 'running', 'needsApproval', 'offline', 'connected'].includes(thread.status);
}

function projectQueue(source: QueueState | undefined): QueueState {
  const queue = new QueueState();
  if (!source || source.source !== 'bridge') return queue;
  if (typeof source.paused !== 'boolean' || !Array.isArray(source.messages) || source.messages.length > 100 ||
    source.messages.some((job: QueuedMessage) => !job || !validThreadId(job.id) || typeof job.text !== 'string' ||
      utf8Length(job.text) > 65536 || !['queued', 'sending', 'unknown'].includes(job.status) ||
      (job.revision !== undefined && (typeof job.revision !== 'string' || !/^[a-f0-9]{64}$/.test(job.revision))) ||
      (job.reason !== null && typeof job.reason !== 'string'))) throw new Error('电脑返回了不兼容的待发队列。');
  queue.source = 'bridge'; queue.paused = source.paused;
  queue.messages = source.messages.map((job: QueuedMessage) => {
    const item = new QueuedMessage(); item.id = job.id; item.text = job.text;
    item.status = job.status; item.reason = job.reason || ''; item.revision = job.revision || ''; return item;
  });
  return queue;
}

function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

// Nodes for one HTTPS origin have independent pools and credentials, but a
// route switch cannot acknowledge or repeat an uncertain operation.
export class BridgeWriteSafety {
  writes: Set<string> = new Set<string>();
  uncertain: Set<string> = new Set<string>();
  uncertainModels: Map<string, string> = new Map<string, string>();
  uncertainVersion: number = 0;
}

export class BridgeClient {
  readonly address: string;
  private key: string;
  private transport: Transport;
  private jwt: string = '';
  private loginUntil: number = 0;
  private loginGeneration: number = 0;
  private authenticating: Promise<void> | null = null;
  private authenticationEpoch: number = 0;
  private writes: Set<string> = new Set<string>();
  private uncertain: Set<string> = new Set<string>();
  // Keep model receipts separate: a verified settings read can reconcile only
  // that write, never an earlier/later uncertain message, stop, or answer.
  private uncertainModels: Map<string, string> = new Map<string, string>();
  private closed: boolean = false;
  private safety: BridgeWriteSafety;
  environmentId: string = '';
  accountScope: string = '';
  capabilities: string[] = [];
  private snapshots: Map<string, ThreadReply> = new Map<string, ThreadReply>();
  private snapshotReads: Map<string, number> = new Map<string, number>();

  shareSafety(target: BridgeWriteSafety): void {
    if (target === this.safety) return;
    if (target.writes.size || this.writes.size) throw new Error('操作正在提交，请等待结果。');
    for (const id of this.uncertain.values()) target.uncertain.add(id);
    for (const item of this.uncertainModels.entries()) target.uncertainModels.set(item[0], item[1]);
    target.uncertainVersion = Math.max(target.uncertainVersion, this.safety.uncertainVersion) + 1;
    this.safety = target; this.writes = target.writes; this.uncertain = target.uncertain; this.uncertainModels = target.uncertainModels;
  }

  private async acceptedReceipt(id: string, requestId: string, kind: string): Promise<boolean> {
    if (!this.capabilities.includes('action-receipts-v1')) return false;
    try {
      const value = JSON.parse(await this.get('/desktop/api/threads/' + id + '/actions/' + requestId)) as ReceiptReply;
      return value && value.requestId === requestId && value.status === 'accepted' && value.kind === kind;
    } catch { return false; }
  }

  constructor(address: string, key: string, transport: Transport, safety: BridgeWriteSafety = new BridgeWriteSafety()) {
    this.address = normalizeAddress(address);
    this.key = key;
    this.transport = transport;
    this.safety = safety;
    this.writes = safety.writes;
    this.uncertain = safety.uncertain;
    this.uncertainModels = safety.uncertainModels;
  }

  async connect(): Promise<ThreadSummary[]> {
    await this.login();
    return this.listThreads(false);
  }

  private hasUncertain(id: string): boolean {
    return this.uncertain.has(id) || this.uncertainModels.has(id);
  }

  private markUncertain(id: string): void {
    this.safety.uncertainVersion++;
    this.uncertain.add(id);
  }

  prepareForResume(): void {
    if (!this.closed) this.transport.prepareForResume?.();
  }

  prepareForRetry(): void {
    if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
    // Preserve writes/uncertain. A retry restores reading; it must never
    // acknowledge a lost write result or abort a submitted POST.
    if (this.writes.size > 0) throw new Error('操作正在提交，请等待结果后再重试连接。');
    this.transport.prepareForResume?.();
    this.authenticationEpoch++;
    this.authenticating = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true; this.jwt = ''; this.key = ''; this.loginUntil = 0;
    this.snapshots.clear(); this.snapshotReads.clear();
    this.transport.close?.();
  }

  private async login(): Promise<void> {
    if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
    if (this.jwt && Date.now() < this.loginUntil) return;
    if (this.authenticating) return this.authenticating;
    const pending = this.exchangeKey(this.authenticationEpoch);
    this.authenticating = pending;
    try { await pending; } finally {
      if (this.authenticating === pending) this.authenticating = null;
    }
  }

  private async exchangeKey(epoch: number): Promise<void> {
    if (!this.key || this.key.length > 1024 || /[\r\n]/.test(this.key)) throw new Error('连接密钥无效。');
    const body = new LoginBody(); body.accessToken = this.key;
    const payload = JSON.stringify(body);
    let response: string = '';
    for (let attempt: number = 0; attempt < 2; attempt++) {
      if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
      if (epoch !== this.authenticationEpoch) throw new Error('连接已更新，请使用当前连接结果。');
      try {
        response = await this.perform('/api/auth', 'POST', payload, false);
        break;
      } catch (error) {
        if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
        if (epoch !== this.authenticationEpoch) throw new Error('连接已更新，请使用当前连接结果。');
        // Token exchange starts no chat work. Only this fixed endpoint may
        // recover once; message, queue, approval and open POSTs never replay.
        const temporary = (error instanceof WireFailure || error instanceof HttpFailure) && error.retryable;
        if (!temporary || attempt > 0) throw error;
        this.transport.prepareForResume?.();
        await new Promise<void>((resolve: () => void) => setTimeout(resolve, 250));
      }
    }
    if (epoch !== this.authenticationEpoch) throw new Error('连接已更新，请使用当前连接结果。');
    let parsed: LoginReply;
    try { parsed = JSON.parse(response) as LoginReply; } catch { throw new Error('这不是兼容的电脑连接服务。'); }
    if (!parsed || typeof parsed.token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(parsed.token)) {
      throw new Error('电脑没有返回有效登录凭据。');
    }
    if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
    this.jwt = parsed.token;
    const lifetime = Number.isFinite(parsed.expiresIn) && parsed.expiresIn > 0 ?
      Math.min(parsed.expiresIn * 1000, 60 * 60 * 1000) : 60 * 60 * 1000;
    this.loginUntil = Date.now() + lifetime - Math.min(30000, lifetime / 10);
    this.loginGeneration++;
  }

  private async perform(path: string, method: string, body: string, authenticated: boolean): Promise<string> {
    if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
    const request = new WireRequest();
    request.url = this.address + path; request.method = method;
    request.origin = this.address; request.body = body;
    if (authenticated) request.bearer = this.jwt;
    const generation = this.loginGeneration;
    let response: WireResponse;
    try { response = await this.transport.request(request); }
    catch (error) {
      if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
      if (error instanceof WireFailure) throw error;
      throw new WireFailure('网络连接中断或超时，请确认手机网络和电脑在线后刷新。', true);
    }
    if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
    if (response.status >= 300 && response.status < 400) throw new Error('电脑地址发生跳转，已停止连接。请填写最终的 HTTPS 地址。');
    if (response.status === 401) {
      // A late response using an older login must not invalidate a newer JWT.
      if (authenticated && generation === this.loginGeneration) { this.jwt = ''; this.loginUntil = 0; }
      throw new HttpFailure('连接密钥无效或登录已过期，请重新连接电脑。', 401);
    }
    if (method === 'GET' && /^\/desktop\/api\/threads\/[^/]+\/workspace\/(files|file|git|diff)(\?|$)/.test(path) &&
      response.status >= 400 && response.status < 500) {
      // Translate known read errors locally. Never display arbitrary server text
      // or reinterpret a write conflict as a workspace failure.
      let code: string = '';
      try { code = (JSON.parse(response.body) as FailureReply).error; } catch { /* Fall back to HTTP handling. */ }
      let explanation: string = '';
      switch (code) {
        case 'not_git_repository': explanation = '当前会话目录不在 Git 仓库中，请选择 Git 项目会话。'; break;
        case 'git_root_required': explanation = '请打开以 Git 仓库根目录为工作目录的会话。'; break;
        case 'git_unavailable': explanation = '无法读取 Git 信息；请确认仓库可访问，且输出未超过 1 MB。'; break;
        case 'workspace_unavailable': explanation = '该会话没有可访问的项目目录，请确认电脑上的项目目录。'; break;
        case 'file_too_large': explanation = '文件超过 256 KB，请在电脑上查看。'; break;
        case 'not_text': explanation = '此文件不是可预览的 UTF-8 文本。'; break;
        case 'file_unavailable': explanation = '该文件或目录不存在，或无法访问。'; break;
        case 'directory_unavailable': explanation = '无法读取此目录，请刷新重试。'; break;
        case 'invalid_path': explanation = '请选择当前项目内可查看的文件。'; break;
        case 'symlink_blocked': explanation = '符号链接请在电脑上查看。'; break;
        case 'path_outside_workspace': explanation = '文件已离开项目目录，请刷新重试。'; break;
      }
      if (explanation) throw new HttpFailure(explanation, response.status);
    }
    if (response.status === 403) throw new HttpFailure('电脑拒绝访问，请确认地址与电脑配置的 HTTPS 入口一致。', 403);
    if (response.status === 400 || response.status === 422) throw new HttpFailure('电脑未接受此目录或请求，请核对电脑上的项目目录。', response.status);
    if (response.status === 404) throw new HttpFailure(path.startsWith('/desktop/api/threads/') ?
      '这条会话已移除或暂时不可访问，请刷新会话列表。' : '这台电脑尚未安装兼容的桌面连接服务。', 404);
    if (response.status === 409) throw new HttpFailure('会话状态已改变，请刷新历史后再操作。', 409);
    if (response.status === 429) throw new HttpFailure('电脑请求过多，请稍后再试。', 429);
    if (response.status === 503 && path.endsWith('/open')) {
      let code: string = '';
      try { code = (JSON.parse(response.body) as FailureReply).error; } catch { /* Use the generic status below. */ }
      if (code === 'thread_open_pending') {
        throw new HttpFailure('已请求电脑加载原会话，但尚未连接成功。历史仍可查看；请稍后点“连接”，若持续失败请检查电脑端 Codex。', 503);
      }
    }
    if ([408, 502, 503, 504].includes(response.status)) {
      throw new HttpFailure('电脑连接服务暂时不可用（HTTP ' + response.status.toString() + '），请稍后刷新。', response.status, true);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new HttpFailure('电脑暂时无法完成请求（HTTP ' + response.status.toString() + '），请刷新确认状态。', response.status);
    }
    if (!response.body || response.body.length > 4 * 1024 * 1024) throw new Error('电脑返回的数据过大或无效。');
    return response.body;
  }

  private async get(path: string): Promise<string> {
    await this.login();
    let refreshedLogin = false;
    let retriedConnection = false;
    while (true) {
      try { return await this.perform(path, 'GET', '', true); }
      catch (error) {
        if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
        if (error instanceof HttpFailure && error.status === 401 && !refreshedLogin) {
          refreshedLogin = true;
          await this.login();
          continue;
        }
        const temporary = (error instanceof WireFailure || error instanceof HttpFailure) && error.retryable;
        if (!temporary || retriedConnection) throw error;
        retriedConnection = true;
        // Reads alone get one short, bounded recovery attempt. Authentication,
        // messages, open, approvals and answers never retry a POST here.
        await new Promise<void>((resolve: () => void) => setTimeout(resolve, 250));
        if (this.closed) throw new Error('电脑连接已关闭，请重新连接。');
      }
    }
  }

  async listThreads(archived: boolean): Promise<ThreadSummary[]> {
    const body = await this.get('/desktop/api/threads?archived=' + (archived ? '1' : '0'));
    let parsed: ThreadListReply;
    try { parsed = JSON.parse(body) as ThreadListReply; } catch { throw new Error('无法读取电脑会话列表。'); }
    if (!parsed || !Array.isArray(parsed.threads) || parsed.threads.some((thread: ThreadSummary) =>
      !validSummary(thread) || typeof thread.project !== 'string' ||
      !Number.isFinite(thread.updatedAt) || thread.archived !== archived)) {
      throw new Error('电脑返回了不兼容的会话列表。');
    }
    if (parsed.environmentId !== undefined || parsed.accountScope !== undefined) {
      if (!validThreadId(parsed.environmentId || '') || typeof parsed.accountScope !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.accountScope) ||
        !Array.isArray(parsed.capabilities) || parsed.capabilities.length > 20 || parsed.capabilities.some((value: string) => typeof value !== 'string' || value.length > 80))
        throw new Error('电脑身份信息不兼容，已停止线路切换。');
      if (this.environmentId && (this.environmentId !== parsed.environmentId || this.accountScope !== parsed.accountScope))
        throw new Error('电脑或登录身份已改变，请重新绑定。');
      this.environmentId = parsed.environmentId || ''; this.accountScope = parsed.accountScope; this.capabilities = parsed.capabilities;
    }
    return parsed.threads.map((thread: ThreadSummary) => {
      thread.projectId = typeof thread.projectId === 'string' ? thread.projectId : '';
      return thread;
    });
  }

  async pollThread(id: string): Promise<ThreadDetail> { return this.readThread(id, -1, true); }

  async readThread(id: string, before: number = -1, incremental: boolean = false): Promise<ThreadDetail> {
    if (!validThreadId(id) || !Number.isInteger(before) || before < -1) throw new Error('会话地址无效。');
    const cached = this.snapshots.get(id);
    const sequence = (this.snapshotReads.get(id) || 0) + 1;
    if (before < 0) this.snapshotReads.set(id, sequence);
    const syncing = incremental && before < 0 && this.capabilities.includes('thread-sync-v1');
    const suffix = before >= 0 ? '?before=' + before.toString() : syncing ? '?since=' + encodeURIComponent(cached?.sync?.cursor || '') + '&wait=' + (cached ? '10000' : '0') : '';
    const body = await this.get('/desktop/api/threads/' + id + suffix);
    let parsed: ThreadReply;
    let removedMessageIds: string[] = [];
    try { parsed = JSON.parse(body) as ThreadReply; } catch { throw new Error('无法读取电脑会话记录。'); }
    if (parsed && parsed.sync) {
      const update = parsed.sync;
      if (!['snapshot', 'delta'].includes(update.mode) || typeof update.cursor !== 'string' || !/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(update.cursor))
        throw new Error('会话同步位置无效，请刷新。');
      if (update.mode === 'delta') {
        if (!syncing || !cached || update.baseCursor !== cached.sync?.cursor || !Array.isArray(update.order) || update.order.length > 10000 ||
          !Array.isArray(parsed.messages) || new Set<string>(update.order).size !== update.order.length || update.order.some((key: string) => typeof key !== 'string'))
          return this.readThread(id);
        const byId = new Map<string, WireMessage>();
        for (const message of cached.messages.concat(parsed.messages)) byId.set(message.id, message);
        if (update.order.some((key: string) => !byId.has(key))) return this.readThread(id);
        removedMessageIds = cached.messages.filter((item: WireMessage) => !update.order?.includes(item.id)).map((item: WireMessage) => item.id);
        parsed.messages = update.order.map((key: string) => byId.get(key) as WireMessage);
      }
    }
    if (!parsed || parsed.id !== id || !validSummary(parsed) ||
      !Array.isArray(parsed.messages) || !Array.isArray(parsed.pendingRequests) ||
      !Number.isSafeInteger(parsed.totalMessages) || parsed.totalMessages < 0 ||
      typeof parsed.revision !== 'string' ||
      (parsed.controlToken !== null && typeof parsed.controlToken !== 'string') ||
      (parsed.olderCursor !== null && (!Number.isSafeInteger(parsed.olderCursor) ||
        parsed.olderCursor < 0 || parsed.olderCursor > parsed.totalMessages)) ||
      parsed.messages.some((message: WireMessage) => !message ||
        typeof message.id !== 'string' || !message.id ||
        !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string' ||
        (message.images !== undefined && (!Array.isArray(message.images) || message.images.length > 6 ||
          message.images.some((item: ChatImage, index: number) => !item || typeof item.id !== 'string' || !/^[a-f0-9]{64}$/.test(item.id) ||
            message.images?.slice(0, index).some((previous: ChatImage) => previous.id === item.id) ||
            typeof item.label !== 'string' || item.label.length > 160))))) {
      throw new Error('电脑返回了不兼容的会话记录。');
    }
    if (before < 0 && this.snapshotReads.get(id) === sequence) {
      // A plain fresh read deliberately invalidates the old replay cursor.
      this.snapshots.delete(id); this.snapshots.set(id, parsed);
      while (this.snapshots.size > 8) this.snapshots.delete(this.snapshots.keys().next().value as string);
    }
    const detail = new ThreadDetail();
    detail.canDelete = parsed.canDelete === true && typeof parsed.deleteToken === 'string' && parsed.deleteToken.length > 0;
    detail.deleteToken = detail.canDelete ? parsed.deleteToken || '' : '';
    detail.deleteReason = typeof parsed.deleteReason === 'string' ? parsed.deleteReason : '这台电脑尚未启用删除会话。';
    detail.id = parsed.id; detail.title = parsed.title; detail.cwd = parsed.cwd;
    detail.project = typeof parsed.project === 'string' ? parsed.project : '';
    detail.projectId = typeof parsed.projectId === 'string' ? parsed.projectId : '';
    detail.updatedAt = Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    detail.archived = parsed.archived; detail.canControl = parsed.canControl;
    detail.status = parsed.status; detail.controlToken = parsed.controlToken || '';
    detail.activeTurnId = typeof parsed.activeTurnId === 'string' ? parsed.activeTurnId : '';
    detail.interruptToken = typeof parsed.interruptToken === 'string' ? parsed.interruptToken : '';
    detail.queue = projectQueue(parsed.queue);
    detail.queueToken = detail.queue.source === 'bridge' && typeof parsed.queueToken === 'string' ? parsed.queueToken : '';
    detail.sendNowToken = detail.queue.source === 'bridge' && typeof parsed.sendNowToken === 'string' ? parsed.sendNowToken : '';
    detail.hasPending = parsed.pendingRequests.length > 0;
    detail.pendingRequests = parsed.pendingRequests.map((pending: WirePending) => projectPending(pending));
    detail.notice = typeof parsed.notice === 'string' ? parsed.notice : '';
    const page = new MessagePage();
    page.removedMessageIds = removedMessageIds;
    page.messages = parsed.messages.map((item: WireMessage) => {
      const message = new ChatMessage();
      message.id = item.id; message.role = item.role; message.text = item.text;
      message.timestamp = typeof item.timestamp === 'string' ? item.timestamp : '';
      message.phase = typeof item.phase === 'string' ? item.phase : '';
      message.images = (item.images || []).map((source: ChatImage) => {
        const ref = new ChatImage(); ref.id = source.id; ref.label = source.label; return ref;
      });
      return message;
    });
    page.olderCursor = parsed.olderCursor === null ? -1 : parsed.olderCursor;
    page.totalMessages = parsed.totalMessages; page.revision = parsed.revision;
    detail.page = page;
    // A failed write never becomes an automatic retry. The explicit reconnect
    // action creates a fresh client after the user checks the original session.
    if (this.hasUncertain(id)) {
      detail.canControl = false; detail.controlToken = ''; detail.queueToken = ''; detail.sendNowToken = '';
      detail.canDelete = false; detail.deleteToken = '';
      detail.notice = this.uncertain.has(id) ? '上一项操作结果未确认。请先核对电脑原会话，再点“已核对电脑，重新连接”；不要重复提交。' :
        '模型切换结果未确认，请在“模型设置”中刷新核对；不要重复提交。';
    }
    return detail;
  }

  private async loadModelSettings(id: string): Promise<ModelSettings> {
    if (!validThreadId(id)) throw new Error('会话地址无效。');
    let body: string;
    try { body = await this.get('/desktop/api/threads/' + id + '/model-settings'); }
    catch (error) {
      if (error instanceof HttpFailure && [404, 405].includes(error.status)) throw new Error('这台电脑尚未支持模型设置，请更新电脑连接服务。');
      throw error;
    }
    let settings: ModelSettings;
    try { settings = JSON.parse(body) as ModelSettings; } catch { throw new Error('无法读取电脑模型设置。'); }
    if (!settings || typeof settings.model !== 'string' || settings.model.length > 200 ||
      typeof settings.effort !== 'string' || settings.effort.length > 40 ||
      typeof settings.canUpdate !== 'boolean' || typeof settings.updateToken !== 'string' || settings.updateToken.length > 300 ||
      typeof settings.reason !== 'string' || settings.reason.length > 2000 || !Array.isArray(settings.models) || settings.models.length > 200 ||
      (settings.canUpdate && (!settings.model || !settings.updateToken || settings.models.length === 0)) ||
      settings.models.some((item: ModelOption, index: number) => !item || typeof item.id !== 'string' || !item.id || item.id.length > 200 ||
        /[\u0000-\u001f\u007f]/.test(item.id) || settings.models.slice(0, index).some((old: ModelOption) => old.id === item.id) ||
        typeof item.name !== 'string' || !item.name || item.name.length > 200 ||
        typeof item.description !== 'string' || item.description.length > 2000 ||
        typeof item.defaultEffort !== 'string' || item.defaultEffort.length > 40 || !Array.isArray(item.efforts) || item.efforts.length > 12 ||
        item.efforts.some((effort: string) => typeof effort !== 'string' || effort.length > 40))) {
      throw new Error('电脑返回了不兼容的模型设置。');
    }
    return settings;
  }

  async readModelSettings(id: string): Promise<ModelSettings> {
    const target = this.uncertainModels.get(id);
    const mayReconcile = !this.writes.has(id);
    const settings = await this.loadModelSettings(id);
    // Only an explicit settings refresh, after the original POST finished,
    // can resolve its target. canUpdate is the bridge's confirmation that the
    // original owner completed its serialized update/readback reconciliation.
    if (target && mayReconcile && !this.writes.has(id) && this.uncertainModels.get(id) === target &&
      settings.model === target && settings.canUpdate) this.uncertainModels.delete(id);
    if (this.hasUncertain(id)) {
      settings.canUpdate = false; settings.updateToken = '';
      settings.reason = this.uncertain.has(id) ? '上一项操作结果未确认，请先核对电脑原会话，再重新连接。' :
        '模型切换结果未确认，请刷新并核对电脑原会话；不要重复提交。';
    }
    return settings;
  }

  async updateModelSettings(id: string, model: string, displayedToken: string, requestId: string): Promise<ModelSettings> {
    if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model) || !displayedToken || displayedToken.length > 300) {
      throw new Error('请先刷新模型列表并选择模型。');
    }
    this.beginAction(id, requestId);
    let received = false;
    try {
      await this.login();
      const body = new ModelUpdateBody(); body.requestId = requestId; body.updateToken = displayedToken; body.model = model;
      this.safety.uncertainVersion++;
      this.uncertainModels.set(id, model);
      const response = await this.perform('/desktop/api/threads/' + id + '/model-settings', 'POST', JSON.stringify(body), true);
      const result = JSON.parse(response) as ModelUpdateReply;
      if (!result || result.accepted !== true || result.model !== model || typeof result.effort !== 'string') throw new Error('电脑未确认模型切换。');
      received = true;
      // Confirm the original desktop setting with a separate read. Never show
      // success from a local selection or optimistically replay a lost POST.
      const settings = await this.loadModelSettings(id);
      if (settings.model !== model || settings.effort !== result.effort) throw new Error('电脑模型设置尚未确认。');
      this.uncertainModels.delete(id);
      return settings;
    } catch (error) {
      if (!received && error instanceof HttpFailure && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status)) {
        this.uncertainModels.delete(id); throw error;
      }
      if (this.uncertainModels.has(id)) throw new Error('模型切换结果未确认，请刷新并核对电脑原会话；不要重复提交。');
      throw error;
    } finally { this.writes.delete(id); }
  }

  async readImage(threadId: string, imageId: string): Promise<string> {
    if (!validThreadId(threadId) || !/^[a-f0-9]{64}$/.test(imageId)) throw new Error('图片地址无效。');
    let body: string;
    try { body = await this.get('/desktop/api/threads/' + threadId + '/images/' + imageId); }
    catch (error) {
      if (error instanceof HttpFailure && [403, 404, 409, 413, 415].includes(error.status)) {
        throw new Error(error.status === 413 ? '图片过大，请在电脑压缩到 2 MiB 内后重新发送。' :
          '图片不可用或已更新，请刷新会话；截图需保存在电脑项目目录中。');
      }
      throw error;
    }
    let image: ImageReply;
    try { image = JSON.parse(body) as ImageReply; } catch { throw new Error('电脑返回的图片格式无效。'); }
    if (!image || image.id !== imageId || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mime) ||
      typeof image.base64 !== 'string' || image.base64.length === 0 || image.base64.length > 2796204 ||
      image.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64)) {
      throw new Error('电脑返回的图片格式或大小无效。');
    }
    return 'data:' + image.mime + ';base64,' + image.base64;
  }

  async sendMessage(id: string, text: string, controlToken: string, requestId: string): Promise<void> {
    if (!text.trim() || utf8Length(text) > 65536 || !validThreadId(requestId)) throw new Error('消息为空、超过 64 KiB 或请求编号无效。');
    if (this.writes.has(id) || this.hasUncertain(id)) throw new Error('上一项操作尚未确认，请先查看原会话。');
    this.writes.add(id);
    try {
      const detail = await this.readThread(id);
      if (!canSend(detail.status, detail.canControl, detail.archived, detail.hasPending, detail.controlToken) || detail.queue.messages.length > 0) {
        throw new Error('该会话正在运行、已归档、等待确认或尚未打开。');
      }
      // Refreshing obtains a new owner-bound control token. Keep the caller's
      // requirement explicit; a nonempty displayed token is mandatory too.
      if (!controlToken) throw new Error('请先查看最新会话状态。');
      const body = new MessageBody(); body.text = text; body.requestId = requestId;
      body.controlToken = detail.controlToken;
      const payload = JSON.stringify(body);
      if (utf8Length(payload) > 100000) throw new Error('消息转义后的数据过大，请缩短输入。');
      this.markUncertain(id);
      const response = await this.perform('/desktop/api/threads/' + id + '/messages', 'POST', payload, true);
      const result = JSON.parse(response) as ActionReply;
      if (!result || result.accepted !== true) throw new Error('电脑未确认收到消息。');
      this.uncertain.delete(id);
    } catch (error) {
      if (error instanceof HttpFailure && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status)) {
        this.uncertain.delete(id); throw error;
      }
      if (this.uncertain.has(id) && await this.acceptedReceipt(id, requestId, 'messages')) { this.uncertain.delete(id); return; }
      if (this.uncertain.has(id)) throw new Error('发送结果未确认，已保留输入。请先检查电脑原会话，不要重复发送。');
      throw error;
    } finally { this.writes.delete(id); }
  }

  async openThread(id: string): Promise<void> {
    if (!validThreadId(id) || this.writes.has(id) || this.hasUncertain(id)) throw new Error('会话地址无效或上一项操作尚未确认。');
    this.writes.add(id);
    try {
      const detail = await this.readThread(id);
      if (detail.archived) throw new Error('请先在电脑恢复归档。');
      if (detail.canControl) return;
      const response = await this.perform('/desktop/api/threads/' + id + '/open', 'POST', '{}', true);
      const result = JSON.parse(response) as ActionReply;
      if (!result || result.opened !== true) throw new Error('电脑未确认打开会话，请刷新查看。');
    }
    finally { this.writes.delete(id); }
  }

  private beginAction(id: string, requestId: string, allowUncertain: boolean = false): void {
    if (!validThreadId(id) || !validThreadId(requestId)) throw new Error('会话或请求编号无效。');
    if (this.writes.has(id) || (!allowUncertain && this.hasUncertain(id))) throw new Error('上一项操作尚未确认，请先查看原会话。');
    this.writes.add(id);
  }

  async interruptThread(id: string, displayedToken: string, requestId: string): Promise<void> {
    // An exact-turn stop is independent of an earlier ambiguous message. It
    // still shares the in-flight lock so no actions can race this preflight.
    this.beginAction(id, requestId, true);
    try {
      const detail = await this.readThread(id);
      if (!displayedToken || !detail.activeTurnId || !detail.interruptToken || detail.archived) {
        throw new Error('当前没有可停止的任务，请刷新查看。');
      }
      const body = new ThreadActionBody(); body.requestId = requestId; body.interruptToken = displayedToken;
      // Keep the token the user saw: the server binds it to that exact turn.
      await this.submitPending(id, 'interrupt', JSON.stringify(body), true);
    } finally { this.writes.delete(id); }
  }

  async queueMessage(id: string, text: string, displayedToken: string, requestId: string): Promise<void> {
    if (!text.trim() || utf8Length(text) > 65536) throw new Error('消息为空或超过64 KiB。');
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      if (!displayedToken || !detail.queueToken || detail.queue.source !== 'bridge' || !detail.canControl || detail.archived ||
        detail.hasPending || !['idle', 'running'].includes(detail.status)) throw new Error('会话暂时无法加入待发队列，请刷新查看。');
      const body = new ThreadActionBody(); body.requestId = requestId; body.queueToken = displayedToken; body.text = text;
      await this.submitPending(id, 'queue', JSON.stringify(body));
    } finally { this.writes.delete(id); }
  }

  async removeQueued(id: string, queueId: string, requestId: string): Promise<void> {
    if (!validThreadId(queueId)) throw new Error('待发消息编号无效。');
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      const item = detail.queue.messages.find((job: QueuedMessage) => job.id === queueId);
      if (detail.archived || !item || item.status !== 'queued') throw new Error('这条消息已提交或结果未确认，请先核对会话。');
      const body = new ThreadActionBody(); body.requestId = requestId; body.queueId = queueId;
      await this.submitPending(id, 'queue/remove', JSON.stringify(body));
    } finally { this.writes.delete(id); }
  }

  async editQueued(id: string, displayed: QueuedMessage, text: string, requestId: string): Promise<void> {
    if (!text.trim() || utf8Length(text) > 65536) throw new Error('消息为空或超过64 KiB。');
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      this.reviewedQueueMessage(detail, displayed);
      const body = new ThreadActionBody(); body.requestId = requestId; body.queueId = displayed.id;
      body.revision = displayed.revision; body.text = text;
      await this.submitPending(id, 'queue/edit', JSON.stringify(body), true);
    } finally { this.writes.delete(id); }
  }

  async deleteThread(id: string, displayedDeleteToken: string, requestId: string): Promise<void> {
    if (!displayedDeleteToken) throw new Error('请先查看并确认要删除的会话。');
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      if (!detail.canDelete || !detail.deleteToken || !['idle', 'offline'].includes(detail.status) || detail.hasPending || detail.queue.messages.length > 0)
        throw new Error(detail.deleteReason || '当前会话暂时不能删除，请刷新后查看。');
      const body = new ThreadActionBody(); body.requestId = requestId; body.deleteToken = displayedDeleteToken;
      await this.submitPending(id, 'delete', JSON.stringify(body), true);
    } finally { this.writes.delete(id); }
  }

  async sendQueuedNow(id: string, displayed: QueuedMessage, requestId: string): Promise<void> {
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      this.reviewedQueueMessage(detail, displayed);
      if (!detail.canControl || !detail.sendNowToken || detail.hasPending || !['idle', 'running'].includes(detail.status) ||
        detail.queue.messages.some((job: QueuedMessage) => job.status !== 'queued')) throw new Error('当前会话暂时无法立即发送，请刷新后查看。');
      const body = new ThreadActionBody(); body.requestId = requestId; body.queueId = displayed.id;
      body.revision = displayed.revision; body.sendNowToken = detail.sendNowToken;
      await this.submitPending(id, 'queue/send', JSON.stringify(body), true);
    } finally { this.writes.delete(id); }
  }

  private reviewedQueueMessage(detail: ThreadDetail, displayed: QueuedMessage): void {
    const current = detail.queue.messages.find((job: QueuedMessage) => job.id === displayed.id);
    if (detail.archived || detail.queue.source !== 'bridge' || !validThreadId(displayed.id) ||
      !/^[a-f0-9]{64}$/.test(displayed.revision) || !current || current.status !== 'queued' || current.revision !== displayed.revision) {
      throw new Error('这条待发消息已变化或发送，请刷新后核对；编辑文字仍保留。');
    }
  }

  async resumeQueue(id: string, requestId: string): Promise<void> {
    this.beginAction(id, requestId);
    try {
      const detail = await this.readThread(id);
      if (!detail.canControl || !detail.queueToken || detail.archived || !detail.queue.paused ||
        detail.hasPending || detail.queue.messages.some((job: QueuedMessage) => job.status !== 'queued')) {
        throw new Error('请先核对电脑状态与待发队列，当前无法恢复。');
      }
      const body = new ThreadActionBody(); body.requestId = requestId; body.queueToken = detail.queueToken;
      await this.submitPending(id, 'queue/resume', JSON.stringify(body));
    } finally { this.writes.delete(id); }
  }

  private workspacePath(id: string, operation: string, path: string): string {
    if (!validThreadId(id) || typeof path !== 'string' || path.length > 4096 || path.startsWith('/') ||
      /[\u0000-\u001f\u007f\\]/.test(path) || path.split('/').includes('..')) throw new Error('请选择当前项目内的文件。');
    return '/desktop/api/threads/' + id + '/workspace/' + operation + '?path=' + encodeURIComponent(path);
  }

  async listWorkspace(id: string, path: string = ''): Promise<WorkspaceDirectory> {
    const parsed = JSON.parse(await this.get(this.workspacePath(id, 'files', path))) as WorkspaceDirectory;
    if (!parsed || typeof parsed.path !== 'string' || typeof parsed.truncated !== 'boolean' ||
      !Array.isArray(parsed.entries) || parsed.entries.length > 500 || parsed.entries.some((item: WorkspaceEntry) =>
        !item || typeof item.name !== 'string' || typeof item.path !== 'string' || !['directory', 'file'].includes(item.kind)))
      throw new Error('无法读取项目文件列表，请更新电脑连接服务。');
    return parsed;
  }

  async readWorkspaceFile(id: string, path: string): Promise<WorkspaceFile> {
    const parsed = JSON.parse(await this.get(this.workspacePath(id, 'file', path))) as WorkspaceFile;
    if (!parsed || parsed.path !== path || typeof parsed.content !== 'string' || parsed.content.length > 262144 ||
      !Number.isSafeInteger(parsed.size) || parsed.size < 0 || parsed.size > 262144) throw new Error('无法读取该文本文件。');
    return parsed;
  }

  async readWorkspaceGit(id: string): Promise<WorkspaceGit> {
    const parsed = JSON.parse(await this.get(this.workspacePath(id, 'git', ''))) as WorkspaceGit;
    if (!parsed || typeof parsed.branch !== 'string' || typeof parsed.truncated !== 'boolean' ||
      !Array.isArray(parsed.files) || parsed.files.length > 500 || parsed.files.some((item: WorkspaceChange) =>
        !item || typeof item.path !== 'string' || typeof item.previousPath !== 'string' || typeof item.untracked !== 'boolean' ||
        typeof item.index !== 'string' || item.index.length !== 1 || typeof item.worktree !== 'string' || item.worktree.length !== 1))
      throw new Error('无法读取 Git 改动列表。');
    return parsed;
  }

  async readWorkspaceDiff(id: string, path: string, staged: boolean): Promise<WorkspaceDiff> {
    const route = this.workspacePath(id, 'diff', path) + '&staged=' + (staged ? '1' : '0');
    const parsed = JSON.parse(await this.get(route)) as WorkspaceDiff;
    if (!parsed || parsed.path !== path || typeof parsed.content !== 'string' || parsed.content.length > 1048576 ||
      typeof parsed.staged !== 'boolean' || typeof parsed.untracked !== 'boolean') throw new Error('无法读取文件差异。');
    return parsed;
  }

  async readActivity(): Promise<ActivityFeed> {
    const parsed = JSON.parse(await this.get('/desktop/api/activity')) as ActivityFeed;
    if (!parsed || !Number.isFinite(parsed.observedAt) || typeof parsed.truncated !== 'boolean' ||
      !Array.isArray(parsed.threads) || parsed.threads.length > 60 || parsed.threads.some((item: ActivityThread) =>
        !item || !validThreadId(item.id) || typeof item.title !== 'string' || typeof item.project !== 'string' ||
        typeof item.cwd !== 'string' || typeof item.canControl !== 'boolean' ||
        !['running', 'idle', 'offline', 'unknown', 'needsApproval'].includes(item.status) ||
        typeof item.turnId !== 'string' || (item.turnId.length > 0 && !validThreadId(item.turnId)) ||
        !['', 'inProgress', 'completed', 'failed', 'interrupted'].includes(item.turnStatus)))
      throw new Error('任务动态不兼容，请更新电脑连接服务。');
    return parsed;
  }

  async listProjects(): Promise<ProjectDirectory[]> {
    const body = await this.get('/desktop/api/projects');
    let parsed: ProjectListReply;
    try { parsed = JSON.parse(body) as ProjectListReply; } catch { throw new Error('无法读取电脑项目目录。'); }
    if (!parsed || !Array.isArray(parsed.projects) || parsed.projects.length > 200 ||
      parsed.projects.some((project: ProjectDirectory) => !project || typeof project.name !== 'string' ||
        typeof project.id !== 'string' || !project.id || project.id.length > 300 || /[\u0000-\u001f\u007f]/.test(project.id) ||
        typeof project.cwd !== 'string' || (project.cwd !== '' && !project.cwd.startsWith('/')) || project.cwd.length > 4096 || /[\u0000-\u001f\u007f]/.test(project.cwd) ||
        !Array.isArray(project.rootPaths) || project.rootPaths.length > 100 ||
        (project.rootPaths.length === 0 ? project.cwd !== '' : !project.rootPaths.includes(project.cwd)) ||
        project.rootPaths.some((root: string) => typeof root !== 'string' || !root.startsWith('/') || root.length > 4096 || /[\u0000-\u001f\u007f]/.test(root)))) {
      throw new Error('电脑项目列表不兼容，请更新这台电脑的连接服务。');
    }
    return parsed.projects;
  }

  async createThread(cwd: string, requestId: string, projectId: string = ''): Promise<ThreadSummary> {
    if (typeof cwd !== 'string' || (cwd !== '' && (!cwd.startsWith('/') || cwd.length > 4096 || /[\u0000-\u001f\u007f]/.test(cwd))) ||
      typeof projectId !== 'string' || projectId.length > 300 || /[\u0000-\u001f\u007f]/.test(projectId) || !validThreadId(requestId)) {
      throw new Error('请填写电脑上的绝对目录。');
    }
    const key = 'new-thread';
    if (this.writes.has(key) || this.uncertain.has(key)) throw new Error('上一项新建结果未确认，请先刷新列表核对并重新连接。');
    this.writes.add(key);
    try {
      await this.login();
      const body = new CreateThreadBody();
      if (cwd !== '') body.cwd = cwd;
      body.projectId = projectId || null; body.requestId = requestId;
      this.markUncertain(key);
      const response = await this.perform('/desktop/api/threads', 'POST', JSON.stringify(body), true);
      const result = JSON.parse(response) as NewThreadReply;
      if (!result || !validSummary(result.thread) || result.thread.archived || typeof result.thread.project !== 'string' || !Number.isFinite(result.thread.updatedAt)) {
        throw new Error('电脑未返回新会话。');
      }
      result.thread.projectId = typeof result.thread.projectId === 'string' ? result.thread.projectId : '';
      if (result.thread.projectId !== projectId) throw new Error('电脑未确认新会话的项目归属。');
      this.uncertain.delete(key); return result.thread;
    } catch (error) {
      if (error instanceof HttpFailure && [400, 422].includes(error.status)) { this.uncertain.delete(key); throw error; }
      if (this.uncertain.has(key)) throw new Error('新建结果未确认，请先刷新会话列表核对，避免重复创建；已核对后重新连接。');
      throw error;
    } finally { this.writes.delete(key); }
  }

  private reviewedPending(detail: ThreadDetail, displayed: PendingRequest, controlToken: string): PendingRequest {
    if (!controlToken || detail.archived || !detail.canControl || !detail.controlToken ||
      !['idle', 'needsApproval'].includes(detail.status)) throw new Error('请刷新待确认内容，确认电脑仍可操作。');
    const current = detail.pendingRequests.find((pending: PendingRequest) => pending.id === displayed.id);
    if (!current || !displayed.reviewFingerprint || current.reviewFingerprint !== displayed.reviewFingerprint) {
      throw new Error('待确认内容已改变，请重新查看后再操作。');
    }
    return current;
  }

  private async submitPending(id: string, action: string, payload: string, acceptExplicitRejection: boolean = false): Promise<void> {
    if (utf8Length(payload) > 100000) throw new Error('回答转义后的数据过大，请缩短输入。');
    const alreadyUncertain = this.uncertain.has(id);
    this.markUncertain(id);
    try {
      const response = await this.perform('/desktop/api/threads/' + id + '/' + action, 'POST', payload, true);
      const result = JSON.parse(response) as ActionReply;
      if (!result || result.accepted !== true) throw new Error('电脑未确认此操作。');
      // A confirmed stop does not confirm an earlier message or queue write.
      if (!alreadyUncertain) this.uncertain.delete(id);
    } catch (error) {
      if (acceptExplicitRejection && !alreadyUncertain && error instanceof HttpFailure && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status)) {
        this.uncertain.delete(id);
        throw error;
      }
      const requestId = (JSON.parse(payload) as ThreadActionBody).requestId;
      if (!alreadyUncertain && await this.acceptedReceipt(id, requestId, action)) { this.uncertain.delete(id); return; }
      throw new Error('操作结果未确认。请先核对电脑原会话，不要重复提交。');
    }
  }

  async decidePending(id: string, displayed: PendingRequest, decision: string, controlToken: string, requestId: string): Promise<void> {
    if (!validThreadId(id) || !validThreadId(requestId) || !['accept', 'decline'].includes(decision)) {
      throw new Error('仅支持本次允许或拒绝。');
    }
    if (this.writes.has(id) || this.hasUncertain(id)) throw new Error('上一项操作尚未确认，请先查看原会话。');
    this.writes.add(id);
    try {
      const detail = await this.readThread(id);
      const pending = this.reviewedPending(detail, displayed, controlToken);
      const allowed = decision === 'accept' ? pending.kind === 'command' && pending.canAccept :
        ['command', 'file'].includes(pending.kind) && pending.canDecline;
      if (!allowed) throw new Error('请在电脑上查看并确认此操作。');
      const body = new DecisionBody(); body.requestId = requestId; body.controlToken = detail.controlToken;
      body.pendingRequestId = pending.id; body.method = pending.method; body.decision = decision;
      await this.submitPending(id, 'decisions', JSON.stringify(body));
    } finally { this.writes.delete(id); }
  }

  async answerPending(id: string, displayed: PendingRequest, answers: PendingAnswer[], controlToken: string, requestId: string): Promise<void> {
    if (!validThreadId(id) || !validThreadId(requestId) || !Array.isArray(answers)) throw new Error('回答或请求编号无效。');
    if (this.writes.has(id) || this.hasUncertain(id)) throw new Error('上一项操作尚未确认，请先查看原会话。');
    this.writes.add(id);
    try {
      const detail = await this.readThread(id);
      const pending = this.reviewedPending(detail, displayed, controlToken);
      if (!pending.answerable || pending.kind !== 'questions' || answers.length !== pending.questions.length) {
        throw new Error('请在电脑回答此问题。');
      }
      const body = new AnswerBody(); body.requestId = requestId; body.controlToken = detail.controlToken;
      body.pendingRequestId = pending.id;
      const used = new Set<string>();
      let totalBytes = 0;
      for (const answer of answers) {
        if (!answer || !safeQuestionId(answer.questionId) || used.has(answer.questionId) ||
          typeof answer.answer !== 'string' || !answer.answer.trim()) throw new Error('请完整回答全部问题。');
        const question = pending.questions.find((question: PendingQuestion) => question.id === answer.questionId);
        if (!question || (question.options.length > 0 && !question.isOther &&
          !question.options.some((option: PendingOption) => option.label === answer.answer))) throw new Error('回答不在可选范围内。');
        used.add(answer.questionId); totalBytes += utf8Length(answer.answer);
        if (totalBytes > 65536) throw new Error('回答超过 64 KiB，请缩短输入。');
        body.answers[answer.questionId] = [answer.answer];
      }
      // Explicit client errors confirm rejection before dispatch. Preserve
      // uncertain-state protection for a timeout, lost response, or server error.
      await this.submitPending(id, 'answers', JSON.stringify(body), true);
    } finally { this.writes.delete(id); }
  }
}
