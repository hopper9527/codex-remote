import { ChatImage, ChatMessage, MessagePage } from '../model/Types';

export class DisplayBlock {
  kind: string = 'paragraph';
  text: string = '';
  language: string = '';
  level: number = 0;
}

// A deliberately small, local text formatter. It never interprets HTML,
// follows links, loads images, or executes message content.
export function messageBlocks(text: string): DisplayBlock[] {
  const blocks: DisplayBlock[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let paragraph: string[] = [];
  let code: string[] = [];
  let fenced: boolean = false;
  let language: string = '';
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const block = new DisplayBlock();
    block.text = paragraph.join('\n');
    blocks.push(block);
    paragraph = [];
  };
  const flushCode = (): void => {
    const block = new DisplayBlock();
    block.kind = 'code'; block.language = language; block.text = code.join('\n');
    blocks.push(block); code = [];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (fenced) { flushCode(); fenced = false; }
      else { flushParagraph(); fenced = true; language = line.trim().slice(3).trim().slice(0, 30); }
      continue;
    }
    if (fenced) { code.push(line); continue; }
    if (line.trim().length === 0) { flushParagraph(); continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      const block = new DisplayBlock();
      block.kind = 'heading'; block.level = heading[1].length; block.text = heading[2];
      blocks.push(block);
    } else if (/^\s*([-*]|\d+[.)])\s+/.test(line)) {
      flushParagraph();
      const block = new DisplayBlock(); block.kind = 'list'; block.text = line;
      blocks.push(block);
    } else if (/^>\s?/.test(line)) {
      flushParagraph();
      const block = new DisplayBlock(); block.kind = 'quote'; block.text = line.replace(/^>\s?/, '');
      blocks.push(block);
    } else paragraph.push(line);
  }
  if (fenced) flushCode();
  flushParagraph();
  return blocks;
}

export function textBytes(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
    else bytes += 3;
  }
  return bytes;
}

export function timeLabel(timestamp: string): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const minute = date.getMinutes().toString().padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${minute}`;
}

export class HistorySnapshot {
  messages: ChatMessage[] = [];
  olderCursor: number = -1;
  totalMessages: number = 0;
  revision: string = '';
  savedAt: number = 0;
  bytes: number = 0;
}

function copyMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((source: ChatMessage) => {
    const message = new ChatMessage();
    message.id = source.id; message.role = source.role; message.text = source.text;
    message.timestamp = source.timestamp; message.phase = source.phase;
    message.images = (source.images || []).map((image: ChatImage) => {
      const copy = new ChatImage(); copy.id = image.id; copy.label = image.label; return copy;
    });
    return message;
  });
}

function messageBytes(messages: ChatMessage[]): number {
  return messages.reduce((sum: number, message: ChatMessage) => sum + textBytes(message.id) +
    textBytes(message.role) + textBytes(message.text) + textBytes(message.timestamp) + textBytes(message.phase) +
    textBytes(JSON.stringify(message.images || [])) + 160, 0);
}

// Process memory only, bounded by both count and UTF-8 payload size. It stores
// no JWT, owner identity, control token, pending operation, or permission flag.
export class HistoryMemoryCache {
  private entries: Map<string, HistorySnapshot> = new Map<string, HistorySnapshot>();
  private maxEntries: number;
  private maxBytes: number;

  constructor(maxEntries: number = 6, maxBytes: number = 3 * 1024 * 1024) {
    this.maxEntries = maxEntries; this.maxBytes = maxBytes;
  }

  private computerPrefix(computerId: string): string { return computerId.length.toString() + ':' + computerId + ':'; }

  get(computerId: string, threadId: string): HistorySnapshot | undefined {
    const key = this.computerPrefix(computerId) + threadId;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key); this.entries.set(key, entry);
    const snapshot = new HistorySnapshot();
    snapshot.messages = copyMessages(entry.messages); snapshot.olderCursor = entry.olderCursor;
    snapshot.totalMessages = entry.totalMessages; snapshot.revision = entry.revision;
    snapshot.savedAt = entry.savedAt; snapshot.bytes = entry.bytes;
    return snapshot;
  }

  put(computerId: string, threadId: string, messages: ChatMessage[], page: MessagePage, cursor: number): void {
    const key = this.computerPrefix(computerId) + threadId;
    this.entries.delete(key);
    let bytes = messageBytes(messages);
    let savedMessages = messages;
    let savedCursor = cursor;
    if (bytes > 768 * 1024) {
      savedMessages = page.messages; savedCursor = page.olderCursor;
      bytes = messageBytes(savedMessages);
    }
    if (bytes > 768 * 1024 || this.maxEntries < 1 || bytes > this.maxBytes) return;
    const entry = new HistorySnapshot();
    entry.messages = copyMessages(savedMessages); entry.olderCursor = savedCursor;
    entry.totalMessages = page.totalMessages; entry.revision = page.revision;
    entry.savedAt = Date.now(); entry.bytes = bytes;
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries || this.totalBytes() > this.maxBytes) {
      const first = this.entries.keys().next();
      if (first.done) break;
      this.entries.delete(first.value);
    }
  }

  forgetThread(computerId: string, threadId: string): void {
    this.entries.delete(this.computerPrefix(computerId) + threadId);
  }

  forgetComputer(computerId: string): void {
    const keys: string[] = [];
    this.entries.forEach((_entry: HistorySnapshot, key: string) => {
      if (key.startsWith(this.computerPrefix(computerId))) keys.push(key);
    });
    keys.forEach((key: string) => this.entries.delete(key));
  }

  private totalBytes(): number {
    let size = 0;
    this.entries.forEach((entry: HistorySnapshot) => { size += entry.bytes; });
    return size;
  }
}
