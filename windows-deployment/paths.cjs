'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { powershell, psEnv } = require('./transport.cjs');
const { localPath } = require('../desktop-bridge/platform.cjs');

function ps(command, extra = {}) {
  return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" + command],
    { env: psEnv(extra), windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function findBinary() {
  let file = process.env.HAPI_DESKTOP_CODEX_BIN;
  if (!file) {
    const base = ps("(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation");
    if (base) file = path.join(base, 'app', 'resources', 'codex.exe');
  }
  file = localPath(file);
  if (!file || path.basename(file).toLowerCase() !== 'codex.exe' || !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    throw Error('未找到桌面版 codex.exe，请设置 HAPI_DESKTOP_CODEX_BIN 为它的完整路径。');
  return fs.realpathSync.native(file);
}

function dataRoot() {
  const appData = localPath(process.env.LOCALAPPDATA);
  if (!appData) throw Error('LOCALAPPDATA 必须指向本机用户目录。');
  return path.join(appData, 'CodexRemote');
}

// Restrict only this application's own data, never the project's source tree,
// .codex, or the user's existing HAPI installation.
function privateDirectory(dir) {
  if (!localPath(dir)) throw Error('需要本机绝对路径。');
  fs.mkdirSync(dir, { recursive: true });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('拒绝使用链接目录存放服务状态。');
  try {
    ps(String.raw`
      $folder = Get-Item -Force -LiteralPath $env:CODEX_REMOTE_PRIVATE_DIR
      if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = Get-Acl -LiteralPath $folder.FullName
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Wrong owner' }
      $rules = [Security.AccessControl.DirectorySecurity]::new()
      $rules.SetAccessRuleProtection($true, $false)
      foreach ($user in @($sid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $rules.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
      }
      $folder.SetAccessControl($rules)
      $verified = Get-Acl -LiteralPath $folder.FullName
      if (-not $verified.AreAccessRulesProtected) { throw 'Inherited permissions' }
    `, { CODEX_REMOTE_PRIVATE_DIR: dir });
  } catch { throw Error('无法设置当前用户的私有目录权限。请使用运行 Codex 的普通 Windows 账户和本机 NTFS 卷。'); }
  return dir;
}

function stateDirectory() {
  const root = privateDirectory(dataRoot());
  return privateDirectory(path.join(root, 'state'));
}

module.exports = { findBinary, dataRoot, privateDirectory, stateDirectory, ps };
