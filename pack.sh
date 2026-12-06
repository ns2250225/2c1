#!/usr/bin/env bash
#
# 打包技能为 zip（仅技能相关文件；.git/.zcode/pack.sh/旧 zip 等一律不打包）
# 用法:  bash pack.sh   或   ./pack.sh
# 产物:  <技能名>-v<版本>.zip（zip 顶层为技能名目录，解压即得技能目录）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

[ -f SKILL.md ] || { echo "错误: 未找到 SKILL.md，请在技能根目录运行" >&2; exit 1; }

# 从 SKILL.md frontmatter 读取技能名与版本，用作 zip 文件名
SKILL_NAME="$(grep -m1 '^name:' SKILL.md | sed 's/^name:[[:space:]]*//' | tr -d '\r')"
SKILL_VERSION="$(grep -m1 '^version:' SKILL.md | sed 's/^version:[[:space:]]*//' | tr -d '\r')"
[ -n "$SKILL_NAME" ] || { echo "错误: 未能从 SKILL.md 解析出 name" >&2; exit 1; }
ZIP_FILE="$SCRIPT_DIR/$SKILL_NAME-v$SKILL_VERSION.zip"

# 非技能文件排除清单
EXCLUDES=(
  --exclude='.git'         --exclude='.git/*'
  --exclude='.zcode'       --exclude='.zcode/*'
  --exclude='.claude'      --exclude='.agents'
  --exclude='node_modules' --exclude='__pycache__'
  --exclude='.DS_Store'    --exclude='Thumbs.db' --exclude='desktop.ini'
  --exclude='*.zip'        --exclude='pack.sh'
)

# 先复制到临时目录（保证包内干净，且 zip 顶层为技能名目录），再打包
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/$SKILL_NAME"
tar cf - "${EXCLUDES[@]}" . | tar xf - -C "$STAGE/$SKILL_NAME"

# 生成 zip：优先 zip 命令，缺失时回退 PowerShell（Windows 自带）
rm -f "$ZIP_FILE"
if command -v zip >/dev/null 2>&1; then
  ZIP_TARGET="$(cygpath -w "$ZIP_FILE" 2>/dev/null || echo "$ZIP_FILE")"
  (cd "$STAGE" && zip -r -q "$ZIP_TARGET" "$SKILL_NAME")
elif command -v powershell.exe >/dev/null 2>&1; then
  powershell.exe -NoProfile -Command \
    "Compress-Archive -Path (Join-Path '$(cygpath -w "$STAGE")' '$SKILL_NAME') -DestinationPath '$(cygpath -w "$ZIP_FILE")' -Force"
else
  echo "错误: 未找到 zip 或 PowerShell，无法打包" >&2
  exit 1
fi

# 结果摘要
echo "已生成: $ZIP_FILE ($(du -h "$ZIP_FILE" | cut -f1))"
echo "---- 包内文件 ----"
if command -v unzip >/dev/null 2>&1; then
  unzip -l "$ZIP_FILE"
elif command -v python >/dev/null 2>&1; then
  python -m zipfile -l "$ZIP_FILE"
fi
