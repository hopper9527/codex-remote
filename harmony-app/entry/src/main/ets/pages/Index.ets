import { common } from '@kit.AbilityKit';
import { UiTheme } from '../presentation/UiTheme';
import { KeyboardAvoidMode } from '@kit.ArkUI';
import { pasteboard } from '@kit.BasicServicesKit';
import { ClientController } from '../services/ClientController';
import { recoverableReadFailure } from '../services/BridgeClient';
import { ReadRecovery } from '../presentation/ReadRecovery';
import { MessageImage } from '../components/MessageImage';
import { ComputerProfile, ThreadSummary, MessagePage, ThreadDetail, ChatMessage, ChatImage,
  WorkspaceEntry, WorkspaceChange, ActivityThread, ActivityEvent, PendingRequest, PendingQuestion, PendingOption, PendingAnswer, ProjectDirectory, QueuedMessage, ModelOption, ModelSettings } from '../model/Types';
import { DisplayBlock, messageBlocks, textBytes, timeLabel, HistoryMemoryCache } from '../presentation/ConversationView';
import { ComposerInput, ComposerState, composerState, appendDraft, quoteDraft, presetText } from '../presentation/ComposerState';
import { ProjectListItem, NewThreadTarget, projectThreads, projectItems, newThreadTarget } from '../presentation/ProjectNavigation';
import { ActivityMonitor, activityLabel } from '../presentation/ActivityMonitor';
import { QueueUiInput, QueuedActions, queuedActions, queueEditMatches, queueEditTextValid, queuePreview } from '../presentation/QueuePresentation';

class DisplayMessage extends ChatMessage {
  renderKey: string = '';
}

function sameMessage(left: ChatMessage, right: ChatMessage): boolean {
  return left.id === right.id && left.role === right.role && left.text === right.text &&
    left.phase === right.phase && left.timestamp === right.timestamp &&
    JSON.stringify(left.images || []) === JSON.stringify(right.images || []);
}

class MessageDataSource implements IDataSource {
  private items: DisplayMessage[] = [];
  private listeners: DataChangeListener[] = [];
  private sequence: number = 0;
  totalCount(): number { return this.items.length; }
  getData(index: number): DisplayMessage { return this.items[index]; }
  registerDataChangeListener(listener: DataChangeListener): void { this.listeners.push(listener); }
  unregisterDataChangeListener(listener: DataChangeListener): void {
    this.listeners = this.listeners.filter((item: DataChangeListener) => item !== listener);
  }
  replace(next: ChatMessage[]): void {
    const previous = this.items;
    const byId: Map<string, DisplayMessage> = new Map<string, DisplayMessage>();
    previous.forEach((item: DisplayMessage) => byId.set(item.id, item));
    const visible = next.filter((item: ChatMessage) =>
      (item.role === 'user' || !['commentary', 'analysis', 'plan', 'activity'].includes(item.phase)) &&
      (item.text.trim().length > 0 || (item.images || []).length > 0)).map((source: ChatMessage) => {
      const old = byId.get(source.id);
      if (old && sameMessage(old, source)) return old;
      // LazyForEach rebuilds a row only when its key changes. Keep immutable
      // row snapshots and version only the row whose visible content changed.
      const item = new DisplayMessage();
      item.id = source.id; item.role = source.role; item.text = source.text;
      item.phase = source.phase; item.timestamp = source.timestamp;
      item.images = JSON.parse(JSON.stringify(source.images || [])) as ChatImage[];
      item.renderKey = source.id + ':' + (++this.sequence).toString();
      return item;
    });
    const sameKeys = previous.length === visible.length && previous.every((item: ChatMessage, index: number) => item.id === visible[index].id);
    this.items = visible;
    if (sameKeys) {
      visible.forEach((item: DisplayMessage, index: number) => {
        if (previous[index].renderKey !== item.renderKey) {
          this.listeners.forEach((listener: DataChangeListener) => listener.onDataChange(index));
        }
      });
    } else this.listeners.forEach((listener: DataChangeListener) => listener.onDataReloaded());
  }
}

class QuestionDraft {
  key: string = '';
  selection: number = -1;
  text: string = '';
}

@Component
struct MessageBody {
  @Prop @Watch('rebuild') text: string = '';
  @State private blocks: DisplayBlock[] = [];
  onCopy: (text: string) => void = (_text: string): void => {};
  aboutToAppear(): void { this.rebuild(); }
  private rebuild(): void { this.blocks = messageBlocks(this.text); }
  build() {
    Column({ space: 12 }) {
      ForEach(this.blocks, (block: DisplayBlock) => {
        if (block.kind === 'code') {
          Column({ space: 8 }) {
            Row() {
              Text(block.language || '代码').fontSize(12).fontColor(UiTheme.secondary)
              Blank()
              Button('复制代码', { type: ButtonType.Normal }).fontSize(12).height(44)
                .backgroundColor(UiTheme.transparent).fontColor(UiTheme.ink).padding({ left: 6, right: 6 })
                .onClick(() => this.onCopy(block.text))
            }.width('100%')
            Text(block.text).fontSize(12).lineHeight(22).fontFamily(UiTheme.codeFont).fontColor(UiTheme.ink)
              .width('100%').copyOption(CopyOptions.InApp)
          }.padding(12).width('100%').borderRadius(12).backgroundColor(UiTheme.soft)
        } else if (block.kind === 'heading') {
          Text(block.text).fontSize(block.level === 1 ? 20 : 18).fontWeight(FontWeight.Medium)
            .fontColor(UiTheme.ink).lineHeight(27).width('100%').copyOption(CopyOptions.InApp)
        } else if (block.kind === 'quote') {
          Text(block.text).fontSize(15).fontColor(UiTheme.secondary).lineHeight(25).width('100%')
            .padding({ left: 12, right: 10, top: 8, bottom: 8 }).backgroundColor(UiTheme.soft).borderRadius(6)
            .copyOption(CopyOptions.InApp)
        } else {
          Text(block.text).fontSize(16).lineHeight(28).fontColor(UiTheme.ink).width('100%').copyOption(CopyOptions.InApp)
        }
      }, (_block: DisplayBlock, index: number) => index.toString())
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}

@Component
struct ActivityMessage {
  @Prop text: string = '';
  @State private expanded: boolean = false;
  onCopy: (text: string) => void = (_text: string): void => {};
  build() {
    Column({ space: 8 }) {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          Text(this.expanded ? '▾' : '▸').fontSize(14).fontColor(UiTheme.secondary)
          Text(this.text.split('\n')[0]).fontSize(13).fontColor(UiTheme.secondary).layoutWeight(1)
        }.width('100%').padding(10)
      }.width('100%').backgroundColor(UiTheme.soft).borderRadius(9)
        .onClick(() => this.expanded = !this.expanded)
      if (this.expanded) { MessageBody({ text: this.text, onCopy: this.onCopy }) }
    }.width('100%')
  }
}

