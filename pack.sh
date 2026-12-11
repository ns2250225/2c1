#!/usr/bin/env bash
#
# 打包技能为 zip（只打包技能文件清单里的内容，其余一律不进包）
# 用法:  bash pack.sh   或   ./pack.sh
# 产物:  <技能名>-v<版本>.zip（zip 顶层为技能名目录，解压即得技能目录）
#
# 包内内容（白名单）:
#   SKILL.md  README.md  scripts/  references/  examples/  lessons/
# lessons/ 是经验教训目录（一次复盘一个文件），references/ 是按需参考文档，必须随技能一起打包。
# 打包前校验（任一不过即报错，不生成 zip）:
#   1. SKILL.md 链接到的 references/ 文档都真实存在（防止文档被删后打包出缺文档的技能）
#   2. README.md 里出现当前版本号 v<版本>（防止版本历史 / 安装章节没同步就打包）
#   3. scripts/sporttery_2c1.mjs 通过 node --check 语法检查
#   4. lessons/ 下教训文件头部的「适用」标签都能被脚本识别（写错的标签会让 calc 的「教训对照」漏掉这份教训）；
#      没有标签的有效教训只提示不报错
#   5. examples/ 下的 .json 都是合法 JSON（示例文件损坏会让 --picks examples/picks.example.json 直接报错）
#   3、4、5 需要 node；没有 node 时跳过并提示。
# 运行时产生的数据文件（sporttery-matches-*.json / sporttery-predictions-*.json /
# sporttery-results.json / sporttery-lessons-read.json / picks.json）、.git、旧 zip、pack.sh 本身都不在清单里，不会进包；
# 即使有人在 scripts/、lessons/ 等清单内目录里跑过分析，这些数据文件也会被按文件名排除。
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

# README 必须已同步到当前版本（版本历史与安装章节都会出现 v<版本>）
if [ -f README.md ] && ! grep -q "v${SKILL_VERSION}" README.md; then
  echo "错误: README.md 里找不到 v${SKILL_VERSION}（版本历史 / 安装章节未同步），请先更新 README 再打包" >&2
  exit 1
fi

# 脚本语法检查 + 教训「适用」标签校验（需要 node；lessons --list 只列清单，不写读取回执）
LESSON_TAG_CHECK="未校验（未找到 node）"
if command -v node >/dev/null 2>&1; then
  node --check scripts/sporttery_2c1.mjs \
    || { echo "错误: scripts/sporttery_2c1.mjs 语法检查未通过" >&2; exit 1; }
  LESSON_LIST="$(node scripts/sporttery_2c1.mjs lessons --list 2>&1)" \
    || { echo "错误: 运行 lessons --list 失败:" >&2; echo "${LESSON_LIST}" >&2; exit 1; }
  if grep -q '未识别的标签' <<<"${LESSON_LIST}"; then
    echo "错误: 教训文件头部的「适用」标签有脚本不认识的写法（可用标签见 lessons/README.md）:" >&2
    grep '未识别的标签' <<<"${LESSON_LIST}" >&2
    exit 1
  fi
  LESSON_TAG_CHECK="已校验，全部可识别"
  if grep -q '没有可用的「适用」标签' <<<"${LESSON_LIST}"; then
    echo "提示: 有效教训里有未标「适用」标签的，calc 不会在候选旁重提它们:" >&2
    grep '没有可用的「适用」标签' <<<"${LESSON_LIST}" >&2
    LESSON_TAG_CHECK="已校验，但有未标注的教训（见上方提示）"
  fi
else
  echo "提示: 未找到 node，跳过脚本语法检查与教训「适用」标签校验" >&2
fi

# examples/ 下的 JSON 必须合法（示例文件损坏会被静默打进包，用户 --picks 示例时直接报错）
EXAMPLE_JSON_CHECK="跳过（examples/ 无 .json 文件）"
shopt -s nullglob
EXAMPLE_JSONS=(examples/*.json)
shopt -u nullglob
if [ ${#EXAMPLE_JSONS[@]} -gt 0 ]; then
  EXAMPLE_JSON_CHECK="未校验（未找到 node）"
  if command -v node >/dev/null 2>&1; then
    for j in "${EXAMPLE_JSONS[@]}"; do
      node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$j" \
        || { echo "错误: $j 不是合法 JSON，请先修复（示例文件损坏会让 --picks 直接报错）" >&2; exit 1; }
    done
    EXAMPLE_JSON_CHECK="已校验，全部合法"
  fi
fi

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
  --exclude='sporttery-*.json' --exclude='picks.json'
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
echo "参考文档: $REF_COUNT 个（${REF_FILES[*]}）｜经验教训文件: $LESSON_COUNT 个｜「适用」标签: ${LESSON_TAG_CHECK}｜示例 JSON: ${EXAMPLE_JSON_CHECK}"
echo "---- 包内文件 ----"
if command -v unzip >/dev/null 2>&1; then
  unzip -l "$ZIP_FILE"
elif command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then
  "$(command -v python3 || command -v python)" -m zipfile -l "$ZIP_FILE"
fi
