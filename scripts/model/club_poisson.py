#!/usr/bin/env python
"""俱乐部泊松锚：联赛攻防基准 × 状态指数 → λ → 泊松网格（1X2 / 净胜球 / 让球线覆盖）。

λ 公式改编自 MattCheng23/football-analysis（代码 MIT License, Copyright (c) 2026 MattCheng23）
的 `05_模型代码/预测工具/poisson_predict.py`（V10.36），含署名保留：

    λ_home = 基准hg × 主场系数 × damp(主队主场进攻指数) × damp(客队客场防守指数) (+伤停修正，本桥接未启用)
    λ_away = 基准ag × damp(客队客场进攻指数) × damp(主队主场防守指数) (+伤停修正，本桥接未启用)
    damp(x) = clamp(1 + 0.6 × (x − 1), 0.5, 1.8)   # 60% 吸收阻尼，防近期爆表；λ 限幅 [0.3, 4.5]

数据来源（**内置快照**，见 baseline/BASELINE.md；v1.21.0 起不再联网抓取、不随时间收缩——
状态指数永远按快照数据全额使用）：
  - baseline/league-base-20260816.json：联赛攻防基准（上游内容材料，保留所有权利，引用须注明来源）
  - baseline/league-xg-20260914.json：联赛xG基准（同上），每队主/客场场均进失 → 状态指数
  - 兜底：基准 JSON 缺某联赛 → 内置近似参数（PARAMS，改编自上游 MIT 代码）

状态指数：快照的每队 主场/客场 场均进失球 ÷ 联赛基准 hg/ag（英文名，经 clubs_zh2en.json
反查）。快照缺失 / 队名未收录 → 该场退化为纯联赛基准锚（低置信，不得作为 evidence）——
绝不静默假装有状态。
"""
import json
import math
import os
import sys
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent
BASELINE_DIR = BRIDGE_DIR / "baseline"

# 内置快照（更新方法见 baseline/BASELINE.md）
LEAGUE_BASE_FILE = "league-base-20260816.json"
XG_FILE = "league-xg-20260914.json"
XG_DATA_DATE = "2026-09-14"  # 状态数据快照时点（信息展示用，不做时效收缩）

# PARAMS 兜底（改编自上游 MIT 代码 poisson_predict.py；攻防基准快照缺该联赛时的近似参数）
PARAMS = {
    "韩职": {"avg": 2.33, "draw": 0.32, "ou": 2.5, "home": 0.65},
    "巴甲": {"avg": 2.61, "draw": 0.30, "ou": 2.5, "home": 0.95},
    "瑞超": {"avg": 3.07, "draw": 0.25, "ou": 3.0, "home": 0.75},
    "挪超": {"avg": 2.98, "draw": 0.18, "ou": 3.0, "home": 0.85},
    "芬超": {"avg": 2.65, "draw": 0.28, "ou": 2.5, "home": 0.95},
    "美职联": {"avg": 3.24, "draw": 0.25, "ou": 3.0, "home": 0.95},
    "日职": {"avg": 2.90, "draw": 0.25, "ou": 3.0, "home": 0.85},
    "英冠": {"avg": 2.61, "draw": 0.26, "ou": 2.5, "home": 0.80},
    "英超": {"avg": 2.80, "draw": 0.27, "ou": 2.75, "home": 0.85},
    "西甲": {"avg": 2.70, "draw": 0.24, "ou": 2.5, "home": 0.95},
    "德甲": {"avg": 3.20, "draw": 0.25, "ou": 3.25, "home": 0.85},
    "意甲": {"avg": 2.45, "draw": 0.26, "ou": 2.5, "home": 0.85},
    "法甲": {"avg": 2.80, "draw": 0.25, "ou": 2.75, "home": 0.90},
    "荷甲": {"avg": 3.18, "draw": 0.26, "ou": 3.25, "home": 0.85},
    "葡超": {"avg": 2.68, "draw": 0.27, "ou": 2.75, "home": 0.85},
    "欧冠资格赛": {"avg": 2.80, "draw": 0.25, "ou": 2.5, "home": 0.85},
    "欧罗巴资格赛": {"avg": 2.30, "draw": 0.25, "ou": 2.5, "home": 0.70},
    "欧冠": {"avg": 3.00, "draw": 0.28, "ou": 3.0, "home": 0.85},
}


def beijing_today():
    from datetime import datetime, timedelta, timezone
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


def _load_snapshot(name, what):
    path = BASELINE_DIR / name
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"内置基准缺失 {what}（{path}）：{e}", file=sys.stderr)
        return None


