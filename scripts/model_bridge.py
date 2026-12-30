#!/usr/bin/env python
"""竞彩 2串1 · 俱乐部泊松模型锚桥接（纯 Python 标准库；状态数据每次运行实时联网采集）。

由 scripts/sporttery_2c1.mjs 的 model 子命令调用（python -I 运行）：
  - stdin  读请求 JSON（businessDate / divergencePp / matches[]，matches 由 mjs
    从 fetch 数据里筛出俱乐部白名单联赛场次并附带市场公允概率 pMkt）
  - stdout 只写结果 JSON（诊断信息全部走 stderr，mjs 解析 stdout）

职责：
  1. **实时状态采集**（v1.23.0 多通道回退链）：按请求里的白名单联赛调 results_collect.py——
     每联赛按 fd（football-data.co.uk CSV）→ fxdl（fixturedownload.com JSON）→ fotmob
     （FotMob 联赛赛果 SSR 方案A，改编自 MattCheng23/football-analysis，MIT 代码，含署名）
     顺序尝试，首个成功通道生效；输出键为 FotMob 英文名（team_aliases.json 归一），
     算每队联赛内近 5 主/客场场均进失；运行内按联赛去重，不做跨运行缓存。
     采集失败不中断：该场回退内置 xG 快照（低置信）或纯基准锚。
  2. 竞彩俱乐部中文名 → FotMob 英文名（clubs_zh2en.json，与联赛页球队键全量核对一致）；
     支持精确名、显式简称别名与长度 ≥2 的唯一前缀兜底（如 布伦特→布伦特福德→Brentford）。
     歧义简称绝不猜测；映射不到的场次显式标注（低置信，不得作为 evidence）。
  3. λ 与泊松网格计算在 club_poisson.py（λ 公式改编自上游 MIT 代码 poisson_predict.py
     V10.36，含署名）。联赛攻防基准 = 内置快照（scripts/ 下 league-base JSON，上游内容材料，
     保留所有权利，按引用方式内置并署名）；缺该联赛 → 内置近似参数（低置信）。
  4. `--form-file <采集JSON>`：用本地采集数据文件替代实时联网（离线回归测试/复盘回放），
     文件格式 = results_collect.collect() 的输出（键为竞彩联赛名，兼容 fotmob_collect.collect()）。
  5. 为每场生成一条规范证据行（evidenceText）。引用模型锚必须逐字复制该行，
     calc 会做字节级比对 + model:// 引用解析，任何改动都会被拒收。
"""
import argparse
import json
import re
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent

CLUBS_MAP_FILE = BRIDGE_DIR / "clubs_zh2en.json"
LEAGUES_MAP_FILE = BRIDGE_DIR / "leagues_zh2en.json"

sys.path.insert(0, str(BRIDGE_DIR))
import club_poisson  # noqa: E402
import results_collect  # noqa: E402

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


def norm_name(s):
    """队名归一化（去变音符号/标点/空白，小写）——兜底 FotMob 页面名与映射表的书写差异。"""
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.casefold()
    return re.sub(r"[^0-9a-z]+", "", s)


def normalize_club_name(s):
    """中文队名规整：NFKC、去全部空白、casefold；用于精确兜底与简称前缀匹配。"""
    s = unicodedata.normalize("NFKC", str(s or ""))
    return re.sub(r"\s+", "", s).casefold()


def resolve_club_name(clubs_map, zh):
    """竞彩中文队名 → FotMob 英文名，返回 (英文名, 命中方式) 或 (None, 原因)。

    顺序：精确键 → NFKC/空白规整后的精确键 → 长度 ≥2 的唯一前缀。
    例：布伦特→布伦特福德→Brentford；埃斯托→埃斯托里尔→Estoril。
    前缀只接受唯一英文目标；出现歧义绝不猜测，避免串错队名这种更严重的静默错误。
    """
    raw = str(zh or "").strip()
    if not raw:
        return None, "中文名为空"
    if raw in clubs_map:
        return clubs_map[raw], "精确"
    target = normalize_club_name(raw)
    exact_targets = set()
    candidates = []
    for key, value in clubs_map.items():
        if str(key).startswith("_") or not isinstance(value, str) or not value.strip():
            continue
        nk = normalize_club_name(key)
        if not nk:
            continue
        if nk == target:
            exact_targets.add(value)
        candidates.append((nk, value, key))
    if len(exact_targets) == 1:
        return next(iter(exact_targets)), "规整精确"
    if len(exact_targets) > 1:
        return None, "简称歧义（匹配 " + " / ".join(sorted(exact_targets)) + "）"
    if len(target) < 2:
        return None, "简称过短（至少 2 个字符）"
    hits = {}
    for nk, value, key in candidates:
        if nk.startswith(target):
            hits.setdefault(value, []).append(key)
    if len(hits) == 1:
        value, keys = next(iter(hits.items()))
        return value, f"唯一前缀→{keys[0]}"
    if len(hits) > 1:
        return None, "简称歧义（匹配 " + " / ".join(sorted(hits)) + "）"
    return None, "未收录"


