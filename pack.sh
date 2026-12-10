#!/usr/bin/env bash
#
# 打包技能为 zip（只打包技能文件清单里的内容，其余一律不进包）
# 用法:  bash pack.sh   或   ./pack.sh
# 产物:  <技能名>-v<版本>.zip（zip 顶层为技能名目录，解压即得技能目录）
#
# 包内内容（白名单）:
#   SKILL.md  README.md  scripts/  references/  examples/  lessons/
# lessons/ 是经验教训目录（一次复盘一个文件），references/ 是按需参考文档，必须随技能一起打包。
# 打包前校验 SKILL.md 链接到的 references/ 文档都真实存在，死链接直接报错（防止文档被删后打包出缺文档的技能）。
# 运行时产生的数据文件（sporttery-matches-*.json / sporttery-predictions-*.json /
# sporttery-results.json / picks.json）、.git、旧 zip、pack.sh 本身都不在清单里，不会进包。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

[ -f SKILL.md ] || { echo "错误: 未找到 SKILL.md，请在技能根目录运行" >&2; exit 1; }

# 从 SKILL.md frontmatter 读取技能名与版本，用作 zip 文件名
SKILL_NAME="$(grep -m1 '^name:' SKILL.md | sed 's/^name:[[:space:]]*//' | tr -d '\r')"
SKILL_VERSION="$(grep -m1 '^version:' SKILL.md | sed 's/^version:[[:space:]]*//' | tr -d '\r')"
[ -n "$SKILL_NAME" ] || { echo "错误: 未能从 SKILL.md 解析出 name" >&2; exit 1; }
[ -n "$SKILL_VERSION" ] || { echo "错误: 未能从 SKILL.md 解析出 version" >&2; exit 1; }
ZIP_FILE="$SCRIPT_DIR/$SKILL_NAME-v$SKILL_VERSION.zip"

# 技能文件清单：必需项缺失即报错，可选项缺失则跳过
REQUIRED=(SKILL.md scripts references lessons)
OPTIONAL=(README.md examples)

INCLUDES=()
for item in "${REQUIRED[@]}"; do
  [ -e "$item" ] || { echo "错误: 缺少必需的技能文件 $item" >&2; exit 1; }
  INCLUDES+=("$item")
done
for item in "${OPTIONAL[@]}"; do
  if [ -e "$item" ]; then
    INCLUDES+=("$item")
  else
    echo "提示: 未找到 ${item}，跳过" >&2
  fi
done

# 参考文档清单与文件数（references/*.md）；SKILL.md 链接到的参考文档必须真实存在，死链接直接报错
REF_FILES=()
for f in references/*.md; do
  [ -f "$f" ] || continue
  REF_FILES+=("$(basename "$f")")
done
REF_COUNT=${#REF_FILES[@]}
[ "$REF_COUNT" -gt 0 ] || { echo "错误: references/ 下没有参考文档（.md）" >&2; exit 1; }
for target in $(grep -o 'references/[A-Za-z0-9._-]*\.md' SKILL.md | sort -u); do
  [ -f "$target" ] || { echo "错误: SKILL.md 引用的参考文档 $target 不存在（死链接），请先修复 SKILL.md 或补齐文档" >&2; exit 1; }
done

# 经验教训文件数（README.md 与下划线开头的文件是说明/模板，不算教训文件，与脚本 lessons 子命令口径一致）
LESSON_COUNT=0
for f in lessons/*.md; do
  [ -f "$f" ] || continue
  base="$(basename "$f")"
  case "$base" in
    [Rr][Ee][Aa][Dd][Mm][Ee].md | _*) continue ;;
  esac
  LESSON_COUNT=$((LESSON_COUNT + 1))
done
[ -f lessons/README.md ] || echo "提示: lessons/README.md 不存在（教训文件的命名与格式说明）" >&2
[ "$LESSON_COUNT" -gt 0 ] || echo "提示: lessons/ 下没有教训文件，包内的经验教训目录为空" >&2

# 清单内目录里的杂项文件排除
EXCLUDES=(
  --exclude='node_modules' --exclude='__pycache__'
  --exclude='.DS_Store'    --exclude='Thumbs.db' --exclude='desktop.ini'
  --exclude='*.zip'
)

# 先复制到临时目录（保证包内干净，且 zip 顶层为技能名目录），再打包
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/$SKILL_NAME"
tar cf - "${EXCLUDES[@]}" "${INCLUDES[@]}" | tar xf - -C "$STAGE/$SKILL_NAME"

# 跨平台路径转换（Git Bash 用 cygpath，WSL 用 wslpath）
to_win_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  elif command -v wslpath >/dev/null 2>&1; then
    wslpath -w "$1"
  else
    echo "$1"
  fi
}

# 生成 zip：优先 zip 命令，其次 python3/python（兼容 WSL/无 zip 环境），最后回退 PowerShell
rm -f "$ZIP_FILE"
if command -v zip >/dev/null 2>&1; then
  ZIP_TARGET="$(to_win_path "$ZIP_FILE")"
  (cd "$STAGE" && zip -r -q "$ZIP_TARGET" "$SKILL_NAME")
elif command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then
  PY="$(command -v python3 || command -v python)"
  "$PY" - "$STAGE" "$SKILL_NAME" "$ZIP_FILE" <<'PYEOF'
import os, sys, zipfile
stage, root_name, zip_path = sys.argv[1], sys.argv[2], sys.argv[3]
root_dir = os.path.join(stage, root_name)
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    for dirpath, _, filenames in os.walk(root_dir):
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, stage).replace(os.sep, "/")
            zf.write(full, rel)
PYEOF
elif command -v powershell.exe >/dev/null 2>&1; then
  STAGE_WIN="$(to_win_path "$STAGE")"
  ZIP_WIN="$(to_win_path "$ZIP_FILE")"
  powershell.exe -NoProfile -Command \
    "Compress-Archive -Path (Join-Path '$STAGE_WIN' '$SKILL_NAME') -DestinationPath '$ZIP_WIN' -Force"
else
  echo "错误: 未找到 zip、python 或 PowerShell，无法打包" >&2
  exit 1
fi

# 结果摘要
echo "已生成: $ZIP_FILE ($(du -h "$ZIP_FILE" | cut -f1))"
echo "技能: $SKILL_NAME v${SKILL_VERSION}｜包内: ${INCLUDES[*]}"
echo "参考文档: $REF_COUNT 个（${REF_FILES[*]}）｜经验教训文件: $LESSON_COUNT 个"
echo "---- 包内文件 ----"
if command -v unzip >/dev/null 2>&1; then
  unzip -l "$ZIP_FILE"
elif command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then
  "$(command -v python3 || command -v python)" -m zipfile -l "$ZIP_FILE"
fi
