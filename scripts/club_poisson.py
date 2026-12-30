#!/usr/bin/env python
"""俱乐部泊松锚：联赛攻防基准 × 状态指数 → λ → （有界 Dixon-Coles ρ 修正的）比分网格（1X2 / 净胜球 / 让球线覆盖）。

λ 公式改编自 MattCheng23/football-analysis（代码 MIT License, Copyright (c) 2026 MattCheng23）
的 `05_模型代码/预测工具/poisson_predict.py`（V10.36），含署名保留：

    λ_home = 基准hg × 主场系数 × damp(主队主场进攻指数) × damp(客队客场防守指数) (+伤停修正，本桥接未启用)
    λ_away = 基准ag × damp(客队客场进攻指数) × damp(主队主场防守指数) (+伤停修正，本桥接未启用)
    damp(x) = clamp(1 + 0.6 × (x − 1), 0.5, 1.8)   # 60% 吸收阻尼，防近期爆表；λ 限幅 [0.3, 4.5]

低比分修正（v1.27.0）：独立泊松低估 0-0/1-1 等低比分相关性，按 Dixon-Coles（1997）τ 因子
对 0-0/1-0/0-1/1-1 四格修正。ρ 估计思路改编自本地参考项目 football-quant-v3 的
core/dynamic_rho_model.py：基线 −0.08，按市场总球线 / 总 λ / 市场平局公允 / 深热门上下浮动，
最终 clamp [−0.18, +0.035]（2c1 无阵容/天气上下文，不引入 zero-inflation，τ 下限 0.05）。
模型锚 ≤4pp 上限与低置信三级规则不变。

数据来源（v1.22.0 起状态数据**每次运行实时采集**，fotmob_collect.py 按上游采集方案
「方案 A」抓 FotMob 联赛赛果 SSR 页，算每队联赛内近 5 主/客场场均进失——与上游
team_form.py 同口径）：
  ① 实时采集成功（双侧样本 ≥2）→ 含状态·实时（唯一可作 evidence 的口径）
  ② 实时采集失败/队名未命中/样本不足 → 回退**内置xG快照**（league-xg-20260914.json，
     数据已过期 → 低置信，仅研究参考）
  ③ 无任何状态数据 → 纯联赛基准锚（低置信）
  - 联赛攻防基准 = 内置快照 league-base-20260816.json（上游内容材料，保留所有权利，
    引用须注明来源）；快照缺某联赛 → 内置近似参数（PARAMS，改编自上游 MIT 代码）→ 低置信

状态指数：实时 form 的场均进失 ÷ 联赛基准 hg/ag（英文名经 clubs_zh2en.json 反查，
与 FotMob 联赛页球队键全量核对一致）。快照回退/纯基准绝不冒充实时——标签逐场显式。
"""
import json
import math
import os
import sys
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent
# 快照与脚本同目录（技能包两级目录约束，scripts/ 下不得再嵌套子目录）
BASELINE_DIR = BRIDGE_DIR

# 内置基准/回退快照（更新方法见 scripts/BASELINE.md）
LEAGUE_BASE_FILE = "league-base-20260816.json"
XG_FILE = "league-xg-20260914.json"
XG_DATA_DATE = "2026-09-14"  # 回退快照时点（低置信标注用）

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
    """返回 (xg_dict 或 None, source 描述)。xg[leagueEn]['teams'][teamEn] = 状态数据（仅回退用）。"""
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


# Dixon-Coles ρ 限幅（与 football-quant-v3 dynamic_rho_model 同界）
RHO_MIN, RHO_MAX = -0.18, 0.035


