import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { loadCore, loadPlatformServices } from '../scripts/load-core.mjs';

const core = await loadCore();
const platform = await loadPlatformServices();
const { normalizeConnectIp } = core;
const { ClientController, NativeTransport, state, resetMocks } = platform;
after(async () => { await core.cleanup(); await platform.cleanup(); });
beforeEach(resetMocks);

const ORIGIN = 'https://synthetic.example:8443';
const LAN = '192.168.20.30';
const KEY = 'synthetic-only-key';
const JWT = 'header.synthetic.signature';
const THREAD = '11111111-2222-3333-4444-555555555555';
const COMPUTER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const request = (method = 'GET', origin = ORIGIN) => ({ origin, url: origin + '/desktop/api/threads',
  method, bearer: JWT, body: method === 'POST' ? '{"synthetic":true}' : '' });
const dns = input => input.configuration?.dns?.dnsRules;
const rule = (ip = LAN, host = 'synthetic.example', port = 8443) => [{ host, port, ipAddresses: [ip] }];
const messages = () => state.requests.filter(input => input.url.endsWith('/messages'));
const detail = (overrides = {}) => ({
  id: THREAD, title: 'Synthetic', cwd: '/synthetic', archived: false, messages: [],
  olderCursor: null, totalMessages: 0, revision: 'synthetic', canControl: true,
  status: 'idle', pendingRequests: [], controlToken: 'synthetic-control', ...overrides
});

function bridge(extra) {
  state.handler = async input => {
    const custom = await extra?.(input);
    if (custom !== undefined) return custom;
    assert.equal(new URL(input.url).origin, ORIGIN);
    if (input.url.endsWith('/api/auth')) return { body: { token: JWT, expiresIn: 3600 } };
    if (input.url.includes('/desktop/api/threads?')) return { body: { threads: [] } };
    if (input.url.endsWith('/' + THREAD)) return { body: detail() };
    if (input.url.endsWith('/messages')) return { body: { accepted: true } };
    throw new Error('Unexpected isolated endpoint');
  };
}

async function controller() {
  const client = new ClientController({});
  await client.initialize();
  return client;
}

test('direct IP accepts only canonical RFC1918 addresses and empty public routing', async t => {
  for (const ip of ['', '10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.254']) {
    await t.test(ip || 'empty', () => assert.equal(normalizeConnectIp(ip), ip));
  }
  assert.equal(normalizeConnectIp(' 192.168.20.30 '), LAN);
  for (const ip of ['127.0.0.1', '0.0.0.0', '169.254.1.1', '100.64.0.1', '8.8.8.8', '172.15.1.1',
    '172.32.0.1', '192.169.1.1', '224.0.0.1', '255.255.255.255', '192.168.1.256', '192.168.01.1',
    '010.0.0.1', '10.1', '10.0.0.1.', '0x0a000001', '167772161', '::1', '::ffff:192.168.1.1',
    'https://192.168.1.1', '192.168.1.1:8443', '192.168.1.1/24', '192.168.1.1@other', '192.168.1.1\nother']) {
    await t.test(ip, () => {
      assert.throws(() => normalizeConnectIp(ip));
      assert.throws(() => new NativeTransport(ip));
    });
  }
  assert.equal(state.sessions.length, 0);
  assert.equal(state.requests.length, 0);
});

test('a LAN rule keeps the original HTTPS URL, origin, body and system certificate checks on every method', async () => {
  state.handler = async () => ({ body: { ok: true } });
  const transport = new NativeTransport(LAN);
  for (const method of ['GET', 'POST']) {
    const input = request(method);
    await transport.request(input);
    const actual = state.requests.at(-1);
    assert.equal(actual.url, input.url);
    assert.equal(actual.method, method);
    assert.equal(actual.body, input.body);
    assert.equal(actual.headers.origin, ORIGIN);
    assert.equal(actual.headers.authorization, 'Bearer ' + JWT);
    assert.deepEqual(dns(actual), rule());
    assert.equal(actual.configuration.security, undefined, 'DNS cannot replace the session TLS policy');
  }
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].requestConfiguration.security.remoteValidation, 'system');
  assert.equal(state.sessions[0].requestConfiguration.transfer.autoRedirect, false);
  transport.close();
});

test('public routing has no DNS override and a default HTTPS port maps only its original host', async () => {
  state.handler = async () => ({ body: { ok: true } });
  const publicNode = new NativeTransport();
  await publicNode.request(request());
  assert.equal(state.requests.at(-1).configuration, undefined);
  const localNode = new NativeTransport(LAN);
  await localNode.request(request('GET', 'https://synthetic.example'));
  assert.deepEqual(dns(state.requests.at(-1)), rule(LAN, 'synthetic.example', 443));
  await assert.rejects(localNode.request(request('GET', 'https://other.example')), /无效/);
  assert.equal(state.requests.length, 2, 'a bound pool never routes credentials for another origin');
  publicNode.close(); localNode.close();
});

