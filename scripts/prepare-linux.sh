#!/usr/bin/env bash
# First deployment only. Stage user-owned runtime files without starting services.
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
app="$HOME/.local/share/hapi-phone"
conf="$HOME/.config/hapi-phone"
units="$HOME/.config/systemd/user"
if [[ $# != 1 || $EUID == 0 ]]; then echo '用普通用户运行：bash scripts/prepare-linux.sh https://自己的域名[:端口]' >&2; exit 2; fi
node_bin=$(type -P node || true); hapi_bin=$(type -P hapi || true)
[[ -x "$node_bin" && -x "$hapi_bin" ]] || { echo '请先安装 Node.js 24 和 HAPI 0.30.7。' >&2; exit 1; }
"$node_bin" -e "if(process.versions.node.split('.')[0]!=='24')process.exit(1);require('node:sqlite');require('node:module').stripTypeScriptTypes || process.exit(1)"
for f in "$app" "$conf" "$units"/hapi-phone-{hub,desktop,proxy}.service; do
  if [[ -e "$f" || -L "$f" ]]; then echo "已有部署路径，未执行覆盖：$f" >&2; exit 1; fi
done
python3 "$root/linux-deployment/publish-phone-origin.py" "$1" --state-dir "$app/private" --environment-file "$conf/public-origin.env"
mkdir -p "$app/bin" "$app/desktop-bridge/public" "$units"
ln -s -- "$(realpath "$node_bin")" "$app/bin/node"
ln -s -- "$(realpath "$hapi_bin")" "$app/bin/hapi"
for f in "$root"/desktop-bridge/*.cjs; do [[ $f == *.test.cjs ]] || install -m 600 "$f" "$app/desktop-bridge/"; done
install -m 600 "$root"/desktop-bridge/public/* "$app/desktop-bridge/public/"
install -m 600 "$root/linux-deployment/static-proxy.cjs" "$app/bin/"
for name in hub desktop proxy; do install -m 600 "$root/linux-deployment/systemd/hapi-phone-$name.service" "$units/"; done
echo '已准备三个用户服务；请按 docs/linux.md 启动。'