def estimate_rho(lam_h, lam_a, lp, p_mkt):
    """有界 Dixon-Coles ρ 估计（思路改编自 football-quant-v3 core/dynamic_rho_model.py）。

    基线 −0.08；浮动项（2c1 可用数据）：市场总球线 lp["ou"]、总 λ、市场平局公允、深热门。
    返回 (rho, components, notes)；ρ>0 → 0-0/1-1 抑制、1-0/0-1 抬升（低比分保护减弱）。
    """
    rho = -0.08
    components = {"base": rho}
    notes = []

    def _f(x):
        try:
            return float(x) if x is not None else None
        except (TypeError, ValueError):
            return None

    ou = _f((lp or {}).get("ou"))
    if ou is not None:
        if ou <= 2.35:
            rho -= 0.030
            components["market_low_total"] = -0.030
            notes.append(f"市场总球线 {ou:g} 偏低 → 低比分保护增强")
        elif ou >= 3.10:
            rho += 0.020
            components["market_high_total"] = 0.020
            notes.append(f"市场总球线 {ou:g} 偏高 → 低比分保护减弱")

    total = lam_h + lam_a
    if total <= 2.15:
        rho -= 0.018
        components["lambda_low_total"] = -0.018
    elif total >= 3.05:
        rho += 0.018
        components["lambda_high_total"] = 0.018

    p_mkt = p_mkt or {}
    draw = _f(p_mkt.get("d"))
    if draw is not None and draw <= 0.22:
        rho += 0.020
        components["market_low_draw"] = 0.020
        notes.append(f"市场平局公允 {draw * 100:.1f}% 偏低 → 低比分保护减弱")

    fav = max(_f(p_mkt.get("h")) or 0.0, _f(p_mkt.get("a")) or 0.0)
    if fav >= 0.70:
        rho += 0.020
        components["deep_favorite_market"] = 0.020
        notes.append(f"市场深热门（公允 {fav * 100:.1f}%）→ 低比分保护减弱")

    rho = round(max(RHO_MIN, min(RHO_MAX, rho)), 4)
    components["final"] = rho
    return rho, components, notes


def dc_tau(h, a, lam_h, lam_a, rho):
    """Dixon-Coles（1997）低比分 τ 修正：仅 0-0/1-0/0-1/1-1 四格，τ 下限 0.05 防爆。"""
    if h == 0 and a == 0:
        t = 1 - lam_h * lam_a * rho
    elif h == 1 and a == 1:
        t = 1 - rho
    elif h == 0 and a == 1:
        t = 1 + lam_h * rho
    elif h == 1 and a == 0:
        t = 1 + lam_a * rho
    else:
        return 1.0
    return max(0.05, t)


def score_grid(lam_h, lam_a, max_goals=12, rho=0.0):
    """比分网格（可选 Dixon-Coles ρ 低比分修正）→ (margin 分布, 比分概率表, 1X2)。"""
    ph = [math.exp(-lam_h) * lam_h ** k / math.factorial(k) for k in range(max_goals + 1)]
    pa = [math.exp(-lam_a) * lam_a ** k / math.factorial(k) for k in range(max_goals + 1)]
    ph = [x / sum(ph) for x in ph]
    pa = [x / sum(pa) for x in pa]
    margin = {m: 0.0 for m in range(-max_goals, max_goals + 1)}
    scores = {}
    for a in range(max_goals + 1):
        for h in range(max_goals + 1):
            pr = ph[h] * pa[a] * (dc_tau(h, a, lam_h, lam_a, rho) if rho else 1.0)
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


def indices_from_form(form, lp):
    """状态指数（与上游 poisson_predict.py 同式）：form = {"home": {"gf","ga"}, "away": {...}}。"""
    return {
        "h": {"atk": form["home"]["gf"] / lp["hg"], "def": form["home"]["ga"] / lp["ag"]},
        "a": {"atk": form["away"]["gf"] / lp["ag"], "def": form["away"]["ga"] / lp["hg"]},
    }


