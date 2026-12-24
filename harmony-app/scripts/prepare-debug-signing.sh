#!/usr/bin/env bash
set -euo pipefail
# Keep passwords out of shell traces even when the caller enabled xtrace.
set +x
umask 077

jdk_root="${HARMONY_JAVA_HOME:-}"
signing_dir="${HARMONY_SIGNING_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/hapi-phone/harmony-signing/com.local.codexremote/debug}"
key_alias='codex_remote_debug'

if [[ -z "$jdk_root" || ! -x "$jdk_root/bin/keytool" ]]; then
  echo '请将 HARMONY_JAVA_HOME 指向匹配构建工具的 JDK，26 系列使用 JDK 21。' >&2
  exit 2
fi
if ! command -v python3 >/dev/null || ! command -v openssl >/dev/null; then
  echo '生成本地签名材料需要 python3 和 openssl。' >&2
  exit 2
fi
if [[ "$signing_dir" != /* ]]; then
  echo 'HARMONY_SIGNING_DIR 必须是绝对路径。' >&2
  exit 2
fi

# Atomic creation rejects an existing directory (including a symlink). The
# password never enters a shell variable, environment variable or argument.
python3 - "$signing_dir" <<'PY'
import os
import pathlib
import secrets
import sys

directory = pathlib.Path(sys.argv[1])
directory.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
try:
    directory.mkdir(mode=0o700)
except FileExistsError:
    raise SystemExit('签名目录已存在，已停止以保护旧材料。')
password_path = directory / 'password'
descriptor = os.open(password_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(descriptor, 'w', encoding='ascii') as stream:
    stream.write('Aa1!' + secrets.token_urlsafe(48) + '\n')
PY

password_file="$signing_dir/password"
keystore_file="$signing_dir/codex-remote-debug.p12"
csr_file="$signing_dir/codex-remote-debug.csr"
log_file="$signing_dir/preparation.log"
trap 'echo "本地材料生成或验证失败；私有目录已保留：$signing_dir" >&2' ERR

# JDK keytool supports the :file modifier on password options. The same random
# password protects the PKCS12 store and key, as required by the signing flow.
"$jdk_root/bin/keytool" -genkeypair -alias "$key_alias" \
  -keyalg EC -groupname secp256r1 -sigalg SHA256withECDSA \
  -dname 'C=CN,O=Local Development,OU=Mobile,CN=codex_remote_debug' \
  -keystore "$keystore_file" -storetype PKCS12 -validity 9125 \
  -storepass:file "$password_file" -keypass:file "$password_file" >"$log_file" 2>&1
"$jdk_root/bin/keytool" -certreq -alias "$key_alias" -sigalg SHA256withECDSA \
  -keystore "$keystore_file" -storetype PKCS12 -file "$csr_file" \
  -storepass:file "$password_file" -keypass:file "$password_file" >>"$log_file" 2>&1

openssl req -in "$csr_file" -noout -verify >>"$log_file" 2>&1
"$jdk_root/bin/keytool" -exportcert -alias "$key_alias" \
  -keystore "$keystore_file" -storetype PKCS12 -storepass:file "$password_file" -rfc 2>>"$log_file" |
  openssl x509 -pubkey -noout 2>>"$log_file" |
  openssl pkey -pubin -outform DER >"$signing_dir/keystore-public.der" 2>>"$log_file"
openssl req -in "$csr_file" -pubkey -noout 2>>"$log_file" |
  openssl pkey -pubin -outform DER >"$signing_dir/csr-public.der" 2>>"$log_file"
cmp -s -- "$signing_dir/keystore-public.der" "$signing_dir/csr-public.der"

python3 - "$signing_dir" <<'PY'
import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys

directory = pathlib.Path(sys.argv[1])
if stat.S_IMODE(directory.stat().st_mode) != 0o700:
    raise SystemExit('私有目录权限验证失败。')
for file in directory.iterdir():
    if file.is_file():
        os.chmod(file, 0o600)
        if stat.S_IMODE(file.stat().st_mode) != 0o600:
            raise SystemExit('本地材料文件权限验证失败。')
public_hash = hashlib.sha256((directory / 'csr-public.der').read_bytes()).hexdigest()
public_description = subprocess.run(
    ['openssl', 'pkey', '-pubin', '-inform', 'DER', '-in', str(directory / 'csr-public.der'), '-text', '-noout'],
    capture_output=True, text=True, check=True).stdout
csr_description = subprocess.run(
    ['openssl', 'req', '-in', str(directory / 'codex-remote-debug.csr'), '-text', '-noout'],
    capture_output=True, text=True, check=True).stdout
if 'ASN1 OID: prime256v1' not in public_description or 'ecdsa-with-SHA256' not in csr_description:
    raise SystemExit('密钥曲线或 CSR 签名算法验证失败。')
verification = {
    'bundleName': 'com.local.codexremote',
    'keyAlias': 'codex_remote_debug',
    'keyAlgorithm': 'EC',
    'curve': 'secp256r1',
    'signatureAlgorithm': 'SHA256withECDSA',
    'csrSignatureVerified': True,
    'csrMatchesKeystorePublicKey': True,
    'publicKeySpkiSha256': public_hash,
    'huaweiIssuedCertificateGenerated': False,
    'deviceProfileGenerated': False
}
(directory / 'verification.json').write_text(json.dumps(verification, indent=2) + '\n', encoding='utf8')
os.chmod(directory / 'verification.json', 0o600)
print('Private directory:', directory)
print('Keystore:', directory / 'codex-remote-debug.p12')
print('CSR:', directory / 'codex-remote-debug.csr')
print('Password file:', directory / 'password')
print('Verification:', directory / 'verification.json')
print('Public key SPKI SHA256:', public_hash)
PY