test('saved metadata rejects unsafe or noncanonical direct IPs before credentials or networking', async () => {
  for (const connectIp of ['127.0.0.1', '8.8.8.8', ' 192.168.20.30 ', '192.168.020.30', null, 123]) {
    state.preferences.set('profiles', JSON.stringify([{ id: COMPUTER, name: 'Synthetic', address: ORIGIN, connectIp }]));
    const client = new ClientController({});
    await assert.rejects(client.initialize());
    client.dispose();
  }
  assert.equal(state.assetQueryCalls.length, 0);
  assert.equal(state.requests.length, 0);
});

test('public and LAN nodes for the same HTTPS origin persist independently and reject exact duplicates', async () => {
  bridge();
  const client = await controller();
  const publicNode = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const lanNode = await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  assert.notEqual(publicNode.id, lanNode.id);
  assert.equal(publicNode.connectIp, undefined);
  assert.equal(lanNode.connectIp, LAN);
  assert.deepEqual(state.requests.slice(0, 2).map(dns), [undefined, undefined]);
  assert.deepEqual(state.requests.slice(2).map(dns), [rule(), rule()]);
  const count = state.requests.length;
  await assert.rejects(client.saveComputer('', 'Duplicate LAN', ORIGIN, KEY, LAN), /已经添加/);
  await assert.rejects(client.saveComputer('', 'Duplicate public', ORIGIN, KEY), /已经添加/);
  assert.equal(state.requests.length, count);
  const persisted = JSON.parse(state.durablePreferences.get('profiles'));
  assert.equal(persisted[0].connectIp, undefined);
  assert.equal(persisted[1].connectIp, LAN);
  assert.ok(!JSON.stringify(persisted).includes(KEY));
  client.dispose();
  const restored = new ClientController({});
  assert.equal((await restored.initialize()).length, 2);
  await restored.readThread(lanNode.id, THREAD);
  assert.deepEqual(dns(state.requests.at(-1)), rule());
  restored.dispose();
});

test('an old profile without connectIp remains public and editing its route can reuse the original origin key', async () => {
  const old = { id: COMPUTER, name: 'Old', address: ORIGIN, lastConnectedAt: 1 };
  state.preferences.set('profiles', JSON.stringify([old]));
  state.secrets.set('codex-remote:' + COMPUTER, new TextEncoder().encode(KEY));
  bridge();
  const client = await controller();
  await client.listThreads(COMPUTER, false);
  assert.equal(dns(state.requests.at(-1)), undefined);
  await client.saveComputer(COMPUTER, 'Local', ORIGIN, '', LAN);
  assert.deepEqual(dns(state.requests.at(-1)), rule());
  assert.equal(JSON.parse(state.requests.findLast(input => input.url.endsWith('/api/auth')).body).accessToken, KEY);
  assert.equal(state.sessionRecords[0].closed, true);
  client.prepareForRetry(COMPUTER);
  await client.readThread(COMPUTER, THREAD);
  assert.deepEqual(dns(state.requests.at(-1)), rule());
  await client.reconnectComputer(COMPUTER);
  assert.deepEqual(dns(state.requests.at(-1)), rule());
  client.dispose();
});

test('a failed LAN verification retries only authentication on the same route and preserves the public profile', async () => {
  let failLAN = false;
  bridge(input => {
    if (failLAN && dns(input)) throw Object.assign(new Error('Synthetic timeout'), { code: 1007900028 });
  });
  const client = await controller();
  const profile = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const previous = state.durablePreferences.get('profiles');
  const count = state.requests.length;
  failLAN = true;
  await assert.rejects(client.saveComputer(profile.id, 'Local', ORIGIN, '', LAN));
  assert.equal(state.requests.length, count + 2);
  for (const input of state.requests.slice(count)) {
    assert.equal(input.method, 'POST');
    assert.equal(new URL(input.url).pathname, '/api/auth');
    assert.deepEqual(dns(input), rule());
  }
  assert.equal(messages().length, 0, 'verification must never submit a chat message');
  assert.equal(state.durablePreferences.get('profiles'), previous);
  await client.readThread(profile.id, THREAD);
  assert.equal(dns(state.requests.at(-1)), undefined);
  client.dispose();
});

