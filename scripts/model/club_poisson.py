#!/usr/bin/env python
"""俱乐部泊松锚：联赛攻防基准 × 状态指数 → λ → 泊松网格（1X2 / 净胜球 / 让球线覆盖）。

λ 公式改编自 MattCheng23/football-analysis（代码 MIT License, Copyright (c) 2026 MattCheng23）
的 `05_模型代码/预测工具/poisson_predict.py`（V10.36），含署名保留：

    λ_home = 基准hg × 主场系数 × damp(主队主场进攻指数) × damp(客队客场防守指数) (+伤停修正，本桥接未启用)
    λ_away = 基准ag × damp(客队客场进攻指数) × damp(主队主场防守指数) (+伤停修正，本桥接未启用)
    damp(x) = clamp(1 + 0.6 × (x − 1), 0.5, 1.8)   # 60% 吸收阻尼，防近期爆表；λ 限幅 [0.3, 4.5]

数据来源与许可（运行时抓取 + 本地缓存，**不入库不分发**——上游内容材料许可为
"保留所有权利，欢迎学习与引用（注明来源）"，仅按引用方式使用并在此署名）：
  - 联赛攻防基准 JSON / 联赛xG基准 JSON：MattCheng23/football-analysis `01_当前模型/`
  - PARAMS 兜底参数表：改编自同仓库 MIT 代码（poisson_predict.py V10.35 联赛参数）

状态指数：xG 基准的每队 主场/客场 场均进失球 ÷ 联赛基准 hg/ag（英文名，经 clubs_zh2en.json
反查）。xG 基准缺失 / 队名未收录 / 数据过期（>XG_MAX_AGE_DAYS）→ 该场退化为纯联赛基准锚
（无状态调整），在 notes 里显式标注——绝不静默假装有状态。
"""
import json
import math
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

XG_FRESH_DAYS = 30         # xG 快照比业务日新于该天数 → 状态指数全额生效
XG_MAX_AGE_DAYS = 120      # 超过该天数 → 状态指数停用（退化为纯基准锚，low 置信只作研究参考）
CACHE_TTL_DAYS = 7         # 缓存有效期（过期后仍可用作抓取失败时的兜底，最多再用 30 天）
CACHE_HARD_DAYS = 30

UPSTREAM_BASE = "https://raw.githubusercontent.com/MattCheng23/football-analysis/main"
MIRRORS = ["", "https://gh-proxy.com/"]
LEAGUE_BASE_FILE = "01_当前模型/联赛攻防基准_20260816.json"
XG_FILE = "01_当前模型/联赛xG基准_20260914.json"
XG_DATA_DATE = "2026-09-14"  # 与 XG_FILE 文件名日期一致（状态数据的快照时点）

# PARAMS 兜底（改编自上游 MIT 代码 poisson_predict.py；无攻防基准 JSON 时的近似参数）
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
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


