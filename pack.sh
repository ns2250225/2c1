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
ZIP_FILE="$SCRIPT_DIR/$SKILL_NAME-v$SKILL_VERSION.zip"

RUNTIME=(scripts/sporttery_2c1.mjs scripts/analysis_guards.mjs scripts/model_artifact.mjs scripts/evaluation.mjs)
shopt -s nullglob
REFS=(references/*.md)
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
for script in "${RUNTIME[@]}"; do node --check "$script"; done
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
import { timestamp } from './scripts/analysis_guards.mjs';

const example = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(example.exampleOnly, true, '示例必须明确标为禁止推荐');
assert.ok(example.picks.length && Array.isArray(example.screening), '缺少候选示例或筛查记录');
for (const pick of example.picks) {
  assert.ok(example.screening.some((entry) => entry.matchNumStr === pick.matchNumStr &&
    entry.stage === 'deep-reviewed' && entry.reason));
  assert.ok(Number.isFinite(pick.dev) && pick.evidence.some((item) => item.role === 'primary' &&
    item.factId && item.eventKey && item.text && item.url && item.review?.status === 'confirmed' && item.review.by &&
    timestamp(item.publishedAt) <= timestamp(item.review.at)));
  const review = pick.review;
  assert.equal(review.pool, pick.pool);
  assert.equal(review.pick, pick.pick);
  assert.equal(review.strategy, example.strategy);
  assert.equal(review.status, 'approved');
  assert.ok(review.by && review.lessonDigest && review.factsHash && review.artifactHash && review.signature);
  assert.ok(review.counterevidence?.sources.length);
  for (const fact of pick.evidence) assert.ok(review.factIds.includes(fact.factId) && timestamp(fact.review.at) <= timestamp(review.at));
}
NODE

STAGE="$(mktemp -d "$SCRIPT_DIR/.pack-XXXXXX")"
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
node "$STAGE/verified/$SKILL_NAME/scripts/sporttery_2c1.mjs" >/dev/null
mv -f "$ARCHIVE" "$ZIP_FILE"
echo "已生成并校验: $ZIP_FILE"
echo "技能: $SKILL_NAME v${SKILL_VERSION}｜白名单文件: ${#INCLUDES[@]} 个｜参考文档: ${#REFS[@]} 个｜教训与说明: ${#LESSONS[@]} 个"
