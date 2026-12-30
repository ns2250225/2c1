#!/usr/bin/env python
"""俱乐部泊松锚 · FotMob 方案A 采集通道（每次运行联网采集，v1.22.0；v1.23.0 起作为
results_collect.py 多通道回退链的第 3 通道兜底）。

采集通道改编自 MattCheng23/football-analysis（代码 MIT License, Copyright (c) 2026 MattCheng23）
的采集方案（`01_当前模型/FotMob数据获取方案_20260816.md` 的「方案 A」与
`05_模型代码/预测工具/team_form.py`），含署名：

  - **方案 A · 联赛 SSR 赛果页**（上游标注"首选·最稳定"，无需 x-mas 令牌）：
      GET https://www.fotmob.com/leagues/{id}/results/{slug}   （Googlebot UA 触发 SSR）
      解析 __NEXT_DATA__ → props.pageProps.fixtures.allMatches（全赛季联赛赛果）
  - **权威比分口径**：status.scoreStr（上游踩坑记录：点球大战场次 teams API 的
    home.score/away.score 会返回点球比分，scoreStr 才是真实比分）——本模块只用 scoreStr。

状态口径（与上游 team_form.py / poisson_predict.py --auto 完全一致）：
  每队 **联赛内** 最近 5 场 主场 / 客场 的场均进失球（finished 场次按 utcTime 时间序，
  取各自最后 5 场；样本 <2 视为无状态）。λ 状态指数在 club_poisson.py 里换算。

传输：curl 子进程（Googlebot UA，跟随重定向，--compressed）失败自动降级 urllib。
每次运行**只做运行内去重**（同联赛只抓一次），不做跨运行持久缓存——"每次运行实时采集"。

纯 Python 标准库；python -I 运行。CLI 自检：
  python -I fotmob_collect.py --config leagues_zh2en.json --leagues 英超,西甲
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

GOOGLEBOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
NEXT_RE = re.compile(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S)
SCORE_RE = re.compile(r"^(\d+)\s*-\s*(\d+)$")
MAX_FORM_N = 5      # 上游同口径：近 5 场
MIN_SAMPLE = 2      # 样本量下限（低于则该侧视为无状态）
FETCH_TIMEOUT = 30  # 单次请求秒数
ATTEMPTS = 3        # 同一 URL 最多尝试次数（v1.27.0：2→3，对齐 fb 式线性退避 0.8s×(n+1)）
# 单次尝试最坏耗时（curl 子进程硬上限 FETCH_TIMEOUT+15s）；deadline 感知重试：剩余时间不足以
# 再完整试一次就提前停，保证「软截止 200s + 最后一次在途尝试」仍在 Node spawnSync 300s 硬杀线内
ATTEMPT_RESERVE = FETCH_TIMEOUT + 15
WORKERS = 4         # 并发抓取数（每联赛一页 ~0.7-1.7MB）

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def now_bj():
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M")


def _curl_available():
    exe = "curl.exe" if os.name == "nt" else "curl"
    try:
        r = subprocess.run([exe, "--version"], capture_output=True, timeout=10)
        return r.returncode == 0
    except Exception:
        return False


_HAS_CURL = None


def _fetch_bytes(url, log, deadline=None):
    """curl（Googlebot UA + 跟随重定向）优先，失败降级 urllib。返回字节或抛 RuntimeError。

    v1.27.0：3 次尝试 + 线性退避 0.8s×(n+1)（对齐 fb 式采集硬化）；deadline 感知——
    剩余时间不足一次完整尝试（ATTEMPT_RESERVE）就停止重试，错误信息带逐次明细（分源审计）。
    """
    global _HAS_CURL
    if _HAS_CURL is None:
        _HAS_CURL = _curl_available()
        if not _HAS_CURL:
            log("curl 不可用 → 降级 urllib 直连（可能被 WAF 拦截）")
    errs = []
    for i in range(ATTEMPTS):
        if i:
            if deadline is not None and time.monotonic() + ATTEMPT_RESERVE > deadline:
                errs.append(f"#{i + 1} 剩余时间不足一次完整尝试，停止重试（deadline 感知）")
                break
            time.sleep(0.8 * i)
        if _HAS_CURL:
            exe = "curl.exe" if os.name == "nt" else "curl"
            try:
                r = subprocess.run(
                    [exe, "-sL", "-m", str(FETCH_TIMEOUT), "-A", GOOGLEBOT_UA, url],
                    capture_output=True, timeout=ATTEMPT_RESERVE,
                )
                if r.returncode == 0 and r.stdout.strip():
                    return r.stdout
                errs.append(f"#{i + 1} curl 退出码 {r.returncode}，输出 {len(r.stdout)} 字节")
            except Exception as e:
                errs.append(f"#{i + 1} {type(e).__name__}: {e}")
        else:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": GOOGLEBOT_UA})
                with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as resp:
                    data = resp.read()
                if data.strip():
                    return data
                errs.append(f"#{i + 1} urllib 空响应")
            except Exception as e:
                errs.append(f"#{i + 1} {type(e).__name__}: {e}")
    raise RuntimeError(f"抓取失败（{len(errs)} 次尝试）：{'；'.join(errs) or '未知错误'}")


def _parse_league_page(raw, key, lid, slug):
    """解析联赛 SSR 页 → (teams, leagueAvg, finishedCount)。不合规一律抛 ValueError。"""
    try:
        html = raw.decode("utf-8", errors="replace")
    except Exception as e:
        raise ValueError(f"响应解码失败：{e}")
    m = NEXT_RE.search(html)
    if not m:
        raise ValueError("页面无 __NEXT_DATA__（可能被 WAF 拦截/限流）")
    try:
        data = json.loads(m.group(1))
    except Exception as e:
        raise ValueError(f"__NEXT_DATA__ JSON 解析失败：{e}")
    pp = (data.get("props") or {}).get("pageProps") or {}
    all_matches = ((pp.get("fixtures") or {}).get("allMatches")) or []
    if not all_matches:
        raise ValueError("pageProps.fixtures.allMatches 为空（联赛 id/slug 失效或应用壳页）")

    finished = []
    teams = {}
    hg_sum = ag_sum = 0.0
    for fx in all_matches:
        st = fx.get("status") or {}
        if not st.get("finished") or st.get("cancelled"):
            continue
        sc = str(st.get("scoreStr") or "").replace(" ", "")
        sm = SCORE_RE.match(sc)
        if not sm:  # 权威比分只用 scoreStr；异常格式一律跳过（上游口径）
            continue
        hg, ag = int(sm.group(1)), int(sm.group(2))
        finished.append({"utc": str(st.get("utcTime") or ""), "h": (fx.get("home") or {}).get("name"),
                         "a": (fx.get("away") or {}).get("name"), "hg": hg, "ag": ag})
        hg_sum += hg
        ag_sum += ag
        for side, t in (("home", fx.get("home") or {}), ("away", fx.get("away") or {})):
            name = t.get("name")
            if name:
                teams.setdefault(name, {"id": t.get("id"), "home": [], "away": []})
    if not finished:
        raise ValueError("页面上没有已完赛场次（新赛季未开赛？）")
    finished.sort(key=lambda x: x["utc"])
    for g in finished:
        th = teams.get(g["h"])
        if th is not None:
            th["home"].append((g["hg"], g["ag"]))
        ta = teams.get(g["a"])
        if ta is not None:
            ta["away"].append((g["ag"], g["hg"]))

    def form(pairs):
        recent = pairs[-MAX_FORM_N:]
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
               "home": form(t["home"]) if len(t["home"]) >= MIN_SAMPLE else None,
               "away": form(t["away"]) if len(t["away"]) >= MIN_SAMPLE else None}
        for name, t in teams.items()
    }
    nfin = len(finished)
    league_avg = {
        "hg": round(hg_sum / nfin, 3), "ag": round(ag_sum / nfin, 3), "nFinished": nfin,
    }
    return team_out, league_avg, nfin


def one(item, log, deadline=None):
    """单联赛采集：联赛 SSR 赛果页 → 状态口径聚合。返回 (key, leagueData 或 {"error": ...})。

    模块级函数（v1.26.0 起自 collect 闭包上提）：供 collect 并发调用，
    也供 results_collect._fotmob_fetch 直接单联赛调用（不再为其新建线程池）。
    v1.27.0：deadline 可选传入（软截止感知重试）。
    """
    key, lid, slug = item["key"], item["id"], item.get("slug") or ""
    url = f"https://www.fotmob.com/leagues/{lid}/results/{slug}" if slug else \
        f"https://www.fotmob.com/leagues/{lid}/results"
    t0 = time.time()
    try:
        raw = _fetch_bytes(url, log, deadline)
        teams, avg, nfin = _parse_league_page(raw, key, lid, slug)
        n_with_form = sum(1 for t in teams.values() if t["home"] and t["away"])
        log(f"  ✅ {key}（id={lid}）：{nfin} 场已完赛 / {len(teams)} 队（{n_with_form} 队双侧状态齐），"
            f"{time.time() - t0:.1f}s")
        return key, {"fetchedAt": now_bj(), "id": lid, "slug": slug, "url": url,
                     "teams": teams, "leagueAvg": avg, "matchesUsed": nfin}
    except Exception as e:
        log(f"  ❌ {key}（id={lid}）：{e}")
        return key, {"error": f"{type(e).__name__}: {e}"}


def collect(needed, log):
    """并发采集 needed = [{"key", "id", "slug"}, ...]（key=竞彩联赛名，运行内去重）。

    返回 {key: leagueData 或 {"error": "..."}}；leagueData["teams"][英文名] =
      {"id", "home": {"gf","ga","n"}|None, "away": {...}|None}。
    """
    dedup = {}
    for it in needed or []:
        if isinstance(it, dict) and it.get("key") and it.get("id"):
            dedup[it["key"]] = it
    if not dedup:
        return {}

    log(f"实时状态采集（FotMob 方案A · {len(dedup)} 联赛，Googlebot UA SSR）：{'、'.join(dedup)}")

    out = {}
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        for key, val in ex.map(lambda it: one(it, log), dedup.values()):
            out[key] = val
    return out


def main():
    import argparse
    ap = argparse.ArgumentParser(description="FotMob 实时状态采集自检（输出采集 JSON）")
    ap.add_argument("--config", default=str(__import__("pathlib").Path(__file__).resolve().parent / "leagues_zh2en.json"))
    ap.add_argument("--leagues", required=True, help="逗号分隔的竞彩联赛名（需在 config 内含 fotmob 通道）")
    ap.add_argument("--out", help="写出 JSON 文件（缺省打印到 stdout）")
    args = ap.parse_args()
    cfg = json.loads(open(args.config, encoding="utf-8").read())
    needed = []
    for name in [x.strip() for x in args.leagues.split(",") if x.strip()]:
        meta = cfg.get(name) or {}
        fm = meta.get("fotmob") or {}
        if not fm.get("id"):
            print(f"⚠ {name} 无 fotmob 通道配置，跳过", file=sys.stderr)
            continue
        needed.append({"key": name, "id": fm["id"], "slug": fm.get("slug") or ""})

    def log(msg):
        print(msg, file=sys.stderr)

    data = collect(needed, log)
    text = json.dumps(data, ensure_ascii=False, indent=2 if not args.out else None)
    if args.out:
        open(args.out, "w", encoding="utf-8").write(json.dumps(data, ensure_ascii=False, indent=2))
        print(f"已写出 {args.out}", file=sys.stderr)
    else:
        print(text)


if __name__ == "__main__":
    main()