def load_league_base():
    """返回 (base_dict 或 None, source 描述)。base[league] = {hg, ag, ...}；缺失联赛走 PARAMS。"""
    data = _load_snapshot(LEAGUE_BASE_FILE, "联赛攻防基准")
    return data, ("内置快照(20260816)" if data else None)


def load_xg_base():
    """返回 (xg_dict 或 None, source 描述)。xg[leagueEn]['teams'][teamEn] = 状态数据。"""
    data = _load_snapshot(XG_FILE, "联赛xG基准")
    return data, ("内置快照(20260914)" if data else None)


def league_params(base, base_key):
    """联赛基准四值 hg/ha/ag/aa + 主场系数 + 平局参考率。基准快照缺该联赛 → PARAMS 近似。"""
    p = PARAMS.get(base_key, {})
    b = (base or {}).get(base_key)
    if b and all(b.get(k) for k in ("hg", "ag")):
        hg, ag = float(b["hg"]), float(b["ag"])
        src = "基准快照"
    else:
        avg = p.get("avg", 2.6)
        hg = ag = avg / 2
        src = "内置近似参数"
    return {"hg": hg, "ag": ag, "home": p.get("home", 0.85), "draw": p.get("draw", 0.26),
            "ou": p.get("ou"), "src": src}


def damp(x):
    """60% 吸收阻尼 + 限幅（上游 V10.36 原式）。"""
    v = 1 + 0.6 * (x - 1)
    return max(0.5, min(1.8, v))


def score_grid(lam_h, lam_a, max_goals=12):
    """独立泊松比分网格 → (margin 分布, 比分概率表, 1X2)。"""
    ph = [math.exp(-lam_h) * lam_h ** k / math.factorial(k) for k in range(max_goals + 1)]
    pa = [math.exp(-lam_a) * lam_a ** k / math.factorial(k) for k in range(max_goals + 1)]
    ph = [x / sum(ph) for x in ph]
    pa = [x / sum(pa) for x in pa]
    margin = {m: 0.0 for m in range(-max_goals, max_goals + 1)}
    scores = {}
    for a in range(max_goals + 1):
        for h in range(max_goals + 1):
            pr = ph[h] * pa[a]
            m = h - a
            if -max_goals <= m <= max_goals:
                margin[m] += pr
            scores[f"{h}-{a}"] = pr
    total = sum(margin.values())
    margin = {k: v / total for k, v in margin.items()}
    st = sum(scores.values())
    scores = {k: v / st for k, v in scores.items()}
    p_home = sum(v for k, v in margin.items() if k > 0)
    p_draw = margin.get(0, 0.0)
    p_away = sum(v for k, v in margin.items() if k < 0)
    return margin, scores, {"h": p_home, "d": p_draw, "a": p_away}


def hhad_coverage(margin, goal_line):
    """让球线覆盖概率（竞彩口径，负值=主让）。主队方向按 M + goalLine 符号判定。"""
    if goal_line is None:
        return None
    g = int(goal_line)
    return {
        "homeCover": sum(v for k, v in margin.items() if k + g > 0),
        "push": margin.get(-g, 0.0),
        "awayCover": sum(v for k, v in margin.items() if k + g < 0),
    }


def margin_refs(margin):
    return {
        "pHomeWin2Plus": sum(v for k, v in margin.items() if k >= 2),
        "pHomeWinExactly1": margin.get(1, 0.0),
        "pHomeNoLose": sum(v for k, v in margin.items() if k >= 0),
        "pAwayNoLose": sum(v for k, v in margin.items() if k <= 0),
    }


