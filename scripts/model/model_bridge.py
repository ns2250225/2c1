#!/usr/bin/env python
"""竞彩 2串1 · 俱乐部泊松模型锚桥接（纯 Python 标准库，无第三方依赖）。

由 scripts/sporttery_2c1.mjs 的 model 子命令调用（python -I 运行）：
  - stdin  读请求 JSON（businessDate / divergencePp / matches[]，matches 由 mjs
    从 fetch 数据里筛出俱乐部白名单联赛场次并附带市场公允概率 pMkt）
  - stdout 只写结果 JSON（诊断信息全部走 stderr，mjs 解析 stdout）

职责：
  1. 竞彩俱乐部中文名 → 上游 xG 基准英文名（clubs_zh2en.json，精确匹配）；
     映射不到的场次退化为纯联赛基准锚并显式标注（低置信，不得作为 evidence）。
  2. λ 与泊松网格计算在 club_poisson.py（λ 公式改编自
     MattCheng23/football-analysis 的 MIT 代码 poisson_predict.py V10.36，含署名）。
  3. 联赛攻防基准 / 联赛xG基准为上游内容材料（保留所有权利）——运行时抓取
     （直连 → gh-proxy 镜像）+ 本地缓存 + 报告内署名，不入库不分发；全部失败时
     退化为 MIT 的内置近似参数（标注，低置信）。
  4. 状态时效收缩：xG 快照越旧状态权重越线性衰减（≤30 天全额 → 120 天停用）——
     过期状态是噪声不是边际。
  5. 为每场生成一条规范证据行（evidenceText）。引用模型锚必须逐字复制该行，
     calc 会做字节级比对 + model:// 引用解析，任何改动都会被拒收。
"""
import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent

CLUBS_MAP_FILE = BRIDGE_DIR / "clubs_zh2en.json"
LEAGUES_MAP_FILE = BRIDGE_DIR / "leagues_zh2en.json"

sys.path.insert(0, str(BRIDGE_DIR))
import club_poisson  # noqa: E402

try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def beijing_today():
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


def log(msg):
    sys.stderr.write(msg + "\n")


def load_json_map(path):
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception as e:
        raise RuntimeError(f"映射表读取失败（{path}）：{e}")
    return {k: v for k, v in raw.items() if not k.startswith("_")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="报告输出路径（model:// 引用用其文件名）")
    ap.add_argument("--divergence-pp", type=float, default=8.0)
    ap.add_argument("--offline", action="store_true", help="跳过基准数据抓取（仅用缓存/内置近似参数，测试用）")
    args = ap.parse_args()

    try:
        req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except Exception as e:
        log(f"请求 JSON 解析失败：{e}")
        sys.exit(2)

    business_date = str(req.get("businessDate") or beijing_today())
    clubs_map = load_json_map(CLUBS_MAP_FILE)
    leagues_map = load_json_map(LEAGUES_MAP_FILE)

    log(f"俱乐部泊松锚：联赛配置 {len(leagues_map)} 条｜队名映射 {len(clubs_map)} 条")
    base, base_src = club_poisson.load_league_base(offline=args.offline)
    xg, xg_src = club_poisson.load_xg_base(offline=args.offline)
    log(f"基准数据：攻防基准 {base_src or '不可用（内置近似参数）'}｜xG基准 {xg_src or '不可用（纯基准锚）'}（快照 {club_poisson.XG_DATA_DATE}）")

    out_matches = {}
    skipped = []
    errors = []
    for m in req.get("matches") or []:
        num = m.get("matchNumStr")
        meta = leagues_map.get(m.get("league") or "") or {}
        if not meta.get("base"):
            skipped.append({
                "matchNumStr": num, "home": m.get("home"), "away": m.get("away"),
                "reason": f"联赛「{m.get('league')}」无攻防基准配置 → 不做模型锚",
            })
            continue
        try:
            out_matches[num] = club_poisson.build_club_entry(
                m, meta, base, xg, xg_src, clubs_map, business_date, args.out
            )
        except Exception as e:
            errors.append({"matchNumStr": num, "error": f"{type(e).__name__}: {e}"})

    report = {
        "generatedAt": f"{beijing_today()} {datetime.now(timezone(timedelta(hours=8))).strftime('%H:%M')}",
        "businessDate": business_date,
        "divergencePp": float(req.get("divergencePp") or 8.0),
        "kinds": ["poisson-club"],
        "dataSources": {
            "baseSource": base_src or "unavailable",
            "xgSource": xg_src or "unavailable",
            "xgDataDate": club_poisson.XG_DATA_DATE,
            "attribution": "联赛攻防基准/联赛xG基准 引自 MattCheng23/football-analysis（内容保留所有权利，运行时引用+署名，不入库）；λ公式与参数改编自其 MIT 代码 poisson_predict.py V10.36",
        },
        "gridNote": "独立泊松近似（无 Dixon-Coles 修正、无伤停输入），净胜球/大小球参考为粗粒度参考",
        "matches": out_matches,
        "skipped": skipped,
        "errors": errors,
    }
    sys.stdout.buffer.write(json.dumps(report, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    main()
