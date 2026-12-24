'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { readConfiguration } = require('./lan-https-proxy.cjs');
const base = { HAPI_LAN_BIND_ADDRESS: '10.1.1.3', HAPI_LAN_PUBLIC_HOST: 'fixture.example', HAPI_LAN_CERTIFICATE: '/fixture/cert', HAPI_LAN_PRIVATE_KEY: '/fixture/key' };
const ipv4 = address => ({ address, family: 'IPv4', internal: false });
test('an explicitly selected interface follows its single private address across DHCP changes', () => {
  const env = { ...base, HAPI_LAN_BIND_INTERFACE: 'wifi0' };
  assert.equal(readConfiguration(env, { wifi0: [ipv4('10.23.4.10')], virbr0: [ipv4('10.24.0.1')] }).bindAddress, '10.23.4.10');
  assert.equal(readConfiguration(env, { wifi0: [ipv4('10.2.3.4')] }).bindAddress, '10.2.3.4');
  assert.equal(readConfiguration(base, { wifi0: [ipv4('10.2.3.4')] }).bindAddress, '10.1.1.3', 'explicit-address deployments stay unchanged');
});
test('a missing, ambiguous or non-private selected interface never falls back to other interfaces or wildcard binding', () => {
  for (const interfaces of [{}, { other: [ipv4('10.2.3.4')] }, { wifi0: [ipv4('8.8.8.8')] }, { wifi0: [ipv4('0.0.0.0')] },
    { wifi0: [ipv4('169.254.1.2')] }, { wifi0: [ipv4('10.1.1.2'), ipv4('10.1.1.3')] }, { wifi0: [{ ...ipv4('10.1.1.2'), internal: true }] }]) {
    assert.throws(() => readConfiguration({ ...base, HAPI_LAN_BIND_INTERFACE: 'wifi0' }, interfaces));
  }
  for (const name of ['*', 'wifi0/../eth0', '']) {
    if (name) assert.throws(() => readConfiguration({ ...base, HAPI_LAN_BIND_INTERFACE: name }, { wifi0: [ipv4('10.1.1.2')] }));
  }
});
