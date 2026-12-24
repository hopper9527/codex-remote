'use strict';

const fs = require('node:fs');
const path = require('node:path');
const win = process.platform === 'win32';

// Never send a path from a phone, a transcript or a project record to a
// Windows network share, DOS device or alternate data stream.
function localPath(input) {
  if (typeof input !== 'string' || !input || /[\x00-\x1f\x7f]/.test(input)) return null;
  if (!win) return path.isAbsolute(input) ? input : null;
  const value = input.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '');
  if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) return null;
  if (value.slice(3).split(/[\\/]/).some(part => part && part !== '.' && part !== '..' && invalidWinName(part))) return null;
  return value;
}

function invalidWinName(part) {
  return /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:[ .]|$)/i.test(part);
}

function checkPrivate(stat, kind, mask) {
  if (stat.isSymbolicLink() || !(kind === 'directory' ? stat.isDirectory() : stat.isFile())) return false;
  // The Windows launcher provisions a private ACL before opening any state.
  // POSIX uid and mode bits are not available on Windows.
  return win ? kind === 'directory' || stat.nlink === 1 :
    stat.uid === process.getuid() && !(stat.mode & mask);
}

function syncDirectory(directory) {
  // SQLite synchronous=FULL flushes its own files on Windows. FlushFileBuffers
  // cannot be used on a directory opened read-only by Node.
  if (win) return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function samePath(a, b) {
  if (!win) return a === b;
  const left = localPath(a), right = localPath(b);
  return !!left && !!right && path.relative(left, right) === '';
}

function codexBinary() {
  if (!win) return '/usr/lib/chatgpt/resources/codex';
  const exe = localPath(process.env.HAPI_DESKTOP_CODEX_BIN);
  if (!exe || path.extname(exe).toLowerCase() !== '.exe') throw Error('请通过 windows-deployment 启动并指定 Codex 桌面程序附带的 codex.exe。');
  return exe;
}

module.exports = { win, localPath, invalidWinName, checkPrivate, syncDirectory, samePath, codexBinary };
