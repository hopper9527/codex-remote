import { validThreadId } from './ConnectionRules';

class DraftEntry { scope: string = ''; threadId: string = ''; text: string = ''; updatedAt: number = 0; }
class DraftDocument { version: number = 1; entries: DraftEntry[] = []; }

// Local app data only. No credential or server response is stored here.
export class DraftBook {
  private entries: DraftEntry[] = [];
  restore(value: string): void {
    if (!value) return;
    if (value.length > 2 * 1024 * 1024) throw new Error('草稿存储过大，已保留原数据。');
    const document = JSON.parse(value) as DraftDocument;
    if (!document || document.version !== 1 || !Array.isArray(document.entries) || document.entries.length > 80 ||
      document.entries.some((item: DraftEntry) => !item || !this.validScope(item.scope) || !validThreadId(item.threadId) ||
        typeof item.text !== 'string' || item.text.length > 65536 || !Number.isFinite(item.updatedAt))) throw new Error('草稿格式不兼容，已保留原数据。');
    this.entries = document.entries;
  }
  private validScope(scope: string): boolean { return typeof scope === 'string' && scope.length > 0 && scope.length < 200 && !/[\x00-\x1f]/.test(scope); }
  read(scope: string, threadId: string): string { return this.entries.find((item: DraftEntry) => item.scope === scope && item.threadId === threadId)?.text || ''; }
  save(scope: string, threadId: string, text: string): void {
    if (!this.validScope(scope) || !validThreadId(threadId) || typeof text !== 'string' || text.length > 65536) return;
    this.entries = this.entries.filter((item: DraftEntry) => item.scope !== scope || item.threadId !== threadId);
    if (text) { const item = new DraftEntry(); item.scope = scope; item.threadId = threadId; item.text = text; item.updatedAt = Date.now(); this.entries.push(item); }
    while (this.entries.length > 80 || this.encode().length > 1024 * 1024) this.entries.shift();
  }
  migrate(from: string, to: string): boolean {
    if (from === to) return false;
    const previous = this.entries.filter((entry: DraftEntry) => entry.scope === from);
    for (const item of previous) {
      if (!this.read(to, item.threadId)) this.save(to, item.threadId, item.text);
    }
    this.remove(from);
    return previous.length > 0;
  }
  remove(scope: string): void { this.entries = this.entries.filter((item: DraftEntry) => item.scope !== scope); }
  encode(): string { const document = new DraftDocument(); document.entries = this.entries; return JSON.stringify(document); }
}
