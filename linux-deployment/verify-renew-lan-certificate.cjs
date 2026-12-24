#!/usr/bin/env node
'use strict';

// Isolated renewal tests: temporary CA, synthetic certificate/key pairs and a
// fake CLI. Never invokes Tailscale, reads real keys or makes network requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readConfiguration, renewCertificate } = require('./renew-lan-certificate.cjs');

const hostname = 'workstation.example.test';
let checks = 0;

function openssl(directory, args) {
  execFileSync('openssl', args, { cwd: directory, stdio: 'ignore' });
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function snapshot(config) {
  return Object.fromEntries(['certificatePath', 'keyPath'].map(key => {
    const stat = fs.statSync(config[key]);
    return [key, { digest: digest(config[key]), inode: stat.ino,
      mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 }];
  }));
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-renewal-isolated-'));
  try {
    const privateDirectory = path.join(directory, 'private');
    fs.mkdirSync(privateDirectory, { mode: 0o700 });
    openssl(directory, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '70',
      '-subj', '/CN=Isolated LAN Renewal Test CA', '-keyout', 'ca.key', '-out', 'ca.crt']);
    fs.writeFileSync(path.join(directory, 'extensions.cnf'),
      'subjectAltName=DNS:' + hostname + '\n' +
      'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    fs.writeFileSync(path.join(directory, 'wrong-domain.cnf'),
      'subjectAltName=DNS:wrong-domain.invalid\nbasicConstraints=CA:FALSE\n');
    for (const name of ['original', 'replacement']) {
      openssl(directory, ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + hostname,
        '-keyout', name + '.key', '-out', name + '.csr']);
      openssl(directory, ['x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
        '-set_serial', name === 'original' ? '1001' : '1002', '-days', '60',
        '-extfile', 'extensions.cnf', '-out', name + '.crt']);
    }
    openssl(directory, ['x509', '-req', '-in', 'replacement.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-set_serial', '1003', '-days', '60', '-extfile', 'wrong-domain.cnf', '-out', 'wrong-domain.crt']);
    openssl(directory, ['x509', '-req', '-in', 'replacement.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-set_serial', '1004', '-days', '2', '-extfile', 'extensions.cnf', '-out', 'short-validity.crt']);

    const fakeCli = path.join(directory, 'fake-tailscale');
    const manifest = path.join(directory, 'fake-cli-manifest.json');
    const calls = path.join(directory, 'fake-cli-calls.jsonl');
    const config = { publicHostname: hostname, certificatePath: path.join(privateDirectory, 'domain.crt'),
      keyPath: path.join(privateDirectory, 'domain.key'), tailscaleBin: fakeCli,
      tailscaleSocket: path.join(directory, 'fake-existing-identity.sock') };
    fs.copyFileSync(path.join(directory, 'original.crt'), config.certificatePath);
    fs.copyFileSync(path.join(directory, 'original.key'), config.keyPath);
    fs.chmodSync(config.certificatePath, 0o600);
    fs.chmodSync(config.keyPath, 0o600);

    fs.writeFileSync(fakeCli, '#!' + process.execPath + '\n' + `
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync(${JSON.stringify(manifest)}, 'utf8'));
const args = process.argv.slice(2);
assert.equal(args.length, 6);
assert.equal(args[0], '--socket=' + manifest.socket);
assert.equal(args[1], 'cert');
assert.equal(args[2], '--min-validity=720h');
assert.equal(args[5], ${JSON.stringify(hostname)});
assert.ok(args[3].startsWith('--cert-file='));
assert.ok(args[4].startsWith('--key-file='));
const certPath = args[3].slice('--cert-file='.length);
const keyPath = args[4].slice('--key-file='.length);
assert.equal(path.dirname(certPath), path.dirname(keyPath));
assert.equal(path.dirname(path.dirname(keyPath)), manifest.privateDirectory);
assert.ok(path.basename(path.dirname(keyPath)).startsWith('.lan-renew-'));
assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o077, 0);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ domainVerified: true,
  socketVerified: true, minValidityVerified: true, temporaryDirectoryPrivate: true }) + '\\n');
if (manifest.behavior === 'fail') {
  console.log('isolated-cli-private-key-must-not-appear');
  console.error('isolated-cli-private-query-must-not-appear');
  process.exit(7);
}
fs.copyFileSync(manifest.certificateSource, certPath);
fs.copyFileSync(manifest.keySource, keyPath);
fs.chmodSync(keyPath, manifest.keyMode);
`, { mode: 0o700 });

    const environment = { HAPI_LAN_CERTIFICATE: config.certificatePath, HAPI_LAN_PRIVATE_KEY: config.keyPath,
      HAPI_LAN_TAILSCALE_BIN: fakeCli, HAPI_LAN_TAILSCALE_SOCKET: config.tailscaleSocket,
      HAPI_LAN_PUBLIC_HOST: hostname };
    assert.deepEqual(readConfiguration(environment), config);
    for (const host of [undefined, '', 'https://example.test', '*.example.test', '127.0.0.1']) {
      assert.throws(() => readConfiguration({ ...environment, HAPI_LAN_PUBLIC_HOST: host }));
    }
    for (const field of ['HAPI_LAN_CERTIFICATE', 'HAPI_LAN_PRIVATE_KEY',
      'HAPI_LAN_TAILSCALE_BIN', 'HAPI_LAN_TAILSCALE_SOCKET']) {
      assert.throws(() => readConfiguration({ ...environment, [field]: 'relative-path' }));
      assert.throws(() => readConfiguration({ ...environment, [field]: '/unsafe\npath' }));
    }
    checks++;

    function scenario(certificate = 'replacement.crt', key = 'replacement.key', behavior = 'copy', keyMode = 0o600) {
      fs.writeFileSync(manifest, JSON.stringify({ certificateSource: path.join(directory, certificate),
        keySource: path.join(directory, key), privateDirectory, socket: config.tailscaleSocket, behavior, keyMode }));
    }
    function assertTemporaryCleaned() {
      assert.deepEqual(fs.readdirSync(privateDirectory).filter(name => name.startsWith('.lan-renew-')), []);
    }

    const original = snapshot(config);
    scenario();
    const renewed = await renewCertificate(config);
    assert.equal(renewed.changed, true);
    assert.equal(digest(config.certificatePath), digest(path.join(directory, 'replacement.crt')));
    assert.equal(digest(config.keyPath), digest(path.join(directory, 'replacement.key')));
    assert.notEqual(digest(config.keyPath), original.keyPath.digest);
    assert.equal(fs.statSync(config.keyPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(config.certificatePath).mode & 0o777, 0o600);
    assert.ok(Date.parse(renewed.expiresAt) - Date.now() > 29 * 86400000);
    assertTemporaryCleaned();
    checks++;

    const beforeSame = snapshot(config);
    const unchanged = await renewCertificate(config);
    assert.equal(unchanged.changed, false);
    assert.deepEqual(snapshot(config), beforeSame);
    assertTemporaryCleaned();
    checks++;

    for (const [certificate, key, behavior, keyMode] of [
      ['wrong-domain.crt', 'replacement.key', 'copy', 0o600],
      ['replacement.crt', 'original.key', 'copy', 0o600],
      ['replacement.crt', 'replacement.key', 'fail', 0o600],
      ['replacement.crt', 'replacement.key', 'copy', 0o644],
      ['short-validity.crt', 'replacement.key', 'copy', 0o600],
    ]) {
      scenario(certificate, key, behavior, keyMode);
      const before = snapshot(config);
      await assert.rejects(renewCertificate(config));
      assert.deepEqual(snapshot(config), before);
      assertTemporaryCleaned();
      checks++;
    }

    const beforeRejectedConfig = snapshot(config);
    await assert.rejects(renewCertificate({ ...config, publicHostname: 'wrong-domain.invalid' }));
    assert.deepEqual(snapshot(config), beforeRejectedConfig);
    assertTemporaryCleaned();
    checks++;

    // Main-entrypoint output must not relay the fake CLI's synthetic secrets.
    scenario('replacement.crt', 'replacement.key', 'fail');
    const beforeFailedMain = snapshot(config);
    const failedMain = spawnSync(process.execPath, [path.join(__dirname, 'renew-lan-certificate.cjs')],
      { env: { ...process.env, ...environment }, encoding: 'utf8', timeout: 5000 });
    assert.equal(failedMain.status, 1);
    const logs = failedMain.stdout + failedMain.stderr;
    assert.match(logs, /lan_cert_renewal event=refresh_failed/);
    assert.ok(!logs.includes('isolated-cli-private-key-must-not-appear'));
    assert.ok(!logs.includes('isolated-cli-private-query-must-not-appear'));
    assert.deepEqual(snapshot(config), beforeFailedMain);
    assertTemporaryCleaned();
    checks++;

    const verifiedCalls = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(verifiedCalls.length, 8);
    assert.ok(verifiedCalls.every(call => Object.values(call).every(value => value === true)));
    checks++;

    // Inject one filesystem failure after the new key is installed but before
    // the new certificate is installed. Only the temporary test target is
    // affected; the live module must roll back to the original matching pair.
    scenario('original.crt', 'original.key');
    const beforeRenameFailure = snapshot(config);
    const promiseFs = require('node:fs/promises');
    const originalRename = promiseFs.rename;
    let injected = false;
    promiseFs.rename = async (source, target) => {
      if (!injected && path.basename(source) === 'certificate.crt' && target === config.certificatePath) {
        injected = true;
        throw Object.assign(new Error('Isolated certificate rename failure'), { code: 'EIO' });
      }
      return originalRename(source, target);
    };
    try {
      await assert.rejects(renewCertificate(config));
    } finally {
      promiseFs.rename = originalRename;
    }
    assert.equal(injected, true);
    const afterRenameFailure = snapshot(config);
    for (const name of ['certificatePath', 'keyPath']) {
      assert.equal(afterRenameFailure[name].digest, beforeRenameFailure[name].digest);
      assert.equal(afterRenameFailure[name].mode, beforeRenameFailure[name].mode);
    }
    assertTemporaryCleaned();
    checks++;

    console.log(JSON.stringify({ checks, passed: checks, failed: 0, isolated: true,
      actualTailscaleInvoked: false, actualDeploymentSecretsRead: false, networkRequestsMade: false }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
