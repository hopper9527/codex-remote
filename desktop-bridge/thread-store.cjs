'use strict';

const fs = require('node:fs');
const { localPath } = require('./platform.cjs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { compose } = require('node:stream');
const { createZstdDecompress } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { displayText, validQuestions } = require('./async-questions.cjs');

const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const PROJECT_ID = /^[a-zA-Z0-9_-]{1,128}$/;

function validDirectory(value) {
  return typeof value === 'string' && value.length <= 4096 && !!localPath(value) && !/[\x00-\x1f\x7f]/.test(value);
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(p => p && ['text', 'Text', 'input_text', 'output_text'].includes(p.type))
    .map(p => typeof p.text === 'string' ? p.text : '').filter(Boolean).join('\n');
}

function isVisibleReply(role, phase, questions) {
  return role === 'user' || role === 'assistant' &&
    (validQuestions(questions) || !['commentary', 'analysis', 'plan', 'activity'].includes(phase));
}

// Replies and user questions only; execution logs and progress remain desktop-only.
function projectRecord(record, historyMode = 'paginated') {
  const p = record.payload;
  if (!p || typeof p !== 'object') return null;
  if (record.type === 'event_msg' && ['item_started', 'item_completed'].includes(p.type)) {
    const item = p.item;
    if (!item || !['UserMessage', 'AgentMessage'].includes(item.type)) return null;
    const role = item.type === 'UserMessage' ? 'user' : 'assistant';
    if (!isVisibleReply(role, item.phase, item.questions)) return null;
    const text = displayText(textContent(item.content), item.type === 'AgentMessage' ? item.questions : null);
    if (!text) return null;
    return { id: item.id, role: item.type === 'UserMessage' ? 'user' : 'assistant',
      text, timestamp: record.timestamp || null, phase: role === 'assistant' && validQuestions(item.questions) ? 'question' : item.phase || null };
  }
  if (historyMode === 'legacy' && record.type === 'response_item' && p.type === 'message' &&
      ['user', 'assistant'].includes(p.role)) {
    if (!isVisibleReply(p.role, p.phase)) return null;
    const text = displayText(textContent(p.content));
    if (!text) return null;
    return { id: p.id || null, role: p.role, text, timestamp: record.timestamp || null, phase: p.phase || null };
  }
  return null;
}

class ThreadStore {
  constructor({ codexHome }) {
    this.root = fs.realpathSync(codexHome);
    const dbs = fs.readdirSync(this.root).filter(n => /^state_\d+\.sqlite$/.test(n))
      .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
    if (!dbs.length) throw new Error('Codex history database unavailable');
    this.db = new DatabaseSync(path.join(this.root, dbs[0]), { readOnly: true });
    this.db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;');
    this.hasProjectId = this.db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'project_id');
    const tables = new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    this.hasProjects = tables.has('projects') && tables.has('project_roots');
    this.projectState = { stamp: null, assignments: {}, projectless: new Set(), legacy: {}, mappings: {} };
    this.cache = new Map();
    this.historyReads = new Map();
  }

  projects() {
    if (!this.hasProjects) return [];
    const roots = this.db.prepare('SELECT project_id, path FROM project_roots ORDER BY position ASC').all();
    const byProject = new Map();
    for (const row of roots) {
      if (!validDirectory(row.path)) continue;
      if (!byProject.has(row.project_id)) byProject.set(row.project_id, []);
      const paths = byProject.get(row.project_id);
      if (!paths.includes(row.path)) paths.push(row.path);
    }
    return this.db.prepare('SELECT id,name FROM projects ORDER BY position ASC,created_at_ms ASC,id ASC').all()
      .filter(row => typeof row.id === 'string' && PROJECT_ID.test(row.id))
      .map(row => ({ id: row.id, name: typeof row.name === 'string' && row.name ? row.name : '未命名项目',
        cwd: byProject.get(row.id)?.[0] || '', rootPaths: byProject.get(row.id) || [] }));
  }

  // Recent desktop versions keep older project memberships in their global
  // state until each thread is migrated. Read only those exact metadata keys;
  // never infer project membership merely from a thread's working directory.
  legacyProjectState() {
    const file = path.join(this.root, '.codex-global-state.json');
    try {
      const stat = fs.statSync(file);
      const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (this.projectState.stamp === stamp) return this.projectState;
      if (stat.size > 4 * 1024 * 1024) throw new Error('oversized-project-state');
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.projectState = { stamp, assignments: state['thread-project-assignments'] || {},
        projectless: new Set(Array.isArray(state['projectless-thread-ids']) ? state['projectless-thread-ids'] : []),
        legacy: state['local-projects'] || {}, mappings: state['app-server-project-id-by-legacy-project-id-by-host'] || {} };
    } catch {
      this.projectState = { stamp: null, assignments: {}, projectless: new Set(), legacy: {}, mappings: {} };
    }
    return this.projectState;
  }

  projectId(row, projects = this.projects(), state = this.legacyProjectState()) {
    if (typeof row.projectId === 'string' && PROJECT_ID.test(row.projectId)) return row.projectId;
    if (!this.hasProjectId || !projects.length || state.projectless.has(row.id)) return null;
    const assigned = state.assignments?.[row.id];
    if (!assigned || assigned.projectKind !== 'local' || typeof assigned.projectId !== 'string') return null;
    if (projects.some(project => project.id === assigned.projectId)) return assigned.projectId;
    const legacy = state.legacy?.[assigned.projectId];
    if (!legacy || !Array.isArray(legacy.rootPaths)) return null;
    const candidates = new Set();
    for (const mapping of Object.values(state.mappings)) {
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
      const candidate = mapping[assigned.projectId];
      const project = projects.find(value => value.id === candidate);
      // A migration map for another host must not attach a local conversation
      // to that host's project. Both identity and local project roots must fit.
      if (project && project.rootPaths.length === legacy.rootPaths.length &&
          project.rootPaths.every(root => legacy.rootPaths.includes(root))) candidates.add(candidate);
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  }

  list({ archived = false } = {}) {
    const projects = this.projects(), state = this.legacyProjectState();
    return this.db.prepare(`SELECT id, COALESCE(NULLIF(name,''),title,'') AS title,
      cwd, updated_at, archived, ${this.hasProjectId ? 'project_id' : 'NULL'} AS projectId FROM threads
      WHERE source NOT LIKE '%subagent%' AND archived = ?
      ORDER BY updated_at DESC`).all(archived ? 1 : 0).map(r => ({
        id: r.id, title: r.title || '未命名会话', project: path.basename(r.cwd),
        cwd: r.cwd, projectId: this.projectId(r, projects, state), updatedAt: Number(r.updated_at), archived: Boolean(r.archived),
      }));
  }

  get(id) {
    if (!ID.test(id)) return null;
    const row = this.db.prepare(`SELECT id, COALESCE(NULLIF(name,''),title,'') AS title,
      cwd, archived, rollout_path, history_mode, ${this.hasProjectId ? 'project_id' : 'NULL'} AS projectId FROM threads
      WHERE id = ? AND source NOT LIKE '%subagent%'`).get(id);
    return row ? { ...row, projectId: this.projectId(row) } : null;
  }

  async history(id, { before = null, limit = 60 } = {}) {
    // Incremental reads update one shared offset and ID index. Serialize per
    // conversation so overlapping phone polls cannot append the same tail or
    // publish a cache entry with an older offset after a newer read.
    const previous = this.historyReads.get(id) || Promise.resolve();
    const operation = previous.catch(() => {}).then(() => this.readHistory(id, { before, limit }));
    const pending = operation.finally(() => {
      if (this.historyReads.get(id) === pending) this.historyReads.delete(id);
    });
    this.historyReads.set(id, pending);
    return pending;
  }

  async readHistory(id, { before = null, limit = 60 } = {}) {
    const row = this.get(id);
    if (!row) return null;
    let historyPath = localPath(row.rollout_path);
    if (!historyPath) throw new Error('History path outside Codex session storage');
    let file;
    try { file = await fsp.realpath(historyPath); }
    catch (error) {
      // Desktop compression retains the original .jsonl path in SQLite.
      // Read only its exact compressed sibling; never rewrite the database.
      if (error.code !== 'ENOENT' || !historyPath.endsWith('.jsonl')) throw error;
      historyPath += '.zst';
      file = await fsp.realpath(historyPath);
    }
    if (![path.join(this.root, 'sessions') + path.sep, path.join(this.root, 'archived_sessions') + path.sep]
        .some(root => file.startsWith(root))) throw new Error('History path outside Codex session storage');
    const compressed = historyPath.endsWith('.jsonl.zst') || file.endsWith('.jsonl.zst');
    const stat = await fsp.stat(file);
    if (process.platform === 'win32' && stat.nlink !== 1) throw new Error('History path outside Codex session storage');
    let entry = this.cache.get(id);
    if (!entry || entry.file !== file || entry.compressed !== compressed || entry.inode !== stat.ino || entry.size !== stat.size || entry.mtime !== stat.mtimeMs) {
      // Compressed offsets describe different bytes from the decoded JSONL;
      // only ordinary files can reuse the incremental tail offset.
      const incremental = !compressed && entry && entry.file === file && !entry.compressed && entry.inode === stat.ino && entry.size < stat.size;
      const messages = incremental ? entry.messages : [];
      const byId = incremental ? entry.byId : new Map();
      let index = incremental ? entry.lineIndex : 0;
      let offset = incremental ? entry.offset : 0;
      const source = fs.createReadStream(file, { start: offset, end: Math.max(offset, stat.size - 1) });
      const input = compressed ? compose(source, createZstdDecompress()) : source;
      let tail = Buffer.alloc(0);
      try {
        for await (const chunk of input) {
          tail = Buffer.concat([tail, chunk]);
          let newline;
          let consumed = 0;
          while ((newline = tail.indexOf(10, consumed)) !== -1) {
            const line = tail.subarray(consumed, newline).toString('utf8');
            consumed = newline + 1;
            index++;
            let record;
            try { record = JSON.parse(line); } catch { continue; }
            const item = projectRecord(record, row.history_mode);
            if (!item) continue;
            item.id ||= 'line-' + index;
            if (byId.has(item.id)) messages[byId.get(item.id)] = item;
            else { byId.set(item.id, messages.length); messages.push(item); }
          }
          offset += consumed;
          tail = tail.subarray(consumed);
        }
      } finally { input.destroy(); }
      // Incomplete trailing JSON is re-read on the next append, never cached as a message.
      entry = { messages, byId, offset, lineIndex: index, file, compressed, inode: stat.ino, size: stat.size, mtime: stat.mtimeMs };
      this.cache.delete(id);
      this.cache.set(id, entry);
      while (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value);
    }
    const count = entry.messages.length;
    const end = before === null ? count : Math.max(0, Math.min(count, before));
    const start = Math.max(0, end - Math.max(1, Math.min(100, limit)));
    return { id, title: row.title || '未命名会话', cwd: row.cwd, projectId: row.projectId,
      archived: Boolean(row.archived), messages: entry.messages.slice(start, end),
      olderCursor: start > 0 ? start : null, totalMessages: count,
      revision: `${stat.size}-${stat.mtimeMs}` };
  }

  close() { this.db.close(); }
}

module.exports = { ThreadStore, projectRecord, textContent, isVisibleReply, ID };
