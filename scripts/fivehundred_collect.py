#!/usr/bin/env python
"""500彩票网（500.com）补充采集通道（v1.27.0，纯 Python 标准库）。

**定位：检索线索 / 研究参考，绝不作 evidence**——本项目的证据纪律（[官方]/[媒体]/[数据]
前缀 + 可核验 URL）不变；500 数据只给 Step 4 证据检索提供结构化线索，并用于盘口/比分市场
结构的交叉参照。伤停线索必须区分「确认缺阵」与「待定/评估」（2026-12-30 教训）。

采集模式与口径改编自本地参考项目 football-quant-v3（assets/runtime/core/data_sources/
fivehundred_trade.py 与 core/jingcai_500_collector.py）的解析思路，含出处注明；实现为
stdlib（urllib/curl + 正则），不引入 requests/bs4 依赖。

结构（2026-12-31 实测）：
  1. **交易页**（trade.500.com，无反爬，可达）：
       GET https://trade.500.com/jczq/index.php?playid=312&g=2&date={业务日}（混合过关视图）
       行 <tr class="bet-tb-tr" …>：data-fixtureid（500 深度页 id）、**data-id（=竞彩官方
       matchId，可直接对上赛单）**、data-homesxname/awaysxname、data-matchdate/matchtime、
       data-simpleleague、data-rangqiu（让球线）、data-isend（售罄标记）；
       胜平负 <p class="betbtn" data-type="nspf" data-value="3|1|0" data-sp>、
       让球胜平负 data-type="spf"；同窗口内隐藏扩展玩法
       <p class="sbetbtn" data-type="bf|jqs|bqc" data-value data-sp>（比分/总球/半全场）。
  2. **深度页**（odds.500.com/fenxi/{shuju,ouzhi,yazhi}-{fixtureid}.shtml，尽力而为）：
       先遇 JS 挑战页（EO_Bot/__tst_status，脚本内常量可解——本模块按模板求解后重试）；
       通过挑战后可能再遇腾讯云 EdgeOne 人机验证（Security Verification，真实验证码，
       stdlib 无法通过 → status="captcha_blocked"，此时伤停/首发/欧亚赔线索照旧走 WebSearch）。
       解析口径（与 football-quant-v3 同源）：ouzhi 均值 id avwinc2/avdrawc2/avlostc2（即时）
       与 avwinj2/avdrawj2/avlostj2（初始）；yazhi 文本「平均值」后前 6 个浮点数（即时/初始
       主水位、盘口、客水位）；shuju 首发预测（starting 盒：首发/替补/伤病/停赛四列）、
       交锋（#team_jiaozhan + 标题摘要）。

传输：curl 优先 + urllib 降级；3 次尝试、线性退避 0.8s×(n+1)（fb 式硬化，同 results_collect）；
gb18030 解码；每页失败不中断，逐页记 status（分源审计）。

用法：
  python3 -I fivehundred_collect.py --data sporttery-matches-2026-12-31.json [--out FILE]
  python3 -I fivehundred_collect.py --date 2026-12-31 --match "中央海岸 vs 墨尔本城"
  可选：--no-deep（跳过深度页）/ --timeout N（单请求秒数，默认 20）
"""
import argparse
import json
import re
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "Chrome/125 Safari/537.36")
HEADERS = {
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Referer": "https://trade.500.com/",
}
TRADE_URL = "https://trade.500.com/jczq/index.php?playid={playid}&g=2&date={date}"
DEEP_URL = "https://odds.500.com/fenxi/{page}-{fid}.shtml"
DEEP_PAGES = ("shuju", "ouzhi", "yazhi")
ATTEMPTS = 3          # 同 results_collect：3 次线性退避
FETCH_TIMEOUT = 20

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def now_bj():
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")


def _norm_team(name):
    """队名归一（与 football-quant-v3 同式）：去空白/·/·-/. 后小写比对。"""
    return re.sub(r"[\s·\-.]", "", name or "").lower()


