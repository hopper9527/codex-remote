#!/usr/bin/env python3
"""Verify the device profile, sign locally over a PTY, and verify the HAP."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import tempfile
import termios
import time
import zipfile


def main():
    project = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', type=Path, required=True)
    parser.add_argument('--previous-profile', type=Path,
                        help='Verify the previous official profile and require the same app/developer identity')
    parser.add_argument('--input', type=Path, default=project / 'entry/build/default/outputs/default/entry-default-unsigned.hap')
    parser.add_argument('--output', type=Path, default=project / 'entry/build/default/outputs/default/entry-default-signed.hap')
    args = parser.parse_args()
    os.umask(0o077)
    private = Path(os.environ.get('HARMONY_SIGNING_DIR', str(Path.home() / '.local/share/hapi-phone/harmony-signing/com.local.codexremote/debug')))
    tools_root = Path(os.environ['HARMONY_TOOLS_ROOT'])
    java = str(Path(os.environ['HARMONY_JAVA_HOME']) / 'bin/java')
    jar = str(tools_root / 'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar')
    certificate = private / 'codex-remote-debug.cer'
    password = (private / 'password').read_bytes().strip()
    if not password:
        raise RuntimeError('The signing password file is empty')

    def command(argv, data=None):
        result = subprocess.run(argv, input=data, capture_output=True, timeout=40)
        if result.returncode:
            raise RuntimeError('Verification command failed: ' + Path(argv[0]).name)
        return result.stdout

    def certificate_der(value):
        fmt = 'PEM' if b'BEGIN CERTIFICATE' in value else 'DER'
        return command(['openssl', 'x509', '-inform', fmt, '-outform', 'DER'], value)

    def certificate_spki(value):
        public = command(['openssl', 'x509', '-inform', 'DER', '-pubkey', '-noout'], value)
        return command(['openssl', 'pkey', '-pubin', '-outform', 'DER'], public)

    def pem_chain(value):
        certificates = re.findall(rb'-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----', value, re.S)
        if not certificates:
            raise RuntimeError('Expected the official PEM certificate chain')
        return certificates

    with tempfile.TemporaryDirectory(prefix='verified-profile-', dir=private) as temporary:
        work = Path(temporary)
        certs = pem_chain(certificate.read_bytes())
        root = work / 'root.pem'
        root.write_bytes(certs[0] + b'\n')
        content = command(['openssl', 'cms', '-verify', '-inform', 'DER', '-in', str(args.profile), '-CAfile', str(root), '-purpose', 'any'])
        profile = json.loads(content)
        declared = profile['bundle-info']['development-certificate']
        cert = declared.encode() if 'BEGIN CERTIFICATE' in declared else base64.b64decode(declared)
        der = certificate_der(cert)
        chain_der = [certificate_der(item) for item in certs]
        # Export from the actual alias on every run; a saved public-key file
        # cannot prove which private key the signer will use today.
        keystore_certificate = command([str(Path(os.environ['HARMONY_JAVA_HOME']) / 'bin/keytool'),
                                        '-exportcert', '-alias', 'codex_remote_debug',
                                        '-keystore', str(private / 'codex-remote-debug.p12'),
                                        '-storetype', 'PKCS12', '-storepass:file', str(private / 'password')])
        if certificate_spki(certificate_der(keystore_certificate)) != certificate_spki(der):
            raise RuntimeError('The keystore public key does not match the official profile certificate')
        identity = profile['bundle-info']
        if any(not isinstance(identity.get(field), str) or not identity[field].strip()
               for field in ('app-identifier', 'developer-id')):
            raise RuntimeError('The profile does not contain a valid app/developer identity')
        if args.previous_profile:
            previous = json.loads(command(['openssl', 'cms', '-verify', '-inform', 'DER',
                                           '-in', str(args.previous_profile), '-CAfile', str(root), '-purpose', 'any']))
            old_identity = previous.get('bundle-info', {})
            if (previous.get('type') != 'debug' or
                    old_identity.get('bundle-name') != 'com.local.codexremote' or
                    any(old_identity.get(field) != identity[field]
                        for field in ('app-identifier', 'developer-id'))):
                raise RuntimeError('The previous profile does not match this app/developer identity')
        device_id = (private / 'phone-udid').read_text().strip()
        now = time.time()
        if not (profile['type'] == 'debug' and profile['bundle-info']['bundle-name'] == 'com.local.codexremote'
                and device_id in profile['debug-info']['device-ids'] and der in chain_der
                and profile['validity']['not-before'] <= now < profile['validity']['not-after']):
            raise RuntimeError('The profile does not match this app, device, certificate, or validity period')
        with zipfile.ZipFile(args.input) as source:
            original_manifest = source.read('module.json')
            manifest = json.loads(original_manifest)
            if source.testzip() or manifest['app']['bundleName'] != 'com.local.codexremote':
                raise RuntimeError('The unsigned HAP is invalid or belongs to another app')
        args.output.parent.mkdir(parents=True, exist_ok=True)
        descriptor, output_name = tempfile.mkstemp(prefix='.signing-', suffix='.hap', dir=args.output.parent)
        os.close(descriptor)
        output = Path(output_name)
        try:
            argv = [java, '-jar', jar, 'sign-app', '-mode', 'localSign', '-keyAlias', 'codex_remote_debug',
                    '-appCertFile', str(certificate), '-profileFile', str(args.profile.resolve()),
                    '-inFile', str(args.input.resolve()), '-signAlg', 'SHA256withECDSA',
                    '-keystoreFile', str(private / 'codex-remote-debug.p12'), '-outFile', str(output),
                    '-compatibleVersion', '12', '-pwdInputMode', '1']
            pid, terminal = pty.fork()
            if pid == 0:
                os.execv(java, argv)
            log = bytearray()
            prompts = [b'please input KeystorePwd', b'please input KeyPwd']
            sent = 0
            status = None
            deadline = time.monotonic() + 55
            try:
                while time.monotonic() < deadline:
                    readable, _, _ = select.select([terminal], [], [], 0.2)
                    if readable:
                        try:
                            log.extend(os.read(terminal, 65536))
                        except OSError:
                            pass
                    if sent < len(prompts) and prompts[sent] in log:
                        try:
                            echo = termios.tcgetattr(terminal)[3] & termios.ECHO
                        except termios.error:
                            echo = True
                        if not echo:
                            os.write(terminal, password + b'\n')
                            sent += 1
                    done, child_status = os.waitpid(pid, os.WNOHANG)
                    if done:
                        status = os.waitstatus_to_exitcode(child_status)
                        break
            finally:
                if status is None:
                    os.kill(pid, signal.SIGTERM)
                    os.waitpid(pid, 0)
                os.close(terminal)
                (private / 'sign-app.log').write_bytes(bytes(log).replace(password, b'[REDACTED]'))
            if status != 0 or sent != 2:
                raise RuntimeError('Signing failed; inspect the private sign-app.log')
            result = command([java, '-jar', jar, 'verify-app', '-inFile', str(output),
                              '-outCertChain', str(work / 'chain.cer'), '-outProfile', str(work / 'embedded.p7b')])
            (private / 'verify-app.log').write_bytes(result)
            if b'verify-app success' not in result or b'verify: Verify success' not in result:
                raise RuntimeError('The official verifier did not confirm success')
            verified_chain = [certificate_der(item) for item in pem_chain((work / 'chain.cer').read_bytes())]
            if sorted(verified_chain) != sorted(chain_der):
                raise RuntimeError('The verified signing certificate chain does not match the expected chain')
            with zipfile.ZipFile(output) as signed:
                if signed.testzip():
                    raise RuntimeError('The signed HAP failed its ZIP CRC check')
                if signed.read('module.json') != original_manifest:
                    raise RuntimeError('The signed HAP manifest differs from the verified unsigned manifest')
            if (work / 'embedded.p7b').read_bytes() != args.profile.read_bytes():
                raise RuntimeError('The embedded profile does not match the verified profile')
            output.replace(args.output)
            report = {'official_verify_exit': 0, 'zip_crc_valid': True, 'embedded_profile_matches': True,
                      'keystore_public_key_matches_profile': True, 'verified_certificate_chain_matches': True,
                      'manifest_unchanged': True, 'previous_profile_checked': bool(args.previous_profile),
                      'signed_bytes': args.output.stat().st_size,
                      'signed_sha256': hashlib.sha256(args.output.read_bytes()).hexdigest()}
            (private / 'hap-verification.json').write_text(json.dumps(report, indent=2) + '\n')
            print(json.dumps(report))
        finally:
            if output.exists():
                output.unlink()


if __name__ == '__main__':
    main()
