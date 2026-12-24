'use strict';
// Build on Windows with the official Node.js 24.19.0 x64 Windows runtime.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const self = __dirname;
const work = path.dirname(self), root = path.dirname(work);
const build = path.join(work, 'build'), app = path.join(build, 'app'), dist = path.join(work, 'dist');
const make = folder => fs.mkdirSync(folder, { recursive: true });
const run = (exe, args) => execFileSync(exe, args, { cwd: self, windowsHide: true, stdio: 'inherit' });
function digest(file, method = 'sha256') {
  return createHash(method).update(fs.readFileSync(file)).digest('hex').toUpperCase();
}
function requireHash(file, expected) {
  if (digest(file, expected.length === 128 ? 'sha512' : 'sha256') !== expected) throw Error('File verification failed: ' + path.basename(file));
}
function vendor(file, url, expected) {
  const local = path.join(build, file);
  if (!fs.existsSync(local)) run('curl.exe', ['-q', '--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '2', '-o', local, url]);
  requireHash(local, expected);
  return local;
}
function generateIcon() {
  // ICO directory with the existing, unmodified PNG from the project.
  const png = fs.readFileSync(path.join(root, 'desktop-bridge/public/icon-192.png'));
  const header = Buffer.from([0,0,1,0,1,0,192,192,0,0,1,0,32,0,0,0,0,0,22,0,0,0]);
  header.writeUInt32LE(png.length, 14);
  fs.writeFileSync(path.join(build,'remote.ico'), Buffer.concat([header,png]));
}
function compile(preview) {
  const exe = preview ? path.join(build,'Preview.exe') : path.join(app,'CodexRemote.exe');
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  run(csc, ['/nologo','/target:winexe','/platform:x64','/codepage:65001','/optimize+','/out:' + exe,
    '/win32icon:' + path.join(build, 'remote.ico'), '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    ...(preview ? ['/define:PREVIEW'] : []), 'Remote.cs']);
  return exe;
}
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 required');
make(build); make(dist); make(app); generateIcon();
if (process.argv.includes('--preview')) {
  const preview = compile(true);
  const { qrMatrix } = require('../pairing.cjs');
  const example = 'https://example.invalid/#pair=' + 'A'.repeat(43);
  fs.writeFileSync(path.join(build, 'scan.png.matrix'), qrMatrix(example));
  for (const image of ['idle','scan','confirm','connected']) run(preview, [path.join(build,image + '.png')]);
  const png = require('pngjs').PNG.sync.read(fs.readFileSync(path.join(build,'scan.png')));
  const qr = require('jsqr')(new Uint8ClampedArray(png.data), png.width, png.height);
  if (qr?.data !== example) throw Error('The rendered QR does not decode');
  console.log('Desktop QR decode verified.');
  process.exit(0);
}
const node = process.env.REMOTE_NODE_EXE || process.execPath;
requireHash(node, '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237');
const cf = vendor('cloudflared.exe', 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-windows-amd64.exe',
  '6957105ACAF646BD45A85F651057BDE93738A7124DC41D6324F8ABFE530A7264');
const cfLicense = vendor('cloudflared-LICENSE','https://raw.githubusercontent.com/cloudflare/cloudflared/2026.12.2/LICENSE',
  '58D1E17FFE5109A7AE296CAAFCADFDBE6A7D176F0BC4AB01E12A689B0499D8BD');
const nodeLicense = vendor('node-LICENSE','https://raw.githubusercontent.com/nodejs/node/v24.19.0/LICENSE',
  '148EACF7863EF4329224A29398623077200A27194AA075569FAF4A0A85566CA5');
const nsis = vendor('nsis.7z','https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z',
  '54A3228B361D98D749396A511B3E2DAE5E250FEF81BD83F68AB017A4C8A585E50FD2973DDE22A5580A0FF38DD596B6A3F181B5F42567D23F9D0A8FE1511CFDF9');
run(require('7zip-bin').path7za, ['x', nsis, '-o' + path.join(build, 'nsis'), '-y']);
const files = new Set(['CodexRemote.exe']);
function copy(dest, src = path.join(root, dest)) {
  const local = path.join(app, dest);
  make(path.dirname(local)); fs.copyFileSync(src, local);
  files.add(dest);
}
copy('bin/node.exe',node); copy('bin/cloudflared.exe',cf);
copy('licenses/node-LICENSE.txt',nodeLicense); copy('licenses/cloudflared-LICENSE.txt',cfLicense);
copy('licenses/nsis.txt',path.join(build,'nsis/COPYING'));
copy('LICENSE'); copy('licenses/third-party.txt',path.join(self,'third-party.txt'));
for (const file of fs.readdirSync(path.join(root, 'desktop-bridge'))) {
  if (file.endsWith('.cjs') && !file.endsWith('.test.cjs')) copy('desktop-bridge/' + file);
}
for (const dir of ['desktop-bridge/public','windows-deployment/phone']) {
  for (const file of fs.readdirSync(path.join(root,dir))) {
    if (/^[a-z0-9-]+\.(html|css|js|png|webmanifest)$/.test(file)) copy(dir + '/' + file);
  }
}
for (const file of ['launcher.cjs','run.cjs','pairing.cjs','local-threads.cjs','paths.cjs','transport.cjs','pipe.ps1',
  'node_modules/qrcode-generator/package.json','node_modules/qrcode-generator/qrcode.js']) copy('windows-deployment/' + file);
compile(false);
// Refuse to ship unlisted files. Remove only individual known application
// files on uninstall, preserving all user documents and Codex state.
for (const file of fs.readdirSync(app,{recursive:true})) {
  const stat=fs.lstatSync(path.join(app,file));
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !files.has(file.replaceAll('\\','/')))) throw Error('Unexpected file: ' + file);
}
const dirs = new Set(), uninstall = [];
for (const f of files) {
  const name = f.replaceAll('/','\\');
  uninstall.push('Delete "$INSTDIR\\' + name + '"');
  for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) dirs.add(dir);
}
for (const dir of [...dirs].sort((a,b) => b.length - a.length)) uninstall.push('RMDir "$INSTDIR\\' + dir + '"');
fs.writeFileSync(path.join(build,'uninstall.nsh'),uninstall.join('\r\n') + '\r\n');
run(path.join(build, 'nsis/makensis.exe'), ['/INPUTCHARSET','UTF8','/V2','installer.nsi']);
const name = 'Codex-Remote-Setup-0.6.0-x64.exe';
const checksum = digest(path.join(dist,name)).toLowerCase() + '  ' + name + '\n';
fs.writeFileSync(path.join(dist, 'SHA256SUMS.txt'), checksum);
console.log(checksum);