def _f(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _fetch_bytes(url, log, referer=None, timeout=FETCH_TIMEOUT):
    """curl 优先 + urllib 降级；3 次线性退避；返回字节（调用方自行 gb18030 解码）。"""
    last = []
    for i in range(ATTEMPTS):
        if i:
            time.sleep(0.8 * i)
        try:
            r = subprocess.run(
                ["curl", "-sL", "-m", str(timeout), "-A", UA,
                 "-H", f"Accept-Language: {HEADERS['Accept-Language']}",
                 "-H", f"Referer: {referer or HEADERS['Referer']}", url],
                capture_output=True, timeout=timeout + 15,
            )
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout
            last.append(f"#{i + 1} curl 退出码 {r.returncode}")
        except Exception as e:
            last.append(f"#{i + 1} curl {type(e).__name__}: {e}")
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, **HEADERS, "Referer": referer or HEADERS["Referer"]})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
            if data.strip():
                return data
            last.append(f"#{i + 1} urllib 空响应")
        except Exception as e:
            last.append(f"#{i + 1} urllib {type(e).__name__}: {e}")
    raise RuntimeError(f"抓取失败（{len(last)} 次尝试）：{'；'.join(last)}")


def _decode(raw):
    return raw.decode("gb18030", errors="replace")


# ---------------- JS 挑战页求解（EO_Bot / __tst_status） ----------------

def solve_challenge(script):
    """从挑战页脚本按已观测模板解出 cookie；模板变化时返回 None（status=challenge_unsolved）。

    模板（2026-12-31 实测）：脚本内 4 个大整数 [D, A, B, C]（按出现序），
    __tst_status = A+B+C；随后 document.cookie="{A+B+C}EO_Bot_Ssid={D}"。
    """
    ints = re.findall(r"\d{6,}", script)
    if len(ints) < 4 or "_0x649a" not in script or "EO_Bot_Ssid" not in script:
        return None
    d, a, b, c = (int(x) for x in ints[:4])
    total = a + b + c
    return {"__tst_status": str(total), f"{total}EO_Bot_Ssid": str(d)}


def _cookie_header(cookies):
    return "; ".join(f"{k}={v}" for k, v in cookies.items())


def fetch_deep_page(page, fid, log, timeout=FETCH_TIMEOUT):
    """深度页尽力采集：挑战求解一次 → 重试；EdgeOne 验证码 → captcha_blocked。

    返回 (html 或 None, status) —— status ∈ ok | captcha_blocked | challenge_unsolved | error。
    """
    url = DEEP_URL.format(page=page, fid=fid)
    for round_ in (1, 2):
        try:
            raw = _fetch_bytes(url, log, referer="https://odds.500.com/", timeout=timeout)
        except Exception as e:
            return None, f"error: {e}"
        html = _decode(raw)
        if "EO_Bot_Ssid" in html or "_0x649a" in html:
            cookies = solve_challenge(html)
            if not cookies or round_ == 2:
                return None, "challenge_unsolved"
            log(f"    {page}: 解出挑战 cookie，重试")
            try:
                raw = _fetch_bytes(url, log, referer="https://odds.500.com/", timeout=timeout)
            except Exception as e:
                return None, f"error: {e}"
            html = _decode(raw)
            if "EO_Bot_Ssid" in html or "_0x649a" in html:
                return None, "challenge_unsolved"
        if "Security Verification" in html or "TEOCaptchaWidget" in html:
            return None, "captcha_blocked"
        if len(html.strip()) < 500:
            return None, "error: 页面过短（可能被拦截）"
        return html, "ok"
    return None, "challenge_unsolved"


# ---------------- 交易页解析 ----------------

_ROW_OPEN_RE = re.compile(r'<tr[^>]*class="bet-tb-tr"[^>]*>')
_ATTR_RE = {
    "fixtureId": re.compile(r'data-fixtureid="([^"]*)"'),
    "sportteryMatchId": re.compile(r'data-id="([^"]*)"'),
    "home": re.compile(r'data-homesxname="([^"]*)"'),
    "away": re.compile(r'data-awaysxname="([^"]*)"'),
    "matchDate": re.compile(r'data-matchdate="([^"]*)"'),
    "matchTime": re.compile(r'data-matchtime="([^"]*)"'),
    "league": re.compile(r'data-simpleleague="([^"]*)"'),
    "goalLine": re.compile(r'data-rangqiu="([^"]*)"'),
    "saleStatus": re.compile(r'data-isend="([^"]*)"'),
}
def _triplet_rx(market_type):
    return re.compile(
        r'<p[^>]*class="betbtn"[^>]*data-type="%s"[^>]*data-value="([^"]*)"[^>]*data-sp="([^"]*)"'
        % market_type)


