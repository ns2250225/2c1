#!/usr/bin/env python
"""竞彩 2串1 × Match_Prediction 国际赛模型锚桥接。

由 scripts/sporttery_2c1.mjs 的 model 子命令调用（python -I 运行）：
  - stdin  读请求 JSON（businessDate / divergencePp / matches[]，matches 由 mjs
    从 fetch 数据里筛出国际赛场次并附带市场公允概率 pMkt）
  - stdout 只写结果 JSON（诊断信息全部走 stderr，mjs 解析 stdout）

职责：
  1. 竞彩中文队名 → 数据集英文队名（teams_zh2en.json，精确匹配）；
     映射不到的场次直接进 unmapped 拒绝预测——上游 predict 对未知队名会静默
     用 Elo 1500 默认值，那是垃圾预测，绝不能让它流入 evidence。
  2. 调用上游 predict 的特征构建 + 随仓库分发的校准模型，得到模型 1X2 概率
     与期望进球；mcmc_ratings.parquet 为空（未跑过 MCMC 训练）时自动进入
     降级模式并在结果里显式标注。
  3. 期望进球 → 独立泊松网格 → 净胜球参考（主赢2+/恰赢1、实际让球线覆盖），
     给技能的「净胜球边际」类证据提供定量锚（粗粒度参考，不改任何封顶）。
  4. 模型概率 vs 市场公允概率的分歧（pp），超阈值的场次标 divergent——分歧是
     研究指引（值得深查"模型不知道的阵容/伤停新闻"），不是 evidence 本身。
  5. 为每场生成一条规范证据行（evidenceText）。引用模型锚必须逐字复制该行，
     calc 会做字节级比对 + model:// 引用解析，任何改动都会被拒收。
"""
import argparse
import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent
STALENESS_LIMIT_DAYS = 60  # 数据集截止早于业务日超过该天数 → evidenceValid=false，ML 模型证据整体失效

TEAM_MAP_FILE = BRIDGE_DIR / "teams_zh2en.json"
CLUBS_MAP_FILE = BRIDGE_DIR / "clubs_zh2en.json"
LEAGUES_MAP_FILE = BRIDGE_DIR / "leagues_zh2en.json"


def beijing_today():
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


# Windows 管道下 Python 默认用本地编码（GBK）编解码 stdio；-I 隔离模式忽略 PYTHONUTF8。
# 全部改走显式 UTF-8 字节流，保证跨平台行为一致（中文队名/证据行不被本地代码页破坏）
try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def log(msg):
    sys.stderr.write(msg + "\n")


def load_team_map():
    try:
        raw = json.loads(TEAM_MAP_FILE.read_text(encoding="utf-8"))
    except Exception as e:
        raise RuntimeError(f"队名映射表读取失败（{TEAM_MAP_FILE}）：{e}")
    return {k: v for k, v in raw.items() if not k.startswith("_")}


def load_club_maps():
    """返回 (俱乐部队名映射, 联赛配置字典)。俱乐部映射读取失败不阻塞国际赛锚。"""
    clubs, leagues = {}, {}
    try:
        raw = json.loads(CLUBS_MAP_FILE.read_text(encoding="utf-8"))
        clubs = {k: v for k, v in raw.items() if not k.startswith("_")}
    except Exception as e:
        log(f"俱乐部队名映射表读取失败（{CLUBS_MAP_FILE}）：{e} → 俱乐部锚全部退化为联赛基准")
    try:
        raw = json.loads(LEAGUES_MAP_FILE.read_text(encoding="utf-8"))
        leagues = {k: v for k, v in raw.items() if not k.startswith("_")}
    except Exception as e:
        log(f"联赛映射表读取失败（{LEAGUES_MAP_FILE}）：{e} → 俱乐部锚不可用")
    return clubs, leagues


def poisson_grid(lam_home, lam_away, max_goals=12):
    """独立泊松比分网格 → 净胜球分布。注意：未做 Dixon-Coles 修正，粗粒度参考。"""
    ph = [math.exp(-lam_home) * lam_home**k / math.factorial(k) for k in range(max_goals + 1)]
    pa = [math.exp(-lam_away) * lam_away**k / math.factorial(k) for k in range(max_goals + 1)]
    ph = [x / sum(ph) for x in ph]
    pa = [x / sum(pa) for x in pa]
    margin = {m: 0.0 for m in range(-max_goals, max_goals + 1)}
    for a in range(max_goals + 1):
        for h in range(max_goals + 1):
            m = h - a
            if -max_goals <= m <= max_goals:
                margin[m] += ph[h] * pa[a]
    total = sum(margin.values())
    return {k: v / total for k, v in margin.items()}


