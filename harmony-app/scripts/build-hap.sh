#!/usr/bin/env bash
set -euo pipefail

app_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
tool_root="${HARMONY_TOOLS_ROOT:-}"
jdk_root="${HARMONY_JAVA_HOME:-}"

if [[ -z "$tool_root" || ! -x "$tool_root/bin/hvigorw" || ! -x "$tool_root/bin/ohpm" ]]; then
  echo '请将 HARMONY_TOOLS_ROOT 指向已从华为官方下载并解压的 command-line-tools 目录。' >&2
  exit 2
fi
if [[ -z "$jdk_root" || ! -x "$jdk_root/bin/java" ]]; then
  echo '请将 HARMONY_JAVA_HOME 指向匹配工具版本的 JDK：26 系列使用 JDK 21。' >&2
  exit 2
fi
if [[ ! -d "$tool_root/sdk" || ! -x "$tool_root/tool/node/bin/node" ]]; then
  echo '工具包不完整：缺少内嵌 SDK 或 Node。请检查官方下载文件和解压结果。' >&2
  exit 2
fi

export JAVA_HOME="$jdk_root"
export NODE_HOME="$tool_root/tool/node"
export DEVECO_NODE_HOME="$NODE_HOME"
export DEVECO_SDK_HOME="$tool_root/sdk"
export PATH="$tool_root/bin:$tool_root/tool/node/bin:$jdk_root/bin:$PATH"

# Hvigor rejects Chinese characters in the project path. Build a private ASCII
# copy so the original checkout can keep its user-chosen name.
build_root="$(mktemp -d /tmp/codex-remote-harmony.XXXXXXXX)"
python3 - "$app_root" "$build_root" <<'PY'
import shutil
import sys
shutil.copytree(sys.argv[1], sys.argv[2], dirs_exist_ok=True,
                ignore=shutil.ignore_patterns('.git', '.hvigor', 'oh_modules',
                                             'node_modules', 'build'))
PY
echo "Harmony build directory: $build_root"
cd -- "$build_root"
"$tool_root/bin/ohpm" install --all
"$tool_root/bin/hvigorw" assembleHap --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
python3 - "$build_root" "$app_root" <<'PY'
from pathlib import Path
import shutil
import sys
source = Path(sys.argv[1]) / 'entry/build/default/outputs'
destination = Path(sys.argv[2]) / 'entry/build/default/outputs'
if not source.is_dir():
    raise SystemExit('Hvigor did not produce the expected outputs directory.')
shutil.copytree(source, destination, dirs_exist_ok=True)
for artifact in sorted(source.rglob('*.hap')):
    print('HAP (this build):', destination / artifact.relative_to(source))
PY
echo '构建命令完成。请检查 entry/build/ 的输出及签名状态；unsigned HAP 不能直接装到商用鸿蒙手机。'