def _ext_rx(market_type):
    return re.compile(
        r'<p[^>]*class="sbetbtn"[^>]*data-type="%s"[^>]*data-value="([^"]*)"[^>]*data-sp="([^"]*)"'
        % market_type)


def _triplet(block, market_type):
    """nspf/spf 三向：data-value 3=主胜 1=平 0=客胜（football-quant-v3 同口径）。"""
    values = {}
    for sel, sp in _triplet_rx(market_type).findall(block):
        v = _f(sp)
        if v is not None:
            values[sel.strip()] = v
    if {"3", "1", "0"} <= values.keys():
        return {"h": values["3"], "d": values["1"], "a": values["0"]}
    return None


def _extended(block, market_type):
    out = {}
    for sel, sp in _ext_rx(market_type).findall(block):
        v = _f(sp)
        if v is not None:
            out[sel.strip().replace(":", "-")] = v
    return out


def parse_trade_rows(html):
    """交易页 → 逐场行（含同窗口扩展玩法）。窗口 = 本行起点到下一行起点。"""
    starts = [m.start() for m in _ROW_OPEN_RE.finditer(html)]
    rows = []
    for i, s in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else min(len(html), s + 120000)
        block = html[s:end]
        row = {}
        for key, rx in _ATTR_RE.items():
            m = rx.search(block)
            row[key] = m.group(1) if m else None
        if not row.get("fixtureId"):
            continue
        row["nspf"] = _triplet(block, "nspf")
        row["spf"] = _triplet(block, "spf")
        score = _extended(block, "bf")
        row["scoreTable"] = [{"score": k, "odds": v} for k, v in score.items()]
        row["totalGoals"] = _extended(block, "jqs")
        row["halfFull"] = _extended(block, "bqc")
        rows.append(row)
    return rows


def fetch_trade_rows(date, log, timeout):
    """业务日交易页（playid=312 混合过关视图优先，269 兜底）→ 行列表。"""
    for playid in (312, 269):
        url = TRADE_URL.format(playid=playid, date=date)
        try:
            raw = _fetch_bytes(url, log, timeout=timeout)
        except Exception as e:
            log(f"  ↪ trade 页 playid={playid} 失败：{e}")
            continue
        rows = parse_trade_rows(_decode(raw))
        if rows:
            log(f"  ✅ trade 页 playid={playid}：{len(rows)} 行")
            return rows, url
        log(f"  ↪ trade 页 playid={playid} 无行，尝试下一个视图")
    return [], TRADE_URL.format(playid=312, date=date)


def match_requests(requested, rows, log):
    """把赛单场次对到交易页行：先按竞彩 matchId（data-id），再按归一队名+日期。"""
    out = {}
    for req in requested:
        found = None
        if req.get("matchId") is not None:
            for r in rows:
                if str(r.get("sportteryMatchId") or "") == str(req["matchId"]):
                    found = r
                    break
        if found is None:
            hn, an = _norm_team(req.get("home")), _norm_team(req.get("away"))
            for r in rows:
                if _norm_team(r.get("home")) == hn and _norm_team(r.get("away")) == an \
                        and (not req.get("matchDate") or r.get("matchDate") == req["matchDate"]):
                    found = r
                    break
        if found is None:
            log(f"  ⚠ {req.get('matchNumStr')} 未在 500 交易页命中（可能未开售/队名不一致）")
        out[req.get("matchNumStr")] = found
    return out


# ---------------- 深度页解析（尽力而为） ----------------

_AVG_IDS = {"current": ("avwinc2", "avdrawc2", "avlostc2"),
            "opening": ("avwinj2", "avdrawj2", "avlostj2")}
_NUM_RE = re.compile(r"-?\d+\.\d+")
_CELL_RE = re.compile(r"<t[dh][^>]*>(.*?)</t[dh]>", re.S)
_ROW_RE = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S)
_TAG_RE = re.compile(r"<[^>]+>")
_TEAM_NAME_RE = re.compile(r'class="team_name"[^>]*>([^<]+)<')


def _cells(row_html):
    return [_TAG_RE.sub("", c).strip() for c in _CELL_RE.findall(row_html)]


def _tables(html):
    return [(m.start(), [_cells(r) for r in _ROW_RE.findall(m.group(1))])
            for m in re.finditer(r"<table[^>]*>(.*?)</table>", html, re.S)]


