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

RUNTIME=(scripts/sporttery_2c1.mjs scripts/model/intl_bridge.py scripts/model/club_poisson.py scripts/model/teams_zh2en.json scripts/model/clubs_zh2en.json scripts/model/leagues_zh2en.json)
shopt -s nullglob
# 内置模型快照（Match_Prediction 推理子集，CC0；UPSTREAM.md 记录来源与打包时点）
VENDOR=(
  scripts/model/vendor/src/predict.py
  scripts/model/vendor/src/features.py
  scripts/model/vendor/src/train_xgboost.py
  scripts/model/vendor/src/seed_ensemble.py
  scripts/model/vendor/models/xgb_1x2_calibrated.joblib
  scripts/model/vendor/models/encoders.joblib
  scripts/model/vendor/models/xgb_home_goals.json
  scripts/model/vendor/models/xgb_away_goals.json
  scripts/model/vendor/data/processed/results_clean.parquet
  scripts/model/vendor/data/processed/mcmc_ratings.parquet
  scripts/model/vendor/LICENSE
  scripts/model/vendor/UPSTREAM.md
)
REFS=(references/fallback-report.md references/methodology.md references/review-calibrate.md references/model-guide.md)
LESSONS=(lessons/*.md)
EXAMPLE=examples/picks.example.json
[ "${#REFS[@]}" -gt 0 ] && [ "${#LESSONS[@]}" -gt 0 ] || fail '没有参考文档或经验教训'
INCLUDES=(SKILL.md README.md "${RUNTIME[@]}" "${VENDOR[@]}" "${REFS[@]}" "${LESSONS[@]}" "$EXAMPLE")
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
    *.py) command -v python >/dev/null 2>&1 && python -c "import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())" "$script" \
            || echo "（未检测到 python，跳过 $script 语法检查）" ;;
  esac
done
# 映射表完整性：队名映射不得含空值，联赛表按 kind 校验（intl 需 tournament+neutralDefault，club 需 base）
node -e "
const fs = require('fs');
const tm = JSON.parse(fs.readFileSync('scripts/model/teams_zh2en.json', 'utf8'));
const keys = Object.keys(tm).filter((k) => !k.startsWith('_'));
if (!keys.length || keys.some((k) => typeof tm[k] !== 'string' || !tm[k].trim())) { console.error('teams_zh2en.json 存在空映射'); process.exit(1); }
const cm = JSON.parse(fs.readFileSync('scripts/model/clubs_zh2en.json', 'utf8'));
const ckeys = Object.keys(cm).filter((k) => !k.startsWith('_'));
if (!ckeys.length || ckeys.some((k) => typeof cm[k] !== 'string' || !cm[k].trim())) { console.error('clubs_zh2en.json 存在空映射'); process.exit(1); }
const lg = JSON.parse(fs.readFileSync('scripts/model/leagues_zh2en.json', 'utf8'));
for (const [k, v] of Object.entries(lg)) {
  if (k.startsWith('_')) continue;
  if ((v.kind ?? 'intl') === 'intl') {
    if (typeof v.tournament !== 'string' || !v.tournament || typeof v.neutralDefault !== 'boolean') { console.error('leagues_zh2en.json intl 项不完整: ' + k); process.exit(1); }
  } else if (v.kind === 'club') {
    if (typeof v.base !== 'string' || !v.base) { console.error('leagues_zh2en.json club 项不完整: ' + k); process.exit(1); }
  } else { console.error('leagues_zh2en.json kind 非法: ' + k); process.exit(1); }
}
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
elif command -v python3 >/dev/null 2>&1; then
  (cd "$STAGE" && python3 -m zipfile -c archive.zip "$SKILL_NAME")
elif command -v powershell.exe >/dev/null 2>&1; then
  ROOT_WIN="$(to_win_path "$STAGE/$SKILL_NAME")" ZIP_WIN="$(to_win_path "$ARCHIVE")" \
    powershell.exe -NoProfile -Command 'Compress-Archive -LiteralPath $env:ROOT_WIN -DestinationPath $env:ZIP_WIN'
else
  fail '未找到 zip、Python 3 或 PowerShell'
fi

if command -v unzip >/dev/null 2>&1; then
  unzip -tq "$ARCHIVE" >/dev/null
  unzip -q "$ARCHIVE" -d "$STAGE/verified"
elif command -v python3 >/dev/null 2>&1; then
  python3 -m zipfile -t "$ARCHIVE"
  python3 -m zipfile -e "$ARCHIVE" "$STAGE/verified"
elif command -v powershell.exe >/dev/null 2>&1; then
  ZIP_WIN="$(to_win_path "$ARCHIVE")" STAGE_WIN="$(to_win_path "$STAGE")" \
    powershell.exe -NoProfile -Command 'Expand-Archive -LiteralPath $env:ZIP_WIN -DestinationPath (Join-Path $env:STAGE_WIN "verified")'
else
  fail '无法校验 zip，请安装 unzip、Python 3 或 PowerShell'
fi
diff -qr "$STAGE/$SKILL_NAME" "$STAGE/verified/$SKILL_NAME"
HELP="$(node "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs")"
[[ "$HELP" == *'--mode daily-required|strict'* ]] || fail '归档入口缺少推荐模式'
grep -Fq 'intl_bridge.py' "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" || fail '归档缺少模型锚桥接接入'
[ -f "$STAGE/verified/$SKILL_NAME/scripts/model/intl_bridge.py" ] || fail '归档缺少 intl_bridge.py'
for vendorFile in "${VENDOR[@]}"; do
  [ -f "$STAGE/verified/$SKILL_NAME/$vendorFile" ] || fail "归档缺少内置模型文件 $vendorFile"
done
for doc in SKILL.md README.md; do
  grep -Fq 'daily-required' "$STAGE/verified/$SKILL_NAME/$doc" || fail "$doc 缺少每日模式说明"
done
mv -f "$ARCHIVE" "$ZIP_FILE"
echo "已生成并校验: $ZIP_FILE"
echo "技能: $SKILL_NAME v${SKILL_VERSION}｜白名单文件: ${#INCLUDES[@]} 个｜参考文档: ${#REFS[@]} 个｜教训与说明: ${#LESSONS[@]} 个"
