'use strict';
const path = require('node:path');
const { createHash } = require('node:crypto');
const { orderedTurns } = require('./async-questions.cjs');
class ActivityFeed {
  constructor({ store, ipc, status, pendingRequests = () => [], now = Date.now, ttlMs = 3000, limit = 60, budgetMs = 8000 } = {}) {
    Object.assign(this, { store, ipc, status, pendingRequests, now, ttlMs, limit, budgetMs }); this.cached = null; this.pending = null;
  }
  async read() {
    if (this.cached && this.cached.observedAt + this.ttlMs > this.now()) return this.cached;
    if (this.pending) return this.pending;
    this.pending = this.collect();
    try { return this.cached = await this.pending; } finally { this.pending = null; }
  }
  async collect() {
    const rows = this.store.list({ archived: false }); const selected = rows.slice(0, this.limit);
    const threads = new Array(selected.length); let index = 0; let partial = false;
    const deadline = this.now() + this.budgetMs;
    let connected = true;
    try { await this.ipc.connect?.(); } catch { connected = false; }
    await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
      while (index < selected.length) {
        const at = index++, row = selected[at];
        const item = { id: row.id, title: row.title || '未命名会话', project: row.project || path.basename(row.cwd || ''), cwd: row.cwd || '',
          status: 'offline', turnId: '', turnStatus: '', attentionKey: '', canControl: false };
        if (this.now() >= deadline) { item.status = 'unknown'; partial = true; threads[at] = item; continue; }
        if (!connected) { threads[at] = item; continue; }
        try {
          const owner = await this.ipc.discoverOwner(row.id);
          if (owner) {
            const snapshot = await this.ipc.readSnapshot(row.id);
            const after = await this.ipc.discoverOwner(row.id);
            if (after?.ownerClientId !== owner.ownerClientId) throw Error('owner-changed');
            const turn = orderedTurns(snapshot).at(-1);
            item.status = this.status(snapshot); item.turnId = turn?.turnId || ''; item.turnStatus = turn?.status || '';
            item.attentionKey = item.status === 'needsApproval' ? createHash('sha256').update(JSON.stringify(this.pendingRequests(snapshot).map(value => [value.id, value.method]))).digest('hex') : '';
            item.canControl = owner.supportsUntrustedAppInput === true;
          }
        } catch { /* An offline or changing owner is never a completion signal. */ }
        threads[at] = item;
      }
    }));
    return { observedAt: this.now(), threads, partial, truncated: rows.length > selected.length };
  }
}
module.exports = { ActivityFeed };