def _parse_ouzhi(html):
    out = {}
    for phase, ids in _AVG_IDS.items():
        vals = []
        for eid in ids:
            m = re.search(r'id="%s"[^>]*>\s*([\d.]+)\s*<' % eid, html)
            vals.append(_f(m.group(1)) if m else None)
        if all(v is not None for v in vals):
            out[phase] = {"h": vals[0], "d": vals[1], "a": vals[2],
                          "source": "500彩票网百家欧赔均值"}
    return out or None


def _parse_yazhi(html):
    text = _TAG_RE.sub(" ", html)
    i = text.find("平均值")
    if i == -1:
        return None
    nums = _NUM_RE.findall(text[i:i + 220])
    if len(nums) < 6:
        return None
    n = [float(x) for x in nums[:6]]
    return {"current": {"homeWater": n[0], "handicap": n[1], "awayWater": n[2]},
            "opening": {"homeWater": n[3], "handicap": n[4], "awayWater": n[5]},
            "source": "500彩票网亚盘平均值"}


def _lineup_table(rows):
    """首发预测四列表（表头含 首发/替补/伤病/停赛）→ {starting,substitutes,injuries,suspensions}。"""
    if not rows:
        return None
    hdr = rows[0]
    col = {}
    for idx, name in enumerate(hdr):
        for key in ("首发", "替补", "伤病", "停赛"):
            if key in name:
                col[key] = idx
    if "首发" not in col:
        return None
    out = {"starting": [], "substitutes": [], "injuries": [], "suspensions": []}
    key_map = {"首发": "starting", "替补": "substitutes", "伤病": "injuries", "停赛": "suspensions"}
    for r in rows[1:]:
        for key, idx in col.items():
            if idx < len(r) and r[idx].strip():
                out[key_map[key]].append(r[idx].strip())
    return out if any(out.values()) else None


def _parse_shuju(html):
    out = {}
    # 首发预测：starting 盒内的表 + 最近前面的 team_name 标签作为队名
    m_start = re.search(r'class="[^"]*starting[^"]*"', html)
    if m_start:
        seg = html[m_start.start():m_start.start() + 60000]
        teams = [t.strip() for t in _TEAM_NAME_RE.findall(seg)]
        lineups = {}
        for pos, rows in _tables(seg):
            lu = _lineup_table(rows)
            if not lu:
                continue
            label = None
            best = -1
            for t in _TEAM_NAME_RE.finditer(seg[:pos]):
                best = max(best, t.start())
            if best >= 0:
                label = _TEAM_NAME_RE.search(seg[best:best + 120]).group(1).strip()
            elif teams:
                label = teams[len(lineups) % len(teams)]
            lineups[label or f"team{len(lineups) + 1}"] = lu
        if lineups:
            out["lineups"] = lineups
    # 交锋摘要：#team_jiaozhan 盒标题「双方近 N 次交战，…」
    if "team_jiaozhan" in html:
        seg = html[html.find("team_jiaozhan"):html.find("team_jiaozhan") + 40000]
        t = _TAG_RE.sub(" ", seg)
        m = re.search(r"双方近\s*\d+\s*次交战，(.{0,80})", t)
        if m:
            out["h2hSummary"] = m.group(1).strip()
    return out or None


# ---------------- 主流程 ----------------

