'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { createRuntime } = require('../desktop-bridge/server.cjs');
const { check } = require('./run.cjs');
const { createPairing } = require('./pairing.cjs');

// Only the parent GUI receives QR pixels and approval events, never a network endpoint.
function emit(type, value = '') { process.stdout.write(type + '|' + value + '\n'); }
function parseOrigin(line) {
  return /(?:^|[ \t|])(https:\/\/[a-z0-9-]{4,63}\.trycloudflare\.com)(?=$|[ \t|])/.exec(line)?.[1] || null;
}

function privateOrigin(line, expectedPort) {
  const url = /^(https:\/\/[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net:\d{1,5})\/?$/i.exec(line.trim())?.[1];
  if (!url || !url.endsWith(':' + expectedPort)) return null;
  return url;
}

function startPrivate(port, file, connected, lost) {
  // Use a fresh high port. Never overwrite an existing HTTPS route or use Funnel.
  const child = spawn(file, ['serve', '--https=' + port, 'http://127.0.0.1:' + port], {
    cwd: path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  child.on('error', () => lost());
  child.once('exit', () => lost());
  const read = line => {
    if (ready) return;
    const origin = privateOrigin(line, port);
    if (origin) { ready = true; connected(origin); return; }
    const approval = line.match(/https:\/\/login\.tailscale\.com\/[a-zA-Z0-9/_?&=.-]+/);
    if (approval) emit('authorize', approval[0]);
  };
  for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', read);
  return child;
}

function startTunnel(port, file, connected, lost) {
  let origin, registered = false, announced = false;
  const env = {};
  for (const k of Object.keys(process.env)) {
    if (/^(SystemRoot|windir|TEMP|TMP|Path|HTTPS_PROXY|HTTP_PROXY|NO_PROXY)$/i.test(k)) env[k] = process.env[k];
  }
  // Keep any user's named-tunnel configuration separate from this ephemeral instance.
  env.USERPROFILE = env.HOME = path.dirname(file);
  const args = ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', '--url', 'http://127.0.0.1:' + port];
  const child = spawn(file, args, { env, cwd: path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let limited = false;
  child.on('error', () => lost());
  child.once('close', () => lost(limited));
  function read(line) {
    if (announced) return;
    if (/status 429|too many requests/i.test(line)) limited = true;
    origin ||= parseOrigin(line);
    if (/Registered tunnel connection/i.test(line)) registered = true;
    if (origin && registered) { announced = true; connected(origin); }
  }
  for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', read);
  return child;
}

async function run() {
  let runtime, child, timer, deadline, stopping = false;
  const gate = createPairing({ notify: emit });
  function stop(message) {
    if (stopping) return;
    stopping = true;
    if (message) emit('error', message);
    clearInterval(timer); clearTimeout(deadline);
    gate.close();
    if (child && child.exitCode === null) child.kill();
    if (runtime) {
      runtime.server.close();
      runtime.server.closeAllConnections();
      runtime.close();
    }
    process.stdin.destroy();
    setTimeout(() => process.exit(message ? 1 : 0), 1800).unref();
  }
  process.on('SIGTERM', () => stop());
  process.on('SIGINT', () => stop());
  process.stdout.on('error', () => stop());
  const input = createInterface({ input: process.stdin });
  input.on('close', () => stop());
  input.on('line', command => {
    if (stopping) return;
    if (command === 'stop') return stop();
    if (command === 'refresh') return gate.refresh();
    const decision = /^(accept|deny):([a-f0-9]{24})$/.exec(command);
    if (decision) gate.decide(decision[2], decision[1] === 'accept');
  });
  try {
    const config = check({ requireHub: false });
    const usePrivate = process.argv.includes('--private');
    const tunnelFile = usePrivate ? path.join(process.env.ProgramFiles, 'Tailscale', 'tailscale.exe')
      : path.join(__dirname, '..', 'bin', 'cloudflared.exe');
    if (usePrivate && !fs.existsSync(tunnelFile)) return stop('未检测到 Tailscale。请在电脑和手机上安装并登录同一账号，或改用临时连接。');
    if (!fs.existsSync(tunnelFile)) return stop('缺少连接组件，请重新安装。');
    if (process.argv.includes('--check')) { emit('checked'); return stop(); }
    process.env.HAPI_DESKTOP_CODEX_BIN = config.binary;
    emit('starting');
    runtime = createRuntime({ pairing: gate });
    runtime.server.listen(0, '127.0.0.1');
    await once(runtime.server, 'listening');
    if (stopping) return;
    emit('connecting');
    const failed = limited => stop(usePrivate ? '私有连接失败。请确认两端已登录 Tailscale，并已授权 Serve 和 HTTPS。'
      : limited ? 'Cloudflare 暂时限流（429）。请稍后再试，或切换至 Tailscale 私有连接。'
      : '临时连接不可用。请检查网络或改用 Tailscale 私有连接。');
    deadline = setTimeout(failed, usePrivate ? 150000 : 55000);
    child = (usePrivate ? startPrivate : startTunnel)(runtime.server.address().port, tunnelFile, origin => {
      if (stopping) return;
      clearTimeout(deadline);
      gate.open(origin);
      timer = setInterval(gate.tick, 1000);
    }, failed);
  } catch (error) {
    stop(/^(未找到|无法设置|此启动器|请通过|LOCALAPPDATA)/.test(error.message) ? error.message :
      '无法启动。请确认桌面版 Codex 已完成一次对话，并使用同一个 Windows 账户。');
  }
}
if (require.main === module) run().catch(() => { emit('error', '启动失败，请重新打开程序。'); process.exitCode = 1; });
module.exports = { parseOrigin, privateOrigin, startTunnel };