def bind_club_names(clubs_map, names):
    """为一场比赛把解析到的中文输入名绑定到英文名，供实时解析与 xG 回退共用。"""
    bound = dict(clubs_map)
    resolved = []
    for zh in names:
        if not zh or zh in bound:
            continue
        en, via = resolve_club_name(clubs_map, zh)
        if en:
            bound[zh] = en
            resolved.append((zh, en, via))
    return bound, resolved


def resolve_live_form(col, clubs_map, home_zh, away_zh):
    """从一场联赛的实时采集数据解析双侧状态。

    返回 club_poisson.build_club_entry 的 live 参数：
      ok=True → {"ok", "form", "homeEn", "awayEn", "leagueFetchedAt"}
      ok=False → {"ok": False, "reason": "实时采集未命中（...）"}（club_poisson 会写入 notes）
    """
    if not isinstance(col, dict) or not col or col.get("error"):
        err = (col or {}).get("error") if isinstance(col, dict) else None
        detail = f"联赛采集失败：{err}" if err else "无该联赛采集数据"
        return {"ok": False, "reason": f"实时采集未命中（{detail}）"}
    teams = col.get("teams") or {}
    nmap = {}
    for name in teams:
        nmap.setdefault(norm_name(name), name)
    resolved = {}
    misses = []
    for side, zh in (("home", home_zh), ("away", away_zh)):
        en = clubs_map.get(zh)
        if not en:
            en, _ = resolve_club_name(clubs_map, zh)
        if not en:
            misses.append(f"{zh}队名映射缺失")
            continue
        tname = en if en in teams else nmap.get(norm_name(en))
        if not tname:
            misses.append(f"「{en}」不在采集页（升降级/译名差异）")
            continue
        f = (teams.get(tname) or {}).get(side)
        if not f:
            misses.append(f"「{tname}」{'主' if side == 'home' else '客'}场样本不足")
            continue
        resolved[side] = (tname, f)
    if len(resolved) < 2:
        return {"ok": False, "reason": "实时采集未命中（" + "；".join(misses) + "）"}
    hname, hf = resolved["home"]
    aname, af = resolved["away"]
    return {"ok": True, "form": {"home": hf, "away": af}, "homeEn": hname, "awayEn": aname,
            "leagueFetchedAt": col.get("fetchedAt")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="报告输出路径（model:// 引用用其文件名）")
    ap.add_argument("--divergence-pp", type=float, default=8.0)
    ap.add_argument("--form-file", help="用本地采集 JSON 替代实时联网（离线测试/回放）")
    args = ap.parse_args()

    try:
        req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except Exception as e:
        log(f"请求 JSON 解析失败：{e}")
        sys.exit(2)

    business_date = str(req.get("businessDate") or beijing_today())
    clubs_map = load_json_map(CLUBS_MAP_FILE)
    leagues_map = load_json_map(LEAGUES_MAP_FILE)

    log(f"俱乐部泊松锚：联赛配置 {len(leagues_map)} 条｜队名映射 {len(clubs_map)} 条（含官方简称别名；支持唯一前缀解析）")
    base, base_src = club_poisson.load_league_base()
    xg, xg_src = club_poisson.load_xg_base()
    log(f"内置基准：攻防 {base_src or '缺失（缺省联赛用内置近似参数）'}｜xG回退快照 {xg_src or '缺失'}")

    matches = req.get("matches") or []
    # 采集去重：只抓本日请求涉及的、且有采集通道（fd/fxdl/fotmob）的联赛
    needed, seen = [], set()
    for m in matches:
        meta = leagues_map.get(m.get("league") or "") or {}
        key = m.get("league") or ""
        chans = {c: meta[c] for c in results_collect.CHANNEL_ORDER if isinstance(meta.get(c), dict)}
        if chans and key and key not in seen:
            seen.add(key)
            needed.append({"key": key, **chans})

    collected = {}
    status_mode = "live"
    if args.form_file:
        status_mode = "form-file"
        try:
            collected = json.loads(Path(args.form_file).read_text(encoding="utf-8"))
            log(f"离线回放：{args.form_file}（{len(collected)} 个联赛）——不联网")
        except Exception as e:
            log(f"采集回放文件读取失败（{args.form_file}）：{e}")
            sys.exit(2)
        # 回放补齐：请求需要但回放文件未含的联赛按采集失败处理（显式回退，不静默）
        for it in needed:
            if it["key"] not in collected:
                collected[it["key"]] = {"error": "回放文件未含该联赛"}
    elif needed:
        collected = results_collect.collect(needed, log)
    else:
        log("本日请求无需实时采集（无带采集通道的联赛场次）")

    n_ok = sum(1 for v in collected.values() if isinstance(v, dict) and not v.get("error"))
    n_req = len(needed)
    failed = [{"league": k, "error": v.get("error")} for k, v in collected.items()
              if isinstance(v, dict) and v.get("error")]

    out_matches = {}
    skipped = []
    errors = []
    for m in matches:
        num = m.get("matchNumStr")
        league_key = m.get("league") or ""
        meta = leagues_map.get(league_key) or {}
        if not meta.get("base"):
            skipped.append({
                "matchNumStr": num, "home": m.get("home"), "away": m.get("away"),
                "reason": f"联赛「{league_key}」无攻防基准配置 → 不做模型锚",
            })
            continue
        home_zh, away_zh = m.get("home"), m.get("away")
        match_clubs, resolved_names = bind_club_names(clubs_map, [home_zh, away_zh])
        for zh, en, via in resolved_names:
            log(f"队名简称解析：{zh} → {en}（{via}）")
        live = resolve_live_form(collected.get(league_key), match_clubs, home_zh, away_zh)
        try:
            out_matches[num] = club_poisson.build_club_entry(
                m, meta, base, xg, match_clubs, business_date, args.out, live, club_poisson.XG_DATA_DATE
            )
        except Exception as e:
            errors.append({"matchNumStr": num, "error": f"{type(e).__name__}: {e}"})

    n_live = sum(1 for v in out_matches.values() if (v.get("form") or {}).get("source") == "live")
    n_snap = sum(1 for v in out_matches.values() if (v.get("form") or {}).get("source") == "snapshot")
    n_pure = sum(1 for v in out_matches.values() if not v.get("form"))
    log(f"状态口径：实时 {n_live}｜快照回退 {n_snap}｜纯基准 {n_pure}（采集联赛成功 {n_ok}/{n_req}）")

    report = {
        "generatedAt": f"{beijing_today()} {datetime.now(timezone(timedelta(hours=8))).strftime('%H:%M')}",
        "businessDate": business_date,
        "divergencePp": float(req.get("divergencePp") or 8.0),
        "kinds": ["poisson-club"],
        "dataSources": {
            "baseSource": base_src or "unavailable",
            "xgSource": xg_src or "unavailable",
            "xgDataDate": club_poisson.XG_DATA_DATE,
            "statusMode": status_mode,
            "liveCollection": {
                "channel": "多通道回退链：fd(football-data.co.uk CSV) → fxdl(fixturedownload.com JSON) → FotMob SSR 方案A（Googlebot UA），逐联赛首个成功通道生效",
                "requested": n_req, "ok": n_ok, "failed": failed,
                "channelsUsed": {k: v.get("channel") for k, v in collected.items()
                                 if isinstance(v, dict) and not v.get("error")},
            },
            "statusSummary": {"live": n_live, "snapshotFallback": n_snap, "baselineOnly": n_pure},
            "attribution": "λ公式、状态口径与采集方案改编自 MattCheng23/football-analysis（MIT 代码 poisson_predict.py V10.36 / team_form.py / FotMob数据获取方案，含署名）；赛果数据源为 football-data.co.uk / fixturedownload.com 免费公开数据（按引用方式使用）；内置攻防基准与xG回退快照（league-base-20260816 / league-xg-20260914）为上游内容材料（保留所有权利），按引用方式内置并署名，禁止商业使用与再分发",
        },
        "gridNote": "独立泊松近似（无 Dixon-Coles 修正、无伤停输入），净胜球/大小球参考为粗粒度参考；状态口径=联赛内近5主/客场场均进失（实时采集）",
        "matches": out_matches,
        "skipped": skipped,
        "errors": errors,
    }
    sys.stdout.buffer.write(json.dumps(report, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    main()
