#!/usr/bin/env python
"""俱乐部泊松锚 · 多通道实时状态采集（v1.23.0：fd → fxdl → FotMob 逐联赛回退链）。

背景：v1.22.0 的单一 FotMob 方案A 通道（Googlebot UA 触发 SSR）频繁被 WAF 拦截
（HTTP 200 但只返回应用壳页，无 __NEXT_DATA__，实测 2026-12-18）。本模块改为
**逐联赛通道回退链**，通道顺序固定（在 leagues_zh2en.json 按 fd/fxdl/fotmob 字段配置）：

  1. **fd** · football-data.co.uk CSV（免费静态文件、无 key，2026-12-18 实测 14/16 联赛）：
       - 跨年赛制（英/西/意/德/法/荷/葡/英冠）：GET https://football-data.co.uk/mmz4281/{season}/{code}.csv
         （仅当季完赛场次；season=起始年，≥6月按新赛季推算，如 2026-27 → "2627"；
         注意 www 前缀会 302 到裸域——curl 需 -L，urllib 自动跟随；文件带 UTF-8 BOM）
       - 整年赛制（日/挪/瑞/芬/巴/美）：GET https://football-data.co.uk/new/{code}.csv
         （全历史 CSV，按完赛日期年份过滤当年；其 KOR.csv 实为挪威数据——勿用于韩K联）
       - 列名两套按表头自动识别：主联赛 hometeam/awayteam/fthg/ftag，extra home/away/hg/ag
  2. **fxdl** · fixturedownload.com JSON feed（免费静态 JSON、无 key，补欧冠/欧联等）：
       GET https://fixturedownload.com/feed/json/{slug}-{起始年}（如 champions-league-2026）
       已完赛 = HomeTeamScore/AwayTeamScore 非 null
  3. **fotmob** · 原方案A（联赛赛果 SSR 页，Googlebot UA；改编自
       MattCheng23/football-analysis，MIT 代码，含署名）——前两通道均失败时兜底

队名口径：**输出键 = FotMob 英文名**（与 clubs_zh2en.json 一致）。fd/fxdl 源队名
（fd 简写名如 Man City、fxdl 官方全称名如 FC Barcelona）经 team_aliases.json 归一映射；
不在别名表且与 FotMob 名不一致的源队名原样保留（下游 resolve_live_form 未命中 → 显式回退）。

状态口径与聚合：与 fotmob_collect 完全一致（联赛内近 5 主/客场场均进失，
MAX_FORM_N=5 / MIN_SAMPLE=2；leagueAvg=全季完赛场均进失；比分权威列
主联赛 FTHG/FTAG、extra HG/AG、fxdl HomeTeamScore/AwayTeamScore）。
输出 schema 兼容 fotmob_collect.collect()（新增 channel/url/notes 字段），下游零改动。

传输复用 fotmob_collect 的 curl 优先 + urllib 降级。运行内按联赛去重，不做跨运行缓存。
纯 Python 标准库；python -I 运行。CLI 自检：
  python -I results_collect.py --config leagues_zh2en.json --leagues 英超,欧冠,韩K联
"""
import argparse
import csv
import io
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:  # python -I 不自动把脚本目录加入 sys.path，显式保证同目录导入可用
    sys.path.insert(0, str(_SCRIPT_DIR))

import fotmob_collect as fm  # noqa: E402  同目录：复用传输（_fetch_bytes/now_bj）与状态口径常量

