'use strict';
const { checkPrivate } = require('./platform.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function environmentId(file) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!checkPrivate(stat, 'directory', 0o022)) throw Error('unsafe-environment-directory');
  if (!fs.existsSync(file)) {
    const temporary = path.join(directory, '.environment-' + randomUUID());
    try {
      fs.writeFileSync(temporary, randomUUID() + '\n', { mode: 0o600, flag: 'wx' });
      try { fs.linkSync(temporary, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  const source = fs.lstatSync(file);
  if (!checkPrivate(source, 'file', 0o077) || source.size > 100) throw Error('unsafe-environment-file');
  const id = fs.readFileSync(file, 'utf8').trim();
  if (!UUID.test(id)) throw Error('invalid-environment-identity');
  return id;
}
function accountScope(id, identity) {
  return createHash('sha256').update(JSON.stringify([id, identity.namespace, identity.userId])).digest('hex');
}
module.exports = { environmentId, accountScope };