def collect(requested, date, log, deep=True, timeout=FETCH_TIMEOUT):
    """requested = [{matchNumStr, matchId, home, away, league, matchDate}, ...]。"""
    rows, trade_url = fetch_trade_rows(date, log, timeout)
    matched = match_requests(requested, rows, log)
    matches = []
    deep_note_seen = False
    for req in requested:
        row = matched.get(req.get("matchNumStr"))
        entry = {
            "matchNumStr": req.get("matchNumStr"),
            "home": req.get("home"), "away": req.get("away"),
            "league": req.get("league"),
            "matched": bool(row),
            "fixtureId": row.get("fixtureId") if row else None,
            "kickoff": (f"{row['matchDate']} {row['matchTime']}" if row and row.get("matchDate") else None),
            "saleStatus": row.get("saleStatus") if row else None,
            "odds500": {"nspf": row.get("nspf"),
                        "spf": ({**row["spf"], "goalLine": row.get("goalLine")}
                                if row and row.get("spf") else None)} if row else None,
            "markets": ({k: v for k, v in (("scoreTable", row.get("scoreTable")),
                                           ("totalGoals", row.get("totalGoals")),
                                           ("halfFull", row.get("halfFull"))) if v} if row else None),
            "deep": None,
            "notes": [],
        }
        if row is None:
            entry["notes"].append("500 交易页未命中该场（可能未开售或队名不一致）；不作任何推断")
            matches.append(entry)
            continue
        if deep and row.get("fixtureId"):
            deep_out = {}
            for page in DEEP_PAGES:
                html, status = fetch_deep_page(page, row["fixtureId"], log, timeout)
                info = {"status": status, "url": DEEP_URL.format(page=page, fid=row["fixtureId"])}
                if status == "ok":
                    parsed = {"shuju": _parse_shuju, "ouzhi": _parse_ouzhi, "yazhi": _parse_yazhi}[page](html)
                    info["data"] = parsed
                    info["note"] = None if parsed else "页面可达但未解析出目标结构（改版？）"
                elif status == "captcha_blocked":
                    deep_note_seen = True
                    info["note"] = "腾讯云 EdgeOne 人机验证拦截——伤停/首发/欧亚赔线索请走 WebSearch；也可用浏览器打开 url 人工查看"
                deep_out[page] = info
            entry["deep"] = deep_out
        matches.append(entry)
    out = {
        "capturedAt": now_bj(),
        "businessDate": date,
        "kind": "500-trade-supplement",
        "tradeUrl": trade_url,
        "disclaimer": "研究参考/检索线索，不作 evidence；伤停线索必须区分「确认缺阵」与「待定/评估」（2026-12-30 教训）",
        "attribution": "解析思路改编自 football-quant-v3（本地参考项目）500 采集模块",
        "matched": sum(1 for m in matches if m["matched"]),
        "total": len(matches),
        "matches": matches,
        "notes": [],
    }
    if deep and deep_note_seen:
        out["notes"].append("深度页（odds.500.com）当前受腾讯云 EdgeOne 人机验证限制：伤停/首发/交锋/欧亚赔均值"
                            "以 WebSearch 为准；交易页玩法结构（胜平负/让球/比分/总球/半全场）不受影响")
    return out


def main():
    ap = argparse.ArgumentParser(description="500彩票网补充采集自检（研究参考/检索线索，不作 evidence）")
    ap.add_argument("--date", required=True, help="业务日 YYYY-MM-DD")
    ap.add_argument("--data", help="sporttery-matches-<date>.json（按 matchId/队名对场）")
    ap.add_argument("--match", help='单场："主队 vs 客队"（配合 --date）')
    ap.add_argument("--out", help="写出 JSON 文件（缺省打印 stdout）")
    ap.add_argument("--no-deep", action="store_true", help="跳过深度页（只取交易页）")
    ap.add_argument("--timeout", type=int, default=FETCH_TIMEOUT)
    args = ap.parse_args()

    requested = []
    if args.data:
        doc = json.loads(Path(args.data).read_text(encoding="utf-8"))
        for m in doc.get("matches") or []:
            if m.get("matchNumStr"):
                requested.append({"matchNumStr": m["matchNumStr"], "matchId": m.get("matchId"),
                                  "home": m.get("home"), "away": m.get("away"),
                                  "league": m.get("league"), "matchDate": m.get("matchDate")})
    elif args.match:
        parts = re.split(r"\s+vs\s+", args.match.strip())
        if len(parts) != 2:
            sys.exit('--match 需要 "主队 vs 客队" 格式')
        requested.append({"matchNumStr": None, "matchId": None,
                          "home": parts[0].strip(), "away": parts[1].strip(),
                          "league": None, "matchDate": args.date})
    else:
        sys.exit("需要 --data sporttery-matches-<date>.json 或 --match \"主队 vs 客队\"")
    if not requested:
        sys.exit("赛单文件里没有场次")

    def log(msg):
        print(msg, file=sys.stderr)

    out = collect(requested, args.date, log, deep=not args.no_deep, timeout=args.timeout)
    text = json.dumps(out, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print(f"已写出 {args.out}（命中 {out['matched']}/{out['total']} 场）", file=sys.stderr)
    else:
        print(text)


if __name__ == "__main__":
    main()
