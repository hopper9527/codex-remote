'use strict';
const { createHash, randomUUID } = require('node:crypto');

// Only projected phone data enters this bounded cache. Control tokens are
// minted by each fresh read and never contribute to an event cursor.
class ThreadSync {
  constructor({ limit = 128, now = Date.now } = {}) {
    this.limit = limit; this.now = now; this.epoch = randomUUID(); this.entries = new Map();
  }
  scope(identity, id) { return JSON.stringify([identity.namespace, identity.userId, id]); }
  read(identity, id, value, cursor = '') {
    const { controlToken, interruptToken, queueToken, sendNowToken, deleteToken, ...content } = value;
    const key = this.scope(identity, id);
    const previous = this.entries.get(key);
    const nextCursor = this.epoch + '.' + createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const next = { cursor: nextCursor, messages: value.messages, until: this.now() + 300000 };
    this.entries.delete(key); this.entries.set(key, next);
    for (const [entryKey, item] of this.entries) if (item.until <= this.now()) this.entries.delete(entryKey);
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    if (!previous || previous.until <= this.now() || cursor !== previous.cursor) {
      return { ...value, sync: { mode: 'snapshot', cursor: nextCursor } };
    }
    const byId = new Map(previous.messages.map(item => [item.id, JSON.stringify(item)]));
    return { ...value, messages: value.messages.filter(item => byId.get(item.id) !== JSON.stringify(item)),
      sync: { mode: 'delta', baseCursor: cursor, cursor: nextCursor, order: value.messages.map(item => item.id) } };
  }
}

function waitForThreadChange(ipc, id, milliseconds, request) {
  if (request.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    let timer;
    const finish = () => { clearTimeout(timer); ipc.off?.('state', onState); ipc.off?.('disconnected', finish);
      request.off('close', finish); resolve(); };
    const onState = event => { if (event.conversationId === id) finish(); };
    ipc.on?.('state', onState); ipc.on?.('disconnected', finish); request.once('close', finish);
    timer = setTimeout(finish, milliseconds);
  });
}
module.exports = { ThreadSync, waitForThreadChange };