def _fetch_url(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_or_cache(candidates, cache_name, what):
    """按候选 URL 顺序抓取（直连 → 镜像）；失败回退缓存；全部失败返回 None。
    环境变量 HTTPS_PROXY/HTTP_PROXY 会被 urllib 自动采用（需要代理时先设置再运行 model）。"""
    cache = os.path.join(os.getcwd(), cache_name)
    for url in candidates:
        try:
            data = _fetch_url(url)
            with open(cache, "w", encoding="utf-8") as f:
                json.dump({"fetchedAt": beijing_today(), "data": data}, f, ensure_ascii=False)
            return data, "fetched"
        except Exception as e:
            print(f"  抓取失败 {what}（{url[:60]}…）：{e}", file=sys.stderr)
    if os.path.exists(cache):
        try:
            doc = json.load(open(cache, encoding="utf-8"))
            age = (datetime.now() - datetime.strptime(doc["fetchedAt"], "%Y-%m-%d")).days
            if age <= CACHE_HARD_DAYS:
                return doc["data"], f"cache({doc['fetchedAt']})"
        except Exception:
            pass
    return None, None


def load_league_base(offline=False):
    """返回 (base_dict 或 None, source 描述)。base[league] = {hg, ag, ...}；缺失联赛走 PARAMS。"""
    if offline:
        return None, "offline"
    urls = [
        m + UPSTREAM_BASE + "/" + urllib.parse.quote(LEAGUE_BASE_FILE)
        for m in MIRRORS
    ]
    data, src = fetch_or_cache(urls, "sporttery-league-base-cache.json", "联赛攻防基准")
    return data, src


def load_xg_base(offline=False):
    """返回 (xg_dict 或 None, source 描述)。xg[leagueEn]['teams'][teamEn] = 状态数据。"""
    if offline:
        return None, "offline"
    urls = [
        m + UPSTREAM_BASE + "/" + urllib.parse.quote(XG_FILE)
        for m in MIRRORS
    ]
    data, src = fetch_or_cache(urls, "sporttery-xg-base-cache.json", "联赛xG基准")
    return data, src


def league_params(base, base_key):
    """联赛基准四值 hg/ha/ag/aa + 主场系数 + 平局参考率。基准 JSON 缺该联赛 → PARAMS 近似。"""
    p = PARAMS.get(base_key, {})
    b = (base or {}).get(base_key)
    if b and all(b.get(k) for k in ("hg", "ag")):
        hg, ag = float(b["hg"]), float(b["ag"])
        src = "基准JSON"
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


def staleness_factor(age_days):
    """状态时效收缩系数：快照越旧状态权重越低（新 ≤30 天全额；线性衰减；>120 天 0）。
    与技能的 λ 收缩同一哲学——过期状态是噪声不是边际，权重必须随证据时效衰减。"""
    if age_days is None:
        return 0.0
    if age_days <= XG_FRESH_DAYS:
        return 1.0
    if age_days >= XG_MAX_AGE_DAYS:
        return 0.0
    span = XG_MAX_AGE_DAYS - XG_FRESH_DAYS
    return max(0.0, min(1.0, (XG_MAX_AGE_DAYS - age_days) / span))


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


def build_club_entry(req, meta, base, xg, xg_src, clubs_map, business_date, out_name):
    """为一场俱乐部赛事构建泊松锚条目。meta = leagues_zh2en.json 的 club 段配置。"""
    num = req.get("matchNumStr")
    home_zh, away_zh = req.get("home"), req.get("away")
    base_key = meta.get("base")
    lp = league_params(base, base_key)
    notes = []
    if lp["src"] == "内置近似参数":
        notes.append(f"联赛「{base_key}」无攻防基准 JSON → 使用内置近似参数（准确性较低）")

    home_en = clubs_map.get(home_zh)
    away_en = clubs_map.get(away_zh)
    xg_league = (xg or {}).get(meta.get("xg") or "") or None
    xg_age = None
    if xg_src and business_date:
        try:
            xg_age = (datetime.strptime(business_date, "%Y-%m-%d") - datetime.strptime(XG_DATA_DATE, "%Y-%m-%d")).days
        except ValueError:
            xg_age = None

    unmapped = [zh for zh, en in ((home_zh, home_en), (away_zh, away_en)) if not en]
    if unmapped:
        notes.append(f"队名映射缺失（{'、'.join(unmapped)}——译名未收录或升降级新队）→ 按联赛基准")
    if meta.get("xg") and not xg_league:
        notes.append(f"联赛「{base_key}」无 xG 基准（{meta.get('xg')}）→ 纯联赛基准锚")

    f = staleness_factor(xg_age if xg_league else None)
    if xg_league and xg_age is not None and f < 1 and f > 0:
        notes.append(f"状态时效收缩：xG 快照（{XG_DATA_DATE}）距今 {xg_age} 天，状态权重 ×{f:.2f}")

    # 状态指数判定：联赛有 xG 基准 → 两队已映射且在快照内 → 时效收缩后权重 > 0
    h_idx = a_idx = None
    if xg_league and not unmapped and f > 0:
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
        d_eff = (lambda x: x if f >= 1 else 1 + f * (x - 1))  # 状态时效收缩：damp 偏离 1.0 的部分按 f 缩放
        lam_h = lp["hg"] * lp["home"] * d_eff(damp(h_idx["atk"])) * d_eff(damp(a_idx["def"]))
        lam_a = lp["ag"] * d_eff(damp(a_idx["atk"])) * d_eff(damp(h_idx["def"]))
        status_label = "含状态" if f >= 1 else f"含状态(时效收缩×{f:.2f})"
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
        # 保守置信：只有「基准JSON + 双方状态指数齐全」的泊松锚可作为 evidence（≤4pp 保守上限照旧）；
        # 纯基准/近似参数/映射缺失 → low（calc 拒收为 evidence），仍完整展示供研究参考
        "confidence": "ok" if (h_idx and a_idx and lp["src"] == "基准JSON") else "low",
        "notes": notes,
        "evidenceText": ev,
    }
    return entry
