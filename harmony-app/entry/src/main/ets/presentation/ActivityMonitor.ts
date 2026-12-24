import { ActivityThread, ActivityEvent } from '../model/Types';

export function activityLabel(kind: string): string {
  if (kind === 'running') return '进行中';
  if (kind === 'needsApproval') return '待确认';
  if (kind === 'idle') return '待机';
  if (kind === 'unknown') return '状态待刷新';
  if (kind === 'offline') return '未连接';
  if (kind === 'completed') return '任务完成';
  if (kind === 'approval') return '需要确认';
  if (kind === 'failed') return '任务失败';
  if (kind === 'interrupted') return '任务已停止';
  return kind;
}

export class ActivityMonitor {
  private previous: Map<string, ActivityThread> = new Map<string, ActivityThread>();
  private seen: Set<string> = new Set<string>();
  events: ActivityEvent[] = [];

  observe(threads: ActivityThread[], now: number): ActivityEvent[] {
    const added: ActivityEvent[] = [];
    for (const item of threads) {
      const old = this.previous.get(item.id);
      this.previous.set(item.id, item);
      if (!old || (item.status === 'offline' || item.status === 'unknown')) continue;
      let kind: string = '';
      if (item.status === 'needsApproval' && (old.status !== 'needsApproval' || item.attentionKey !== old.attentionKey)) kind = 'approval';
      else if (item.turnId.length > 0 && old.turnId === item.turnId &&
        (old.status === 'running' || old.status === 'needsApproval') && item.status === 'idle') {
        if (item.turnStatus === 'completed') kind = 'completed';
        else if (item.turnStatus === 'failed') kind = 'failed';
        else if (item.turnStatus === 'interrupted') kind = 'interrupted';
      }
      const key = item.id + ':' + (kind === 'approval' ? item.attentionKey || item.turnId : item.turnId) + ':' + kind;
      if (kind.length === 0 || this.seen.has(key)) continue;
      this.seen.add(key);
      const event = new ActivityEvent();
      event.key = key; event.threadId = item.id; event.title = item.title;
      event.kind = kind; event.at = now;
      this.events.unshift(event); added.push(event);
    }
    this.events = this.events.slice(0, 100);
    if (this.seen.size > 1000) this.seen = new Set<string>(this.events.map((item: ActivityEvent) => item.key));
    const ids = new Set<string>(threads.map((item: ActivityThread) => item.id));
    for (const id of this.previous.keys()) if (!ids.has(id)) this.previous.delete(id);
    return added;
  }
  markRead(id: string = ''): void {
    this.events.forEach((item: ActivityEvent) => { if (id.length === 0 || item.threadId === id) item.read = true; });
  }
}
