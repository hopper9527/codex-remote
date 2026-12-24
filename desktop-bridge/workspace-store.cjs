'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify, TextDecoder } = require('node:util');
const execute = promisify(execFile);
const { win, invalidWinName, localPath, samePath } = require('./platform.cjs');
class WorkspaceError extends Error {
  constructor(statusCode, code, message) { super(message); this.statusCode = statusCode; this.code = code; }
}
const reject = (status, code, text) => { throw new WorkspaceError(status, code, text); };
const hidden = name => (win && /^(?:AppData|NTUSER\.DAT(?:\..*)?|\.hapi)$/i.test(name)) || /^(?:\.git|\.ssh|\.gnupg|\.codex|\.aws|\.azure|\.kube|\.config|node_modules|oh_modules|\.hvigor|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\..*)?)$/i.test(name) || /\.(?:pem|key|p12|pfx|keystore)$/i.test(name);
function safeRelative(value = '') {
  if (typeof value !== 'string' || value.length > 4096 || path.isAbsolute(value) || /[\x00-\x1f\x7f\\]/.test(value) ||
      value.split('/').some(part => part === '..' || hidden(part) || (win && part && part !== '.' && invalidWinName(part)))) reject(400, 'invalid_path', '请选择当前项目内可查看的文件。');
  return value.split('/').filter(part => part && part !== '.').join('/');
}
const contained = (root, file) => file === root || file.startsWith(root + path.sep);
class WorkspaceStore {
  constructor({ maxFileBytes = 256 * 1024, maxEntries = 500 } = {}) { this.maxFileBytes = maxFileBytes; this.maxEntries = maxEntries; }
  async root(thread) {
    if (!thread || typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd)) reject(409, 'workspace_unavailable', '该会话没有可访问的项目目录。');
    let root;
    try { root = await fs.realpath(localPath(thread.cwd)); if (!(await fs.stat(root)).isDirectory()) throw Error(); }
    catch { reject(404, 'workspace_unavailable', '项目目录不存在或当前用户无法访问。'); }
    if (root === path.parse(root).root) reject(403, 'workspace_unavailable', '请在具体项目目录中浏览文件。');
    return root;
  }
  async resolve(thread, input) {
    const relative = safeRelative(input); const root = await this.root(thread);
    let target = root;
    try {
      for (const part of relative.split('/').filter(Boolean)) {
        target = path.join(target, part);
        if ((await fs.lstat(target)).isSymbolicLink()) reject(403, 'symlink_blocked', '符号链接请在电脑上查看。');
      }
      target = await fs.realpath(target);
      if (!contained(root, target)) reject(403, 'path_outside_workspace', '文件已离开项目目录，请刷新重试。');
      return { root, target, relative };
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      reject(404, 'file_unavailable', '该文件或目录不存在，或无法访问。');
    }
  }
  async list(thread, input = '') {
    const { target, relative } = await this.resolve(thread, input);
    let directory;
    try { directory = await fs.opendir(target); }
    catch { reject(404, 'directory_unavailable', '无法读取此目录，请刷新重试。'); }
    const entries = []; let truncated = false; let scanned = 0;
    for await (const item of directory) {
      if (++scanned > this.maxEntries) { truncated = true; break; }
      if (hidden(item.name) || /[\x00-\x1f\x7f\\]/.test(item.name) || (!item.isDirectory() && !item.isFile())) continue;
      entries.push({ name: item.name, path: [relative, item.name].filter(Boolean).join('/'), kind: item.isDirectory() ? 'directory' : 'file' });
    }
    entries.sort((a,b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'zh-CN') : a.kind === 'directory' ? -1 : 1));
    return { path: relative, entries, truncated };
  }
  async file(thread, input) {
    const { root, target, relative } = await this.resolve(thread, input); let handle;
    try {
      handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile()) reject(415, 'not_text', '仅支持查看普通文本文件。');
      const opened = await fs.realpath(win ? target : '/proc/self/fd/' + handle.fd);
      if (win) {
        // Check the opened handle against the canonical path, including NTFS
        // file identity. Re-resolve after open to detect changed junctions.
        const checked = await this.resolve(thread, relative);
        const actual = await handle.stat({ bigint: true });
        const expected = await fs.lstat(checked.target, { bigint: true });
        if (!samePath(checked.target, opened) || !expected.isFile() || actual.ino !== expected.ino ||
            actual.dev !== expected.dev || actual.nlink !== 1n)
          reject(403, 'path_outside_workspace', '文件已变化或存在多个硬链接，请在电脑上查看。');
      }
      if (!contained(root, opened)) reject(403, 'path_outside_workspace', '文件已离开项目目录，请刷新重试。');
      safeRelative(path.relative(root, opened).split(path.sep).join('/'));
      if (stat.size > this.maxFileBytes) reject(413, 'file_too_large', '文件超过 256 KB，请在电脑上查看。');
      const buffer = Buffer.alloc(this.maxFileBytes + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const part = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!part.bytesRead) break;
        bytesRead += part.bytesRead;
      }
      if (bytesRead > this.maxFileBytes) reject(413, 'file_too_large', '文件超过 256 KB，请在电脑上查看。');
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) reject(415, 'not_text', '此文件不是可预览的 UTF-8 文本。');
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { reject(415, 'not_text', '此文件不是可预览的 UTF-8 文本。'); }
      return { path: relative, content, size: bytesRead };
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (error.code === 'EISDIR') reject(415, 'not_text', '仅支持查看普通文本文件。');
      reject(404, 'file_unavailable', '文件已变化或无法读取，请刷新重试。');
    } finally { await handle?.close(); }
  }
  async git(root, args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('node:os').devNull, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C.UTF-8' });
    try {
      return (await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-C', root, ...args],
        { env, windowsHide: true, timeout: 7000, maxBuffer: 1024 * 1024, encoding: 'utf8' })).stdout;
    } catch (error) {
      if (args[0] === 'rev-parse' && /not a git repository/i.test(String(error.stderr))) {
        reject(409, 'not_git_repository', '当前会话目录不在 Git 仓库中，请选择 Git 项目会话。');
      }
      reject(409, 'git_unavailable', '无法读取 Git 信息；请确认仓库可访问，且输出未超过 1 MB。');
    }
  }
  async repository(thread) {
    const root = await this.root(thread);
    const top = (await this.git(root, ['rev-parse', '--show-toplevel'])).trim();
    if (!samePath(top, root)) reject(409, 'git_root_required', '请打开以 Git 仓库根目录为工作目录的会话。');
    return root;
  }
  async status(thread) {
    const root = await this.repository(thread);
    const raw = await this.git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const pieces = raw.split('\0'); const files = []; let truncated = false;
    for (let i = 0; i < pieces.length && pieces[i]; i++) {
      const code = pieces[i].slice(0, 2), name = pieces[i].slice(3);
      const previous = /[RC]/.test(code) ? pieces[++i] : undefined;
      try { safeRelative(name); if (previous) safeRelative(previous); } catch { continue; }
      if (files.length === this.maxEntries) { truncated = true; break; }
      files.push({ path: name, previousPath: previous || '', index: code[0], worktree: code[1], untracked: code === '??' });
    }
    const branch = (await this.git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || '尚无提交';
    return { branch, files, truncated };
  }
  async diff(thread, input, staged = false) {
    const name = safeRelative(input);
    if (!name) reject(400, 'invalid_path', '请选择要查看差异的文件。');
    const status = await this.status(thread);
    const file = status.files.find(value => value.path === name);
    if (!file) reject(409, 'file_changed', '该文件已不在改动列表中，请刷新。');
    if (file.untracked) { const preview = await this.file(thread, name); return { path: name, staged: false, untracked: true, content: preview.content }; }
    // Deleted paths are valid diff targets. Existing paths must remain ordinary files inside the workspace.
    try { await this.resolve(thread, name); } catch (error) { if (error.code !== 'file_unavailable') throw error; }
    const root = await this.repository(thread);
    const content = await this.git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', ...(staged ? ['--cached'] : []), '--', ':(literal)' + name]);
    return { path: name, staged, untracked: false, content };
  }
}
module.exports = { WorkspaceStore, WorkspaceError, safeRelative };