def build_club_entry(req, meta, base, xg, clubs_map, business_date, out_name):
    """为一场俱乐部赛事构建泊松锚条目。meta = leagues_zh2en.json 的 club 段配置。"""
    num = req.get("matchNumStr")
    home_zh, away_zh = req.get("home"), req.get("away")
    base_key = meta.get("base")
    lp = league_params(base, base_key)
    notes = []
    if lp["src"] == "内置近似参数":
        notes.append(f"联赛「{base_key}」无攻防基准快照 → 使用内置近似参数（准确性较低）")

    home_en = clubs_map.get(home_zh)
    away_en = clubs_map.get(away_zh)
    xg_league = (xg or {}).get(meta.get("xg") or "") or None
    unmapped = [zh for zh, en in ((home_zh, home_en), (away_zh, away_en)) if not en]
    if unmapped:
        notes.append(f"队名映射缺失（{'、'.join(unmapped)}——译名未收录或升降级新队）→ 按联赛基准")
    if meta.get("xg") and not xg_league:
        notes.append(f"联赛「{base_key}」无 xG 基准快照（{meta.get('xg')}）→ 纯联赛基准锚")

    # 状态指数：两队均已映射且在快照内 → 按快照数据全额使用（不随时间收缩）
    h_idx = a_idx = None
    if xg_league and not unmapped:
        th = (xg_league.get("teams") or {}).get(home_en)
        ta = (xg_league.get("teams") or {}).get(away_en)
        if th and ta and th.get("主场场均进") is not None and ta.get("客场场均进") is not None:
            h_idx = {
                "atk": float(th["主场场均进"]) / lp["hg"],
                "def": float(th["主场场均失"]) / lp["ag"],
            }
            a_idx = {
                "atk": float(ta["客场场均进"]) / lp["ag"],
                "def": float(ta["客场场均失"]) / lp["hg"],
            }
        else:
            notes.append("状态数据字段缺失（快照不含两队完整主/客场场均进失）→ 按联赛基准")

    if h_idx and a_idx:
        lam_h = lp["hg"] * lp["home"] * damp(h_idx["atk"]) * damp(a_idx["def"])
        lam_a = lp["ag"] * damp(a_idx["atk"]) * damp(h_idx["def"])
        status_label = "含状态"
    else:
        lam_h = lp["hg"] * lp["home"]
        lam_a = lp["ag"]
        status_label = "纯基准"
    lam_h = max(0.3, min(4.5, lam_h))
    lam_a = max(0.3, min(4.5, lam_a))

    margin, scores, p_model = score_grid(lam_h, lam_a)
    refs = margin_refs(margin)
    line = req.get("goalLine")
    try:
        line = None if line is None else float(line)
    except (TypeError, ValueError):
        line = None
    hgrid = hhad_coverage(margin, line)

    p_mkt = req.get("pMkt") or None
    divergence = None
    if p_mkt:
        div = {k: round((p_model[k] - p_mkt[k]) * 100, 1) for k in ("h", "d", "a") if p_mkt.get(k) is not None}
        divergence = {"byDir": div, "maxAbs": max((abs(v) for v in div.values()), default=0.0)}
    divergent = bool(divergence and divergence["maxAbs"] >= float(req.get("divergencePp") or 8))

    pct_s = lambda p: f"{p * 100:.1f}"
    top3 = [k for k, _ in sorted(scores.items(), key=lambda kv: -kv[1])[:3]]
    ev = (
        f"[数据] {beijing_today()} 模型锚(泊松·俱乐部)：{home_zh} vs {away_zh} "
        f"模型胜平负 {pct_s(p_model['h'])}/{pct_s(p_model['d'])}/{pct_s(p_model['a'])}%"
    )
    if p_mkt:
        ev += (f" vs 市场公允 {pct_s(p_mkt['h'])}/{pct_s(p_mkt['d'])}/{pct_s(p_mkt['a'])}%，"
               f"最大分歧 {divergence['maxAbs']:+.1f}pp")
    else:
        ev += "（市场公允缺失）"
    ev += (f"；λ 主 {lam_h:.2f}-客 {lam_a:.2f}（{status_label}），"
           f"参考 主赢2+ {pct_s(refs['pHomeWin2Plus'])}%/恰赢1 {pct_s(refs['pHomeWinExactly1'])}%"
           f"/比分TOP3 {'/'.join(top3)}")
    if hgrid:
        ev += f"；让球{line:+g}模型覆盖 胜{pct_s(hgrid['homeCover'])}%/平{pct_s(hgrid['push'])}%/负{pct_s(hgrid['awayCover'])}%"
    ev += f" model://{os.path.basename(out_name)}#{num}"

    entry = {
        "matchNumStr": num,
        "kind": "poisson-club",
        "home": home_zh, "away": away_zh,
        "league": req.get("league"),
        "baseKey": base_key,
        "goalLine": line,
        "pModel": {k: round(v, 4) for k, v in p_model.items()},
        "pMkt": {k: round(v, 4) for k, v in p_mkt.items()} if p_mkt else None,
        "divergence": divergence,
        "divergent": divergent,
        "lambda": {"home": round(lam_h, 3), "away": round(lam_a, 3), "status": status_label,
                   "baseSrc": lp["src"], "drawRef": lp["draw"]},
        "expGoals": {"home": round(lam_h, 3), "away": round(lam_a, 3)},
        "scoreTop3": top3,
        "marginRefs": {k: round(v, 4) for k, v in refs.items()},
        "hhadGrid": {k: round(v, 4) for k, v in hgrid.items()} if hgrid else None,
        # 保守置信：只有「攻防基准快照 + 双方状态指数齐全」的泊松锚可作为 evidence
        # （≤4pp 保守上限照旧）；纯基准/近似参数/映射缺失 → 低置信，calc 拒收，仅研究参考
        "confidence": "ok" if (h_idx and a_idx and lp["src"] == "基准快照") else "low",
        "notes": notes,
        "evidenceText": ev,
    }
    return entry
