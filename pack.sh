#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

fail() { echo "错误: $*" >&2; exit 1; }
command -v node >/dev/null 2>&1 || fail '打包需要 Node.js 18+'
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)' || fail '打包需要 Node.js 18+'
[ -f SKILL.md ] || fail '缺少 SKILL.md'
SKILL_NAME="$(sed -n 's/^name:[[:space:]]*//p' SKILL.md | tr -d '\r')"
SKILL_VERSION="$(sed -n 's/^version:[[:space:]]*//p' SKILL.md | tr -d '\r')"
[[ "$SKILL_NAME" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || fail '无效技能名'
[[ "$SKILL_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '无效版本号'
OUTPUT_DIR="${1:-$(dirname "$SCRIPT_DIR")}"
[ -d "$OUTPUT_DIR" ] || fail '输出目录不存在'
OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd -P)"
ZIP_FILE="$OUTPUT_DIR/$SKILL_NAME-v$SKILL_VERSION.zip"

# 平台约束：Skill 包仅支持两级目录（根目录/二级目录/文件），模型锚文件全部平铺在 scripts/ 下
RUNTIME=(scripts/sporttery_2c1.mjs scripts/model_bridge.py scripts/club_poisson.py scripts/results_collect.py scripts/fotmob_collect.py scripts/fivehundred_collect.py scripts/clubs_zh2en.json scripts/leagues_zh2en.json scripts/team_aliases.json
  scripts/league-base-20260816.json scripts/league-xg-20260914.json scripts/BASELINE.md)
shopt -s nullglob
REFS=(references/fallback-report.md references/methodology.md references/review-calibrate.md references/model-guide.md references/rules-library.md references/league-notes.md)
LESSONS=(lessons/*.md)
EXAMPLE=examples/picks.example.json
[ "${#REFS[@]}" -gt 0 ] && [ "${#LESSONS[@]}" -gt 0 ] || fail '没有参考文档或经验教训'
INCLUDES=(SKILL.md README.md "${RUNTIME[@]}" "${REFS[@]}" "${LESSONS[@]}" "$EXAMPLE")
for item in "${INCLUDES[@]}"; do
  [ -f "$item" ] && [ ! -L "$item" ] || fail "缺少或不允许打包 $item"
done
for target in $(grep -o 'references/[A-Za-z0-9._-]*\.md' SKILL.md | sort -u); do
  [ -f "$target" ] || fail "SKILL.md 引用了不存在的 $target"
done
grep -Fq "| v$SKILL_VERSION |" README.md && grep -Fq "$SKILL_NAME-v$SKILL_VERSION.zip" README.md \
  || fail 'README 的版本历史或安装包名未同步'
for script in "${RUNTIME[@]}"; do
  case "$script" in
    *.mjs) node --check "$script" ;;
    *.json) node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$script" ;;
    *.py)
      # 逐个真实执行探测（v1.26.0）：Windows Store 的 python 占位符 command -v 能找到但执行必失败，
      # 仅凭 command -v 会误判——与 sporttery_2c1.mjs findPython() 同口径
      PY_BIN=""
      for cand in python python3 py; do
        if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "pass" >/dev/null 2>&1; then
          PY_BIN="$cand"
          break
        fi
      done
      if [ -n "$PY_BIN" ]; then
        "$PY_BIN" -c "import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())" "$script" \
          || fail "$script 语法检查未通过（$PY_BIN）"
      else
        echo "（未检测到可用的 python/python3/py，跳过 $script 语法检查）"
      fi ;;
  esac
done
# 映射表完整性：俱乐部映射不得含空值，联赛表 club 项需 base，_intlNames 为字符串数组
node -e "
const fs = require('fs');
const cm = JSON.parse(fs.readFileSync('scripts/clubs_zh2en.json', 'utf8'));
const ckeys = Object.keys(cm).filter((k) => !k.startsWith('_'));
if (!ckeys.length || ckeys.some((k) => typeof cm[k] !== 'string' || !cm[k].trim())) { console.error('clubs_zh2en.json 存在空映射'); process.exit(1); }
const lg = JSON.parse(fs.readFileSync('scripts/leagues_zh2en.json', 'utf8'));
for (const [k, v] of Object.entries(lg)) {
  if (k.startsWith('_')) continue;
  if (v.kind !== 'club' || typeof v.base !== 'string' || !v.base) { console.error('leagues_zh2en.json club 项不完整: ' + k); process.exit(1); }
}
if (!Array.isArray(lg._intlNames) || !lg._intlNames.length || lg._intlNames.some((x) => typeof x !== 'string')) { console.error('_intlNames 必须为非空字符串数组'); process.exit(1); }
"
TESTS=(tests/*.test.mjs)
[ "${#TESTS[@]}" -gt 0 ] || fail '没有回归测试'
node --test "${TESTS[@]}"
LESSON_LIST="$(node "${RUNTIME[0]}" lessons --list)"
if grep -q '未识别的标签' <<<"$LESSON_LIST"; then
  grep '未识别的标签' <<<"$LESSON_LIST" >&2
  fail '教训标签未通过校验'
fi
if grep -q '没有可用的「适用」标签' <<<"$LESSON_LIST"; then
  grep '没有可用的「适用」标签' <<<"$LESSON_LIST" >&2
fi

node --input-type=module - "$EXAMPLE" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const example = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.ok(Number.isFinite(example.bankroll) && example.bankroll > 0, '示例缺少有效银行库');
assert.ok(Array.isArray(example.picks) && example.picks.length, '缺少候选示例');
assert.ok(example.picks.some((pick) => pick.strength === 'weak' && pick.risk?.trim()), '缺少每日弱证据示例');
for (const pick of example.picks) {
  assert.ok(typeof pick.matchNumStr === 'string' && pick.matchNumStr.trim());
  assert.ok(['had', 'hhad'].includes(pick.pool) && ['h', 'd', 'a'].includes(pick.pick));
  assert.ok(pick.dev == null ? ['weak', 'medium', 'strong'].includes(pick.claim)
    : Number.isFinite(pick.dev) && pick.dev >= 0, '示例缺少有效 dev 或兼容 claim');
  assert.ok(typeof pick.reason === 'string' && pick.reason.trim());
  assert.ok(Array.isArray(pick.evidence) && pick.evidence.length && pick.evidence.every((item) => typeof item === 'string'));
}
NODE

STAGE="$(mktemp -d "$OUTPUT_DIR/.pack-XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
for item in "${INCLUDES[@]}"; do
  target="$STAGE/$SKILL_NAME/$item"
  mkdir -p "$(dirname "$target")"
  COPYFILE_DISABLE=1 cp "$item" "$target"
done
# 平台硬性约束：Skill 包仅支持两级目录（根目录/二级目录/文件）——发现更深嵌套直接报错
while IFS= read -r -d '' staged; do
  rel="${staged#"$STAGE/$SKILL_NAME/"}"
  case "$rel" in
    */*/*) fail "包内路径超过两级目录（根目录/二级目录/文件）：$rel" ;;
  esac
done < <(find "$STAGE/$SKILL_NAME" -type f -print0)
ARCHIVE="$STAGE/archive.zip"
node "$STAGE/$SKILL_NAME/scripts/sporttery_2c1.mjs" >/dev/null

to_win_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"
  elif command -v wslpath >/dev/null 2>&1; then wslpath -w "$1"
  else printf '%s\n' "$1"; fi
}

if command -v zip >/dev/null 2>&1; then
  TARGET="$(to_win_path "$ARCHIVE")"
  (cd "$STAGE" && zip -qr "$TARGET" "$SKILL_NAME")
elif [ -n "${PY_BIN:-}" ]; then
  (cd "$STAGE" && "$PY_BIN" -m zipfile -c archive.zip "$SKILL_NAME")
elif command -v powershell.exe >/dev/null 2>&1; then
  ROOT_WIN="$(to_win_path "$STAGE/$SKILL_NAME")" ZIP_WIN="$(to_win_path "$ARCHIVE")" \
    powershell.exe -NoProfile -Command 'Compress-Archive -LiteralPath $env:ROOT_WIN -DestinationPath $env:ZIP_WIN'
else
  fail '未找到 zip、Python 3 或 PowerShell'
fi

if command -v unzip >/dev/null 2>&1; then
  unzip -tq "$ARCHIVE" >/dev/null
  unzip -q "$ARCHIVE" -d "$STAGE/verified"
elif [ -n "${PY_BIN:-}" ]; then
  "$PY_BIN" -m zipfile -t "$ARCHIVE"
  "$PY_BIN" -m zipfile -e "$ARCHIVE" "$STAGE/verified"
elif command -v powershell.exe >/dev/null 2>&1; then
  ZIP_WIN="$(to_win_path "$ARCHIVE")" STAGE_WIN="$(to_win_path "$STAGE")" \
    powershell.exe -NoProfile -Command 'Expand-Archive -LiteralPath $env:ZIP_WIN -DestinationPath (Join-Path $env:STAGE_WIN "verified")'
else
  fail '无法校验 zip，请安装 unzip、Python 3 或 PowerShell'
fi
diff -qr "$STAGE/$SKILL_NAME" "$STAGE/verified/$SKILL_NAME"
HELP="$(node "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs")"
[[ "$HELP" == *'--mode daily-required|strict'* ]] || fail '归档入口缺少推荐模式'
grep -Fq 'model_bridge.py' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少模型锚桥接接入'
[ -f "$STAGE/verified/$SKILL_NAME/scripts/model_bridge.py" ] || fail '归档缺少 model_bridge.py'
[ -f "$STAGE/verified/$SKILL_NAME/scripts/results_collect.py" ] || fail '归档缺少 results_collect.py（多通道回退链采集模块）'
[ -f "$STAGE/verified/$SKILL_NAME/scripts/fivehundred_collect.py" ] || fail '归档缺少 fivehundred_collect.py（500彩票网补充采集通道，v1.27.0）'
grep -Fq '研究参考/检索线索，不作 evidence' "$STAGE/verified/$SKILL_NAME/scripts/fivehundred_collect.py" \
  || fail 'fivehundred_collect.py 缺少「不作 evidence」定位声明'
grep -Fq 'review' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少临场复核命令（v1.27.0）'
grep -Fq 'buildDirectionTrack' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少逐场方向参考计算（方向轨，v1.28.0）'
grep -Fq 'perMatchDirections' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少方向轨快照字段 perMatchDirections（v1.28.0）'
grep -Fq '方向轨评分' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少 calibrate 方向轨评分（v1.28.0）'
grep -Fq '全场逐场推荐' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少「全场逐场推荐」报告段（v1.28.0）'
grep -Fq '方向轨红线' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少方向轨红线（v1.28.0）'
grep -Fq '两轨一致性' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少方向轨两轨一致性标注（v1.28.1）'
grep -Fq '两轨一致性' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少两轨一致性说明（v1.28.1）'
grep -Fq 'legFollowed' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少方向轨跟随推荐腿标记 legFollowed（v1.28.1 每日推荐与每场推荐必须一致）'
grep -Fq '推荐腿方向已同步到逐场推荐' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少两轨一致性汇总行（v1.28.1）'
grep -Fq '冲突行对照' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少 calibrate 冲突行对照（v1.28.1）'
grep -Fq '必须一致' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少「每日推荐与每场推荐必须一致」红线（v1.28.1）'
grep -Fq 'resolvePoolDirection' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少逐场双列分盘口解析（v1.28.2）'
grep -Fq '让球推荐汇总' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少每场让球列汇总（v1.28.2）'
grep -Fq '让球方向评分（每场让球列' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少让球独立复盘评分（v1.28.2）'
grep -Fq '每场同时给出胜平负与让球两条推荐结果' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少每场胜平负+让球双列说明（v1.28.2）'
grep -Fq '每场胜平负 + 让球两条结果' "$STAGE/verified/$SKILL_NAME/SKILL.md" || fail 'SKILL.md 缺少「全场逐场推荐」双列报告模板（v1.28.2）'
[ -f "$STAGE/verified/$SKILL_NAME/scripts/team_aliases.json" ] || fail '归档缺少 team_aliases.json（fd/fxdl 队名别名表）'
[ ! -d "$STAGE/verified/$SKILL_NAME/scripts/vendor" ] || fail '归档不应包含 vendor（国际赛 ML 已移除）'
[ ! -d "$STAGE/verified/$SKILL_NAME/scripts/model" ] || fail '归档不应包含 scripts/model 子目录（两级目录约束）'
for doc in SKILL.md README.md; do
  grep -Fq 'daily-required' "$STAGE/verified/$SKILL_NAME/$doc" || fail "$doc 缺少每日模式说明"
  grep -Fq '结论纪律' "$STAGE/verified/$SKILL_NAME/$doc" || fail "$doc 缺少报告结论纪律说明（v1.24.0）"
done
mv -f "$ARCHIVE" "$ZIP_FILE"
echo "已生成并校验: $ZIP_FILE"
echo "技能: $SKILL_NAME v${SKILL_VERSION}｜白名单文件: ${#INCLUDES[@]} 个｜参考文档: ${#REFS[@]} 个｜教训与说明: ${#LESSONS[@]} 个"
