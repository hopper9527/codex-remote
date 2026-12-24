import { textBytes } from './ConversationView';

const MAX_DRAFT_BYTES: number = 65536;

// Defaults deliberately describe a disconnected, unread conversation. A UI
// must explicitly supply fresh state before any message can become sendable.
export class ComposerInput {
  pageVisible: boolean = false;
  controlFresh: boolean = false;
  busy: boolean = false;
  loadingDetail: boolean = false;
  loadingOlder: boolean = false;
  showingCache: boolean = false;
  archived: boolean = false;
  canControl: boolean = false;
  status: string = 'offline';
  controlToken: string = '';
  activeTurnId: string = '';
  interruptToken: string = '';
  queueToken: string = '';
  queueSource: string = '';
  queuePaused: boolean = false;
  queueCount: number = 0;
  queueHasUnconfirmed: boolean = false;
  hasPending: boolean = false;
  notice: string = '';
  errorText: string = '';
  draft: string = '';
}

export class ComposerState {
  allowed: boolean = false;
  label: string = '发送';
  reason: string = '';
  action: string = 'none';
  primaryMode: string = 'send';
  canInterrupt: boolean = false;
  canQueue: boolean = false;
  canManageQueue: boolean = false;
  canResumeQueue: boolean = false;
}

function blocked(label: string, reason: string, action: string = 'none'): ComposerState {
  const result = new ComposerState();
  result.label = label; result.reason = reason; result.action = action;
  return result;
}

// One source for both the button gate and its explanation. This is only a
// presentation decision: the client still reads fresh owner-bound state
// immediately before a write, and the server independently checks it again.
function messageState(input: ComposerInput): ComposerState {
  if (input.notice.includes('未确认') || input.errorText.includes('未确认')) {
    return blocked('结果待核对', '上一项操作结果未确认。请先核对电脑原会话，再重新连接；不要重复发送。', 'reconnect');
  }
  if (!input.pageVisible) return blocked('等待返回', '返回会话后会重新核对电脑状态。', 'refresh');
  if (input.busy) return blocked('处理中…', '正在等待电脑确认，请勿重复提交。');
  if (input.archived) return blocked('已归档', '这条记录仅供查看，请先在电脑恢复后再继续。');
  if (input.loadingDetail || input.showingCache) {
    return blocked('正在同步', input.showingCache ? '已显示本机缓存，正在核对电脑最新状态。草稿可先填写。' :
      '正在读取电脑最新状态，草稿可先填写。');
  }
  if (input.loadingOlder) return blocked('加载历史中', '正在读取更早记录，完成后可继续发送。');
  if (!input.controlFresh) {
    return input.errorText.length > 0 ?
      blocked('刷新状态', '尚未取得电脑最新状态。请检查连接后刷新，草稿会保留。', 'refresh') :
      blocked('刷新状态', '需要核对电脑最新状态，刷新后可继续。', 'refresh');
  }
  // Running conversations intentionally have no send token. Explain the
  // actual runtime state before considering token absence or an empty draft.
  if (input.status === 'running') {
    return blocked('任务进行中', '电脑任务仍在运行。你可以先写草稿，任务结束后再发送。', 'refresh');
  }
  if (input.status === 'offline' || !input.canControl) {
    return blocked('连接原会话', '点“连接这条会话”后，电脑会加载原会话；连接成功即可在手机发送。', 'open');
  }
  if (input.hasPending || input.status === 'needsApproval') {
    return blocked('先处理待确认', '这条会话正在等待确认或回答，请先查看待确认面板。', 'review');
  }
  if (input.status !== 'idle' || input.controlToken.length === 0) {
    return blocked('刷新状态', '电脑尚未确认这条会话可以发送，请刷新状态。', 'refresh');
  }
  if (input.draft.trim().length === 0) return blocked('发送', '输入消息后即可发送到电脑上的原会话。');
  if (textBytes(input.draft) > MAX_DRAFT_BYTES) {
    return blocked('内容过长', '输入超过 64 KiB，请缩短内容后发送。');
  }
  const result = new ComposerState();
  result.allowed = true; result.reason = '可以发送到电脑上的原会话，沿用电脑设置。';
  return result;
}