ALIASES_FILE = Path(__file__).resolve().parent / "team_aliases.json"
WORKERS = 8           # 联赛级并发抓取数（v1.26.0：4→8；联赛内通道回退链仍串行，通道优先级不变）
SWITCH_MONTH = 6      # ≥6月按新赛季推算起始年（6-7月源未就绪会自然失败→下一通道/回退）
CHANNEL_ORDER = ("fd", "fxdl", "fotmob")
# 全局软截止（秒，v1.26.0）：过点后未完成的联赛按既有"采集失败→快照回退"路径显式标注返回，
# 保证 model 总能在 Node spawnSync 300s 硬杀线内产出完整报告（此前最坏 8-18 分钟会被整体杀死）。
# 取值依据：v1.27.0 起 _fetch_bytes 为 deadline 感知重试（3 次线性退避，剩余时间不足一次完整
# 尝试即停），最坏在途 = 软截止 200s + 最后一次完整尝试 45s = 245s < 300s。
DEADLINE_S = 200

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def _season_start_year(now=None):
    """赛季起始年：≥SWITCH_MONTH 按当年（新赛季），否则上一年（当前赛季进行中）。"""
    n = now or datetime.now()
    return n.year if n.month >= SWITCH_MONTH else n.year - 1


def _mm_season_code(start_year):
    """football-data.co.uk 跨年赛季目录码：2026-27 → "2627"。"""
    return f"{start_year % 100:02d}{(start_year + 1) % 100:02d}"


_ALIASES = None


def _load_aliases(log):
    global _ALIASES
    if _ALIASES is None:
        try:
            _ALIASES = json.loads(ALIASES_FILE.read_text(encoding="utf-8"))
        except Exception as e:
            _ALIASES = {}
            log(f"⚠ 别名表读取失败（{ALIASES_FILE.name}）：{e} —— fd/fxdl 源队名按原名输出")
    return _ALIASES


def _map_name(raw, table):
    raw = (raw or "").strip()
    return table.get(raw, raw) if table else raw


def _aggregate(finished):
    """finished=[{utc,h,a,hg,ag}]（已按时间序）→ (teams, leagueAvg, nFinished)。与 fotmob_collect 同口径。"""
    teams = {}
    hg_sum = ag_sum = 0.0
    for g in finished:
        hg_sum += g["hg"]
        ag_sum += g["ag"]
        for t in (g["h"], g["a"]):
            if t:
                teams.setdefault(t, {"id": None, "home": [], "away": []})
    for g in finished:
        th = teams.get(g["h"])
        if th is not None:
            th["home"].append((g["hg"], g["ag"]))
        ta = teams.get(g["a"])
        if ta is not None:
            ta["away"].append((g["ag"], g["hg"]))

    def form(pairs):
        recent = pairs[-fm.MAX_FORM_N:]
        n = len(recent)
        if not n:
            return None
        return {
            "gf": round(sum(p[0] for p in recent) / n, 3),
            "ga": round(sum(p[1] for p in recent) / n, 3),
            "n": n,
        }

    team_out = {
        name: {"id": t["id"],
               "home": form(t["home"]) if len(t["home"]) >= fm.MIN_SAMPLE else None,
               "away": form(t["away"]) if len(t["away"]) >= fm.MIN_SAMPLE else None}
        for name, t in teams.items()
    }
    nfin = len(finished)
    return team_out, {"hg": round(hg_sum / nfin, 3), "ag": round(ag_sum / nfin, 3), "nFinished": nfin}, nfin