def build_club_entry(req, meta, base, xg, clubs_map, business_date, out_name, live, xg_data_date):
    """为一场俱乐部赛事构建泊松锚条目。meta = leagues_zh2en.json 的 club 段配置。

    live = {"ok": bool, "reason": str|None, "form": {"home","away"}|None, "leagueFetchedAt": str|None}
    ——由 model_bridge.py 解析实时采集结果后传入；本函数按 live.ok / xg 快照 / 纯基准三级定标签与置信。
    """
    num = req.get("matchNumStr")
    home_zh, away_zh = req.get("home"), req.get("away")
    base_key = meta.get("base")
    lp = league_params(base, base_key)
    notes = []
    if lp["src"] == "内置近似参数":
        notes.append(f"联赛「{base_key}」无攻防基准快照 → 使用内置近似参数（准确性较低）")

    # ---- 状态数据三级来源 ----
    h_idx = a_idx = None
    status_label = "纯基准"
    form_info = None
    if live.get("ok") and live.get("form"):
        idx = indices_from_form(live["form"], lp)
        h_idx, a_idx = idx["h"], idx["a"]
        status_label = "含状态·实时"
        form_info = {"source": "live",
                     "home": {**live["form"]["home"], "teamEn": live.get("homeEn")},
                     "away": {**live["form"]["away"], "teamEn": live.get("awayEn")},
                     "fetchedAt": live.get("leagueFetchedAt")}
    else:
        if live.get("reason"):
            notes.append(live["reason"])
        # 回退内置 xG 快照（数据已过期 → 低置信，绝不冒充实时）
        home_en, away_en = clubs_map.get(home_zh), clubs_map.get(away_zh)
        xg_league = (xg or {}).get(meta.get("xg") or "") or None
        if home_en and away_en and xg_league:
            th = (xg_league.get("teams") or {}).get(home_en)
            ta = (xg_league.get("teams") or {}).get(away_en)
            if th and ta and th.get("主场场均进") is not None and ta.get("客场场均进") is not None:
                idx = indices_from_form(
                    {"home": {"gf": float(th["主场场均进"]), "ga": float(th["主场场均失"])},
                     "away": {"gf": float(ta["客场场均进"]), "ga": float(ta["客场场均失"])}}, lp)
                h_idx, a_idx = idx["h"], idx["a"]
                status_label = f"含状态·快照回退({xg_data_date})"
                form_info = {"source": "snapshot", "snapshotDate": xg_data_date,
                             "home": {"gf": float(th["主场场均进"]), "ga": float(th["主场场均失"]), "teamEn": home_en},
                             "away": {"gf": float(ta["客场场均进"]), "ga": float(ta["客场场均失"]), "teamEn": away_en}}

    if h_idx and a_idx:
        lam_h = lp["hg"] * lp["home"] * damp(h_idx["atk"]) * damp(a_idx["def"])
        lam_a = lp["ag"] * damp(a_idx["atk"]) * damp(h_idx["def"])
    else:
        lam_h = lp["hg"] * lp["home"]
        lam_a = lp["ag"]
        if status_label == "纯基准":
            notes.append("无实时状态且无可用xG快照 → 纯联赛基准锚")
    lam_h = max(0.3, min(4.5, lam_h))
    lam_a = max(0.3, min(4.5, lam_a))

    p_mkt = req.get("pMkt") or None
    rho, rho_components, rho_notes = estimate_rho(lam_h, lam_a, lp, p_mkt)
    if rho_notes:
        notes.extend(rho_notes)
    margin, scores, p_model = score_grid(lam_h, lam_a, rho=rho)
    refs = margin_refs(margin)
    line = req.get("goalLine")
    try:
        line = None if line is None else float(line)
    except (TypeError, ValueError):
        line = None
    hgrid = hhad_coverage(margin, line)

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
    ev += (f"；λ 主 {lam_h:.2f}-客 {lam_a:.2f}（{status_label}），DC ρ {rho:+.3f}（低比分修正），"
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
        "rho": {"value": round(rho, 4), "clamp": [RHO_MIN, RHO_MAX], "components": rho_components},
        "expGoals": {"home": round(lam_h, 3), "away": round(lam_a, 3)},
        "scoreTop3": top3,
        "marginRefs": {k: round(v, 4) for k, v in refs.items()},
        "hhadGrid": {k: round(v, 4) for k, v in hgrid.items()} if hgrid else None,
        "form": form_info,
        # 保守置信：只有「攻防基准快照 + 实时状态双侧齐全」的泊松锚可作为 evidence
        # （≤4pp 保守上限照旧）；快照回退/纯基准/近似参数 → 低置信，calc 拒收，仅研究参考
        "confidence": "ok" if (status_label == "含状态·实时" and lp["src"] == "基准快照") else "low",
        "notes": notes,
        "evidenceText": ev,
    }
    return entry
