export class ComputerProfile {
  id: string = '';
  name: string = '';
  address: string = '';
  connectIp?: string;
  lastConnectedAt: number = 0;
  environmentId?: string;
  accountScope?: string;
}

export class ThreadSummary {
  id: string = '';
  title: string = '';
  cwd: string = '';
  project: string = '';
  projectId: string = '';
  updatedAt: number = 0;
  archived: boolean = false;
  canControl: boolean = false;
  status: string = 'offline';
}

export class ChatImage {
  id: string = '';
  label: string = '';
}

export class ChatMessage {
  id: string = '';
  role: string = '';
  text: string = '';
  timestamp: string = '';
  phase: string = '';
  images: ChatImage[] = [];
}

export class MessagePage {
  removedMessageIds: string[] = [];
  messages: ChatMessage[] = [];
  olderCursor: number = -1;
  totalMessages: number = 0;
  revision: string = '';
}

export class PendingOption {
  label: string = '';
  description: string = '';
}

export class PendingQuestion {
  id: string = '';
  header: string = '';
  question: string = '';
  isOther: boolean = false;
  options: PendingOption[] = [];
}

export class PendingAnswer {
  questionId: string = '';
  answer: string = '';
}

export class PendingRequest {
  id: string | number = '';
  method: string = '';
  kind: string = 'unsupported';
  summary: string = '请在电脑上查看并确认此操作。';
  command: string = '';
  cwd: string = '';
  canAccept: boolean = false;
  canDecline: boolean = false;
  questions: PendingQuestion[] = [];
  answerable: boolean = false;
  // Opaque review marker. Preserve it when passing the displayed card back.
  reviewFingerprint: string = '';
}

export class QueuedMessage {
  id: string = '';
  text: string = '';
  status: string = '';
  reason: string = '';
  revision: string = '';
}

export class QueueState {
  source: string = '';
  paused: boolean = false;
  messages: QueuedMessage[] = [];
}

export class ProjectDirectory {
  id: string = '';
  cwd: string = '';
  name: string = '';
  rootPaths: string[] = [];
}

export class ThreadDetail extends ThreadSummary {
  canDelete: boolean = false;
  deleteToken: string = '';
  deleteReason: string = '';
  activeTurnId: string = '';
  interruptToken: string = '';
  queueToken: string = '';
  sendNowToken: string = '';
  queue: QueueState = new QueueState();
  page: MessagePage = new MessagePage();
  controlToken: string = '';
  hasPending: boolean = false;
  pendingRequests: PendingRequest[] = [];
  notice: string = '';
}

export class ModelOption {
  id: string = '';
  name: string = '';
  description: string = '';
  efforts: string[] = [];
  defaultEffort: string = '';
}

export class ModelSettings {
  model: string = '';
  effort: string = '';
  models: ModelOption[] = [];
  canUpdate: boolean = false;
  updateToken: string = '';
  reason: string = '';
}

// Remote workbench responses contain display data only, never action tokens.
export class WorkspaceEntry {
  name: string = '';
  path: string = '';
  kind: string = '';
}
export class WorkspaceDirectory {
  path: string = '';
  entries: WorkspaceEntry[] = [];
  truncated: boolean = false;
}
export class WorkspaceFile {
  path: string = '';
  content: string = '';
  size: number = 0;
}
export class WorkspaceChange {
  path: string = '';
  previousPath: string = '';
  index: string = ' ';
  worktree: string = ' ';
  untracked: boolean = false;
}
export class WorkspaceGit {
  branch: string = '';
  files: WorkspaceChange[] = [];
  truncated: boolean = false;
}
export class WorkspaceDiff {
  path: string = '';
  content: string = '';
  staged: boolean = false;
  untracked: boolean = false;
}
export class ActivityThread extends ThreadSummary {
  attentionKey: string = '';
  turnId: string = '';
  turnStatus: string = '';
}
export class ActivityFeed {
  partial: boolean = false;
  observedAt: number = 0;
  threads: ActivityThread[] = [];
  truncated: boolean = false;
}
export class ActivityEvent {
  key: string = '';
  threadId: string = '';
  title: string = '';
  kind: string = '';
  at: number = 0;
  read: boolean = false;
}