def margin_refs(margin):
    return {
        "pHomeWin2Plus": sum(v for k, v in margin.items() if k >= 2),
        "pHomeWinExactly1": margin.get(1, 0.0),
        "pHomeNoLose": sum(v for k, v in margin.items() if k >= 0),
        "pAwayNoLose": sum(v for k, v in margin.items() if k <= 0),
    }


def hhad_coverage(margin, goal_line):
    """让球线覆盖概率。goalLine 以竞彩口径（-1 = 主让1球）：主队方向按 M + goalLine 的符号判定。"""
    if goal_line is None:
        return None
    g = int(goal_line)
    home_cover = sum(v for k, v in margin.items() if k + g > 0)
    push = margin.get(-g, 0.0) if -max(margin.keys()) <= -g <= max(margin.keys()) else 0.0
    away_cover = sum(v for k, v in margin.items() if k + g < 0)
    return {"homeCover": home_cover, "push": push, "awayCover": away_cover}


def predict_one(ctx, home_en, away_en, tournament, neutral):
    """复用上游 predict 的特征构建与模型，elo/online 每进程只算一次。返回 (pModel dict, expGoals dict)。"""
    predict, results, ratings, elo, online, calibrated_clf, reg_home, reg_away, encoders = ctx
    row = predict.build_feature_row(home_en, away_en, tournament, neutral, results, ratings, elo, online)
    tier_encoder = encoders["categorical_encoders"]["tournament_tier"]
    tier_value = row["tournament_tier"].iloc[0]
    if tier_value not in set(tier_encoder.classes_):
        tier_value = tier_encoder.classes_[0]
    row["tournament_tier_enc"] = tier_encoder.transform([tier_value])[0]
    X = row[predict.FEATURE_COLS + ["tournament_tier_enc"]].copy()
    X["neutral"] = X["neutral"].astype(int)

    proba = calibrated_clf.predict_proba(X)[0]
    classes = list(encoders["result_encoder"].classes_)
    p_model = {
        "h": float(proba[classes.index("home_win")]),
        "d": float(proba[classes.index("draw")]),
        "a": float(proba[classes.index("away_win")]),
    }
    exp_goals = {
        "home": float(reg_home.predict(X)[0]),
        "away": float(reg_away.predict(X)[0]),
    }
    return p_model, exp_goals


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", default=os.environ.get("SPORTTERY_MODEL_DIR") or None)
    ap.add_argument("--out", required=True, help="报告输出路径（model:// 引用用其文件名）")
    ap.add_argument("--divergence-pp", type=float, default=8.0)
    ap.add_argument("--offline", action="store_true", help="跳过基准数据抓取（仅用缓存/内置近似参数，测试用）")
    args = ap.parse_args()

    if not args.model_dir:
        log("未提供模型目录：--model-dir 或环境变量 SPORTTERY_MODEL_DIR")
        sys.exit(2)
    model_dir = Path(args.model_dir).resolve()
    src = model_dir / "src"
    needed = [src / "predict.py", model_dir / "models" / "xgb_1x2_calibrated.joblib",
              model_dir / "data" / "processed" / "results_clean.parquet"]
    missing = [p for p in needed if not p.exists()]
    if missing:
        log("模型目录不完整，缺少：" + "；".join(str(p) for p in missing) +
            "（安装步骤见技能 references/model-guide.md）")
        sys.exit(2)

    try:
        sys.path.insert(0, str(src))
        import pandas as pd  # noqa: F401  (上游模块内部依赖，提前触发报错更友好)
        import predict
    except ImportError as e:
        log(f"模型依赖导入失败：{e}。请按技能 references/model-guide.md 安装推理依赖（pandas/xgboost/scikit-learn/joblib/pyarrow）。")
        sys.exit(2)

    try:
        req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except Exception as e:
        log(f"请求 JSON 解析失败：{e}")
        sys.exit(2)

    business_date = str(req.get("businessDate") or beijing_today())
    divergence_pp = float(req.get("divergencePp") or 8.0)
    team_map = load_team_map()
    clubs_map, leagues_map = load_club_maps()

    # 俱乐部泊松锚数据（联赛攻防基准 + 联赛xG基准）：运行时抓取 + 缓存，不入库（上游内容许可）
    club_base = club_xg = None
    base_src = xg_src = "off"
    club_matches = [m for m in (req.get("matches") or []) if (m.get("kind") == "club" or (m.get("kind") is None and (leagues_map.get(m.get("league") or "") or {}).get("kind") == "club"))]
    if club_matches:
        sys.path.insert(0, str(BRIDGE_DIR))
        import club_poisson
        club_base, base_src = club_poisson.load_league_base(offline=args.offline)
        club_xg, xg_src = club_poisson.load_xg_base(offline=args.offline)
        log(f"俱乐部基准：攻防基准 {base_src or '不可用'}｜xG基准 {xg_src or '不可用'}（{club_poisson.XG_DATA_DATE} 快照）")

    results = pd.read_parquet(model_dir / "data" / "processed" / "results_clean.parquet")
    ratings_path = model_dir / "data" / "processed" / "mcmc_ratings.parquet"
    if ratings_path.exists():
        ratings = pd.read_parquet(ratings_path)
    else:
        ratings = pd.DataFrame(columns=["team", "season", "mcmc_attack_mean", "mcmc_attack_sd",
                                        "mcmc_defense_mean", "mcmc_defense_sd"])
    ratings_mode = "mcmc" if len(ratings) else "degraded-no-mcmc"
    dataset_teams = set(results["home_team"]) | set(results["away_team"])
    cutoff = results["date"].max()
    cutoff_str = pd.Timestamp(cutoff).strftime("%Y-%m-%d")
    try:
        staleness_days = (datetime.strptime(business_date, "%Y-%m-%d") - datetime.strptime(cutoff_str, "%Y-%m-%d")).days
    except ValueError:
        staleness_days = None
    evidence_valid = staleness_days is not None and staleness_days <= STALENESS_LIMIT_DAYS

    log(f"加载模型：results {len(results)} 行（截至 {cutoff_str}）｜评级模式 {ratings_mode}｜队名映射 {len(team_map)} 条")
    elo = predict.latest_elo(results)
    online = predict.latest_online_rating(results)
    calibrated_clf, reg_home, reg_away, encoders = predict.load_models()
    ctx = (predict, results, ratings, elo, online, calibrated_clf, reg_home, reg_away, encoders)

    out_matches = {}
    unmapped = []
    errors = []
    for m in req.get("matches") or []:
        num = m.get("matchNumStr")
        lg_meta = leagues_map.get(m.get("league") or "") or {}
        kind = m.get("kind") or lg_meta.get("kind")
        if kind == "club":
            if not lg_meta.get("base"):
                unmapped.append({"matchNumStr": num, "home": m.get("home"), "away": m.get("away"),
                                 "reason": f"联赛「{m.get('league')}」无攻防基准（未配置 base 键）→ 不做模型锚"})
                continue
            try:
                out_matches[num] = club_poisson.build_club_entry(
                    m, lg_meta, club_base, club_xg, xg_src, clubs_map, business_date, args.out
                )
            except Exception as e:
                errors.append({"matchNumStr": num, "error": f"{type(e).__name__}: {e}"})
            continue
        if kind not in (None, "intl"):
            unmapped.append({"matchNumStr": num, "home": m.get("home"), "away": m.get("away"),
                             "reason": f"未知模型锚 kind={kind}"})
            continue
        home_zh, away_zh = m.get("home"), m.get("away")
        home_en = team_map.get(home_zh)
        away_en = team_map.get(away_zh)
        if not home_en or not away_en:
            unmapped.append({
                "matchNumStr": num, "home": home_zh, "away": away_zh,
                "reason": f"队名映射缺失（{home_zh or '?'} / {away_zh or '?'}）——如为竞彩新译名请补 teams_zh2en.json",
            })
            continue
        missing_team = [t for t in (home_en, away_en) if t not in dataset_teams]
        if missing_team:
            unmapped.append({
                "matchNumStr": num, "home": home_zh, "away": away_zh,
                "reason": f"映射后 {missing_team} 不在数据集（可能为青年队/非A级赛事，或数据集队名已改）",
            })
            continue
        try:
            tournament = m.get("tournament") or "Friendly"
            neutral = bool(m.get("neutral", False))
            p_model, exp_goals = predict_one(ctx, home_en, away_en, tournament, neutral)
        except Exception as e:
            errors.append({"matchNumStr": num, "error": f"{type(e).__name__}: {e}"})
            continue

        margin = poisson_grid(exp_goals["home"], exp_goals["away"])
        refs = margin_refs(margin)
        line = m.get("goalLine")
        try:
            line = None if line is None else float(line)
        except (TypeError, ValueError):
            line = None
        hhad_grid = hhad_coverage(margin, line)

        p_mkt = m.get("pMkt") or None
        divergence = None
        if p_mkt:
            div = {k: round((p_model[k] - p_mkt[k]) * 100, 1) for k in ("h", "d", "a") if p_mkt.get(k) is not None}
            divergence = {"byDir": div, "maxAbs": max((abs(v) for v in div.values()), default=0.0)}
        divergent = bool(divergence and divergence["maxAbs"] >= divergence_pp)

        notes = []
        form_home = predict.latest_team_form(results, home_en, 5)
        form_away = predict.latest_team_form(results, away_en, 5)
        if min(form_home["matches_played"], form_away["matches_played"]) < 10:
            notes.append("某队历史样本 <10 场")
        for side, form, zh in (("主", form_home, home_zh), ("客", form_away, away_zh)):
            last = results[(results["home_team"] == zh_to_en(side, home_en, away_en)) |
                           (results["away_team"] == zh_to_en(side, home_en, away_en))]["date"].max()
            gap = (pd.Timestamp(business_date) - last).days
            if gap > 120:
                notes.append(f"{zh} 数据集最后一场距今 {gap} 天（近期状态未覆盖）")

        anchor_label = "模型锚" if ratings_mode == "mcmc" else "模型锚(降级·无MCMC)"
        pct_s = lambda p: f"{p * 100:.1f}"
        ev = (f"[数据] {beijing_today()} {anchor_label}：{home_zh} vs {away_zh} "
              f"模型胜平负 {pct_s(p_model['h'])}/{pct_s(p_model['d'])}/{pct_s(p_model['a'])}% "
              f"vs 市场公允 {pct_s(p_mkt['h'])}/{pct_s(p_mkt['d'])}/{pct_s(p_mkt['a'])}%，"
              f"最大分歧 {divergence['maxAbs']:+.1f}pp；期望进球 {exp_goals['home']:.2f}-{exp_goals['away']:.2f}，"
              f"参考 主赢2+ {pct_s(refs['pHomeWin2Plus'])}%/恰赢1 {pct_s(refs['pHomeWinExactly1'])}%"
              if p_mkt else
              f"[数据] {beijing_today()} {anchor_label}：{home_zh} vs {away_zh} "
              f"模型胜平负 {pct_s(p_model['h'])}/{pct_s(p_model['d'])}/{pct_s(p_model['a'])}%（市场公允缺失），"
              f"期望进球 {exp_goals['home']:.2f}-{exp_goals['away']:.2f}，"
              f"参考 主赢2+ {pct_s(refs['pHomeWin2Plus'])}%/恰赢1 {pct_s(refs['pHomeWinExactly1'])}%")
        if hhad_grid:
            ev += (f"；让球{line:+g}模型覆盖 胜{pct_s(hhad_grid['homeCover'])}%/"
                   f"平{pct_s(hhad_grid['push'])}%/负{pct_s(hhad_grid['awayCover'])}%")
        ev += f" model://{Path(args.out).name}#{num}"

        rec = {
            "matchNumStr": num,
            "kind": "ml-intl",
            "home": home_zh, "away": away_zh,
            "homeEn": home_en, "awayEn": away_en,
            "league": m.get("league"),
            "tournament": tournament,
            "neutral": neutral,
            "goalLine": line,
            "pModel": {k: round(v, 4) for k, v in p_model.items()},
            "pMkt": {k: round(v, 4) for k, v in p_mkt.items()} if p_mkt else None,
            "divergence": divergence,
            "divergent": divergent,
            "expGoals": {k: round(v, 3) for k, v in exp_goals.items()},
            "marginRefs": {k: round(v, 4) for k, v in refs.items()},
            "hhadGrid": {k: round(v, 4) for k, v in hhad_grid.items()} if hhad_grid else None,
            "confidence": "low" if notes else "ok",
            "notes": notes,
            "evidenceText": ev,
        }
        out_matches[num] = rec

    report = {
        "generatedAt": f"{beijing_today()} {datetime.now(timezone(timedelta(hours=8))).strftime('%H:%M')}",
        "businessDate": business_date,
        "modelDir": str(model_dir),
        "ratingsMode": ratings_mode,
        "degraded": ratings_mode != "mcmc",
        "datasetCutoff": cutoff_str,
        "stalenessDays": staleness_days,
        "evidenceValid": evidence_valid,
        "stalenessLimitDays": STALENESS_LIMIT_DAYS,
        "divergencePp": divergence_pp,
        "gridNote": "独立泊松近似（无 Dixon-Coles 修正），净胜球参考为粗粒度参考",
        "kinds": sorted({e.get("kind", "ml-intl") for e in out_matches.values()}),
        "clubData": {
            "baseSource": base_src,
            "xgSource": xg_src,
            "xgDataDate": club_poisson.XG_DATA_DATE if club_matches else None,
            "attribution": "联赛攻防基准/联赛xG基准 引自 MattCheng23/football-analysis（内容保留所有权利，运行时引用+署名，不入库）；λ公式与参数改编自其 MIT 代码 poisson_predict.py V10.36",
        } if club_matches else None,
        "matches": out_matches,
        "unmapped": unmapped,
        "errors": errors,
    }
    sys.stdout.buffer.write(json.dumps(report, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


def zh_to_en(side, home_en, away_en):
    return home_en if side == "主" else away_en


if __name__ == "__main__":
    main()