test('switching to another route cannot replay or unlock an uncertain write for the same origin', async () => {
  let lost = false;
  bridge(input => {
    if (lost && input.url.endsWith('/messages')) throw new Error('Synthetic reply lost after submission');
  });
  const client = await controller();
  const publicNode = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const lanNode = await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  lost = true;
  await assert.rejects(client.sendMessage(publicNode.id, THREAD, 'Synthetic message', 'displayed'), /结果未确认/);
  assert.equal(messages().length, 1);
  assert.equal((await client.readThread(lanNode.id, THREAD)).canControl, false);
  await assert.rejects(client.sendMessage(lanNode.id, THREAD, 'Synthetic message', 'displayed'), /未确认/);
  client.prepareForRetry(lanNode.id);
  assert.equal((await client.readThread(lanNode.id, THREAD)).canControl, false);
  assert.equal(messages().length, 1);
  lost = false;
  await client.reconnectComputer(lanNode.id);
  assert.equal((await client.readThread(publicNode.id, THREAD)).canControl, true);
  assert.equal(messages().length, 1, 'explicit acknowledgement still sends no message');
  client.dispose();
});

test('a reconnect cannot acknowledge a newer unknown write from a different node', async () => {
  let releaseLogin;
  let pauseLogin = false;
  let lost = false;
  const gate = new Promise(resolve => { releaseLogin = resolve; });
  bridge(async input => {
    if (pauseLogin && dns(input) && input.url.endsWith('/api/auth')) await gate;
    if (lost && input.url.endsWith('/messages')) throw new Error('Synthetic newer lost reply');
  });
  const client = await controller();
  const publicNode = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const lanNode = await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  pauseLogin = true;
  const reconnect = client.reconnectComputer(lanNode.id);
  await new Promise(resolve => setImmediate(resolve));
  lost = true;
  await assert.rejects(client.sendMessage(publicNode.id, THREAD, 'Synthetic message', 'displayed'), /结果未确认/);
  releaseLogin(); await reconnect;
  assert.equal((await client.readThread(lanNode.id, THREAD)).canControl, false);
  assert.equal(messages().length, 1);
  client.dispose();
});

test('a newer ambiguous stop for the same already-unknown thread survives a pending reconnect', async () => {
  let pauseLogin = false;
  let running = false;
  let releaseLogin;
  const gate = new Promise(resolve => { releaseLogin = resolve; });
  bridge(async input => {
    if (pauseLogin && dns(input) && input.url.endsWith('/api/auth')) await gate;
    if (input.url.endsWith('/messages') || input.url.endsWith('/interrupt')) throw new Error('Synthetic lost action reply');
    if (running && input.url.endsWith('/' + THREAD)) return { body: detail({
      status: 'running', activeTurnId: 'synthetic-turn', interruptToken: 'synthetic-stop-token'
    }) };
  });
  const client = await controller();
  const publicNode = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const lanNode = await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  await assert.rejects(client.sendMessage(publicNode.id, THREAD, 'Synthetic message', 'displayed'), /结果未确认/);
  pauseLogin = true;
  const reconnect = client.reconnectComputer(lanNode.id);
  await new Promise(resolve => setImmediate(resolve));
  running = true;
  await assert.rejects(client.interruptThread(publicNode.id, THREAD, 'synthetic-stop-token'), /结果未确认/);
  releaseLogin(); await reconnect;
  running = false;
  assert.equal((await client.readThread(lanNode.id, THREAD)).canControl, false);
  assert.equal(messages().length, 1);
  assert.equal(state.requests.filter(input => input.url.endsWith('/interrupt')).length, 1);
  client.dispose();
});

test('concurrent writes to one conversation share a lock across public and LAN nodes', async () => {
  let releaseMessage;
  const gate = new Promise(resolve => { releaseMessage = resolve; });
  bridge(async input => {
    if (input.url.endsWith('/messages')) { await gate; return { body: { accepted: true } }; }
  });
  const client = await controller();
  const publicNode = await client.saveComputer('', 'Public', ORIGIN, KEY);
  const lanNode = await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  const sending = client.sendMessage(lanNode.id, THREAD, 'Synthetic message', 'displayed');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(client.sendMessage(publicNode.id, THREAD, 'Duplicate synthetic message', 'displayed'), /尚未确认/);
  assert.equal(messages().length, 1);
  assert.deepEqual(dns(messages()[0]), rule());
  releaseMessage(); await sending;
  assert.equal((await client.readThread(publicNode.id, THREAD)).canControl, true);
  client.dispose();
});

test('a transient LAN GET retries on that same node and never repeats authentication POST', async () => {
  let reads = 0;
  bridge(input => {
    if (input.method === 'GET' && ++reads === 1) throw Object.assign(new Error('Synthetic timeout'), { code: 1007900028 });
  });
  const client = await controller();
  await client.saveComputer('', 'LAN', ORIGIN, KEY, LAN);
  assert.equal(state.requests.filter(input => input.method === 'POST').length, 1);
  assert.equal(state.requests.filter(input => input.method === 'GET').length, 2);
  assert.ok(state.requests.every(input => JSON.stringify(dns(input)) === JSON.stringify(rule())));
  client.dispose();
});