// Interrupting and queuing are separate capabilities. An idle send token
// never grants either operation, and a running turn never becomes sendable.
export function composerState(input: ComposerInput): ComposerState {
  const result = messageState(input);
  result.primaryMode = input.status === 'running' || input.queueCount > 0 ? 'queue' : 'send';
  const visibleFresh = input.pageVisible && input.controlFresh && !input.busy && !input.loadingDetail && !input.loadingOlder &&
    !input.showingCache && !input.archived;
  const fresh = visibleFresh && !input.notice.includes('未确认') && !input.errorText.includes('未确认');
  // A turn-bound interruption remains possible while an unrelated message or
  // queue mutation has an unknown result. It does not resend that mutation.
  result.canInterrupt = visibleFresh && input.activeTurnId.length > 0 && input.interruptToken.length > 0;
  result.canManageQueue = fresh && input.queueSource === 'bridge';
  result.canResumeQueue = result.canManageQueue && input.canControl && input.queuePaused && input.queueToken.length > 0 &&
    !input.hasPending && !input.queueHasUnconfirmed;
  result.canQueue = result.canManageQueue && input.canControl && input.queueToken.length > 0 && !input.hasPending && !input.queueHasUnconfirmed &&
    (input.status === 'running' || input.status === 'idle') && input.draft.trim().length > 0 && textBytes(input.draft) <= MAX_DRAFT_BYTES;
  if (input.queueCount > 0 && result.allowed) {
    result.allowed = false;
    result.label = input.queuePaused ? '待发已暂停' : '已有待发消息';
    result.reason = input.queuePaused ? '电脑待发队列已暂停。可查看队列，确认后继续待发；新草稿只会加入队尾。' :
      '电脑已有待发消息。新草稿会加入队尾，按顺序发送。';
    if (input.queueHasUnconfirmed) {
      result.label = '待发待核对';
      result.reason = '电脑队列有正在提交或结果待核对的消息，请先查看待发队列；不要重复加入。';
    }
  } else if (result.canQueue && input.status === 'running') {
    result.reason = input.queuePaused ? '电脑任务仍在运行，待发队列已暂停。草稿可加入队尾，确认后再继续待发。' :
      '电脑任务仍在运行。排队会把草稿保存到电脑待发队列，当前轮结束后按顺序发送；停止会中断当前轮。';
  }
  return result;
}

function checkedDraft(value: string): string {
  if (textBytes(value) > MAX_DRAFT_BYTES) throw new Error('加入后会超过 64 KiB，草稿未改变。请先缩短内容。');
  return value;
}

// Add a readable paragraph boundary without changing either input. A failed
// insertion throws before returning a replacement; it never clips text or a
// Unicode pair, so the caller can retain its original draft verbatim.
export function appendDraft(draft: string, insertion: string): string {
  if (draft.length === 0) return checkedDraft(insertion);
  if (insertion.length === 0) return checkedDraft(draft);
  let boundary: number = 0;
  for (let index = draft.length - 1; index >= 0 && boundary < 2 && draft[index] === '\n'; index--) boundary++;
  for (let index = 0; index < insertion.length && boundary < 2 && insertion[index] === '\n'; index++) boundary++;
  return checkedDraft(draft + '\n'.repeat(2 - boundary) + insertion);
}

export function quoteDraft(draft: string, text: string): string {
  if (text.length === 0) return checkedDraft(draft);
  const quoted = text.replace(/\r\n/g, '\n').split('\n')
    .map((line: string) => line.length > 0 ? '> ' + line : '>').join('\n');
  return appendDraft(draft, quoted + '\n\n');
}

export function codeDraft(draft: string): string {
  return appendDraft(draft, '```\n\n```\n');
}

// These are editable suggestions only. None of the draft helpers knows about
// a connection, a request, an approval, or a model execution.
export function presetText(key: string): string {
  if (key === 'continue') return '请根据当前进度继续完成任务，遇到需要我决定的关键问题再询问。';
  if (key === 'plan') return '请先列出接下来要完成的步骤、依赖和验证方法。';
  if (key === 'review') return '请检查当前改动，重点指出可能的缺陷、边界情况和回归风险。';
  if (key === 'test') return '请运行与当前改动相关的检查和测试，修复发现的问题，并报告结果。';
  if (key === 'summary') return '请总结当前进度、已完成的改动、验证结果和剩余事项。';
  return '';
}
