'use strict';
(function(root) {
  class ActivityMonitor {
    constructor() { this.previous = new Map(); this.events = []; this.seen = new Set(); }
    observe(threads, now = Date.now()) {
      const added = [];
      for (const item of threads) {
        const old = this.previous.get(item.id);
        this.previous.set(item.id, { ...item });
        if (!old || ['offline', 'unknown'].includes(item.status)) continue;
        let kind = '';
        if (item.status === 'needsApproval' && (old.status !== 'needsApproval' || item.attentionKey !== old.attentionKey)) kind = 'approval';
        else if (item.turnId && old.turnId === item.turnId && ['running', 'needsApproval'].includes(old.status) && item.status === 'idle') {
          if (item.turnStatus === 'completed') kind = 'completed';
          else if (item.turnStatus === 'failed') kind = 'failed';
          else if (item.turnStatus === 'interrupted') kind = 'interrupted';
        }
        const key = [item.id, kind === 'approval' ? item.attentionKey || item.turnId : item.turnId, kind].join(':');
        if (!kind || this.seen.has(key)) continue;
        this.seen.add(key);
        const event = { key, threadId: item.id, title: item.title, kind, at: now, read: false };
        this.events.unshift(event); added.push(event);
      }
      this.events = this.events.slice(0, 100);
      if (this.seen.size > 1000) this.seen = new Set(this.events.map(item => item.key));
      const ids = new Set(threads.map(item => item.id));
      for (const id of this.previous.keys()) if (!ids.has(id)) this.previous.delete(id);
      return added;
    }
    markRead(id) { for (const item of this.events) if (!id || item.threadId === id) item.read = true; }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { ActivityMonitor };
  else root.CodexActivityMonitor = ActivityMonitor;
})(typeof window === 'undefined' ? globalThis : window);
