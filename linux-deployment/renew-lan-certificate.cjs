#!/usr/bin/env node
'use strict';

// Refresh only this installation's existing domain through the existing local
// Tailscale identity. Child output, certificate keys and errors are never logged.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, createPrivateKey, X509Certificate } = require('node:crypto');

function validHostname(value) {
  return typeof value === 'string' && value.length <= 253 && value.includes('.') &&
    !require('node:net').isIP(value) && value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}

function readConfiguration(env = process.env) {
  const config = { publicHostname: env.HAPI_LAN_PUBLIC_HOST, certificatePath: env.HAPI_LAN_CERTIFICATE || '',
    keyPath: env.HAPI_LAN_PRIVATE_KEY || '', tailscaleBin: env.HAPI_LAN_TAILSCALE_BIN || '',
    tailscaleSocket: env.HAPI_LAN_TAILSCALE_SOCKET || '' };
  if (!validHostname(config.publicHostname)) throw new Error('An exact DNS hostname is required');
  for (const name of ['certificatePath', 'keyPath', 'tailscaleBin', 'tailscaleSocket']) {
    if (!config[name].startsWith('/') || /[\u0000-\u001f\u007f]/.test(config[name])) throw new Error('Invalid path');
  }
  return config;
}

function fetchCertificate(config, certificatePath, keyPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.tailscaleBin, ['--socket=' + config.tailscaleSocket, 'cert',
      '--min-validity=720h', '--cert-file=' + certificatePath, '--key-file=' + keyPath,
      config.publicHostname], { stdio: 'ignore' });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90000);
    timeout.unref();
    child.once('error', () => { clearTimeout(timeout); reject(new Error('Certificate command unavailable')); });
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve(); else reject(new Error('Certificate refresh failed'));
    });
  });
}

async function renewCertificate(config) {
  if (!validHostname(config.publicHostname) ||
      path.dirname(config.certificatePath) !== path.dirname(config.keyPath)) throw new Error('Invalid certificate target');
  const directory = path.dirname(config.keyPath);
  const parentStat = await fs.stat(directory);
  const oldKeyStat = await fs.stat(config.keyPath);
  if (!parentStat.isDirectory() || (parentStat.mode & 0o077) !== 0 ||
      (process.getuid && parentStat.uid !== process.getuid()) || !oldKeyStat.isFile() ||
      (oldKeyStat.mode & 0o077) !== 0 || (process.getuid && oldKeyStat.uid !== process.getuid())) {
    throw new Error('Private certificate directory permissions are invalid');
  }
  // Bind renewal to the existing certificate before contacting the local CLI.
  const current = new X509Certificate(await fs.readFile(config.certificatePath));
  if (!current.checkHost(config.publicHostname, { wildcards: false, subject: 'never' })) throw new Error('Existing certificate hostname mismatch');
  const temporary = await fs.mkdtemp(path.join(directory, '.lan-renew-'));
  try {
    const certPath = path.join(temporary, 'certificate.crt');
    const keyPath = path.join(temporary, 'private.key');
    await fetchCertificate(config, certPath, keyPath);
    const [cert, key, keyStat] = await Promise.all([fs.readFile(certPath), fs.readFile(keyPath), fs.stat(keyPath)]);
    if (cert.length > 128 * 1024 || key.length > 64 * 1024 || !keyStat.isFile() || (keyStat.mode & 0o077) !== 0) {
      throw new Error('Refreshed certificate files are invalid');
    }
    const leaf = new X509Certificate(cert);
    if (!leaf.checkHost(config.publicHostname, { wildcards: false, subject: 'never' }) || !leaf.checkPrivateKey(createPrivateKey(key)) ||
        Date.now() < Date.parse(leaf.validFrom) || Date.parse(leaf.validTo) - Date.now() < 29 * 86400000) {
      throw new Error('Refreshed certificate validity or key mismatch');
    }
    const hash = value => createHash('sha256').update(value).digest('hex');
    const [oldCert, oldKey] = await Promise.all([fs.readFile(config.certificatePath), fs.readFile(config.keyPath)]);
    const changed = hash(oldCert) !== hash(cert) || hash(oldKey) !== hash(key);
    if (changed) {
      // Both files are fully validated before either is replaced. The HTTPS
      // service retains its old context if it observes the short rename gap.
      await fs.chmod(keyPath, oldKeyStat.mode & 0o777);
      await fs.chmod(certPath, 0o600);
      const previousKeyPath = path.join(temporary, 'previous.key');
      await fs.writeFile(previousKeyPath, oldKey, { mode: oldKeyStat.mode & 0o777, flag: 'wx' });
      await fs.rename(keyPath, config.keyPath);
      try {
        await fs.rename(certPath, config.certificatePath);
      } catch (error) {
        // A failed second replacement must not leave mismatched files for the
        // next process start. The previous key stays inside the private temp dir.
        await fs.rename(previousKeyPath, config.keyPath);
        throw error;
      }
    }
    return { changed, expiresAt: leaf.validTo };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) {
  let config;
  try { config = readConfiguration(); }
  catch { console.error('lan_cert_renewal event=configuration_failed'); process.exitCode = 1; }
  if (config) renewCertificate(config).then(result => {
    console.log('lan_cert_renewal event=verified changed=' + result.changed);
  }).catch(() => { console.error('lan_cert_renewal event=refresh_failed'); process.exitCode = 1; });
}

module.exports = { readConfiguration, renewCertificate };
