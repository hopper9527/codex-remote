'use strict';
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { dataRoot, privateDirectory, findBinary } = require('./paths.cjs');
const { localPath } = require('../desktop-bridge/platform.cjs');
const { DesktopIpcClient } = require('../desktop-bridge/ipc-client.cjs');
const root = path.resolve(__dirname, '..');
const hub = path.join(__dirname, 'node_modules', '@twsxtd', 'hapi-win32-x64', 'bin', 'hapi.exe');

function origin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.origin === value && url.hostname) return url.origin;
  } catch {}
  throw Error('请输入准确的 HTTPS 地址，不含路径、凭据和末尾斜杠。');
}

async function free(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(Error('本机端口 ' + port + ' 不可用。请检查是否已经启动。')));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

function check({ requireHub = true } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) !== 24)
    throw Error('此启动器需要 Windows x64 和 Node.js 24 x64。');
  if (requireHub && !fs.statSync(hub, { throwIfNoEntry: false })?.size) throw Error('请在 windows-deployment 下运行 npm.cmd ci --ignore-scripts。');
  const binary = findBinary();
  const home = localPath(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  if (!home || !fs.readdirSync(home).some(file => /^state_\d+\.sqlite$/.test(file)))
    throw Error('未找到本机 Codex 历史库，请先打开桌面应用并创建会话，或检查 CODEX_HOME。');
  const { ThreadStore } = require('../desktop-bridge/thread-store.cjs');
  const store = new ThreadStore({ codexHome: home });
  store.close();
  return { binary, home };
}

async function start(url, { base = 3016, onExit = () => {} } = {}) {
  const publicUrl = origin(url);
  const { binary, home } = check();
  const ports = [base, base + 1, base + 2];
  for (const port of ports) await free(port);
  const app = privateDirectory(dataRoot());
  const hubHome = privateDirectory(path.join(app, 'hub'));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(HAPI_.*|CLI_API_TOKEN)$/i.test(name)) delete env[name];
  Object.assign(env, {
    HAPI_HOME: hubHome, HAPI_PUBLIC_URL: publicUrl, HAPI_PUBLIC_ORIGIN: publicUrl,
    HAPI_DESKTOP_PUBLIC_ORIGIN: publicUrl, HAPI_PROXY_PUBLIC_ORIGIN: publicUrl,
    HAPI_LISTEN_HOST: '127.0.0.1', HAPI_LISTEN_PORT: String(ports[1]),
    HAPI_PROXY_PORT: String(base), HAPI_PROXY_UPSTREAM_PORT: String(ports[1]),
    HAPI_PROXY_DESKTOP_PORT: String(ports[2]), HAPI_DESKTOP_PORT: String(ports[2]),
    HAPI_DESKTOP_HUB_PORT: String(ports[1]), HAPI_DESKTOP_CODEX_BIN: binary, CODEX_HOME: home,
  });
  const children = new Set();
  let stopped = false;
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  for (const signal of signals) process.once(signal, stop);
  process.once('exit', stop);
  function stop() {
    stopped = true;
    for (const signal of signals) process.off(signal, stop);
    process.off('exit', stop);
    for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
  }
  function launch(name, command, args, cwd) {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: command === process.execPath ? ['ignore', 'ignore', 'inherit'] : 'ignore', env });
    children.add(child);
    const exited = () => {
      children.delete(child);
      if (!stopped) { stop(); onExit(name); }
    };
    child.once('error', exited);
    child.once('exit', exited);
  }
  async function ready(port, route, validate) {
    for (let i = 0; i < 100 && !stopped; i++) {
      try {
        const response = await fetch('http://127.0.0.1:' + port + route, { signal: AbortSignal.timeout(750), redirect: 'error' });
        if (response.ok && validate(await response.json())) return;
      } catch {}
      await delay(150);
    }
    throw Error('服务未能启动，请检查端口 ' + port + '、依赖和账户权限。');
  }
  try {
    launch('HAPI Hub', hub, ['hub'], hubHome);
    await ready(ports[1], '/health', body => body.status === 'ok');
    launch('桌面桥', process.execPath, [path.join(root, 'desktop-bridge', 'server.cjs')], root);
    await ready(ports[2], '/health', body => body.ok === true);
    launch('代理', process.execPath, [path.join(root, 'linux-deployment', 'static-proxy.cjs')], root);
    await ready(base, '/desktop/descriptor', body => body.protocol === 1);
    await ready(base, '/health', body => body.status === 'ok');
    if (!fs.existsSync(path.join(hubHome, 'settings.json'))) throw Error('HAPI 未在独立用户目录创建配置。');
    return { stop, hubHome, children };
  } catch (error) { stop(); throw error; }
}

async function main() {
  if (process.argv[2] === '--check') {
    const config = check();
    console.log('Node.js、HAPI、桌面版 Codex 和只读历史库检查通过。');
    process.env.HAPI_DESKTOP_CODEX_BIN = config.binary;
    const ipc = new DesktopIpcClient({ timeoutMs: 6000 });
    try {
      await ipc.connect();
      console.log('桌面通信握手成功。实际控制权限以每条会话返回的状态为准。');
    } catch { console.log('当前桌面通信管道不可用。可以查看记录，在网页中从记录创建分支或在同目录新建独立会话。'); }
    finally { ipc.close(); }
    return;
  }
  let url = process.argv[2] || process.env.CODEX_REMOTE_ORIGIN;
  if (!url) {
    const input = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout });
    try { url = (await input.question('手机可达的 HTTPS 地址（不含末尾斜杠）> ')).trim(); }
    finally { input.close(); }
  }
  const service = await start(url, { onExit: name => {
    console.error(name + ' 意外退出，已停止其余服务。');
    process.exitCode = 1;
  } });
  console.log('三个服务已在 127.0.0.1 启动。按 Ctrl+C 一起停止。');
  console.log('HTTPS 入口需单独转发到 http://127.0.0.1:3016。');
  console.log('登录 ' + url + '/ 后在同一浏览器访问 ' + url + '/desktop/');
  console.log('连接密钥仅在本机查看 ' + path.join(service.hubHome, 'settings.json') + ' 中的 cliApiToken。');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { start, check, origin, hub };