@Entry
@Component
struct Index {
  @State private toolPage: string = '';
  @State private toolLoading: boolean = false;
  @State private toolFailed: boolean = false;
  @State private toolPath: string = '';
  @State private toolNotice: string = '';
  @State private toolContent: string = '';
  @State private toolEntries: WorkspaceEntry[] = [];
  @State private toolChanges: WorkspaceChange[] = [];
  @State private activityThreads: ActivityThread[] = [];
  @State private activityEvents: ActivityEvent[] = [];
  @State private activityNotice: string = '';
  @State private activityAlerts: boolean = true;
  private toolEpoch: number = 0;
  private toolRequestMode: string = 'files';
  private toolRequestPath: string = '';
  private toolRequestStaged: boolean = false;
  @State private activityBusy: boolean = false;
  @State private activityFailed: boolean = false;
  private activityRequest: number = 0;
  private activityComputer: string = '';
  private activityMonitors: Map<string, ActivityMonitor> = new Map<string, ActivityMonitor>();
  @State private screen: string = 'computers';
  @State private imagePreview: string = '';
  @State private imageLabel: string = '';
  @State private imageZoom: number = 1;
  @State private imageX: number = 0;
  @State private imageY: number = 0;
  private imageStartZoom: number = 1;
  private imageStartX: number = 0;
  private imageStartY: number = 0;
  @State private computers: ComputerProfile[] = [];
  @State private currentComputer: ComputerProfile = new ComputerProfile();
  @State private threads: ThreadSummary[] = [];
  @State private archived: boolean = false;
  @State private search: string = '';
  @State private computerPicker: boolean = false;
  @State private pickerComputers: ComputerProfile[] = [];
  @State private pickerRoutes: ComputerProfile[] = [];
  @State private pickerActiveRoute: string = '';
  @State private detail: ThreadDetail = new ThreadDetail();
  @State private messages: ChatMessage[] = [];
  @State private visibleMessageCount: number = 0;
  @State private olderCursor: number = -1;
  @State private totalMessages: number = 0;
  @State private loadingDetail: boolean = false;
  @State private loadingOlder: boolean = false;
  @State private controlFresh: boolean = false;
  @State private showingCache: boolean = false;
  @State private hasNewMessages: boolean = false;
  @State private nearBottom: boolean = true;
  @State private draft: string = '';
  @State private composerExpanded: boolean = false;
  @State private composerTools: string = '';
  @State private modelSettings: ModelSettings = new ModelSettings();
  @State private selectedModel: string = '';
  @State private loadingModels: boolean = false;
  @State private modelError: string = '';
  private modelReadRequest: number = 0;
  @State private canUndoClear: boolean = false;
  @State private pasting: boolean = false;
  @State private pendingExpanded: boolean = true;
  @State private questionDrafts: QuestionDraft[] = [];
  @State private busy: boolean = false;
  @State private errorText: string = '';
  @State private connectionHint: string = '';
  @State private routeHint: string = '';
  @State private retryingConnection: boolean = false;
  @State private infoText: string = '';
  @State private editId: string = '';
  @State private editName: string = '';
  @State private editAddress: string = '';
  @State private editConnectIp: string = '';
  @State private editKey: string = '';
  @State private confirmForget: boolean = false;
  @State private projects: ProjectDirectory[] = [];
  @State private listMode: string = 'all';
  @State private selectedProjectId: string = '';
  @State private selectedProjectName: string = '';
  @State private newThreadMode: string = 'general';
  @State private newProjectId: string = '';
  @State private projectDirectory: string = '';
  @State private loadingProjects: boolean = false;
  @State private createUncertain: boolean = false;
  @State private queueEditId: string = '';
  @State private queueEditText: string = '';
  @State private queueEditRevision: string = '';
  @State private queueEditOriginal: string = '';
  @State private queueEditContext: string = '';
  @State private threadMenuKey: string = '';
  @State private messageMenuId: string = '';
  @State private listOptions: boolean = false;
  @State private deleteTarget: ThreadDetail = new ThreadDetail();
  @State private deleteComputerId: string = '';
  @State private deleteOriginScreen: string = '';
  @State private deleteOpen: boolean = false;
  @State private deletePreparing: boolean = false;
  @State private deleteUncertain: boolean = false;
  @State private deleteEpoch: number = -1;
  @State private deleteViewVersion: number = -1;
  @State private deletePromptReason: string = '';
  private deleteReadRequest: number = 0;
  private client: ClientController | undefined = undefined;
  private pollTimer: number = -1;
  private activityPollAt: number = 0;
  private readRecovery: ReadRecovery = new ReadRecovery();
  private readEpoch: number = 0;
  private readBusy: boolean = false;
  private pageVisible: boolean = false;
  private viewVersion: number = 0;
  private firstVisibleIndex: number = 0;
  private messageScroller: Scroller = new Scroller();
  private messageData: MessageDataSource = new MessageDataSource();
  private drafts: Map<string, string> = new Map<string, string>();
  private clearedDrafts: Map<string, string> = new Map<string, string>();
  private historyCache: HistoryMemoryCache = new HistoryMemoryCache();
  private lastRevision: string = '';
  private lastPendingFingerprint: string = '';
  private pasteRequest: number = 0;
  private draftVersion: number = 0;
  private projectDrafts: Map<string, string> = new Map<string, string>();
  private projectReadRequest: number = 0;
  private uncertainCreations: Set<string> = new Set<string>();

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext();
    if (!context) { this.errorText = '页面尚未准备好，请退出后重开。'; return; }
    this.client = new ClientController(context as common.UIAbilityContext);
    this.client.watchNetwork(() => { if (this.pageVisible) this.retryConnection(); });
    this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
    this.initialize();
  }
  onPageShow(): void {
    this.pageVisible = true; this.readRecovery.invalidate(); this.client?.prepareForResume();
    this.startPolling(); this.refreshVisible();
    if (this.screen === 'chat' && this.composerTools === 'models') this.loadModelChoices();
    if ((this.screen === 'newThread' && this.newThreadMode === 'project') ||
      (this.screen === 'threads' && this.listMode === 'projects')) this.loadProjectChoices();
  }
  onPageHide(): void {
    this.saveCurrentDraft(); this.client?.flushDrafts?.();
    this.imagePreview = '';
    this.modelReadRequest++; this.loadingModels = false;
    this.modelSettings = new ModelSettings(); this.selectedModel = '';
    this.toolEpoch++; this.toolLoading = false; this.toolPage = '';
    this.activityRequest++; this.activityBusy = false;
    this.pageVisible = false; this.stopPolling(); this.controlFresh = false; this.readRecovery.invalidate();
    this.retryingConnection = false;
    this.readEpoch++;
    // Only GET-owned gates are released. A submitted action keeps its busy
    // state and result lock until that action finishes on its original pool.
    if (this.readBusy) { this.readBusy = false; this.busy = false; }
    this.loadingDetail = false; this.loadingOlder = false;
    this.loadingProjects = false; this.projectReadRequest++;
  }
  aboutToDisappear(): void {
    this.saveCurrentDraft(); this.pageVisible = false; this.stopPolling(); this.viewVersion++;
    this.client?.dispose(); this.client = undefined;
  }
  private async initialize(): Promise<void> {
    if (!this.client) return;
    this.busy = true;
    try { this.computers = await this.client.initialize(); }
    catch (error) { this.reportError(error as Error); }
    finally { this.busy = false; }
  }
  private startPolling(): void {
    if (this.pollTimer !== -1) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = -1;
      await this.refreshVisible(true);
      if (Date.now() - this.activityPollAt >= 15000) { this.activityPollAt = Date.now(); this.refreshActivity(); }
      if (this.pageVisible) this.startPolling();
    }, this.screen === 'chat' ? 1500 : 5000);
  }
  private stopPolling(): void {
    if (this.pollTimer !== -1) { clearTimeout(this.pollTimer); this.pollTimer = -1; }
  }
  private unreadActivity(): number { return this.activityEvents.filter((item: ActivityEvent) => !item.read).length; }
  private async refreshActivity(manual: boolean = false): Promise<void> {
    if (!this.client || !this.pageVisible || !this.currentComputer.id ||
      (this.activityBusy && this.activityComputer === this.currentComputer.id && !manual) ||
      (this.screen !== 'threads' && this.screen !== 'chat')) return;
    const computer = this.currentComputer.id; const epoch = this.readEpoch; const request = ++this.activityRequest;
    if (this.activityComputer !== computer) {
      this.activityComputer = computer; this.activityThreads = []; this.activityEvents = []; this.activityNotice = '';
    }
    this.activityBusy = true; this.activityFailed = false;
    if (manual || this.activityThreads.length === 0) this.activityNotice = '正在读取任务动态…';
    try {
      const result = await this.client.readActivity(computer);
      if (!this.pageVisible || computer !== this.currentComputer.id || epoch !== this.readEpoch || request !== this.activityRequest) return;
      let monitor = this.activityMonitors.get(computer);
      if (!monitor) { monitor = new ActivityMonitor(); this.activityMonitors.set(computer, monitor); }
      const events = monitor.observe(result.threads, Date.now());
      this.activityThreads = result.threads; this.activityEvents = monitor.events.slice();
      this.activityNotice = result.partial ? '部分会话状态待刷新；提醒仅在应用前台检查。' : result.truncated ? '显示最近 60 条会话；提醒仅在应用前台检查。' : '提醒仅在应用前台检查，息屏和退出后不会离线推送。';
      if (this.activityAlerts && events.length > 0) {
        this.getUIContext().getPromptAction().showToast({ message: activityLabel(events[0].kind) + '：' + events[0].title });
      }
    } catch (error) {
      if (this.pageVisible && computer === this.currentComputer.id && epoch === this.readEpoch && request === this.activityRequest) {
        this.activityFailed = true;
        this.activityNotice = manual ? '任务动态暂不可用，请检查电脑连接服务后重试。' : '任务动态连接中断，恢复后继续检查。';
      }
    } finally { if (request === this.activityRequest) this.activityBusy = false; }
  }
  private openActivity(): void {
    if (this.activityComputer !== this.currentComputer.id) { this.activityThreads = []; this.activityEvents = []; this.activityNotice = '正在读取…'; }
    this.toolEpoch++; this.toolPage = 'activity'; this.toolLoading = false; this.refreshActivity(true);
  }
  private async openActivityThread(item: ThreadSummary): Promise<void> {
    if (this.busy) return;
    const monitor = this.activityMonitors.get(this.currentComputer.id);
    monitor?.markRead(item.id); this.activityEvents = monitor ? monitor.events.slice() : [];
    this.toolPage = ''; this.toolEpoch++;
    await this.selectThread(item);
  }
  private closeWorkbench(): void { this.toolEpoch++; this.toolLoading = false; this.toolPage = ''; this.toolContent = ''; this.toolEntries = []; this.toolChanges = []; }
  private async retryWorkbench(): Promise<void> {
    await this.loadWorkbench(this.toolRequestMode, this.toolRequestPath, this.toolRequestStaged);
  }
  private backWorkbench(): void {
    if (this.toolPage === 'file') { this.loadWorkbench('files', this.toolRequestPath.split('/').slice(0, -1).join('/')); return; }
    if (this.toolPage === 'diff') { this.loadWorkbench('git'); return; }
    if (this.toolPage === 'files' && this.toolRequestPath.length > 0) {
      this.loadWorkbench('files', this.toolRequestPath.split('/').slice(0, -1).join('/')); return;
    }
    this.closeWorkbench();
  }
  private async loadWorkbench(mode: string, path: string = '', staged: boolean = false): Promise<void> {
    if (!this.client || !this.detail.id || !this.pageVisible) return;
    const computer = this.currentComputer.id; const id = this.detail.id; const ticket = ++this.toolEpoch;
    this.toolRequestMode = mode; this.toolRequestPath = path; this.toolRequestStaged = staged;
    if (mode === 'files') this.toolPath = path;
    else if (mode === 'file') this.toolPath = path.split('/').slice(0, -1).join('/');
    this.toolPage = mode; this.toolLoading = true; this.toolFailed = false; this.toolNotice = '正在读取…'; this.toolContent = '';
    this.toolEntries = []; this.toolChanges = [];
    try {
      if (mode === 'files') {
        const result = await this.client.listWorkspace(computer, id, path);
        if (ticket !== this.toolEpoch || computer !== this.currentComputer.id || id !== this.detail.id || !this.pageVisible) return;
        this.toolPath = result.path; this.toolEntries = result.entries;
        this.toolNotice = (result.path || '项目根目录') + (result.truncated ? ' · 仅显示部分条目' : '');
      } else if (mode === 'file') {
        const result = await this.client.readWorkspaceFile(computer, id, path);
        if (ticket !== this.toolEpoch || computer !== this.currentComputer.id || id !== this.detail.id || !this.pageVisible) return;
        this.toolNotice = result.path; this.toolContent = result.content || '（空文本文件）';
      } else if (mode === 'git') {
        const result = await this.client.readWorkspaceGit(computer, id);
        if (ticket !== this.toolEpoch || computer !== this.currentComputer.id || id !== this.detail.id || !this.pageVisible) return;
        this.toolChanges = result.files; this.toolNotice = '分支：' + result.branch + (result.truncated ? ' · 仅显示部分改动' : '');
      } else {
        const result = await this.client.readWorkspaceDiff(computer, id, path, staged);
        if (ticket !== this.toolEpoch || computer !== this.currentComputer.id || id !== this.detail.id || !this.pageVisible) return;
        this.toolNotice = result.path + (result.untracked ? ' · 未跟踪文件内容' : result.staged ? ' · 已暂存差异' : ' · 未暂存差异');
        this.toolContent = result.content || '该范围没有文本差异。';
      }
    } catch (error) {
      if (ticket === this.toolEpoch && this.pageVisible && computer === this.currentComputer.id && id === this.detail.id) {
        this.toolFailed = true; this.toolNotice = (error as Error).message || '读取失败，请重试。';
      }
    } finally { if (ticket === this.toolEpoch) this.toolLoading = false; }
  }

  private async refreshVisible(automatic: boolean = false): Promise<boolean> {
    if (!this.pageVisible || this.busy || this.loadingDetail || this.loadingOlder || !this.client) return false;
    if (this.screen !== 'chat' && this.screen !== 'threads') return false;
    const version = this.viewVersion;
    const ticket = this.readRecovery.begin(this.currentComputer.id + ':' + this.screen + ':' + this.detail.id + ':' + version.toString(), Date.now(), automatic);
    if (ticket === 0) return false;
    let updated = false;
    try {
      if (this.screen === 'chat') {
        const result = automatic && this.client.pollThread ? await this.client.pollThread(this.currentComputer.id, this.detail.id) :
          await this.client.readThread(this.currentComputer.id, this.detail.id);
        if (this.readRecovery.isCurrent(ticket) && version === this.viewVersion && !this.busy && !this.loadingOlder && this.pageVisible && this.screen === 'chat') {
          this.applyLatest(result); this.errorText = ''; updated = true;
        }
      } else {
        const result = await this.client.listThreads(this.currentComputer.id, this.archived);
        if (this.readRecovery.isCurrent(ticket) && version === this.viewVersion && !this.busy && this.pageVisible && this.screen === 'threads') {
          this.threads = result; this.errorText = ''; updated = true;
        }
      }
      if (updated && version === this.viewVersion && this.readRecovery.succeeded(ticket)) this.connectionHint = '';
      if (updated && this.client) this.routeHint = (this.client.routeLabel?.(this.currentComputer.id) || '');
      return updated;
    } catch (error) {
      const temporary = recoverableReadFailure(error as Error);
      if (version === this.viewVersion && !this.busy && this.pageVisible && this.readRecovery.failed(ticket, Date.now(), temporary)) {
        this.controlFresh = false;
        this.connectionHint = temporary ? '连接波动，正在自动重连…' : '';
        if (!automatic || !temporary || this.readRecovery.failures >= 3) this.reportError(error as Error);
      }
      return false;
    } finally { this.readRecovery.finish(ticket); }
  }
  private async retryConnection(): Promise<void> {
    if (!this.pageVisible || !this.client || this.retryingConnection || (this.busy && !this.readBusy) ||
      (this.screen !== 'chat' && this.screen !== 'threads')) return;
    this.saveCurrentDraft();
    // Retire old reads only. Keep the same client and its unknown-write locks;
    // this is not the user's explicit acknowledgement of an uncertain action.
    this.readEpoch++; this.readRecovery.invalidate(); this.controlFresh = false;
    if (this.readBusy) { this.readBusy = false; this.busy = false; }
    this.loadingDetail = false; this.loadingOlder = false;
    this.loadingProjects = false; this.projectReadRequest++;
    this.retryingConnection = true; this.errorText = ''; this.infoText = '';
    this.connectionHint = '正在重新连接…';
    const epoch = this.readEpoch; const version = this.viewVersion;
    try {
      this.client.prepareForRetry(this.currentComputer.id);
      const recovered = await this.refreshVisible();
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible && recovered) {
        this.infoText = '已恢复连接，内容已更新。';
        if (this.screen === 'threads' && this.listMode === 'projects') await this.loadProjectChoices();
      }
    } catch (error) {
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) {
        this.connectionHint = ''; this.reportError(error as Error);
      }
    } finally {
      if (epoch === this.readEpoch) this.retryingConnection = false;
    }
  }
  private reportError(error: Error): void {
    this.errorText = error && typeof error.message === 'string' && error.message.length > 0 ? error.message : '连接未完成，请检查电脑后刷新。';
  }
  private clearNotice(): void { this.errorText = ''; this.infoText = ''; this.connectionHint = ''; }
  private draftKey(computerId: string, threadId: string): string { return computerId + ':' + threadId; }
  private saveCurrentDraft(): void {
    if (this.screen !== 'chat') return;
    const key = this.draftKey(this.currentComputer.id, this.detail.id);
    if (this.draft.length > 0) this.drafts.set(key, this.draft);
    else this.drafts.delete(key);
    this.client?.saveDraft?.(this.currentComputer.id, this.detail.id, this.draft);
    if (this.client?.draftWarning) this.errorText = this.client.draftWarning;
  }
  private updateDraft(value: string, preserveUndo: boolean = false): void {
    if (value === this.draft) return;
    if (!preserveUndo) {
      this.clearedDrafts.delete(this.draftKey(this.currentComputer.id, this.detail.id)); this.canUndoClear = false;
    }
    this.draftVersion++; this.draft = value; this.saveCurrentDraft();
  }
  private applyDraftTool(kind: string, text: string = ''): void {
    if (this.screen !== 'chat' || this.detail.archived || this.busy) return;
    try {
      const next = kind === 'quote' ? quoteDraft(this.draft, text) : appendDraft(this.draft, text);
      this.updateDraft(next); this.composerTools = '';
      this.getUIContext().getPromptAction().showToast({ message: kind === 'quote' ? '已引用到草稿，确认后再发送' : '已插入草稿', duration: 1500 });
    } catch (error) { this.reportError(error as Error); }
  }
  // Called only from PasteButton's SUCCESS result. The security component
  // grants temporary access to the current clipboard; no persistent read
  // permission is requested and no lifecycle hook reads clipboard contents.
  private async pasteAuthorizedDraft(): Promise<void> {
    if (this.pasting || this.busy || this.screen !== 'chat' || this.detail.archived) return;
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    const original = this.draft; const draftVersion = this.draftVersion; const request = ++this.pasteRequest; this.pasting = true;
    try {
      const data = await pasteboard.getSystemPasteboard().getData();
      if (!this.pageVisible || version !== this.viewVersion || this.screen !== 'chat' || this.currentComputer.id !== computerId ||
        this.detail.id !== threadId || this.detail.archived || this.busy || this.draftVersion !== draftVersion || this.draft !== original) {
        if (this.pageVisible) this.getUIContext().getPromptAction().showToast({ message: '页面或草稿已变化，请重新点击粘贴', duration: 1800 });
        return;
      }
      const text = data.getPrimaryText();
      if (text.length === 0) { this.errorText = '剪贴板没有文字，可复制文字后再粘贴。'; return; }
      this.applyDraftTool('append', text);
    } catch {
      if (version === this.viewVersion && this.screen === 'chat') this.errorText = '未能读取剪贴板，可允许粘贴或长按输入框粘贴。';
    } finally { if (request === this.pasteRequest) this.pasting = false; }
  }
  private clearDraft(): void {
    if (this.busy || this.detail.archived || this.draft.length === 0) return;
    this.clearedDrafts.set(this.draftKey(this.currentComputer.id, this.detail.id), this.draft);
    this.updateDraft('', true); this.canUndoClear = true;
  }
  private undoClearDraft(): void {
    if (this.busy || this.detail.archived) return;
    const key = this.draftKey(this.currentComputer.id, this.detail.id); const previous = this.clearedDrafts.get(key);
    if (previous !== undefined && this.draft.length === 0) this.updateDraft(previous);
  }
  private reuseLastInput(): void {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      if (this.messages[index].role === 'user' && this.messages[index].text.trim().length > 0) {
        this.applyDraftTool('append', this.messages[index].text); return;
      }
    }
    this.errorText = '已加载的记录中没有你的消息，可先查看更早的记录。';
  }
  private editComputer(profile?: ComputerProfile): void {
    this.viewVersion++; this.clearNotice(); this.editId = profile ? profile.id : '';
    this.editName = profile ? profile.name : ''; this.editAddress = profile ? profile.address : '';
    this.editConnectIp = profile ? (profile.connectIp || '') : '';
    this.editKey = ''; this.confirmForget = false; this.screen = 'editor';
  }
  private async saveComputer(): Promise<void> {
    if (this.busy || !this.client) return;
    this.busy = true; this.clearNotice();
    try {
      const saved = await this.client.saveComputer(this.editId, this.editName.trim() || '工作电脑', this.editAddress.trim(), this.editKey, this.editConnectIp);
      this.historyCache.forgetComputer(saved.id);
      this.computers = this.computers.filter((profile: ComputerProfile) => profile.id !== saved.id).concat([saved]);
      this.editKey = ''; this.viewVersion++; this.screen = 'computers'; this.infoText = '连接验证成功，电脑已保存。';
    } catch (error) { this.reportError(error as Error); }
    finally { this.busy = false; }
  }
  private async forgetComputer(): Promise<void> {
    if (this.busy || !this.client || this.editId.length === 0) return;
    this.busy = true; this.clearNotice();
    try {
      await this.client.forgetComputer(this.editId); this.historyCache.forgetComputer(this.editId);
      this.computers = this.computers.filter((profile: ComputerProfile) => profile.id !== this.editId);
      this.editKey = ''; this.viewVersion++; this.screen = 'computers'; this.infoText = '已从手机移除电脑和连接密钥。';
    } catch (error) { this.reportError(error as Error); }
    finally { this.busy = false; }
  }
  private async connectComputer(profile: ComputerProfile): Promise<void> {
    if (this.busy || !this.client) return;
    this.saveCurrentDraft(); this.viewVersion++; this.busy = true; this.readBusy = true; this.clearNotice();
    this.loadingDetail = false; this.loadingOlder = false; this.controlFresh = false;
    this.computerPicker = false; this.currentComputer = profile; this.threads = []; this.activityThreads = []; this.activityEvents = []; this.activityNotice = '';
    this.projects = []; this.loadingProjects = false; this.listMode = 'all'; this.selectedProjectId = ''; this.selectedProjectName = '';
    this.search = ''; this.archived = false; this.draft = ''; this.screen = 'threads'; this.routeHint = '';
    const version = this.viewVersion; const epoch = this.readEpoch;
    try {
      const result = await this.client.listThreads(profile.id, false);
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) { this.threads = result; this.routeHint = (this.client.routeLabel?.(profile.id) || ''); }
    } catch (error) { if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) this.reportError(error as Error); }
    finally { if (epoch === this.readEpoch && version === this.viewVersion) { this.readBusy = false; this.busy = false; } }
  }
  private async changeArchive(value: boolean): Promise<void> {
    if (this.busy || !this.client) return;
    this.viewVersion++; this.busy = true; this.readBusy = true; this.clearNotice();
    const version = this.viewVersion; const epoch = this.readEpoch;
    try {
      const result = await this.client.listThreads(this.currentComputer.id, value);
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) { this.archived = value; this.threads = result; }
    } catch (error) { if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) this.reportError(error as Error); }
    finally { if (epoch === this.readEpoch && version === this.viewVersion) { this.readBusy = false; this.busy = false; } }
  }
  private filteredThreads(): ThreadSummary[] {
    return projectThreads(this.threads, this.listMode === 'projects' ? this.selectedProjectId : '', this.search);
  }
  private filteredProjects(): ProjectListItem[] { return projectItems(this.projects, this.threads, this.search); }
  private async loadProjectChoices(): Promise<void> {
    if (!this.client || this.loadingProjects) return;
    this.loadingProjects = true;
    const version = this.viewVersion; const epoch = this.readEpoch;
    const computerId = this.currentComputer.id; const request = ++this.projectReadRequest;
    try {
      const projects = await this.client.listProjects(computerId);
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible && this.currentComputer.id === computerId &&
        (this.screen === 'threads' || this.screen === 'newThread')) {
        this.projects = projects;
        if (this.screen === 'newThread' && this.projectDirectory.length === 0) {
          const project = projects.find((item: ProjectDirectory) => item.id === this.newProjectId);
          if (project) this.projectDirectory = project.cwd;
        }
      }
    } catch (error) { if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) this.reportError(error as Error); }
    finally { if (request === this.projectReadRequest) this.loadingProjects = false; }
  }
  private async changeListMode(mode: string): Promise<void> {
    if (this.busy) return;
    this.listMode = mode; this.selectedProjectId = ''; this.selectedProjectName = ''; this.search = '';
    if (mode === 'projects') await this.loadProjectChoices();
  }
  private enterProject(project: ProjectListItem): void {
    if (this.busy) return;
    this.selectedProjectId = project.id; this.selectedProjectName = project.name; this.search = '';
  }
  private chooseNewProject(project: ProjectDirectory): void {
    if (this.busy || this.createUncertain) return;
    this.newProjectId = project.id; this.projectDirectory = project.cwd;
    this.projectDrafts.set(this.currentComputer.id, project.id);
  }
  private async chooseNewThreadMode(mode: string): Promise<void> {
    if (this.busy || this.createUncertain) return;
    this.newThreadMode = mode;
    if (mode === 'project') await this.loadProjectChoices();
  }
  private creationTarget(): NewThreadTarget {
    if (this.newThreadMode === 'general') return newThreadTarget(this.projects);
    if (this.newProjectId.length === 0) return new NewThreadTarget();
    return newThreadTarget(this.projects, this.newProjectId, this.projectDirectory);
  }
  private creationRoots(): string[] {
    const project = this.projects.find((item: ProjectDirectory) => item.id === this.newProjectId);
    return project ? project.rootPaths : [];
  }
  private async showNewThread(): Promise<void> {
    if (this.busy || !this.client) return;
    this.saveCurrentDraft(); this.viewVersion++; this.clearNotice(); this.controlFresh = false;
    const inProject = this.listMode === 'projects' && this.selectedProjectId.length > 0;
    this.newThreadMode = inProject ? 'project' : 'general';
    this.newProjectId = inProject ? this.selectedProjectId : this.projectDrafts.get(this.currentComputer.id) || '';
    const project = this.projects.find((item: ProjectDirectory) => item.id === this.newProjectId);
    this.projectDirectory = project ? project.cwd : '';
    this.computerPicker = false; this.composerTools = ''; this.createUncertain = this.uncertainCreations.has(this.currentComputer.id);
    this.screen = 'newThread'; this.loadingProjects = false;
    if (inProject) await this.loadProjectChoices();
  }
  private isCurrentChat(computerId: string, threadId: string): boolean {
    return this.screen === 'chat' && this.currentComputer.id === computerId && this.detail.id === threadId;
  }
  private async reconnectForCreation(): Promise<void> {
    if (!this.pageVisible || this.busy || !this.client || this.screen !== 'newThread' || !this.createUncertain) return;
    this.busy = true; this.viewVersion++; this.loadingProjects = false; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id;
    try {
      await this.client.reconnectComputer(computerId);
      if (version === this.viewVersion && this.currentComputer.id === computerId) {
        this.uncertainCreations.delete(computerId); this.createUncertain = false;
        this.infoText = '已重新连接。确认列表中没有刚才的新会话后，再点击新建。';
      }
    } catch (error) { if (version === this.viewVersion) this.reportError(error as Error); }
    finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async createProjectThread(): Promise<void> {
    if (!this.pageVisible || this.busy || !this.client || !this.creationTarget().allowed || this.createUncertain) return;
    this.busy = true; this.viewVersion++; this.loadingProjects = false; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const target = this.creationTarget();
    try {
      const thread = await this.client.createThread(computerId, target.cwd, target.projectId);
      if (version !== this.viewVersion || this.screen !== 'newThread' || this.currentComputer.id !== computerId) return;
      this.archived = false; this.search = ''; this.uncertainCreations.delete(computerId);
      this.listMode = target.projectId.length > 0 ? 'projects' : 'all'; this.selectedProjectId = target.projectId;
      const project = this.projects.find((item: ProjectDirectory) => item.id === target.projectId);
      this.selectedProjectName = project ? project.name : '';
      this.threads = [thread].concat(this.threads.filter((item: ThreadSummary) => item.id !== thread.id && !item.archived));
      this.busy = false;
      await this.selectThread(thread);
      if (this.isCurrentChat(computerId, thread.id)) {
        this.infoText = target.projectId.length > 0 ? '已在项目中新建会话，可输入第一条消息。' : '已新建会话，可输入第一条消息。';
      }
    } catch (error) {
      if (version === this.viewVersion) {
        this.reportError(error as Error); this.createUncertain = this.errorText.includes('未确认');
        if (this.createUncertain) {
          this.uncertainCreations.add(computerId);
          this.infoText = '请先在电脑或会话列表核对是否已创建，避免重复新建。';
        }
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async selectThread(thread: ThreadSummary): Promise<void> {
    if (this.busy || !this.client) return;
    this.saveCurrentDraft(); this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const epoch = this.readEpoch;
    const computerId = this.currentComputer.id;
    const shell = new ThreadDetail();
    shell.id = thread.id; shell.title = thread.title; shell.cwd = thread.cwd; shell.project = thread.project; shell.projectId = thread.projectId;
    shell.archived = thread.archived; shell.status = thread.status; shell.canControl = false;
    this.detail = shell; this.controlFresh = false; this.lastRevision = ''; this.lastPendingFingerprint = '';
    this.modelReadRequest++; this.loadingModels = false; this.modelSettings = new ModelSettings(); this.selectedModel = ''; this.modelError = '';
    this.questionDrafts = []; this.composerExpanded = false; this.composerTools = ''; this.pasteRequest++; this.pasting = false; this.computerPicker = false;
    this.draft = this.client.readDraft ? this.client.readDraft(computerId, thread.id) : this.drafts.get(this.draftKey(computerId, thread.id)) || '';
    this.canUndoClear = this.clearedDrafts.has(this.draftKey(computerId, thread.id));
    this.loadingOlder = false; this.loadingDetail = true; this.nearBottom = true; this.hasNewMessages = false;
    const cached = this.historyCache.get(computerId, thread.id);
    this.showingCache = cached !== undefined;
    this.replaceMessages(cached ? cached.messages : []);
    this.olderCursor = cached ? cached.olderCursor : -1;
    this.totalMessages = cached ? cached.totalMessages : 0;
    this.lastRevision = cached ? cached.revision : '';
    this.screen = 'chat';
    if (cached) this.showLatestMessages();
    try {
      const result = await this.client.readThread(computerId, thread.id);
      if (epoch !== this.readEpoch || version !== this.viewVersion || !this.pageVisible || this.screen !== 'chat') return;
      this.applyLatest(result, true);
    } catch (error) {
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) { this.controlFresh = false; this.reportError(error as Error); }
    } finally {
      if (epoch === this.readEpoch && version === this.viewVersion) { this.loadingDetail = false; this.showingCache = false; }
    }
  }
  private modelContextMatches(request: number, epoch: number, version: number, computerId: string, threadId: string): boolean {
    return request === this.modelReadRequest && epoch === this.readEpoch && version === this.viewVersion &&
      this.pageVisible && this.composerTools === 'models' && this.isCurrentChat(computerId, threadId);
  }
  private async openModelSettings(): Promise<void> {
    if (this.busy || !this.client || this.screen !== 'chat') return;
    this.composerTools = 'models'; this.modelError = '';
    this.modelSettings = new ModelSettings(); this.selectedModel = '';
    await this.loadModelChoices();
  }
  private closeModelSettings(): void {
    if (this.busy) return;
    this.modelReadRequest++; this.loadingModels = false;
    this.modelSettings = new ModelSettings(); this.selectedModel = ''; this.modelError = '';
    this.composerTools = '';
  }
  private async loadModelChoices(): Promise<void> {
    if (this.busy || !this.client || this.screen !== 'chat' || this.composerTools !== 'models') return;
    const request = ++this.modelReadRequest; const epoch = this.readEpoch; const version = this.viewVersion;
    const computerId = this.currentComputer.id; const threadId = this.detail.id;
    this.loadingModels = true; this.modelError = ''; this.modelSettings = new ModelSettings(); this.selectedModel = '';
    try {
      const settings = await this.client.readModelSettings(computerId, threadId);
      if (!this.modelContextMatches(request, epoch, version, computerId, threadId)) return;
      this.modelSettings = settings; this.selectedModel = settings.model;
    } catch (error) {
      if (this.modelContextMatches(request, epoch, version, computerId, threadId)) this.modelError = (error as Error).message;
    } finally {
      if (request === this.modelReadRequest) this.loadingModels = false;
    }
  }
  private modelName(id: string): string {
    return this.modelSettings.models.find((model: ModelOption) => model.id === id)?.name || id || '尚未读取';
  }
  private canApplyModel(): boolean {
    return !this.busy && !this.loadingModels && this.pageVisible && this.screen === 'chat' && this.composerTools === 'models' &&
      this.modelSettings.canUpdate && this.modelSettings.updateToken.length > 0 && this.selectedModel !== this.modelSettings.model &&
      this.modelSettings.models.some((model: ModelOption) => model.id === this.selectedModel);
  }
  private async applySelectedModel(): Promise<void> {
    if (!this.canApplyModel() || !this.client) return;
    const computerId = this.currentComputer.id; const threadId = this.detail.id; const model = this.selectedModel;
    const token = this.modelSettings.updateToken;
    this.busy = true; this.viewVersion++; this.clearNotice(); this.modelError = '';
    const version = this.viewVersion; const epoch = this.readEpoch; const request = ++this.modelReadRequest;
    try {
      const settings = await this.client.updateModelSettings(computerId, threadId, model, token);
      if (!this.modelContextMatches(request, epoch, version, computerId, threadId)) return;
      if (settings.model !== model) throw new Error('电脑尚未确认所选模型，请刷新核对。');
      this.modelSettings = settings; this.selectedModel = settings.model;
      this.infoText = '已确认使用 ' + this.modelName(settings.model) + '；下一条消息生效。';
    } catch (error) {
      if (this.modelContextMatches(request, epoch, version, computerId, threadId)) {
        this.modelError = (error as Error).message;
        // An expired displayed token must be refreshed explicitly before a
        // second click. Keep the draft and selected model for reference.
        this.modelSettings = new ModelSettings();
        if (this.modelError.includes('未确认')) this.markUncertain();
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private replaceMessages(next: ChatMessage[]): void {
    this.messages = next; this.messageData.replace(next); this.visibleMessageCount = this.messageData.totalCount();
  }
  private cacheHistory(): void {
    if (this.detail.id) this.historyCache.put(this.currentComputer.id, this.detail.id, this.messages, this.detail.page, this.olderCursor);
  }
  private applyLatest(result: ThreadDetail, initial: boolean = false): void {
    const follow = initial || this.nearBottom;
    const ids: Set<string> = new Set<string>();
    result.page.messages.forEach((message: ChatMessage) => ids.add(message.id));
    const removedIds: Set<string> = new Set<string>(result.page.removedMessageIds || []);
    const overlaps = this.messages.some((message: ChatMessage) => ids.has(message.id));
    const replaceWindow = (this.messages.length > 0 && !overlaps) || result.page.totalMessages < this.totalMessages;
    const retained: ChatMessage[] = replaceWindow ? [] : this.messages.filter((message: ChatMessage) => !ids.has(message.id) && !removedIds.has(message.id));
    const next = retained.concat(result.page.messages);
    // File revisions are an optimization hint, not the visible content. A
    // same-ID streaming update must appear even if a server revision repeats.
    const changed = next.length !== this.messages.length || next.some((message: ChatMessage, index: number) => !sameMessage(message, this.messages[index]));
    if (changed) {
      this.replaceMessages(next);
      if (follow) this.showLatestMessages();
      else this.hasNewMessages = true;
    }
    if (retained.length === 0) this.olderCursor = result.page.olderCursor;
    this.lastRevision = result.page.revision;
    const pendingFingerprint = result.pendingRequests.map((pending: PendingRequest) => pending.reviewFingerprint).join('|');
    if (pendingFingerprint !== this.lastPendingFingerprint) {
      this.questionDrafts = []; this.lastPendingFingerprint = pendingFingerprint; this.pendingExpanded = true;
    }
    this.detail = result; this.totalMessages = result.page.totalMessages; this.controlFresh = this.pageVisible;
    this.showingCache = false; this.cacheHistory();
  }
  private showLatestMessages(): void {
    const version = this.viewVersion;
    this.hasNewMessages = false;
    setTimeout(() => {
      if (version === this.viewVersion && this.screen === 'chat' && this.pageVisible) {
        this.messageScroller.scrollEdge(Edge.Bottom); this.nearBottom = true;
      }
    }, 80);
  }
  private async loadEarlier(): Promise<void> {
    if (this.busy || this.loadingOlder || this.loadingDetail || !this.client || this.olderCursor < 0) return;
    this.loadingOlder = true; this.clearNotice(); this.viewVersion++;
    const version = this.viewVersion; const epoch = this.readEpoch; const anchor = this.firstVisibleIndex;
    try {
      const result = await this.client.readThread(this.currentComputer.id, this.detail.id, this.olderCursor);
      if (epoch !== this.readEpoch || version !== this.viewVersion || !this.pageVisible || this.screen !== 'chat') return;
      const known: Set<string> = new Set<string>();
      this.messages.forEach((message: ChatMessage) => known.add(message.id));
      const earlier = result.page.messages.filter((message: ChatMessage) => !known.has(message.id));
      const earlierVisibleCount = earlier.filter((message: ChatMessage) => message.text.trim().length > 0).length;
      this.replaceMessages(earlier.concat(this.messages)); this.olderCursor = result.page.olderCursor;
      this.nearBottom = false; this.cacheHistory();
      setTimeout(() => {
        if (epoch === this.readEpoch && version === this.viewVersion && this.screen === 'chat' && this.pageVisible) {
          this.messageScroller.scrollToIndex(anchor + earlierVisibleCount, false, ScrollAlign.START);
        }
      }, 80);
    } catch (error) { if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) this.reportError(error as Error); }
    finally { if (epoch === this.readEpoch && version === this.viewVersion) this.loadingOlder = false; }
  }
  private canControl(): boolean {
    return this.pageVisible && this.controlFresh && !this.busy && !this.loadingDetail && !this.loadingOlder && !this.showingCache &&
      !this.detail.archived && this.detail.canControl && this.detail.controlToken.length > 0 &&
      (this.detail.status === 'idle' || this.detail.status === 'needsApproval') &&
      !this.detail.notice.includes('未确认');
  }
  private composerStatus(): ComposerState {
    const input = new ComposerInput();
    input.pageVisible = this.pageVisible; input.controlFresh = this.controlFresh; input.busy = this.busy;
    input.loadingDetail = this.loadingDetail; input.loadingOlder = this.loadingOlder; input.showingCache = this.showingCache;
    input.archived = this.detail.archived; input.canControl = this.detail.canControl; input.status = this.detail.status;
    input.controlToken = this.detail.controlToken; input.hasPending = this.detail.hasPending; input.notice = this.detail.notice;
    input.activeTurnId = this.detail.activeTurnId; input.interruptToken = this.detail.interruptToken; input.queueToken = this.detail.queueToken;
    input.queueSource = this.detail.queue.source; input.queuePaused = this.detail.queue.paused; input.queueCount = this.detail.queue.messages.length;
    input.queueHasUnconfirmed = this.detail.queue.messages.some((queued: QueuedMessage) => queued.status !== 'queued');
    input.errorText = this.errorText; input.draft = this.draft;
    return composerState(input);
  }
  private canSend(): boolean { return this.composerStatus().allowed; }
  private canSubmitDraft(): boolean {
    return this.composerStatus().primaryMode === 'queue' ? this.composerStatus().canQueue : this.canSend();
  }
  private submitDraft(): void {
    if (this.composerStatus().primaryMode === 'queue') this.queueDraft();
    else this.sendMessage();
  }
  private composerShortStatus(): string {
    if (this.detail.queue.messages.length > 0 && this.composerStatus().canManageQueue) {
      return (this.detail.queue.paused ? '待发暂停 ' : '待发 ') + this.detail.queue.messages.length.toString();
    }
    if (this.composerStatus().allowed) return '草稿就绪';
    if (this.composerStatus().label === '发送') return '沿用电脑设置';
    if (this.composerStatus().label === '任务进行中') return '执行中';
    return this.composerStatus().label;
  }
  private composerShortAction(): string {
    const action = this.composerStatus().action;
    return action === 'open' ? '连接' : action === 'reconnect' ? '已核对，重连' : action === 'review' ? '查看确认' : '刷新';
  }
  private runComposerAction(): void {
    const action = this.composerStatus().action;
    if (action === 'open') this.openOnComputer();
    else if (action === 'reconnect') this.reconnectComputer();
    else if (action === 'review') { this.composerExpanded = false; this.pendingExpanded = true; }
    else if (action === 'refresh') this.refreshVisible();
  }
  private markUncertain(): void {
    this.controlFresh = false;
    const disabled = new ThreadDetail();
    disabled.id = this.detail.id; disabled.title = this.detail.title; disabled.cwd = this.detail.cwd;
    disabled.project = this.detail.project; disabled.projectId = this.detail.projectId;
    disabled.archived = this.detail.archived; disabled.status = this.detail.status;
    disabled.page = this.detail.page; disabled.hasPending = this.detail.hasPending; disabled.pendingRequests = this.detail.pendingRequests;
    disabled.activeTurnId = this.detail.activeTurnId; disabled.queue = this.detail.queue;
    disabled.notice = '操作结果未确认。请先核对电脑原会话，再重新连接；不要重复提交。';
    this.detail = disabled;
  }
  private clearSubmittedDraft(computerId: string, threadId: string, text: string, submittedDraftVersion: number): boolean {
    if (!this.isCurrentChat(computerId, threadId) || this.draftVersion !== submittedDraftVersion || this.draft !== text) return false;
    this.drafts.delete(this.draftKey(computerId, threadId)); this.clearedDrafts.delete(this.draftKey(computerId, threadId));
    this.canUndoClear = false; this.draft = ''; this.draftVersion++;
    this.client?.saveDraft?.(computerId, threadId, '');
    return true;
  }
  private async sendMessage(): Promise<void> {
    if (!this.canSend() || !this.client) return;
    const text = this.draft; const submittedDraftVersion = this.draftVersion;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false;
    try {
      await this.client.sendMessage(computerId, threadId, text, this.detail.controlToken); submitted = true;
      if (version !== this.viewVersion || !this.isCurrentChat(computerId, threadId)) return;
      if (this.clearSubmittedDraft(computerId, threadId, text, submittedDraftVersion)) this.composerExpanded = false;
      this.infoText = '电脑已接收，正在等待最新进度。';
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion) { this.applyLatest(result); this.showLatestMessages(); }
    } catch (error) {
      if (version === this.viewVersion) {
        this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        this.infoText = submitted ? '消息已提交，请刷新查看进度。' : '输入内容已保留，请先核对历史，避免重复发送。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async interruptTurn(): Promise<void> {
    if (!this.composerStatus().canInterrupt || !this.client) return;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false;
    try {
      await this.client.interruptThread(computerId, threadId, this.detail.interruptToken); submitted = true;
      if (version !== this.viewVersion) return;
      this.infoText = '已请求中断当前轮，正在确认电脑状态；这不是暂停。';
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion) {
        this.controlFresh = false; this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        if (submitted) this.infoText = '停止请求已提交，请刷新核对当前轮是否结束。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async queueDraft(): Promise<void> {
    if (!this.composerStatus().canQueue || !this.client) return;
    const text = this.draft; const submittedDraftVersion = this.draftVersion;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false;
    try {
      await this.client.queueMessage(computerId, threadId, text, this.detail.queueToken); submitted = true;
      if (version !== this.viewVersion || this.currentComputer.id !== computerId || this.detail.id !== threadId) return;
      if (this.clearSubmittedDraft(computerId, threadId, text, submittedDraftVersion)) {
        this.composerExpanded = false; this.composerTools = '';
      }
      this.infoText = '已加入电脑待发队列，由电脑按顺序发送。';
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion) {
        this.controlFresh = false; this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        this.infoText = submitted ? '已加入队列，请刷新核对待发状态。' : '草稿已保留，请核对电脑待发队列，避免重复加入。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private canCancelQueued(message: QueuedMessage): boolean {
    return !this.hasQueueEditor() && this.composerStatus().canManageQueue &&
      queueEditMatches(this.detail.queue.messages, message.id, message.revision);
  }
  private async removeQueuedMessage(message: QueuedMessage): Promise<void> {
    if (!this.canCancelQueued(message) || !this.client) return;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false; let epoch = this.readEpoch;
    try {
      await this.client.removeQueued(computerId, threadId, message.id); submitted = true;
      if (version !== this.viewVersion || !this.isCurrentChat(computerId, threadId)) return;
      epoch = this.readEpoch;
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion && epoch === this.readEpoch && this.pageVisible) {
        this.applyLatest(result); this.infoText = '已取消这条待发消息。';
      }
    } catch (error) {
      if (version === this.viewVersion && (!submitted || (epoch === this.readEpoch && this.pageVisible))) {
        this.controlFresh = false; this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        if (submitted) this.infoText = '取消已提交，请刷新核对待发队列。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private queuedItemActions(message: QueuedMessage): QueuedActions {
    const input = new QueueUiInput();
    input.pageVisible = this.pageVisible; input.controlFresh = this.controlFresh; input.busy = this.busy;
    input.loadingDetail = this.loadingDetail; input.loadingOlder = this.loadingOlder; input.showingCache = this.showingCache;
    input.archived = this.detail.archived; input.canControl = this.detail.canControl; input.hasPending = this.detail.hasPending;
    input.queueSource = this.detail.queue.source; input.status = this.detail.status; input.notice = this.detail.notice;
    input.errorText = this.errorText; input.sendNowToken = this.detail.sendNowToken;
    input.queueHasUnconfirmed = this.detail.queue.messages.some((queued: QueuedMessage) => queued.status !== 'queued');
    return queuedActions(input, message);
  }
  private hasQueueEditor(): boolean {
    return this.queueEditId.length > 0 && this.queueEditContext === this.draftKey(this.currentComputer.id, this.detail.id);
  }
  private queueEditedMessage(): QueuedMessage {
    const message = new QueuedMessage();
    message.id = this.queueEditId; message.text = this.queueEditOriginal; message.revision = this.queueEditRevision;
    message.status = 'queued'; return message;
  }
  private canSaveQueuedEdit(): boolean {
    return this.hasQueueEditor() && queueEditMatches(this.detail.queue.messages, this.queueEditId, this.queueEditRevision) &&
      this.queuedItemActions(this.queueEditedMessage()).canEdit && queueEditTextValid(this.queueEditText) &&
      this.queueEditText !== this.queueEditOriginal;
  }
  private beginQueuedEdit(message: QueuedMessage): void {
    if (this.hasQueueEditor() || !this.queuedItemActions(message).canEdit ||
      !queueEditMatches(this.detail.queue.messages, message.id, message.revision)) return;
    this.queueEditId = message.id; this.queueEditText = message.text; this.queueEditOriginal = message.text;
    this.queueEditRevision = message.revision; this.queueEditContext = this.draftKey(this.currentComputer.id, this.detail.id);
    this.composerExpanded = false; this.composerTools = 'queue';
  }
  private clearQueuedEditor(): void {
    this.queueEditId = ''; this.queueEditText = ''; this.queueEditRevision = ''; this.queueEditOriginal = ''; this.queueEditContext = '';
  }
  private async saveQueuedEdit(): Promise<void> {
    if (!this.canSaveQueuedEdit() || !this.client) return;
    const message = this.queueEditedMessage(); const text = this.queueEditText;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false; let epoch = this.readEpoch;
    try {
      await this.client.editQueued(computerId, threadId, message, text); submitted = true;
      if (version !== this.viewVersion || !this.isCurrentChat(computerId, threadId)) return;
      this.clearQueuedEditor(); this.infoText = '已保存待发修改，队列顺序保持不变。';
      epoch = this.readEpoch;
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion && epoch === this.readEpoch && this.pageVisible) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion && (!submitted || (epoch === this.readEpoch && this.pageVisible))) {
        this.controlFresh = false; this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        this.infoText = submitted ? '修改已保存，请刷新核对待发状态。' : '编辑文字已保留，请刷新核对原待发消息；不会自动重发。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async sendQueuedImmediately(message: QueuedMessage): Promise<void> {
    if (this.hasQueueEditor() || !this.queuedItemActions(message).canSendNow || !this.client ||
      !queueEditMatches(this.detail.queue.messages, message.id, message.revision)) return;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    let submitted = false; let epoch = this.readEpoch;
    try {
      await this.client.sendQueuedNow(computerId, threadId, message); submitted = true;
      if (version !== this.viewVersion || !this.isCurrentChat(computerId, threadId)) return;
      this.infoText = '已请求立即发送，正在核对电脑进度。';
      epoch = this.readEpoch;
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion && epoch === this.readEpoch && this.pageVisible) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion && (!submitted || (epoch === this.readEpoch && this.pageVisible))) {
        this.controlFresh = false; this.reportError(error as Error);
        if (!submitted && this.errorText.includes('未确认')) this.markUncertain();
        this.infoText = submitted ? '立即发送已提交，请刷新核对电脑进度。' : '请核对电脑原会话和待发状态，不会自动重发。';
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async resumeComputerQueue(): Promise<void> {
    if (!this.composerStatus().canResumeQueue || !this.client) return;
    this.busy = true; this.viewVersion++; this.clearNotice();
    const version = this.viewVersion; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    try {
      await this.client.resumeQueue(computerId, threadId);
      const result = await this.client.readThread(computerId, threadId);
      if (version === this.viewVersion) { this.applyLatest(result); this.infoText = '已恢复电脑待发队列；被停止的轮次不会恢复。'; }
    } catch (error) {
      if (version === this.viewVersion) {
        this.controlFresh = false; this.reportError(error as Error);
        if (this.errorText.includes('未确认')) this.markUncertain();
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private queuedLocked(message: QueuedMessage): boolean {
    return message.status !== 'queued';
  }
  private queuedStatus(message: QueuedMessage): string {
    if (message.status === 'sending') return '正在提交';
    if (message.status === 'unknown') return '结果待核对';
    return '等待发送';
  }
  private queuedReason(message: QueuedMessage): string {
    if (message.reason === 'stopped') return '当前轮已停止，待发队列暂停。';
    if (message.reason === 'owner_changed') return '电脑会话连接已变化，请核对原会话。';
    if (message.reason === 'settings_changed') return '电脑会话设置已变化，请核对后再继续待发。';
    if (message.reason === 'result_unknown') return '提交结果未确认，请在电脑核对，不要重复发送。';
    if (message.reason === 'offline') return '原会话未连接，待发内容已保留。';
    if (message.reason === 'archived') return '原会话已归档，请在电脑恢复后核对。';
    if (message.reason === 'dispatch_rejected') return '电脑未接受这条消息，请核对原会话。';
    return message.reason.length > 0 ? '待发尚未完成，请核对电脑原会话。' : '';
  }
  private threadMenuIdentity(threadId: string): string { return this.currentComputer.id + ':' + this.screen + ':' + threadId; }
  private toggleThreadMenu(thread: ThreadSummary): void {
    if (this.busy) return;
    const key = this.threadMenuIdentity(thread.id); this.threadMenuKey = this.threadMenuKey === key ? '' : key;
    this.messageMenuId = ''; this.computerPicker = false; this.listOptions = false;
  }
  private hasDeletePrompt(): boolean {
    return this.deleteOpen && this.currentComputer.id === this.deleteComputerId && this.screen === this.deleteOriginScreen &&
      (this.screen !== 'chat' || this.detail.id === this.deleteTarget.id);
  }
  private deletePromptFresh(): boolean { return this.deleteEpoch === this.readEpoch && this.deleteViewVersion === this.viewVersion; }
  private canConfirmDeletion(): boolean {
    return this.hasDeletePrompt() && this.pageVisible && !this.busy && !this.deletePreparing && !this.deleteUncertain &&
      this.deletePromptFresh() && this.deleteTarget.canDelete && this.deleteTarget.deleteToken.length > 0;
  }
  private cancelDeletePrompt(): void {
    if (this.busy) return;
    this.deleteReadRequest++; this.deleteOpen = false; this.deletePreparing = false; this.deleteUncertain = false;
    this.deleteTarget = new ThreadDetail(); this.deletePromptReason = '';
  }
  private async prepareDeleteThread(thread: ThreadSummary): Promise<void> {
    if (this.busy || !this.client || !this.pageVisible) return;
    const target = new ThreadDetail(); target.id = thread.id; target.title = thread.title;
    this.deleteTarget = target; this.deleteComputerId = this.currentComputer.id; this.deleteOriginScreen = this.screen;
    this.deleteOpen = true; this.deletePreparing = true; this.deleteUncertain = false; this.deletePromptReason = '';
    this.deleteEpoch = this.readEpoch; this.deleteViewVersion = this.viewVersion; this.threadMenuKey = '';
    const request = ++this.deleteReadRequest; const epoch = this.readEpoch; const version = this.viewVersion;
    const computerId = this.currentComputer.id; const threadId = thread.id;
    try {
      const detail = await this.client.readThread(computerId, threadId);
      if (request !== this.deleteReadRequest || epoch !== this.readEpoch || version !== this.viewVersion || !this.pageVisible ||
        !this.hasDeletePrompt() || this.deleteTarget.id !== threadId) return;
      if (detail.id !== threadId) throw new Error('电脑返回的会话不匹配，请重新核对。');
      this.deleteTarget = detail;
      this.deletePromptReason = detail.canDelete && detail.deleteToken.length > 0 ? '' : detail.deleteReason || '电脑暂未允许删除这条会话。';
    } catch (error) {
      if (request === this.deleteReadRequest && epoch === this.readEpoch && version === this.viewVersion && this.pageVisible && this.hasDeletePrompt()) {
        this.deletePromptReason = (error as Error).message || '未能核对删除权限，请确认电脑连接后重试。';
      }
    } finally { if (request === this.deleteReadRequest) this.deletePreparing = false; }
  }
  private finishDeletedThread(computerId: string, threadId: string): void {
    const key = this.draftKey(computerId, threadId);
    this.drafts.delete(key); this.clearedDrafts.delete(key); this.historyCache.forgetThread(computerId, threadId);
    if (this.queueEditContext === key) this.clearQueuedEditor();
    if (this.currentComputer.id === computerId) {
      this.threads = this.threads.filter((thread: ThreadSummary) => thread.id !== threadId);
      if (this.screen === 'chat' && this.detail.id === threadId) {
        this.draft = ''; this.canUndoClear = false; this.composerExpanded = false; this.composerTools = '';
        this.loadingDetail = false; this.loadingOlder = false; this.controlFresh = false; this.screen = 'threads';
        this.detail = new ThreadDetail(); this.replaceMessages([]);
      }
      this.infoText = '已删除电脑中的会话记录，项目文件保留。';
    }
    this.deleteReadRequest++; this.deleteOpen = false; this.deletePreparing = false; this.threadMenuKey = '';
    this.deleteTarget = new ThreadDetail(); this.deletePromptReason = '';
  }
  private async confirmDeleteThread(): Promise<void> {
    if (!this.canConfirmDeletion() || !this.client) return;
    const computerId = this.deleteComputerId; const threadId = this.deleteTarget.id; const token = this.deleteTarget.deleteToken;
    this.busy = true; this.viewVersion++; this.deleteViewVersion = this.viewVersion; this.clearNotice();
    const version = this.viewVersion;
    try {
      await this.client.deleteThread(computerId, threadId, token);
      // An acknowledged deletion clears only its bound identity, even if the
      // phone was backgrounded. No follow-up GET can overwrite a resumed page.
      this.finishDeletedThread(computerId, threadId);
    } catch (error) {
      if (version === this.viewVersion && this.deleteComputerId === computerId && this.deleteTarget.id === threadId) {
        this.deleteTarget.canDelete = false; this.deleteTarget.deleteToken = ''; this.controlFresh = false;
        const message = (error as Error).message || '删除未完成，请核对电脑原会话。';
        this.deleteUncertain = message.includes('未确认'); this.deletePromptReason = message;
      }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async openOnComputer(): Promise<void> {
    if (!this.pageVisible || this.busy || this.loadingDetail || this.loadingOlder || !this.client || this.detail.archived || this.detail.notice.includes('未确认')) return;
    this.busy = true; this.viewVersion++; this.clearNotice(); const version = this.viewVersion;
    const epoch = this.readEpoch; const computerId = this.currentComputer.id; const threadId = this.detail.id;
    try {
      await this.client.openThread(computerId, threadId);
      if (epoch !== this.readEpoch || version !== this.viewVersion || !this.pageVisible) return;
      const result = await this.client.readThread(computerId, threadId);
      if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) {
        this.applyLatest(result);
        this.infoText = result.status === 'offline' ? '电脑尚未完成连接，历史仍可查看，请稍后再点连接。' :
          result.canControl ? '已连接原会话，可以在手机继续。' : '原会话已加载，当前尚不能发送，请查看会话状态。';
      }
    } catch (error) { if (epoch === this.readEpoch && version === this.viewVersion && this.pageVisible) this.reportError(error as Error); }
    finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async reconnectComputer(): Promise<void> {
    if (!this.pageVisible || this.busy || this.loadingOlder || !this.client) return;
    this.saveCurrentDraft(); this.busy = true; this.viewVersion++; this.clearNotice(); const version = this.viewVersion;
    try {
      await this.client.reconnectComputer(this.currentComputer.id);
      const result = await this.client.readThread(this.currentComputer.id, this.detail.id);
      if (version === this.viewVersion) { this.applyLatest(result); this.infoText = '已重新连接，未重发消息。'; }
    } catch (error) { if (version === this.viewVersion) this.reportError(error as Error); }
    finally { if (version === this.viewVersion) this.busy = false; }
  }
  private questionKey(pending: PendingRequest, question: PendingQuestion): string {
    return pending.reviewFingerprint + ':' + typeof pending.id + ':' + pending.id.toString() + ':' + question.id;
  }
  private questionDraft(pending: PendingRequest, question: PendingQuestion): QuestionDraft {
    const key = this.questionKey(pending, question);
    const found = this.questionDrafts.find((draft: QuestionDraft) => draft.key === key);
    return found ? found : new QuestionDraft();
  }
  private selectOption(pending: PendingRequest, question: PendingQuestion, selection: number): void {
    const key = this.questionKey(pending, question);
    const next = new QuestionDraft(); next.key = key; next.selection = selection;
    next.text = this.questionDraft(pending, question).text;
    this.questionDrafts = this.questionDrafts.filter((draft: QuestionDraft) => draft.key !== key).concat([next]);
  }
  private updateAnswer(pending: PendingRequest, question: PendingQuestion, value: string): void {
    const key = this.questionKey(pending, question);
    const next = new QuestionDraft(); next.key = key; next.text = value;
    next.selection = question.options.length === 0 ? -2 : this.questionDraft(pending, question).selection;
    this.questionDrafts = this.questionDrafts.filter((draft: QuestionDraft) => draft.key !== key).concat([next]);
  }
  private answerText(pending: PendingRequest, question: PendingQuestion): string {
    const draft = this.questionDraft(pending, question);
    if (question.options.length === 0 || draft.selection === -2) return draft.text.trim();
    return draft.selection >= 0 && draft.selection < question.options.length ? question.options[draft.selection].label : '';
  }
  private canAnswer(pending: PendingRequest): boolean {
    return this.canControl() && pending.answerable && pending.questions.length > 0 &&
      pending.questions.every((question: PendingQuestion) => this.answerText(pending, question).length > 0) &&
      pending.questions.reduce((sum: number, question: PendingQuestion) => sum + textBytes(this.answerText(pending, question)), 0) <= 60000;
  }
  private async decidePending(pending: PendingRequest, decision: string): Promise<void> {
    if (!this.canControl() || !this.client) return;
    this.busy = true; this.viewVersion++; this.clearNotice(); const version = this.viewVersion;
    try {
      await this.client.decidePending(this.currentComputer.id, this.detail.id, pending, decision, this.detail.controlToken);
      this.infoText = '已提交你的选择，正在等待电脑更新。';
      const result = await this.client.readThread(this.currentComputer.id, this.detail.id);
      if (version === this.viewVersion) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion) { this.reportError(error as Error); if (this.errorText.includes('未确认')) this.markUncertain(); }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async answerPending(pending: PendingRequest): Promise<void> {
    if (!this.canAnswer(pending) || !this.client) return;
    const answers: PendingAnswer[] = pending.questions.map((question: PendingQuestion) => {
      const answer = new PendingAnswer(); answer.questionId = question.id; answer.answer = this.answerText(pending, question); return answer;
    });
    this.busy = true; this.viewVersion++; this.clearNotice(); const version = this.viewVersion;
    try {
      await this.client.answerPending(this.currentComputer.id, this.detail.id, pending, answers, this.detail.controlToken);
      this.infoText = '回答已提交，正在等待电脑更新。';
      const result = await this.client.readThread(this.currentComputer.id, this.detail.id);
      if (version === this.viewVersion) this.applyLatest(result);
    } catch (error) {
      if (version === this.viewVersion) { this.reportError(error as Error); if (this.errorText.includes('未确认')) this.markUncertain(); }
    } finally { if (version === this.viewVersion) this.busy = false; }
  }
  private async copyText(text: string): Promise<void> {
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      const properties = data.getProperty(); properties.shareOption = pasteboard.ShareOption.LOCALDEVICE;
      data.setProperty(properties); await pasteboard.getSystemPasteboard().setData(data);
      this.getUIContext().getPromptAction().showToast({ message: '已复制', duration: 1500 });
    } catch { this.errorText = '复制未完成，可长按文字选择复制。'; }
  }
  private goBack(): void {
    if (this.toolPage) { this.backWorkbench(); return; }
    if (this.imagePreview) { this.imagePreview = ''; return; }
    if (this.busy) return;
    if (this.hasDeletePrompt()) { this.cancelDeletePrompt(); return; }
    if (this.threadMenuKey) { this.threadMenuKey = ''; return; }
    if (this.messageMenuId) { this.messageMenuId = ''; return; }
    if (this.listOptions) { this.listOptions = false; return; }
    if (this.composerTools.length > 0) { this.composerTools = ''; return; }
    if (this.composerExpanded) { this.composerExpanded = false; return; }
    if (this.computerPicker) { this.computerPicker = false; return; }
    if (this.screen === 'threads' && this.listMode === 'projects' && this.selectedProjectId.length > 0) {
      this.selectedProjectId = ''; this.selectedProjectName = ''; this.search = ''; return;
    }
    this.saveCurrentDraft(); this.viewVersion++; this.clearNotice(); this.loadingDetail = false; this.loadingOlder = false;
    this.controlFresh = false;
    if (this.screen === 'newThread') { this.loadingProjects = false; this.screen = 'threads'; }
    else if (this.screen === 'chat') { this.draft = ''; this.screen = 'threads'; }
    else { this.editKey = ''; this.screen = 'computers'; }
  }
  onBackPress(): boolean {
    if (this.screen === 'computers' && !this.busy) return false;
    this.goBack(); return true;
  }
  private statusLabel(status: string): string {
    if (status === 'running') return '进行中';
    if (status === 'idle') return '待机';
    if (status === 'needsApproval') return '待确认';
    if (status === 'offline') return '会话未连接';
    return '已连接';
  }
  private dateLabel(timestamp: number): string {
    if (timestamp <= 0) return '';
    const date = new Date(timestamp < 1000000000000 ? timestamp * 1000 : timestamp);
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  private composerHint(): string { return this.composerStatus().reason; }
  private toggleComputerPicker(): void {
    if (this.busy) return;
    this.computerPicker = !this.computerPicker; this.threadMenuKey = ''; this.messageMenuId = '';
    this.listOptions = false;
    if (this.computerPicker) {
      this.pickerComputers = this.client?.groupedComputers() || this.computers;
      this.pickerRoutes = this.client?.verifiedRoutes(this.currentComputer.id) || [];
      this.pickerActiveRoute = this.client?.activeRouteId(this.currentComputer.id) || this.currentComputer.id;
      this.getUIContext().getFocusController().clearFocus();
    }
  }
  private async switchRoute(route: ComputerProfile): Promise<void> {
    if (!this.client || this.busy || !this.pageVisible) return;
    this.saveCurrentDraft(); this.readEpoch++; this.readRecovery.invalidate(); this.controlFresh = false;
    this.busy = true; this.readBusy = true; this.computerPicker = false; this.errorText = '';
    const epoch = this.readEpoch; const computer = this.currentComputer.id;
    try {
      await this.client.selectRoute(computer, route.id);
      if (epoch !== this.readEpoch || !this.pageVisible || computer !== this.currentComputer.id) return;
      this.routeHint = this.client.routeLabel(computer); this.busy = false; this.readBusy = false;
      await this.refreshVisible();
    } catch (error) { if (epoch === this.readEpoch && this.pageVisible) this.reportError(error as Error); }
    finally { if (epoch === this.readEpoch) { this.busy = false; this.readBusy = false; } }
  }
  private toggleListOptions(): void {
    if (this.busy) return;
    this.listOptions = !this.listOptions; this.computerPicker = false; this.threadMenuKey = ''; this.messageMenuId = '';
  }
  private toggleMessageMenu(id: string): void {
    this.messageMenuId = this.messageMenuId === id ? '' : id;
    this.threadMenuKey = ''; this.computerPicker = false; this.listOptions = false;
  }
  @Builder private IconControl(icon: Resource, label: string, allowWhileBusy: boolean, action: () => void) {
    Button({ type: ButtonType.Normal }) {
      Image(icon).width(20).height(20).objectFit(ImageFit.Contain)
    }.width(44).height(44).padding(0).borderRadius(12).backgroundColor(UiTheme.transparent)
      // Primitive builder parameters are snapshots. Read @State here so a
      // retained header follows initialization and later busy transitions.
      .accessibilityText(label).enabled(allowWhileBusy || !this.busy).onClick(() => {
        if (allowWhileBusy || !this.busy) action();
      })
  }
  @Builder private StatusBadge() {
    Row({ space: 5 }) {
      Text(this.detail.archived ? '已归档' : this.statusLabel(this.detail.status)).fontSize(12)
        .fontColor(this.detail.status === 'running' ? UiTheme.accent : UiTheme.secondary)
    }
  }
  @Builder private NoticeArea() {
    if (this.routeHint && (this.screen === 'chat' || this.screen === 'threads')) { Text(this.routeHint.replace(/ · /g, '  ')).fontSize(12).fontColor(UiTheme.muted).width('100%')
      .padding({ left: 8, right: 8, top: 4, bottom: 8 }) }
    if (this.connectionHint.length > 0 && this.errorText.length === 0) {
      Text(this.connectionHint).fontSize(12).fontColor(UiTheme.secondary).lineHeight(17).width('100%')
        .padding({ left: 2, right: 2, top: 2, bottom: 2 })
    }
    if (this.errorText.length > 0) {
      Row({ space: 8 }) {
        Text(this.errorText).fontSize(12).fontColor(UiTheme.danger).lineHeight(18).layoutWeight(1).maxLines(3)
        Button('×', { type: ButtonType.Normal }).backgroundColor(UiTheme.transparent).fontColor(UiTheme.danger).height(44).width(44)
          .padding(4).onClick(() => this.errorText = '')
      }.padding(12).width('100%').backgroundColor(UiTheme.dangerSoft).borderRadius(12)
    }
    if ((this.screen === 'chat' || this.screen === 'threads') &&
      (this.connectionHint.length > 0 || this.errorText.length > 0 || this.loadingDetail || this.readBusy || this.retryingConnection)) {
      Row({ space: 8 }) {
        Button(this.retryingConnection ? '正在重试…' : '立即重试', { type: ButtonType.Normal })
          .fontSize(13).height(44).fontColor(UiTheme.ink).backgroundColor(UiTheme.soft)
          .enabled(!this.retryingConnection && (!this.busy || this.readBusy)).onClick(() => this.retryConnection())
        Text('保留草稿，不重复发送消息').fontSize(12).fontColor(UiTheme.secondary).layoutWeight(1)
      }.width('100%')
    }
    if (this.infoText.length > 0) {
      Text(this.infoText).fontSize(12).fontColor(UiTheme.secondary).lineHeight(18).width('100%').maxLines(2)
        .padding({ left: 2, right: 2, top: 4, bottom: 4 })
    }
  }
  @Builder private Header(title: string, subtitle: string) {
    Row({ space: 8 }) {
      if (this.screen !== 'computers') {
        this.IconControl($r('app.media.ic_back'), '返回', false, () => this.goBack())
      }
      Column({ space: 6 }) {
        Text(title).fontSize(24).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
        if (subtitle.length > 0) { Text(subtitle).fontSize(13).fontColor(UiTheme.secondary).width('100%').maxLines(2) }
      }.layoutWeight(1)
      if (this.screen === 'computers') {
        this.IconControl($r('app.media.ic_plus'), '添加电脑', false, () => this.editComputer())
      }
    }.width('100%').padding({ bottom: 8 })
  }
  @Builder private ComputerPicker() {
    if (this.computerPicker) {
      Column({ space: 4 }) {
        Scroll() {
          Column({ space: 4 }) {
        ForEach(this.pickerComputers, (profile: ComputerProfile) => {
          Button({ type: ButtonType.Normal }) {
            Row({ space: 10 }) {
              Image($r('app.media.ic_computer')).width(20).height(20)
              Text(profile.name).fontSize(14).fontColor(UiTheme.ink).layoutWeight(1).maxLines(1)
              Text(profile.connectIp ? '局域网' : '公网').fontSize(12).fontColor(UiTheme.secondary)
              if (profile.id === this.currentComputer.id) { Text('当前').fontSize(12).fontColor(UiTheme.accent) }
            }.padding(12).width('100%')
          }.backgroundColor(profile.id === this.currentComputer.id ? UiTheme.selected : UiTheme.surface).borderRadius(10)
            .enabled(!this.busy).onClick(() => {
              if (profile.id === this.currentComputer.id) this.computerPicker = false;
              else this.connectComputer(profile);
            })
        }, (profile: ComputerProfile) => profile.id)
        if (this.pickerRoutes.length > 1) {
          Text('当前电脑的连接线路').fontSize(12).fontColor(UiTheme.secondary).width('100%').padding(8)
          ForEach(this.pickerRoutes, (route: ComputerProfile) => {
            Button((route.id === this.pickerActiveRoute ? '✓ ' : '') + (route.connectIp ? '局域网  ' : '公网  ') + route.name, { type: ButtonType.Normal })
              .width('100%').height(44).fontSize(13).fontColor(UiTheme.ink).backgroundColor(UiTheme.soft)
              .enabled(!this.busy).accessibilityText('切换连接线路：' + route.name).onClick(() => this.switchRoute(route))
          }, (route: ComputerProfile) => route.id)
        }
          }.width('100%')
        }.width('100%').constraintSize({ maxHeight: 240 }).scrollBar(BarState.Off)
        Button('管理电脑', { type: ButtonType.Normal }).height(44).fontSize(12).width('100%')
          .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy)
          .onClick(() => { this.saveCurrentDraft(); this.viewVersion++; this.loadingDetail = false; this.loadingOlder = false; this.controlFresh = false; this.computerPicker = false; this.screen = 'computers'; })
      }.padding(8).width('100%').backgroundColor(UiTheme.surface).borderRadius(14)
        .border({ width: 1, color: UiTheme.line })
    }
  }
  @Builder private ComputersPage() {
    this.Header('我的电脑', '')
    this.NoticeArea()
    if (this.computers.length === 0 && !this.busy) {
      Column({ space: 16 }) {
        Image($r('app.media.ic_computer')).width(44).height(44)
        Text('从电脑接着工作').fontSize(21).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink)
        Text('连接一台电脑，查看和继续原来的会话。').fontSize(14).fontColor(UiTheme.secondary)
        Button('添加电脑').height(48).padding({ left: 24, right: 24 }).backgroundColor(UiTheme.ink)
          .onClick(() => this.editComputer())
      }.layoutWeight(1).width('100%').justifyContent(FlexAlign.Center)
    } else {
      List({ space: 12 }) {
        ForEach(this.computers, (profile: ComputerProfile) => {
          ListItem() {
            Row({ space: 4 }) {
              Button({ type: ButtonType.Normal }) {
                Row({ space: 12 }) {
                  Image($r('app.media.ic_computer')).width(24).height(24)
                  Column({ space: 6 }) {
                    Text(profile.name).fontSize(17).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
                    Text(profile.address).fontSize(12).fontColor(UiTheme.secondary).width('100%').maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    Text(profile.connectIp ? '局域网  ' + profile.connectIp : '公网节点')
                      .fontSize(12).fontColor(UiTheme.secondary).width('100%')
                  }.layoutWeight(1)
                }.width('100%').padding({ top: 20, bottom: 20 })
              }.layoutWeight(1).padding(0).backgroundColor(UiTheme.transparent).borderRadius(0).enabled(!this.busy)
                .accessibilityText('连接电脑：' + profile.name).onClick(() => this.connectComputer(profile))
              this.IconControl($r('app.media.ic_more'), '编辑电脑：' + profile.name, false, () => this.editComputer(profile))
            }.padding({ left: 16, right: 8 }).width('100%').backgroundColor(UiTheme.surface).borderRadius(14)
          }
        }, (profile: ComputerProfile) => profile.id)
      }.layoutWeight(1).width('100%').scrollBar(BarState.Off)
    }
    if (this.busy) { LoadingProgress().width(24).height(24).color(UiTheme.ink) }
    Text('电脑需保持开机联网，Codex 正在运行。').fontSize(12).fontColor(UiTheme.secondary).width('100%')
  }
  @Builder private EditorPage() {
    this.Header(this.editId.length > 0 ? '编辑电脑' : '添加电脑', '使用电脑上生成的连接信息')
    Scroll() {
      Column({ space: 14 }) {
        this.NoticeArea()
        Text('电脑名称（可选）').width('100%').fontSize(13).fontColor(UiTheme.secondary)
        TextInput({ text: this.editName, placeholder: '例如：公司 Linux' }).maxLength(40).enabled(!this.busy)
          .height(48).borderRadius(12).border({ width: 0.5, color: UiTheme.fieldLine }).backgroundColor(UiTheme.surface).onChange((value: string) => this.editName = value)
        Text('连接地址').width('100%').fontSize(13).fontColor(UiTheme.secondary)
        TextInput({ text: this.editAddress, placeholder: 'https://电脑域名或 IP:端口' }).maxLength(500).enabled(!this.busy)
          .height(48).borderRadius(12).border({ width: 0.5, color: UiTheme.fieldLine }).backgroundColor(UiTheme.surface).onChange((value: string) => this.editAddress = value)
        Text('局域网直连 IP（可选）').width('100%').fontSize(13).fontColor(UiTheme.secondary)
        TextInput({ text: this.editConnectIp, placeholder: '留空使用公网，或填写电脑的内网 IPv4' }).maxLength(15).enabled(!this.busy)
          .height(48).borderRadius(12).border({ width: 0.5, color: UiTheme.fieldLine }).backgroundColor(UiTheme.surface)
          .onChange((value: string) => this.editConnectIp = value)
        Text('可分别添加公网和局域网线路；验证为同一台电脑和账号后，读取失败会自动切换备用线路。发送中的操作不会自动重发。')
          .fontSize(12).fontColor(UiTheme.secondary).lineHeight(20).width('100%')
        Text('连接密钥').width('100%').fontSize(13).fontColor(UiTheme.secondary)
        TextInput({ text: this.editKey, placeholder: this.editId ? '留空保留已保存的密钥' : '这台电脑 HAPI 的访问密钥' })
          .type(InputType.Password).maxLength(1024).enabled(!this.busy).height(48).borderRadius(12).border({ width: 0.5, color: UiTheme.fieldLine }).backgroundColor(UiTheme.surface)
          .onChange((value: string) => this.editKey = value)
        Text('首次连接另一台电脑，需要先在那台电脑安装连接服务。跨网使用需可达的 HTTPS 地址。')
          .fontSize(12).fontColor(UiTheme.secondary).lineHeight(20).width('100%')
        Button(this.busy ? '正在验证…' : '验证连接并保存').width('100%').height(46).backgroundColor(UiTheme.ink)
          .enabled(!this.busy && this.editAddress.trim().length > 0 &&
            (this.editId.length > 0 || this.editKey.length > 0)).onClick(() => this.saveComputer())
        if (this.editId.length > 0) {
          if (this.confirmForget) {
            Text('仅移除手机配置和密钥，不删除电脑历史。').fontSize(12).fontColor(UiTheme.danger)
            Row({ space: 10 }) {
              Button('取消').layoutWeight(1).backgroundColor(UiTheme.soft).fontColor(UiTheme.secondary).enabled(!this.busy)
                .onClick(() => this.confirmForget = false)
              Button('确认移除').layoutWeight(1).backgroundColor(UiTheme.danger).enabled(!this.busy).onClick(() => this.forgetComputer())
            }
          } else {
            Button('从手机移除此电脑').width('100%').backgroundColor(UiTheme.transparent).fontColor(UiTheme.danger)
              .enabled(!this.busy).onClick(() => this.confirmForget = true)
          }
        }
      }.width('100%').padding({ top: 8, bottom: 24 })
    }.layoutWeight(1).width('100%').scrollBar(BarState.Off)
  }
  @Builder private ThreadActionMenu(thread: ThreadSummary) {
    if (this.threadMenuKey === this.threadMenuIdentity(thread.id)) {
      Column({ space: 4 }) {
        if (this.screen === 'chat') {
          Row({ space: 8 }) {
            Button(this.loadingOlder ? '读取中…' : '更早记录', { type: ButtonType.Normal }).fontSize(13).height(44)
              .backgroundColor(UiTheme.transparent).fontColor(UiTheme.ink).padding({ left: 12, right: 12 })
              .enabled(!this.busy && !this.loadingDetail && !this.loadingOlder && this.olderCursor >= 0)
              .onClick(() => this.loadEarlier())
            Button(this.retryingConnection ? '正在重试…' : '重试连接', { type: ButtonType.Normal }).fontSize(13).height(44).backgroundColor(UiTheme.transparent)
              .fontColor(UiTheme.ink).enabled(!this.retryingConnection && (!this.busy || this.readBusy)).onClick(() => this.retryConnection())
            Blank()
            Button('删除会话', { type: ButtonType.Normal }).fontSize(13).height(44).padding({ left: 12, right: 12 })
              .backgroundColor(UiTheme.transparent).fontColor(UiTheme.danger).enabled(!this.busy)
              .onClick(() => this.prepareDeleteThread(thread))
          }.width('100%')
          Text(this.detail.project || '普通会话').fontSize(13).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink)
            .width('100%').padding({ left: 12, right: 12 })
          Text(this.detail.cwd).fontSize(12).lineHeight(18).fontColor(UiTheme.secondary).width('100%')
            .padding({ left: 12, right: 12 }).maxLines(2).copyOption(CopyOptions.InApp)
          Text(`${this.messages.length} / ${this.totalMessages} 条记录`).fontSize(12).fontColor(UiTheme.secondary)
            .width('100%').padding({ left: 12, bottom: 6 })
        } else {
          Button('删除会话', { type: ButtonType.Normal }).fontSize(13).height(44).width('100%')
            .backgroundColor(UiTheme.transparent).fontColor(UiTheme.danger).enabled(!this.busy)
            .onClick(() => this.prepareDeleteThread(thread))
        }
      }.width('100%').backgroundColor(UiTheme.soft).borderRadius(12)
    }
  }
  @Builder private DeleteThreadPrompt() {
    if (this.hasDeletePrompt()) {
      Column({ space: 8 }) {
        Text('删除会话？').fontSize(15).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
        Text(this.deleteTarget.title || '未命名会话').fontSize(12).fontColor(UiTheme.secondary).width('100%').maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text('删除这台电脑中的会话记录，无法恢复；项目文件不会删除。')
          .fontSize(12).lineHeight(19).fontColor(UiTheme.danger).width('100%')
        if (!this.deletePromptFresh()) {
          Text('页面状态已变化，请重新核对电脑后再删除。').fontSize(12).lineHeight(18).fontColor(UiTheme.warning).width('100%')
        } else if (this.deletePreparing) {
          Text('正在核对电脑状态…').fontSize(12).fontColor(UiTheme.secondary).width('100%')
        } else if (this.deletePromptReason.length > 0) {
          Text(this.deletePromptReason).fontSize(12).lineHeight(18).fontColor(UiTheme.warning).width('100%')
        }
        Row({ space: 8 }) {
          Button('取消', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13).borderRadius(6)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.cancelDeletePrompt())
          Button(this.busy ? '等待确认…' : '确认删除', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13).borderRadius(6)
            .backgroundColor(this.canConfirmDeletion() ? UiTheme.danger : UiTheme.disabled)
            .fontColor(this.canConfirmDeletion() ? UiTheme.surface : UiTheme.secondary).enabled(this.canConfirmDeletion())
            .onClick(() => this.confirmDeleteThread())
        }.width('100%')
        if (!this.deleteUncertain && !this.canConfirmDeletion()) {
          Button('重新核对', { type: ButtonType.Normal }).fontSize(12).height(44).padding({ left: 2, right: 2 })
            .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy && (!this.deletePreparing || !this.deletePromptFresh()))
            .onClick(() => this.prepareDeleteThread(this.deleteTarget))
        }
      }.padding(12).width('100%').backgroundColor(UiTheme.dangerSoft).borderRadius(10)
        .border({ width: 0.5, color: UiTheme.dangerLine }).alignItems(HorizontalAlign.Start)
    }
  }
  @Builder private ThreadsPage() {
    Row({ space: 4 }) {
      this.IconControl($r('app.media.ic_back'), '返回电脑列表', false, () => this.goBack())
      Button({ type: ButtonType.Normal }) {
        Row({ space: 6 }) {
          Text(this.currentComputer.name).fontSize(19).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Image($r('app.media.ic_chevron')).width(14).height(14)
        }.width('100%')
      }.layoutWeight(1).height(48).padding(0).backgroundColor(UiTheme.transparent)
        .accessibilityText('切换电脑，当前：' + this.currentComputer.name).enabled(!this.busy).onClick(() => this.toggleComputerPicker())
      this.IconControl($r('app.media.ic_new_chat'), '新建会话', false, () => this.showNewThread())
      this.IconControl($r('app.media.ic_more'), '会话列表选项', false, () => this.toggleListOptions())
    }.width('100%')
    this.ComputerPicker()
    this.NoticeArea()
    this.DeleteThreadPrompt()
    if (this.listOptions) {
      Row({ space: 8 }) {
        Button('工作会话', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13)
          .backgroundColor(UiTheme.transparent).fontColor(this.archived ? UiTheme.secondary : UiTheme.ink)
          .enabled(!this.busy).onClick(() => { this.listOptions = false; this.changeArchive(false); })
        Button('已归档', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13)
          .backgroundColor(UiTheme.transparent).fontColor(this.archived ? UiTheme.ink : UiTheme.secondary)
          .enabled(!this.busy).onClick(() => { this.listOptions = false; this.changeArchive(true); })
        Button(this.retryingConnection ? '正在重试…' : '重试连接', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.transparent).fontColor(UiTheme.ink)
          .enabled(!this.retryingConnection && (!this.busy || this.readBusy)).onClick(() => {
            this.listOptions = false; this.retryConnection();
          })
      }.padding(4).width('100%').backgroundColor(UiTheme.soft).borderRadius(12)
    }
    Row({ space: 20 }) {
      Button('全部会话', { type: ButtonType.Normal }).fontSize(14).height(44).padding({ left: 2, right: 2 }).borderRadius(0)
        .backgroundColor(UiTheme.transparent).fontColor(this.listMode === 'all' ? UiTheme.accent : UiTheme.secondary)
        .fontWeight(this.listMode === 'all' ? FontWeight.Medium : FontWeight.Normal)
        .border({ width: { bottom: this.listMode === 'all' ? 2 : 0 }, color: UiTheme.accent })
        .enabled(!this.busy).onClick(() => this.changeListMode('all'))
      Button('项目', { type: ButtonType.Normal }).fontSize(14).height(44).padding({ left: 2, right: 2 }).borderRadius(0)
        .backgroundColor(UiTheme.transparent).fontColor(this.listMode === 'projects' ? UiTheme.accent : UiTheme.secondary)
        .fontWeight(this.listMode === 'projects' ? FontWeight.Medium : FontWeight.Normal)
        .border({ width: { bottom: this.listMode === 'projects' ? 2 : 0 }, color: UiTheme.accent })
        .enabled(!this.busy).onClick(() => this.changeListMode('projects'))
      Blank()
      Button('任务动态' + (this.unreadActivity() > 0 ? ' (' + this.unreadActivity().toString() + ')' : ''), { type: ButtonType.Normal })
        .height(44).fontSize(12).padding({ left: 8, right: 8 }).backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).borderRadius(10)
        .enabled(!this.busy).onClick(() => this.openActivity())
      if (this.selectedProjectId.length > 0) {
        Button('项目列表', { type: ButtonType.Normal }).height(44).fontSize(12).padding({ left: 4, right: 4 })
          .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy)
          .onClick(() => { this.selectedProjectId = ''; this.selectedProjectName = ''; this.search = ''; })
      } else if (this.archived) { Text('已归档').fontSize(12).fontColor(UiTheme.secondary) }
      if (this.busy || this.loadingProjects) { LoadingProgress().height(18).width(18).color(UiTheme.ink) }
    }.width('100%')
    if (this.selectedProjectId.length > 0) {
      Text(this.selectedProjectName).fontSize(18).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
    }
    TextInput({ text: this.search, placeholder: this.listMode === 'projects' && this.selectedProjectId.length === 0 ? '搜索项目' : '搜索会话' })
      .height(48).fontSize(14).fontColor(UiTheme.ink).placeholderColor(UiTheme.muted).caretColor(UiTheme.accent)
      .backgroundColor(UiTheme.surface).borderRadius(12).padding({ left: 16, right: 16 }).border({ width: 1, color: UiTheme.fieldLine })
      .onChange((value: string) => this.search = value)
    if (this.listMode === 'projects' && this.selectedProjectId.length === 0) {
      List({ space: 8 }) {
        ForEach(this.filteredProjects(), (project: ProjectListItem) => {
          ListItem() {
            Row({ space: 12 }) {
              Text('▱').fontSize(23).fontColor(UiTheme.secondary)
              Column({ space: 5 }) {
                Text(project.name).fontSize(15).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%').maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(project.cwd).fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%').maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }.layoutWeight(1)
              Text(`${project.threadCount}`).fontSize(12).fontColor(UiTheme.secondary)
              Text('›').fontSize(22).fontColor(UiTheme.secondary)
            }.padding(16).width('100%')
              .backgroundColor(UiTheme.surface).borderRadius(12)
          }.enabled(!this.busy).onClick(() => this.enterProject(project))
        }, (project: ProjectListItem) => project.id)
        if (this.filteredProjects().length === 0 && !this.loadingProjects) {
          ListItem() {
            Text(this.search ? '没有匹配的项目' : '电脑还没有项目。可先在 Codex 桌面端添加项目。')
              .fontSize(13).lineHeight(21).fontColor(UiTheme.secondary).padding({ top: 26, bottom: 26 })
          }
        }
      }.width('100%').layoutWeight(1).scrollBar(BarState.Off)
    } else {
      List({ space: 8 }) {
      ForEach(this.filteredThreads(), (thread: ThreadSummary) => {
        ListItem() {
          Column({ space: 8 }) {
            Row({ space: 5 }) {
              Button({ type: ButtonType.Normal }) {
                Column({ space: 10 }) {
                  Text(thread.title || '未命名会话').fontSize(16).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink)
                    .lineHeight(23).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
                  Row({ space: 8 }) {
                    Text(thread.project || thread.cwd).fontSize(12).fontColor(UiTheme.secondary).maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
                    Text(this.dateLabel(thread.updatedAt)).fontSize(12).fontColor(UiTheme.secondary)
                    Text(this.statusLabel(thread.status)).fontSize(12).fontColor(thread.status === 'offline' ? UiTheme.secondary : UiTheme.ink)
                  }.width('100%')
                }.width('100%').alignItems(HorizontalAlign.Start)
              }.layoutWeight(1).padding(0).backgroundColor(UiTheme.transparent).enabled(!this.busy).onClick(() => this.selectThread(thread))
              Button('⋯', { type: ButtonType.Normal }).fontSize(22).width(44).height(44).padding(0).borderRadius(6)
                .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).accessibilityText('会话操作：' + (thread.title || '未命名会话'))
                .enabled(!this.busy).onClick(() => this.toggleThreadMenu(thread))
            }.width('100%')
            this.ThreadActionMenu(thread)
          }.padding({ top: 16, bottom: 16, left: 16, right: 8 }).width('100%').backgroundColor(UiTheme.surface)
            .backgroundColor(UiTheme.surface).borderRadius(12).alignItems(HorizontalAlign.Start)
        }
      }, (thread: ThreadSummary) => thread.id)
      if (this.filteredThreads().length === 0 && !this.busy) {
        ListItem() {
          Text(this.search ? '没有匹配的会话' : this.selectedProjectId.length > 0 ?
            '这个项目还没有会话，点击右上角新建。' : '暂无会话记录').fontSize(14).lineHeight(22).fontColor(UiTheme.secondary).padding(30)
        }
      }
      }.width('100%').layoutWeight(1).scrollBar(BarState.Off)
    }
  }
  @Builder private NewThreadPage() {
    this.Header('新建会话', this.currentComputer.name)
    Scroll() {
      Column({ space: 16 }) {
        this.NoticeArea()
        Row({ space: 4 }) {
          Button('普通会话', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(14).borderRadius(8)
            .backgroundColor(this.newThreadMode === 'general' ? UiTheme.surface : UiTheme.transparent)
            .fontColor(this.newThreadMode === 'general' ? UiTheme.ink : UiTheme.secondary)
            .enabled(!this.busy && !this.createUncertain).onClick(() => this.chooseNewThreadMode('general'))
          Button('项目会话', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(14).borderRadius(8)
            .backgroundColor(this.newThreadMode === 'project' ? UiTheme.surface : UiTheme.transparent)
            .fontColor(this.newThreadMode === 'project' ? UiTheme.ink : UiTheme.secondary)
            .enabled(!this.busy && !this.createUncertain).onClick(() => this.chooseNewThreadMode('project'))
        }.padding(4).width('100%').backgroundColor(UiTheme.soft).borderRadius(11)
        if (this.newThreadMode === 'general') {
          Column({ space: 10 }) {
            Text('开始一个新会话').fontSize(18).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
            Text('不需要选择项目。会话会保存在这台电脑的 Codex 中，可在手机和电脑继续。')
              .fontSize(13).lineHeight(22).fontColor(UiTheme.secondary).width('100%')
          }.padding({ top: 16, bottom: 18 }).width('100%')
        } else {
          Row() {
            Text('选择电脑上的项目').fontSize(13).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).layoutWeight(1)
            if (this.loadingProjects) { LoadingProgress().width(18).height(18).color(UiTheme.secondary) }
          }.width('100%').margin({ top: 4 })
          ForEach(this.projects, (project: ProjectDirectory) => {
            Button({ type: ButtonType.Normal }) {
              Row({ space: 10 }) {
                Column({ space: 5 }) {
                  Text(project.name || project.cwd).fontSize(14).fontColor(UiTheme.ink).width('100%').maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  Text(project.cwd || '尚未设置工作目录').fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%').maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }.layoutWeight(1)
                Text(this.newProjectId === project.id ? '✓' : '○').fontSize(17)
                  .fontColor(this.newProjectId === project.id ? UiTheme.ink : '#A5AFBC')
              }.width('100%').padding(13)
            }.width('100%').backgroundColor(this.newProjectId === project.id ? UiTheme.soft : UiTheme.surface).borderRadius(9)
              .border({ width: 0.5, color: this.newProjectId === project.id ? '#BDC9D5' : '#E1E6ED' })
              .enabled(!this.busy && !this.createUncertain).onClick(() => this.chooseNewProject(project))
          }, (project: ProjectDirectory) => project.id)
          if (!this.loadingProjects && this.projects.length === 0) {
            Text('电脑还没有项目。可先在 Codex 桌面端添加，或切换为普通会话。')
              .fontSize(13).lineHeight(21).fontColor(UiTheme.secondary).width('100%')
          }
          if (!this.loadingProjects && this.newProjectId.length > 0 && this.creationRoots().length === 0) {
            Text('项目没有可用工作目录，请先在电脑端设置。')
              .fontSize(13).lineHeight(21).fontColor(UiTheme.secondary).width('100%')
          }
          if (this.newProjectId.length > 0 && this.creationRoots().length > 1) {
            Text('工作目录').fontSize(12).fontColor(UiTheme.secondary).width('100%')
            ForEach(this.creationRoots(), (cwd: string) => {
              Button({ type: ButtonType.Normal }) {
                Row({ space: 8 }) {
                  Text(this.projectDirectory === cwd ? '●' : '○').fontSize(12).fontColor(UiTheme.secondary)
                  Text(cwd).fontSize(12).lineHeight(19).fontColor(UiTheme.secondary).layoutWeight(1).maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }.width('100%').padding({ top: 6, bottom: 6 })
              }.width('100%').backgroundColor(UiTheme.transparent).padding(0)
                .enabled(!this.busy && !this.createUncertain).onClick(() => this.projectDirectory = cwd)
            }, (cwd: string) => cwd)
          }
        }
        Button(this.busy ? '正在创建…' : this.createUncertain ? '请先核对会话列表' :
          this.newThreadMode === 'general' ? '新建会话' : '在项目中新建会话')
          .width('100%').height(46).fontSize(14).backgroundColor(UiTheme.ink)
          .enabled(!this.busy && !this.createUncertain && this.creationTarget().allowed).onClick(() => this.createProjectThread())
        Text('先创建空会话，第一条消息由你输入后发送。').fontSize(12).lineHeight(18).fontColor(UiTheme.secondary).width('100%')
        if (this.createUncertain) {
          Button('返回会话列表核对', { type: ButtonType.Normal }).width('100%').height(44).fontSize(12)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.goBack())
          Button('已核对列表，重新连接', { type: ButtonType.Normal }).width('100%').height(44).fontSize(12)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.reconnectForCreation())
        }
      }.width('100%').alignItems(HorizontalAlign.Start).padding({ top: 4, bottom: 24 })
    }.width('100%').layoutWeight(1).scrollBar(BarState.Off)
  }
  @Builder private ChatHeader() {
    Row({ space: 4 }) {
      this.IconControl($r('app.media.ic_back'), '返回会话列表', false, () => this.goBack())
      Button({ type: ButtonType.Normal }) {
        Column({ space: 5 }) {
          Text(this.detail.title || '新会话').fontSize(17).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink)
            .width('100%').maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          Row({ space: 5 }) {
            Text(this.currentComputer.name).fontSize(12).fontColor(UiTheme.secondary).maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Image($r('app.media.ic_chevron')).width(12).height(12)
            Blank()
            this.StatusBadge()
          }.width('100%')
        }.width('100%')
      }.layoutWeight(1).height(56).padding(0).backgroundColor(UiTheme.transparent)
        .accessibilityText('切换电脑，当前：' + this.currentComputer.name).enabled(!this.busy).onClick(() => this.toggleComputerPicker())
      Button('项目', { type: ButtonType.Normal }).height(44).fontSize(13).padding({ left: 8, right: 8 })
        .backgroundColor(UiTheme.transparent).fontColor(UiTheme.ink).enabled(!this.busy).onClick(() => this.loadWorkbench('files'))
      this.IconControl($r('app.media.ic_more'), '会话操作', false, () => this.toggleThreadMenu(this.detail))
    }.width('100%').padding({ top: 4, bottom: 8 }).border({ width: { bottom: 1 }, color: UiTheme.line })
  }
  @Builder private HistoryView() {
    Stack({ alignContent: Alignment.Bottom }) {
      List({ space: 28, scroller: this.messageScroller }) {
        LazyForEach(this.messageData, (message: DisplayMessage) => {
          ListItem() {
            Column({ space: 8 }) {
              Row({ space: 8 }) {
                Text(message.role === 'user' ? '你' : 'Codex').fontSize(12).fontWeight(FontWeight.Medium).fontColor(UiTheme.secondary)
                if (message.phase === 'commentary') { Text('进度').fontSize(12).fontColor(UiTheme.secondary) }
                if (message.phase === 'plan') { Text('计划').fontSize(12).fontColor(UiTheme.secondary) }
                Blank()
                this.IconControl($r('app.media.ic_more'), '这条消息的操作', true, () => this.toggleMessageMenu(message.id))
              }.width('100%')
              if (this.messageMenuId === message.id) {
                Row({ space: 12 }) {
                  Blank()
                  Button('复制', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.transparent)
                    .fontColor(UiTheme.ink).onClick(() => { this.copyText(message.text); this.messageMenuId = ''; })
                  if (!this.detail.archived) {
                    Button('引用', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.transparent)
                      .fontColor(UiTheme.ink).enabled(!this.busy)
                      .onClick(() => { this.applyDraftTool('quote', message.text); this.messageMenuId = ''; })
                  }
                }.width('100%').padding({ left: 8, right: 8 }).backgroundColor(UiTheme.soft).borderRadius(8)
              }
              if (message.phase === 'activity') {
                ActivityMessage({ text: message.text, onCopy: (text: string) => this.copyText(text) })
              } else {
                MessageBody({ text: message.text, onCopy: (text: string) => this.copyText(text) })
              }
              ForEach(message.images, (ref: ChatImage) => {
                MessageImage({ imageId: ref.id, label: ref.label,
                  load: (force: boolean): Promise<string> => this.loadMessageImage(ref.id, force),
                  onOpen: (source: string, label: string): void => {
                    this.imagePreview = source; this.imageLabel = label;
                    this.imageZoom = 1; this.imageX = 0; this.imageY = 0;
                  } })
              }, (ref: ChatImage) => ref.id)
              if (timeLabel(message.timestamp).length > 0) {
                Text(timeLabel(message.timestamp)).fontSize(12).fontColor(UiTheme.muted)
                  .width('100%').textAlign(message.role === 'user' ? TextAlign.End : TextAlign.Start).margin({ top: 4 })
              }
            }.padding({ left: message.role === 'user' ? 16 : 0, right: message.role === 'user' ? 16 : 0,
              top: message.role === 'user' ? 4 : 0, bottom: message.role === 'user' ? 16 : 4 }).width('100%').borderRadius(14)
              .backgroundColor(message.role === 'user' ? UiTheme.soft : UiTheme.transparent)
          }
        }, (message: DisplayMessage) => message.renderKey)
        if (this.loadingDetail && this.visibleMessageCount === 0) {
          ListItem() {
            Column({ space: 13 }) {
              Row({ space: 8 }) { LoadingProgress().width(18).height(18).color(UiTheme.ink); Text('正在读取原会话…').fontSize(12).fontColor(UiTheme.secondary) }
              ForEach([1, 2, 3], (_line: number) => { Row().width('100%').height(14).backgroundColor(UiTheme.soft).borderRadius(7) })
            }.padding(18).width('100%').backgroundColor(UiTheme.surface).borderRadius(14)
          }
        }
        if (!this.loadingDetail && this.visibleMessageCount === 0) {
          ListItem() {
            Text(this.olderCursor >= 0 ? '这一页没有文字内容，可查看更早记录' :
              this.messages.length > 0 ? '已加载的记录没有文字内容' : '这条会话还没有消息')
              .width('100%').textAlign(TextAlign.Center).fontSize(13).fontColor(UiTheme.secondary).padding(30)
          }
        }
      }.width('100%').height('100%').cachedCount(3).scrollBar(BarState.Off)
        .onScrollIndex((start: number, _end: number) => { this.firstVisibleIndex = start; })
        .onDidScroll((_offset: number, _state: ScrollState) => {
          this.nearBottom = this.messageScroller.isAtEnd();
          if (this.nearBottom) this.hasNewMessages = false;
        })
        .onReachEnd(() => { this.nearBottom = true; this.hasNewMessages = false; })
      if (this.hasNewMessages || !this.nearBottom) {
        Button(this.hasNewMessages ? '查看最新消息 ↓' : '回到最新 ↓').fontSize(13).height(44)
          .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).margin({ bottom: 6 }).onClick(() => this.showLatestMessages())
      }
    }.layoutWeight(1).width('100%')
  }
  @Builder private QuestionFields(pending: PendingRequest, question: PendingQuestion) {
    Column({ space: 8 }) {
      Text(question.header || '补充信息').fontSize(12).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
      Text(question.question).fontSize(14).lineHeight(22).fontColor(UiTheme.ink).width('100%')
      ForEach(question.options, (option: PendingOption, index: number) => {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 9 }) {
            Text(this.questionDraft(pending, question).selection === index ? '●' : '○').fontColor(UiTheme.ink).fontSize(18)
            Column({ space: 3 }) {
              Text(option.label).fontSize(13).fontColor(UiTheme.ink).width('100%')
              if (option.description) { Text(option.description).fontSize(12).fontColor(UiTheme.secondary).width('100%') }
            }.layoutWeight(1)
          }.padding(12).width('100%')
        }.backgroundColor(this.questionDraft(pending, question).selection === index ? UiTheme.soft : UiTheme.soft)
          .borderRadius(9).enabled(this.canControl()).onClick(() => this.selectOption(pending, question, index))
      }, (_option: PendingOption, index: number) => index.toString())
      if (question.isOther && question.options.length > 0) {
        Button(this.questionDraft(pending, question).selection === -2 ? '● 自定义回答' : '○ 自定义回答', { type: ButtonType.Normal })
          .fontSize(13).fontColor(UiTheme.ink).width('100%').height(44).borderRadius(9).backgroundColor(UiTheme.soft)
          .enabled(this.canControl()).onClick(() => this.selectOption(pending, question, -2))
      }
      if (question.options.length === 0 || (question.isOther && this.questionDraft(pending, question).selection === -2)) {
        TextArea({ text: this.questionDraft(pending, question).text, placeholder: '输入你的回答…' })
          .height(78).maxLength(20000).fontSize(14).backgroundColor(UiTheme.soft).enabled(this.canControl()).barState(BarState.Off)
          .onChange((value: string) => this.updateAnswer(pending, question, value))
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
  @Builder private PendingCard(pending: PendingRequest) {
    Column({ space: 10 }) {
      Text(pending.summary || '电脑有一项待确认操作').fontSize(13).lineHeight(21).fontColor(UiTheme.ink).width('100%')
      if (pending.cwd) { Text(pending.cwd).fontSize(12).fontColor(UiTheme.secondary).maxLines(2).width('100%') }
      if (pending.kind === 'command') {
        Text(pending.command || '命令内容不完整，请在电脑确认。').fontSize(12).fontFamily(UiTheme.codeFont).fontColor(UiTheme.ink)
          .lineHeight(21).padding(12).width('100%').backgroundColor(UiTheme.soft).borderRadius(9).copyOption(CopyOptions.InApp)
        Row({ space: 10 }) {
          if (pending.canAccept && pending.command.trim()) {
            Button('允许此命令').fontSize(12).height(44).backgroundColor(UiTheme.ink).enabled(this.canControl())
              .onClick(() => this.decidePending(pending, 'accept'))
          }
          if (pending.canDecline) {
            Button('拒绝', { type: ButtonType.Normal }).fontSize(12).height(44).fontColor(UiTheme.secondary).backgroundColor(UiTheme.soft).borderRadius(9)
              .enabled(this.canControl()).onClick(() => this.decidePending(pending, 'decline'))
          }
        }.width('100%')
      } else if (pending.kind === 'file') {
        Text('文件变更请到电脑查看完整差异后确认。').fontSize(12).fontColor(UiTheme.secondary).width('100%')
        if (pending.canDecline) {
          Button('拒绝', { type: ButtonType.Normal }).fontSize(12).height(44).fontColor(UiTheme.secondary).backgroundColor(UiTheme.soft).borderRadius(9)
            .enabled(this.canControl()).onClick(() => this.decidePending(pending, 'decline'))
        }
      } else if (pending.kind === 'questions' && pending.answerable) {
        ForEach(pending.questions, (question: PendingQuestion) => { this.QuestionFields(pending, question) }, (question: PendingQuestion) => question.id)
        Button('提交回答').fontSize(13).height(44).width('100%').backgroundColor(UiTheme.ink)
          .enabled(this.canAnswer(pending)).onClick(() => this.answerPending(pending))
      } else {
        Text('此操作请在电脑上查看并确认。').fontSize(12).fontColor(UiTheme.secondary).width('100%')
      }
    }.padding(4).width('100%').backgroundColor(UiTheme.transparent).borderRadius(0).alignItems(HorizontalAlign.Start)
  }
  @Builder private PendingPanel() {
    Column({ space: 8 }) {
      Row() {
        Text('需要你的确认').fontSize(13).fontWeight(FontWeight.Medium).fontColor(UiTheme.warning).layoutWeight(1)
        Text(`${this.detail.pendingRequests.length} 项`).fontSize(12).fontColor(UiTheme.warning)
        Button(this.pendingExpanded ? '收起 ▴' : '展开 ▾', { type: ButtonType.Normal }).height(44).fontSize(12)
          .backgroundColor(UiTheme.transparent).fontColor(UiTheme.warning).padding({ left: 8, right: 0 })
          .onClick(() => this.pendingExpanded = !this.pendingExpanded)
      }.width('100%')
      if (this.pendingExpanded) {
        Scroll() {
          Column({ space: 10 }) {
            ForEach(this.detail.pendingRequests, (pending: PendingRequest) => { this.PendingCard(pending) },
              (pending: PendingRequest) => typeof pending.id + ':' + pending.id.toString() + ':' + pending.reviewFingerprint)
            if (this.detail.pendingRequests.length === 0) {
              Text('电脑有待确认操作，请在电脑查看。').fontSize(12).fontColor(UiTheme.secondary).padding(12)
            }
          }.width('100%')
        }.width('100%').constraintSize({ maxHeight: 255 }).scrollBar(BarState.Off)
      }
    }.padding(12).width('100%').backgroundColor(UiTheme.warningSoft).borderRadius(14)
  }
  @Builder private PresetButton(label: string, key: string) {
    Button(label, { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(12).padding(0).borderRadius(5)
      .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy)
      .onClick(() => this.applyDraftTool('append', presetText(key)))
  }
  @Builder private QueueItem(queued: QueuedMessage, index: number, compact: boolean) {
    Column({ space: 1 }) {
      Text(queued.text).fontSize(13).lineHeight(18).fontColor(UiTheme.ink).width('100%').maxLines(compact ? 1 : 3)
        .textOverflow({ overflow: TextOverflow.Ellipsis }).copyOption(CopyOptions.InApp)
      Row({ space: 2 }) {
        Text(`${index + 1}. ${this.hasQueueEditor() && this.queueEditId === queued.id ? '正在编辑' : this.queuedStatus(queued)}`)
          .fontSize(11).fontColor(UiTheme.secondary).layoutWeight(1).maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Button('立即发送', { type: ButtonType.Normal }).fontSize(12).height(44).width(68).padding(0)
          .fontColor(this.queuedItemActions(queued).canSendNow ? UiTheme.ink : UiTheme.muted).backgroundColor(UiTheme.transparent)
          .enabled(!this.hasQueueEditor() && this.queuedItemActions(queued).canSendNow)
          .accessibilityText('立即发送这条待发消息，编辑后请先保存修改')
          .onClick(() => this.sendQueuedImmediately(queued))
        Button('编辑', { type: ButtonType.Normal }).fontSize(12).height(44).width(44).padding(0)
          .fontColor(UiTheme.secondary).backgroundColor(UiTheme.transparent)
          .enabled(!this.hasQueueEditor() && this.queuedItemActions(queued).canEdit).onClick(() => this.beginQueuedEdit(queued))
        Button('取消发送', { type: ButtonType.Normal }).fontSize(12).height(44).width(68).padding(0)
          .fontColor(UiTheme.danger).backgroundColor(UiTheme.transparent).enabled(this.canCancelQueued(queued))
          .accessibilityText('取消这条待发消息，当前任务继续执行').onClick(() => this.removeQueuedMessage(queued))
      }.width('100%')
      if (!compact && queued.reason.length > 0) {
        Text(this.queuedReason(queued)).fontSize(12).lineHeight(17).fontColor(UiTheme.warning).width('100%').maxLines(2)
      }
    }.width('100%').padding({ left: 8, right: 6, top: 6, bottom: 0 })
      .backgroundColor(compact ? UiTheme.soft : UiTheme.surface).borderRadius(6)
  }
  @Builder private QueueEditor() {
    if (this.hasQueueEditor()) {
      Column({ space: 2 }) {
        TextArea({ text: this.queueEditText, placeholder: '修改待发消息…' }).height(52).fontSize(14).lineHeight(20)
          .fontColor(UiTheme.ink).backgroundColor(UiTheme.surface).borderRadius(5).padding(6).maxLength(65536).barState(BarState.Off)
          .border({ width: 0.5, color: UiTheme.line }).enabled(!this.busy)
          .accessibilityText('原待发消息的独立编辑框').onChange((text: string) => this.queueEditText = text)
        if (!queueEditMatches(this.detail.queue.messages, this.queueEditId, this.queueEditRevision)) {
          Text('原消息已变化或已提交；编辑仍保留，请先核对。').fontSize(11).lineHeight(16).fontColor(UiTheme.warning).width('100%')
        } else if (!queueEditTextValid(this.queueEditText)) {
          Text('内容不能为空，且不能超过64 KiB。').fontSize(11).lineHeight(16).fontColor(UiTheme.warning).width('100%')
        }
        Row({ space: 2 }) {
          Text('先保存，再立即发送').fontSize(11).lineHeight(16).fontColor(UiTheme.secondary).layoutWeight(1).maxLines(2)
          Button('取消编辑', { type: ButtonType.Normal }).width(68).height(44).fontSize(12).padding(0)
            .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.clearQueuedEditor())
          Button(this.busy ? '核对中…' : '保存修改', { type: ButtonType.Normal }).width(76).height(44).fontSize(12).padding(0)
            .backgroundColor(this.canSaveQueuedEdit() ? UiTheme.ink : UiTheme.disabled).fontColor(this.canSaveQueuedEdit() ? UiTheme.surface : UiTheme.secondary)
            .borderRadius(5).enabled(this.canSaveQueuedEdit()).onClick(() => this.saveQueuedEdit())
        }.width('100%')
      }.padding(6).width('100%').backgroundColor(UiTheme.soft).borderRadius(7)
    }
  }
  @Builder private QueuePreview() {
    Column({ space: 5 }) {
      Row({ space: 8 }) {
        Text(`待发 ${this.detail.queue.messages.length}`).fontSize(12).fontWeight(FontWeight.Medium).fontColor(UiTheme.secondary).layoutWeight(1)
        if (this.detail.queue.paused) { Text('已暂停').fontSize(12).fontColor(UiTheme.warning) }
        Button(this.detail.queue.messages.length > 1 ? '查看全部 ' + this.detail.queue.messages.length.toString() : '展开 ▾', { type: ButtonType.Normal })
          .fontSize(12).height(44).padding({ left: 5, right: 2 }).fontColor(UiTheme.secondary).backgroundColor(UiTheme.transparent)
          .enabled(!this.busy).onClick(() => this.composerTools = 'queue')
      }.width('100%')
      this.QueueEditor()
      ForEach(queuePreview(this.detail.queue.messages).slice(0, 1), (queued: QueuedMessage, index: number) => {
        this.QueueItem(queued, index, true)
      }, (queued: QueuedMessage) => queued.id + ':' + queued.revision + ':' + queued.status + ':' + queued.reason)
    }.width('100%').padding({ left: 2, right: 2 }).alignItems(HorizontalAlign.Start)
  }
  @Builder private QueuePanel() {
    Column({ space: 7 }) {
      Row({ space: 8 }) {
        Text('电脑待发队列').fontSize(12).fontWeight(FontWeight.Medium).fontColor(UiTheme.secondary).layoutWeight(1)
        Text(this.detail.queue.paused ? '已暂停' : `${this.detail.queue.messages.length} 条`).fontSize(12).fontColor(UiTheme.secondary)
        Button('收起 ▴', { type: ButtonType.Normal }).fontSize(12).height(44).padding({ left: 5, right: 2 })
          .fontColor(UiTheme.secondary).backgroundColor(UiTheme.transparent).enabled(!this.busy).onClick(() => this.composerTools = '')
      }.width('100%')
      Text('排队等当前轮结束；立即发送会把这条要求交给当前任务。').fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%')
      this.QueueEditor()
      Scroll() {
        Column({ space: 6 }) {
          ForEach(this.detail.queue.messages, (queued: QueuedMessage, index: number) => {
            this.QueueItem(queued, index, false)
          }, (queued: QueuedMessage) => queued.id + ':' + queued.revision + ':' + queued.status + ':' + queued.reason)
          if (this.detail.queue.messages.length === 0) {
            Text('暂无待发消息').fontSize(12).fontColor(UiTheme.secondary).width('100%').padding({ top: 8, bottom: 8 })
          }
        }.width('100%')
      }.width('100%').constraintSize({ maxHeight: this.hasQueueEditor() ? 120 : this.composerExpanded ? 170 : 210 }).scrollBar(BarState.Off)
      if (this.detail.queue.paused) {
        Button('继续待发', { type: ButtonType.Normal }).fontSize(12).height(44).width('100%')
          .backgroundColor(UiTheme.soft).fontColor(UiTheme.secondary).borderRadius(5)
          .enabled(this.composerStatus().canResumeQueue).onClick(() => this.resumeComputerQueue())
      }
    }.width('100%').padding(8).backgroundColor(UiTheme.soft).borderRadius(6)
  }
  @Builder private ModelSettingsPanel() {
    Column({ space: 7 }) {
      Row({ space: 8 }) {
        Text('模型设置').fontSize(14).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).layoutWeight(1)
        Button('关闭', { type: ButtonType.Normal }).fontSize(12).height(44).padding({ left: 8, right: 8 })
          .backgroundColor(UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.closeModelSettings())
      }.width('100%')
      Text('当前：' + this.modelName(this.modelSettings.model)).fontSize(12).fontColor(UiTheme.secondary).width('100%')
      Text('下一条消息使用；当前回复继续使用原模型。').fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%')
      if (this.loadingModels) {
        Row({ space: 8 }) {
          LoadingProgress().width(18).height(18).color(UiTheme.secondary)
          Text('读取电脑可用模型…').fontSize(12).fontColor(UiTheme.secondary)
        }.width('100%').height(44)
      } else {
        if (this.modelSettings.models.length > 0) {
          Scroll() {
            Column({ space: 4 }) {
              ForEach(this.modelSettings.models, (model: ModelOption) => {
                Button({ type: ButtonType.Normal }) {
                  Column({ space: 3 }) {
                    Text((this.selectedModel === model.id ? '◉  ' : '○  ') + model.name).fontSize(13).fontColor(UiTheme.ink).width('100%')
                    if (model.description.length > 0) {
                      Text(model.description).fontSize(12).lineHeight(18).fontColor(UiTheme.secondary).width('100%').maxLines(2)
                    }
                  }.width('100%').padding(12)
                }.width('100%').constraintSize({ minHeight: 44 }).padding(0).borderRadius(10)
                  .backgroundColor(this.selectedModel === model.id ? UiTheme.selected : UiTheme.surface)
                  .accessibilityText(model.name + (this.selectedModel === model.id ? '，已选择' : ''))
                  .enabled(!this.busy && this.modelSettings.canUpdate).onClick(() => this.selectedModel = model.id)
              }, (model: ModelOption) => model.id)
            }.width('100%')
          }.width('100%').constraintSize({ maxHeight: 140 }).scrollBar(BarState.Auto)
        }
        if (this.modelError.length > 0 || this.modelSettings.reason.length > 0) {
          Text(this.modelError || this.modelSettings.reason).fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%')
        }
      }
      Row({ space: 8 }) {
        Button('刷新', { type: ButtonType.Normal }).height(44).layoutWeight(1).fontSize(13)
          .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy && !this.loadingModels).onClick(() => this.loadModelChoices())
        Button(this.busy ? '核对中…' : '应用模型', { type: ButtonType.Normal }).height(44).layoutWeight(1).fontSize(13)
          .backgroundColor(this.canApplyModel() ? UiTheme.ink : UiTheme.disabled).fontColor(this.canApplyModel() ? UiTheme.surface : UiTheme.secondary)
          .enabled(this.canApplyModel()).onClick(() => this.applySelectedModel())
      }.width('100%')
    }.width('100%').padding(12).backgroundColor(UiTheme.soft).borderRadius(12)
  }
  @Builder private ComposerToolPanel() {
    if (this.composerTools === 'models') {
      this.ModelSettingsPanel()
    } else if (this.composerTools === 'queue' && this.detail.queue.source === 'bridge') {
      this.QueuePanel()
    } else if (this.composerTools === 'presets') {
      Column({ space: 7 }) {
        Text('只插入草稿，修改后再发送').fontSize(12).fontColor(UiTheme.secondary).width('100%')
        Row({ space: 6 }) {
          this.PresetButton('继续完成', 'continue')
          this.PresetButton('先给计划', 'plan')
          this.PresetButton('检查代码', 'review')
        }.width('100%')
        Row({ space: 6 }) {
          this.PresetButton('运行验证', 'test')
          this.PresetButton('总结进度', 'summary')
        }.width('100%')
      }.width('100%').padding(12).backgroundColor(UiTheme.soft).borderRadius(12)
    } else if (this.composerTools === 'more') {
      Column({ space: 6 }) {
        Button('模型设置', { type: ButtonType.Normal }).fontSize(13).height(44).width('100%').borderRadius(10)
          .backgroundColor(UiTheme.surface).fontColor(UiTheme.ink).enabled(!this.busy).onClick(() => this.openModelSettings())
        Row({ space: 8 }) {
          if (!this.busy && !this.pasting) {
            Row() {
              PasteButton({ icon: PasteIconStyle.LINES, text: PasteDescription.PASTE, buttonType: ButtonType.Normal })
                .height(44).width('100%').fontSize(13).iconSize(16).textIconSpace(6).padding(8)
                .backgroundColor(UiTheme.surface).fontColor(UiTheme.ink).iconColor(UiTheme.ink)
                .onClick((_event: ClickEvent, result: PasteButtonOnClickResult) => {
                  if (result === PasteButtonOnClickResult.SUCCESS) this.pasteAuthorizedDraft();
                  else this.errorText = '未取得粘贴授权，可再次点击或长按输入框粘贴。';
                })
            }.layoutWeight(1)
          } else {
            Button(this.pasting ? '粘贴中…' : '粘贴', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13).enabled(false)
          }
          Button(this.composerExpanded ? '收起编辑' : '展开编辑', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(13)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.ink).onClick(() => { this.composerExpanded = !this.composerExpanded; this.composerTools = ''; })
        }.width('100%')

        Row({ space: 6 }) {
          Button('复制草稿', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(12).padding(0).borderRadius(10)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(this.draft.length > 0)
            .onClick(() => this.copyText(this.draft))
          Button('重用上条输入', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(12).padding(0).borderRadius(10)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy).onClick(() => this.reuseLastInput())
        }.width('100%')
        Row({ space: 6 }) {
          Button('清空草稿', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(12).padding(0).borderRadius(10)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.danger).enabled(!this.busy && this.draft.length > 0).onClick(() => this.clearDraft())
          Button('撤销清空', { type: ButtonType.Normal }).layoutWeight(1).height(44).fontSize(12).padding(0).borderRadius(10)
            .backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary).enabled(!this.busy && this.canUndoClear && this.draft.length === 0)
            .onClick(() => this.undoClearDraft())
        }.width('100%')
        if (this.detail.queue.source === 'bridge') {
          Button(`电脑待发队列  ${this.detail.queue.messages.length} 条`, { type: ButtonType.Normal })
            .fontSize(12).height(44).width('100%').padding(0).borderRadius(10).backgroundColor(UiTheme.surface).fontColor(UiTheme.secondary)
            .enabled(!this.busy).onClick(() => this.composerTools = 'queue')
        }
        Text(this.composerHint()).fontSize(12).lineHeight(17).fontColor(UiTheme.secondary).width('100%')
        Text(`草稿 ${textBytes(this.draft)} / 65536 字节`).fontSize(12).fontColor(UiTheme.secondary).width('100%')
      }.width('100%').padding(12).backgroundColor(UiTheme.soft).borderRadius(12)
    } else if (this.composerTools === 'status') {
      Column({ space: 6 }) {
        Text(this.composerHint()).fontSize(12).lineHeight(18).fontColor(UiTheme.secondary).width('100%')
        if (this.composerStatus().action === 'refresh') {
          Button('刷新状态', { type: ButtonType.Normal }).fontSize(12).height(44).padding({ left: 8, right: 8 })
            .fontColor(UiTheme.secondary).backgroundColor(UiTheme.surface).borderRadius(10)
            .enabled(!this.busy && !this.loadingDetail && !this.loadingOlder).onClick(() => this.refreshVisible())
        }
      }.width('100%').padding(12).backgroundColor(UiTheme.soft).borderRadius(12).alignItems(HorizontalAlign.Start)
    }
  }
  @Builder private Composer() {
    Column({ space: 4 }) {
      if (this.composerTools.length > 0) {
        Scroll() {
          Column() { this.ComposerToolPanel() }.width('100%')
        }.width('100%').constraintSize({ maxHeight: this.composerTools === 'models' ? 300 : 200 }).scrollBar(BarState.Off)
      }
      TextArea({ text: this.draft, placeholder: '输入下一步要求…' }).fontSize(16).lineHeight(24)
        .fontColor(UiTheme.ink).placeholderColor(UiTheme.muted).caretColor(UiTheme.accent).barState(BarState.Off)
        .height(this.composerExpanded ? '100%' : 64)
        .layoutWeight(this.composerExpanded ? 1 : 0).maxLength(65536).backgroundColor(UiTheme.surface).borderRadius(10)
        .border({ width: 0 }).padding({ left: 12, right: 12, top: 12, bottom: 4 }).enabled(!this.detail.archived)
        .accessibilityText('下一步要求草稿').onChange((value: string) => this.updateDraft(value))
      Row({ space: 4 }) {
        this.IconControl($r('app.media.ic_plus'), this.composerTools === 'more' ? '收起输入工具' : '输入工具', false,
          () => this.composerTools = this.composerTools === 'more' ? '' : 'more')
        Button('常用语', { type: ButtonType.Normal }).height(44).width(60).fontSize(13).padding(0).borderRadius(8)
          .backgroundColor(this.composerTools === 'presets' ? UiTheme.soft : UiTheme.transparent).fontColor(UiTheme.secondary).enabled(!this.busy)
          .onClick(() => this.composerTools = this.composerTools === 'presets' ? '' : 'presets')
        Button({ type: ButtonType.Normal }) {
          Text(this.composerShortStatus()).fontSize(12).fontColor(UiTheme.secondary).maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }.layoutWeight(1).height(44).padding(0).backgroundColor(UiTheme.transparent)
          .accessibilityText('发送状态：' + this.composerHint()).onClick(() => {
            const target = this.detail.queue.source === 'bridge' && this.detail.queue.messages.length > 0 ? 'queue' : 'status';
            this.composerTools = this.composerTools === target ? '' : target;
          })
        if (this.composerStatus().action !== 'none' && !(this.detail.status === 'running' && this.composerStatus().action === 'refresh')) {
          Button(this.composerShortAction(), { type: ButtonType.Normal }).fontSize(12).height(44).padding({ left: 4, right: 4 })
            .backgroundColor(UiTheme.transparent).fontColor(UiTheme.ink).enabled(!this.busy && !this.loadingDetail && !this.loadingOlder)
            .onClick(() => this.runComposerAction())
        }
        if (this.detail.status === 'running' || this.composerStatus().canInterrupt) {
          Button({ type: ButtonType.Normal }) {
            Image($r('app.media.ic_stop')).width(18).height(18)
          }.width(44).height(44).padding(0).borderRadius(12).backgroundColor(UiTheme.soft)
            .enabled(this.composerStatus().canInterrupt).accessibilityText('停止当前任务').onClick(() => this.interruptTurn())
        }
        Button({ type: ButtonType.Normal }) {
          if (this.busy) { LoadingProgress().width(18).height(18).color(UiTheme.secondary) }
          else if (this.composerStatus().primaryMode === 'queue') {
            Text('排队').fontSize(13).fontWeight(FontWeight.Medium).fontColor(this.canSubmitDraft() ? UiTheme.surface : UiTheme.secondary)
          } else {
            Image($r('app.media.ic_send')).width(20).height(20).opacity(this.canSubmitDraft() ? 1 : 0.45)
          }
        }.height(44).width(this.composerStatus().primaryMode === 'queue' ? 52 : 44).padding(0).borderRadius(12)
          .backgroundColor(this.canSubmitDraft() ? UiTheme.ink : UiTheme.disabled)
          .enabled(this.canSubmitDraft()).accessibilityText(this.composerStatus().primaryMode === 'queue' ? '将草稿加入待发队列' : '发送消息')
          .onClick(() => this.submitDraft())
      }.width('100%')
    }.padding(8).width('100%').backgroundColor(UiTheme.surface).borderRadius(20)
      .border({ width: 1, color: UiTheme.fieldLine })
      .layoutWeight(this.composerExpanded ? 1 : 0).alignItems(HorizontalAlign.Start)
  }
  @Builder private ChatPage() {
    this.ChatHeader()
    this.ThreadActionMenu(this.detail)
    this.ComputerPicker()
    this.NoticeArea()
    this.DeleteThreadPrompt()
    if (this.loadingDetail && this.messages.length > 0) {
      Text('已显示本机缓存，正在更新…').fontSize(12).fontColor(UiTheme.secondary).width('100%')
    }
    if (this.detail.notice.length > 0) {
      Row({ space: 8 }) {
        Text(this.detail.notice).fontSize(12).lineHeight(18).fontColor(UiTheme.warning).layoutWeight(1).maxLines(3)
        if (this.detail.notice.includes('未确认')) {
          Button('已核对电脑，重新连接', { type: ButtonType.Normal }).fontSize(12).height(44).width(110)
            .fontColor(UiTheme.ink).backgroundColor(UiTheme.surface).borderRadius(9).enabled(!this.busy)
            .onClick(() => this.reconnectComputer())
        }
      }.padding(10).width('100%').backgroundColor(UiTheme.warningSoft).borderRadius(10)
    }
    if (!this.composerExpanded) this.HistoryView()
    if (!this.composerExpanded && (this.detail.hasPending || this.detail.status === 'needsApproval')) {
      this.PendingPanel()
    }
    if (!this.composerExpanded && this.detail.status === 'offline' && !this.detail.archived && this.controlFresh &&
      !this.detail.notice.includes('未确认')) {
      Button(this.busy ? '正在连接原会话…' : '连接这条会话', { type: ButtonType.Normal })
        .height(44).width('100%').fontSize(14).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).borderRadius(8)
        .enabled(!this.busy && !this.loadingDetail && !this.loadingOlder).onClick(() => this.openOnComputer())
    }
    if (!this.detail.archived) {
      if (!this.composerExpanded && this.composerTools !== 'queue' && this.detail.queue.source === 'bridge' &&
        (this.detail.queue.messages.length > 0 || this.hasQueueEditor())) this.QueuePreview()
      this.Composer()
    } else {
      Text('已归档 · 在电脑恢复后可继续会话').fontSize(12).fontColor(UiTheme.secondary).width('100%').textAlign(TextAlign.Center).padding(10)
    }
  }
  private async loadMessageImage(imageId: string, force: boolean): Promise<string> {
    if (!this.client || !this.pageVisible || this.screen !== 'chat') throw new Error('请重新打开会话查看图片。');
    return this.client.readImage(this.currentComputer.id, this.detail.id, imageId, force);
  }
  @Builder private WorkbenchPanel() {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        Text(this.toolPage === 'activity' ? '任务动态' : '项目工作台').fontSize(20).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).layoutWeight(1)
        if (this.toolPage !== 'activity') { Text('只读').fontSize(12).fontColor(UiTheme.secondary) }
        Button('关闭', { type: ButtonType.Normal }).height(44).fontSize(14).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
          .onClick(() => this.closeWorkbench())
      }.width('100%')
      Row({ space: 8 }) {
        Button('文件', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
          .enabled(this.screen === 'chat').onClick(() => this.loadWorkbench('files'))
        Button('Git 改动', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
          .enabled(this.screen === 'chat').onClick(() => this.loadWorkbench('git'))
        Button('任务动态', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
          .onClick(() => this.openActivity())
      }.width('100%')
      if (this.toolPage === 'activity') {
        Text(this.activityNotice).fontSize(12).fontColor(UiTheme.secondary).width('100%')
        if (this.activityBusy) { LoadingProgress().width(26).height(26).color(UiTheme.ink) }
        Row({ space: 8 }) {
          Button('刷新', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => this.refreshActivity(true))
          Button(this.activityAlerts ? '提醒：开' : '提醒：关', { type: ButtonType.Normal }).height(44).fontSize(13)
            .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).onClick(() => this.activityAlerts = !this.activityAlerts)
          Button('全部已读', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => {
              const monitor = this.activityMonitors.get(this.currentComputer.id);
              monitor?.markRead(); this.activityEvents = monitor ? monitor.events.slice() : [];
            })
        }.width('100%')
        Scroll() {
          Column({ space: 10 }) {
            ForEach(this.activityEvents.filter((item: ActivityEvent) => !item.read), (item: ActivityEvent) => {
              Button(activityLabel(item.kind) + ' · ' + item.title, { type: ButtonType.Normal }).width('100%').height(52)
                .fontSize(14).fontColor(UiTheme.ink).backgroundColor(UiTheme.soft).enabled(!this.busy).onClick(() => {
                  const thread = this.activityThreads.find((value: ActivityThread) => value.id === item.threadId);
                  if (thread) this.openActivityThread(thread);
                  else {
                    const original = new ThreadSummary(); original.id = item.threadId; original.title = item.title;
                    this.openActivityThread(original);
                  }
                })
            }, (item: ActivityEvent) => item.key)
            Text('跨会话状态').fontSize(14).fontWeight(FontWeight.Medium).fontColor(UiTheme.ink).width('100%')
            ForEach(this.activityThreads, (item: ActivityThread) => {
              Button({ type: ButtonType.Normal }) {
                Column({ space: 6 }) {
                  Text(item.title).fontSize(15).fontColor(UiTheme.ink).width('100%').maxLines(2)
                  Text(activityLabel(item.status) + ' · ' + item.project).fontSize(12).fontColor(UiTheme.secondary).width('100%')
                }.width('100%').padding(12)
              }.width('100%').backgroundColor(UiTheme.soft).borderRadius(8).enabled(!this.busy).onClick(() => this.openActivityThread(item))
            }, (item: ActivityThread) => item.id)
            if (!this.activityBusy && !this.activityFailed && this.activityThreads.length === 0) { Text('暂无任务状态，可点击刷新。').fontSize(14).fontColor(UiTheme.secondary) }
          }.width('100%').alignItems(HorizontalAlign.Start)
        }.layoutWeight(1).width('100%')
      } else {
        Text(this.toolNotice).fontSize(12).fontColor(UiTheme.secondary).width('100%').copyOption(CopyOptions.InApp)
        Row({ space: 8 }) {
          Button('刷新', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .enabled(!this.toolLoading).onClick(() => this.retryWorkbench())
          if (this.toolContent.length > 0) {
            Button('复制内容', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
              .enabled(!this.toolLoading).onClick(() => this.copyText(this.toolContent))
          }
        }.width('100%')
        if (this.toolLoading) { LoadingProgress().width(26).height(26).color(UiTheme.ink) }
        if (this.toolFailed) {
          Button('重试读取', { type: ButtonType.Normal }).height(44).fontSize(14).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => this.retryWorkbench())
        }
        if (this.toolPage === 'file') {
          Button('返回目录', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => this.loadWorkbench('files', this.toolPath))
        } else if (this.toolPage === 'diff') {
          Button('返回改动列表', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => this.loadWorkbench('git'))
        } else if (this.toolPage === 'files' && this.toolPath.length > 0) {
          Button('返回上级目录', { type: ButtonType.Normal }).height(44).fontSize(13).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
            .onClick(() => this.loadWorkbench('files', this.toolPath.split('/').slice(0, -1).join('/')))
        }
        Scroll() {
          Column({ space: 8 }) {
            if (!this.toolLoading && !this.toolFailed && this.toolPage === 'files' && this.toolEntries.length === 0) {
              Text('此目录没有可查看的文件。').fontSize(14).fontColor(UiTheme.secondary)
            }
            ForEach(this.toolEntries, (item: WorkspaceEntry) => {
              Button((item.kind === 'directory' ? '▸ ' : '') + item.name, { type: ButtonType.Normal }).width('100%').height(48)
                .fontSize(14).backgroundColor(UiTheme.soft).fontColor(UiTheme.ink)
                .onClick(() => this.loadWorkbench(item.kind === 'directory' ? 'files' : 'file', item.path))
            }, (item: WorkspaceEntry) => item.path)
            ForEach(this.toolChanges, (item: WorkspaceChange) => {
              Column({ space: 6 }) {
                Text(item.path).fontSize(14).fontColor(UiTheme.ink).width('100%').copyOption(CopyOptions.InApp)
                Row({ space: 8 }) {
                  if (item.untracked || item.worktree !== ' ') {
                    Button(item.untracked ? '查看内容' : '未暂存差异', { type: ButtonType.Normal }).height(44).fontSize(12)
                      .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).onClick(() => this.loadWorkbench('diff', item.path, false))
                  }
                  if (!item.untracked && item.index !== ' ') {
                    Button('已暂存差异', { type: ButtonType.Normal }).height(44).fontSize(12)
                      .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).onClick(() => this.loadWorkbench('diff', item.path, true))
                  }
                }.width('100%')
              }.width('100%').padding(8)
            }, (item: WorkspaceChange) => item.path)
            if (!this.toolLoading && !this.toolFailed && this.toolPage === 'git' && this.toolChanges.length === 0) {
              Text('当前没有可查看的文件改动。').fontSize(14).fontColor(UiTheme.secondary)
            }
            if (this.toolContent.length > 0) {
              Text(this.toolContent).fontSize(12).fontFamily(UiTheme.codeFont).lineHeight(20).fontColor(UiTheme.ink)
                .width('100%').copyOption(CopyOptions.InApp)
            }
          }.width('100%').alignItems(HorizontalAlign.Start)
        }.layoutWeight(1).width('100%')
      }
    }.padding(20).width('100%').height('100%').backgroundColor(UiTheme.surface)
  }

  @Builder private ImagePreview() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text(this.imageLabel || '截图').fontSize(16).fontColor(UiTheme.surface).maxLines(1).layoutWeight(1)
        Button('关闭').height(44).onClick(() => this.imagePreview = '')
      }.width('100%')
      Stack() {
        Image(this.imagePreview).width('100%').height('100%').objectFit(ImageFit.Contain)
          .scale({ x: this.imageZoom, y: this.imageZoom }).translate({ x: this.imageX, y: this.imageY })
      }.width('100%').layoutWeight(1).clip(true)
        .gesture(GestureGroup(GestureMode.Parallel,
          PinchGesture().onActionStart(() => { this.imageStartZoom = this.imageZoom; })
            .onActionUpdate((event: GestureEvent) => { this.imageZoom = Math.max(1, Math.min(4, this.imageStartZoom * event.scale)); }),
          PanGesture().onActionStart(() => { this.imageStartX = this.imageX; this.imageStartY = this.imageY; })
            .onActionUpdate((event: GestureEvent) => {
              if (this.imageZoom > 1) {
                this.imageX = Math.max(-1000, Math.min(1000, this.imageStartX + event.offsetX));
                this.imageY = Math.max(-1500, Math.min(1500, this.imageStartY + event.offsetY));
              }
            })
        ))
      Row({ space: 12 }) {
        Text('双指缩放 · 放大后拖动').fontSize(13).fontColor(UiTheme.surface).layoutWeight(1)
        Button('复位').height(44).onClick(() => { this.imageZoom = 1; this.imageX = 0; this.imageY = 0; })
      }.width('100%')
    }.padding(16).width('100%').height('100%').backgroundColor(UiTheme.viewer)
  }
  build() {
    Stack() {
      Column({ space: this.screen === 'chat' ? 8 : 12 }) {
      if (this.screen === 'computers') this.ComputersPage()
      else if (this.screen === 'editor') this.EditorPage()
      else if (this.screen === 'threads') this.ThreadsPage()
      else if (this.screen === 'newThread') this.NewThreadPage()
      else this.ChatPage()
    }.padding({ left: this.screen === 'chat' ? 16 : 20, right: this.screen === 'chat' ? 16 : 20, top: 8, bottom: 12 }).width('100%').height('100%')
      .backgroundColor(this.screen === 'chat' ? UiTheme.surface : UiTheme.canvas)
      if (this.toolPage.length > 0) this.WorkbenchPanel()
      if (this.imagePreview.length > 0) this.ImagePreview()
    }.width('100%').height('100%')
  }
}