def _parse_date(s):
    """football-data.co.uk 日期 dd/mm/yyyy（容错两位年）。"""
    s = (s or "").strip()
    for fmt in ("%d/%m/%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            pass
    raise ValueError(f"日期格式异常：{s!r}")


def _fd_parse(raw, year_filter=None):
    """fd CSV → 完赛场次列表。BOM 去除；列名两套按表头识别；空比分行（未来场次）跳过。"""
    rows = list(csv.reader(io.StringIO(raw.decode("utf-8", errors="replace").lstrip("\ufeff"))))
    if not rows:
        raise ValueError("CSV 为空")
    hdr = [h.strip().lower() for h in rows[0]]

    def col(*cands):
        for c in cands:
            if c in hdr:
                return hdr.index(c)
        raise ValueError(f"CSV 缺列 {cands}（表头：{hdr[:8]}）")

    hi, ai = col("hometeam", "home"), col("awayteam", "away")
    di, hgi, agi = col("date"), col("fthg", "hg"), col("ftag", "ag")
    finished = []
    for r in rows[1:]:
        if len(r) <= max(hi, ai, di, hgi, agi):
            continue
        h, a = r[hi].strip(), r[ai].strip()
        if not h or not a:
            continue
        try:
            dt = _parse_date(r[di])
            hg, ag = int(r[hgi]), int(r[agi])
        except (ValueError, IndexError):
            continue  # 未来场次/异常行
        if year_filter is not None and dt.year != year_filter:
            continue
        finished.append({"utc": dt.strftime("%Y-%m-%d"), "h": h, "a": a, "hg": hg, "ag": ag})
    if not finished:
        raise ValueError("无已完赛场次（赛季未开赛或年份过滤过严）")
    finished.sort(key=lambda x: x["utc"])
    return finished


def _fxdl_parse(raw):
    """fixturedownload JSON feed → 完赛场次列表。"""
    d = json.loads(raw.decode("utf-8", errors="replace"))
    if not isinstance(d, list) or not d:
        raise ValueError("feed 为空或非列表")
    finished = []
    for f in d:
        try:
            h, a = str(f.get("HomeTeam") or "").strip(), str(f.get("AwayTeam") or "").strip()
            hg, ag = f.get("HomeTeamScore"), f.get("AwayTeamScore")
            if not h or not a or hg is None or ag is None:
                continue
            finished.append({"utc": str(f.get("DateUtc") or ""), "h": h, "a": a,
                             "hg": int(hg), "ag": int(ag)})
        except (TypeError, ValueError):
            continue
    if not finished:
        raise ValueError("feed 无已完赛场次（赛季未开赛？）")
    finished.sort(key=lambda x: x["utc"])
    return finished


def _fd_fetch(cfg, log, deadline=None):
    code, kind = cfg["code"], cfg.get("kind") or "main"
    if kind == "extra":
        url = f"https://football-data.co.uk/new/{code}.csv"
        raw = fm._fetch_bytes(url, log, deadline)
        finished = _fd_parse(raw, year_filter=_season_start_year())
    else:
        url = f"https://football-data.co.uk/mmz4281/{_mm_season_code(_season_start_year())}/{code}.csv"
        raw = fm._fetch_bytes(url, log, deadline)
        finished = _fd_parse(raw)
    return finished, url


def _fxdl_fetch(cfg, log, deadline=None):
    url = f"https://fixturedownload.com/feed/json/{cfg['slug']}-{_season_start_year()}"
    raw = fm._fetch_bytes(url, log, deadline)
    return _fxdl_parse(raw), url


def _fotmob_fetch(cfg, key, log, deadline=None):
    sub = {"key": key, "id": cfg["id"], "slug": cfg.get("slug") or ""}
    _, val = fm.one(sub, log, deadline)  # v1.26.0：直接调单联赛函数，不再经 fm.collect 为单条任务新建线程池
    if val.get("error"):
        raise RuntimeError(val["error"])
    return val


def _one(item, aliases, log, deadline=None):
    """单联赛回退链：fd → fxdl → fotmob，首个成功通道返回；过全局软截止即停（显式报错→下游快照回退）。"""
    key = item["key"]
    tried = []
    for chan in CHANNEL_ORDER:
        cfg = item.get(chan)
        if not cfg:
            continue
        if deadline is not None and time.monotonic() > deadline:
            cut = f"全局采集软截止（{DEADLINE_S}s）已到"
            if tried:
                return key, {"error": "全部通道失败：" + "；".join(f"{c}: {e}" for c, e in tried)
                             + f"；{cut}，剩余通道未尝试"}
            return key, {"error": f"{cut}，本联赛未尝试任何通道——按快照回退处理（绝不冒充实时）"}
        t0 = time.time()
        try:
            if chan == "fd":
                table = (aliases.get("fd") or {}).get(cfg["code"]) or {}
                finished, url = _fd_fetch(cfg, log, deadline)
                for g in finished:
                    g["h"], g["a"] = _map_name(g["h"], table), _map_name(g["a"], table)
                teams, avg, nfin = _aggregate(finished)
                val = {"fetchedAt": fm.now_bj(), "channel": "fd", "id": cfg["code"], "url": url,
                       "teams": teams, "leagueAvg": avg, "matchesUsed": nfin}
            elif chan == "fxdl":
                table = (aliases.get("fxdl") or {}).get(cfg["slug"]) or {}
                finished, url = _fxdl_fetch(cfg, log, deadline)
                for g in finished:
                    g["h"], g["a"] = _map_name(g["h"], table), _map_name(g["a"], table)
                teams, avg, nfin = _aggregate(finished)
                val = {"fetchedAt": fm.now_bj(), "channel": "fxdl", "id": cfg["slug"], "url": url,
                       "teams": teams, "leagueAvg": avg, "matchesUsed": nfin}
            else:
                val = _fotmob_fetch(cfg, key, log, deadline)
                val.setdefault("channel", "fotmob")
            log(f"  ✅ {key}（{chan}）：{val.get('matchesUsed', '?')} 场完赛 / {len(val.get('teams') or {})} 队，"
                f"{time.time() - t0:.1f}s")
            if tried:
                val["notes"] = [f"{c} 通道失败：{e}" for c, e in tried]
            return key, val
        except Exception as e:
            tried.append((chan, f"{type(e).__name__}: {e}"))
            log(f"  ↪ {key}（{chan}）失败：{e} → 下一通道")
    return key, {"error": "全部通道失败：" + "；".join(f"{c}: {e}" for c, e in tried)}


def collect(needed, log):
    """并发采集 needed = [{"key", "fd"?, "fxdl"?, "fotmob"?}, ...]（key=竞彩联赛名，运行内去重）。

    每联赛按 fd → fxdl → fotmob 顺序尝试，首个成功通道生效。
    返回 {key: leagueData 或 {"error": "..."}}；leagueData["teams"][英文名] =
      {"id", "home": {"gf","ga","n"}|None, "away": {...}|None}；leagueData["channel"] ∈ {fd,fxdl,fotmob}。
    """
    dedup = {}
    for it in needed or []:
        if isinstance(it, dict) and it.get("key"):
            dedup[it["key"]] = it
    if not dedup:
        return {}
    n_ch = sum(1 for it in dedup.values() for c in CHANNEL_ORDER if it.get(c))
    log(f"实时状态采集（多通道回退链 fd→fxdl→FotMob · {len(dedup)} 联赛 / {n_ch} 通道 · "
        f"并发{WORKERS} · 软截止{DEADLINE_S}s）：{'、'.join(dedup)}")
    aliases = _load_aliases(log)

    out = {}
    t0 = time.time()
    deadline = time.monotonic() + DEADLINE_S
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        for key, val in ex.map(lambda it: _one(it, aliases, log, deadline), dedup.values()):
            out[key] = val
    ok = sum(1 for v in out.values() if not v.get("error"))
    log(f"实时状态采集结束：成功 {ok}/{len(out)} 联赛，总耗时 {time.time() - t0:.1f}s"
        + (f"（{len(out) - ok} 联赛失败 → 下游按既有路径快照回退）" if ok < len(out) else ""))
    return out


def main():
    ap = argparse.ArgumentParser(description="多通道实时状态采集自检（fd→fxdl→FotMob，输出采集 JSON）")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "leagues_zh2en.json"))
    ap.add_argument("--leagues", required=True, help="逗号分隔的竞彩联赛名（需在 config 内有采集通道）")
    ap.add_argument("--out", help="写出 JSON 文件（缺省打印到 stdout）")
    args = ap.parse_args()
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    needed = []
    for name in [x.strip() for x in args.leagues.split(",") if x.strip()]:
        meta = cfg.get(name) or {}
        item = {"key": name}
        for c in CHANNEL_ORDER:
            if isinstance(meta.get(c), dict):
                item[c] = meta[c]
        if len(item) == 1:
            print(f"⚠ {name} 无任何采集通道配置，跳过", file=sys.stderr)
            continue
        needed.append(item)

    def log(msg):
        print(msg, file=sys.stderr)

    data = collect(needed, log)
    if args.out:
        Path(args.out).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"已写出 {args.out}", file=sys.stderr)
    else:
        print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
