#!/usr/bin/env node
// 竞彩足球 2串1 · 正EV + 凯利仓位 工具脚本
//
// fetch    : 从竞彩网官方 API 抓取指定业务日的可售赛事（固定奖金 + 赔率变动历史）
// calc     : 按"每场EV>+8%、不同联赛、凯利仓位减半"三条铁律评估候选、生成 2串1 组合
// results  : 从竞彩网官方 API 抓取指定业务日的赛果与收盘固定奖金
// calibrate: 用实际赛果校准判断质量（Brier/命中数/串关命中率/经验 λ/CLV/分池 ROI）
// lessons  : 输出技能目录 lessons/ 下的全部经验教训文件（每次推荐分析前必读，复盘后新增），读完写读取回执；
//            calc 开头校验回执（没读过教训不出推荐），并把命中合格候选的教训在候选旁重提
//
// 用法:
//   node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE] [--no-history] [--show-skipped]
//       [--devig shin|proportional] [--shrink 0.7] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16]
//       [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-ev 0.08] [--fav-min-ev 0.04] [--fav-min-fair 0.6]
//   node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08]
//       [--shrink 0.7] [--devig shin|proportional] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16]
//       [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-hit 0.18] [--max-show 8] [--max-total N] [--show-gap] [--no-save]
//       [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off]
//       [--receipt FILE] [--lessons-dir DIR]
//   node sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE]
//   node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE [--matches FILE ...]
//   node sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SNAPSHOT_TTL_MS, STRESS_RHO, beijingTimestamp, evidenceFact, independentEstimate,
  selectionScreen, stressJoint, timestamp, validDate,
} from "./analysis_guards.mjs";

const API_BASE = "https://webapi.sporttery.cn/gateway/uniform/football";
const API_URL = `${API_BASE}/getMatchCalculatorV1.qry?channel=c`;
const historyUrl = (matchId) =>
  `${API_BASE}/getFixedBonusV1.qry?clientCode=3001&matchId=${matchId}`;
const resultUrl = (begin, end, pageNo) =>
  `${API_BASE}/getUniformMatchResultV1.qry?matchBeginDate=${begin}&matchEndDate=${end}` +
  `&leagueId=&pageSize=100&pageNo=${pageNo}&isFix=0&matchPage=1&pcOrWap=1`;
// 赛果接口对非浏览器 UA / 无 Referer 的请求返回拦截页，统一带浏览器头
const HTTP_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Referer: "https://www.sporttery.cn/",
};

// 凯利值 -> 仓位铁律表（源自帖子，脚本取区间中值执行）
const KELLY_TABLE = [
  { min: 0.0, max: 0.05, pct: 0.0, label: "不玩" },
  { min: 0.05, max: 0.08, pct: 0.5, label: "娱乐" },
  { min: 0.08, max: 0.12, pct: 1.25, label: "常规" },
  { min: 0.12, max: 0.15, pct: 2.0, label: "好局" },
  { min: 0.15, max: 0.2, pct: 2.75, label: "优质局" },
  { min: 0.2, max: Infinity, pct: 3.5, label: "稀有局(一年不到5次)" },
];

const PCT_CAP_PARLAY = 2.0; // 串关仓位上限 = 稀有局 4% 的一半
const MAX_STAR = 2; // ⭐ 推荐组合数上限（腿互不重复）
const MOVE_PP = 0.015; // 盘口"已移动"判定阈值（去水公允概率变化 ≥1.5pp）
const DIRS = ["h", "d", "a"];
const pct = (x, d = 2) => `${(x * 100).toFixed(d)}%`;
const signed = (x, d = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function beijingDate(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

function nowBeijing() {
  return new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

function addDays(dateStr, n) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

function num(v) {
  if (v === undefined || v === null || v === "") return null;
  const x = Number.parseFloat(v);
  return Number.isFinite(x) ? x : null;
}

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function die(msg) {
  console.error(`错误：${msg}`);
  process.exit(1);
}

function tierOf(f) {
  return KELLY_TABLE.find((r) => f >= r.min && f < r.max) ?? KELLY_TABLE[0];
}

function roundDownEven(yuan) {
  return Math.floor(yuan / 2) * 2;
}

function stakeOf(pctValue, bankroll) {
  return roundDownEven((pctValue / 100) * bankroll);
}

function saveJsonAtomically(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// 带超时与重试的官方接口请求；失败抛出含原始原因的错误（供降级报告引用）
async function getJson(url, what, { retries = 2, timeoutMs = 15000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: HTTP_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error("返回内容不是 JSON（可能被网关拦截）");
      }
      if (!payload?.success || String(payload?.errorCode) !== "0")
        throw new Error(`接口返回异常：${payload?.errorMessage ?? "未知错误"}`);
      return payload.value;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(800 * (attempt + 1));
    }
  }
  throw new Error(
    `${what}请求失败（已重试 ${retries} 次）：${lastErr?.message ?? lastErr}`
  );
}

async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
    if (i + size < items.length) await sleep(250);
  }
  return out;
}

// ---------------- 去水 ----------------
// proportional：按比例分摊水位（长赔方向被系统性高估、热门被低估）
// shin        ：Shin 法，把更多水位归给长赔方向。2026-06~12 官方收盘 1917 场实测，
//               Shin 的校准与对数损失均优于比例法（比例法在公允 70–80% 段低估 8pp）
function devigProbs(odds, method) {
  const pi = odds.map((o) => 1 / o);
  const B = pi.reduce((a, x) => a + x, 0);
  if (method === "proportional" || B <= 1) return pi.map((x) => x / B);
  const f = (z) =>
    pi.map(
      (p) => (Math.sqrt(z * z + (4 * (1 - z) * p * p) / B) - z) / (2 * (1 - z))
    );
  let lo = 0;
  let hi = 0.5;
  for (let i = 0; i < 60; i++) {
    const z = (lo + hi) / 2;
    if (f(z).reduce((a, x) => a + x, 0) > 1) lo = z;
    else hi = z;
  }
  const out = f((lo + hi) / 2);
  const s = out.reduce((a, x) => a + x, 0);
  return out.map((x) => x / s);
}

// 玩法三方向的去水公允概率；三个方向价格不全时无法去水，返回 null
function poolFair(pl, method) {
  if (!pl) return null;
  const o = DIRS.map((k) => num(pl[k]));
  if (o.some((x) => !x || x <= 1)) return null;
  const p = devigProbs(o, method);
  return { h: p[0], d: p[1], a: p[2], margin: o.reduce((a, x) => a + 1 / x, 0) };
}

// 赔率变动历史 → 各时点公允概率序列（让球盘只取与当前让球线一致的记录）
function historySeries(m, poolKey, method, cutoffMs) {
  const pl = m?.[poolKey];
  const list = m?.history?.[poolKey];
  const now = poolFair(pl, method);
  if (!now || !Array.isArray(list)) return null;
  const series = list
    .filter(
      (e) => poolKey === "had" || (e.goalLine ?? null) === (pl.goalLine ?? null)
    )
    .map((e) => ({ t: e.t, ms: beijingTimestamp(e.t), p: poolFair(e, method) }))
    .filter((e) => e.ms <= cutoffMs && e.p)
    .sort((left, right) => left.ms - right.ms);
  if (!series.length) return null;
  return { now, series, open: series[0], last: series.at(-1) };
}

// 逐条证据以首次公开前的最后报价为基准，变动只是观察，不证明信息是否已定价。
function marketMove(m, poolKey, pick, fact, method, cutoffMs) {
  const hs = historySeries(m, poolKey, method, cutoffMs);
  if (!hs) return null;
  const pNow = hs.now[pick];
  const out = {
    tag: null,
    openAt: hs.open.t,
    lastChangeAt: hs.last.t,
    changes: hs.series.length - 1,
    driftOpenPp: (pNow - hs.open.p[pick]) * 100,
    driftSinceEvPp: null,
    factId: fact.factId,
    publishedAt: fact.publishedAt,
  };
  if (fact.publishedMs === null || DIRS.some((dir) => Math.abs(hs.last.p[dir] - hs.now[dir]) > 1e-8)) {
    out.tag = "unknown";
    return out;
  }
  if (fact.publishedMs <= hs.open.ms) {
    out.tag = "priced-at-open";
    return out;
  }
  const base = hs.series.filter((entry) => entry.ms < fact.publishedMs).at(-1);
  const drift = pNow - base.p[pick];
  out.baselineAt = base.t;
  out.driftSinceEvPp = drift * 100;
  out.tag = drift >= MOVE_PP ? "with" : drift <= -MOVE_PP ? "against" : "flat";
  return out;
}

// 让球盘方向语义：让球 ±1 盘的受让方一侧（让球 -1 的"负" = 客队不败；让球 +1 的"胜" = 主队不败）
// 等价于胜平负盘的"让球方不胜"，是结果判断；其余让球盘方向（赢 2 球以上 / 恰赢 1 球等）是净胜球边际判断
function hhadKind(pool, goalLine, pick) {
  if (pool !== "hhad") return null;
  const gl = Number(goalLine);
  if ((gl === -1 && pick === "a") || (gl === 1 && pick === "h")) return "nolose";
  return "margin";
}

// 正路 / 逆正路判定（2026-06~12 官方收盘 1917 场回测：胜平负热门方公允 ≥60% 的方向命中 70.4%、等注 ROI −7.7%，
// 但按 EV>+8% 铁线折算需要 16pp 以上的偏离才能过线——dev≤12pp 时 1159 个正路方向 0 个可过线，
// 候选被结构性推向公允 20%~40% 的反热门方向；而对公允 ≥60% 的热门唱反调，「热门不胜」只有 22%~36%）
//   fav      ：胜平负盘、该场热门方（主/客中公允较高者）且公允 ≥ 下限 → 正路通道
//   anti-fav ：该场存在公允 ≥ 下限的热门，而本方向在热门赢球时必输（胜平负的平/冷门胜、让球 ±1 盘的不败方向）
function favInfo(m, method) {
  const f = poolFair(m?.had, method);
  if (!f) return null;
  const dir = f.h >= f.a ? "h" : "a";
  return { dir, fair: f[dir] };
}

function laneOf(fav, favMinFair, pool, goalLine, pick) {
  if (!fav || !(fav.fair >= favMinFair)) return null;
  if (pool === "had") return pick === fav.dir ? "fav" : "anti-fav";
  if (hhadKind(pool, goalLine, pick) === "nolose") {
    const giver = Number(goalLine) < 0 ? "h" : "a"; // 让球方
    return giver === fav.dir ? "anti-fav" : null;
  }
  return null;
}

const LANE_LABEL = { fav: "〔正路〕", "anti-fav": "〔逆正路〕" };

const MOVE_LABEL = {
  "priced-at-open": "证据早于开盘",
  with: "顺势(盘口已朝该方向动)",
  against: "逆势(盘口反向动)",
  flat: "盘口未动",
  unknown: "时间顺序或历史报价不明",
};

// ---------------- 偏离判定常量 ----------------
// dev（pp）由模型综合全部证据提交；旧 claim 档位 → 固定偏离映射仅作兼容（--dev-ladder 可调）
const DEFAULT_DEV_LADDER_PP = { weak: 8, medium: 12, strong: 16 };
const CLAIMS = ["none", "weak", "medium", "strong"];

function parseLadder(raw) {
  if (raw == null) return null;
  const parts = String(raw).split(/[,，]/).map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x) || x < 0))
    die("--dev-ladder 需要 3 个非负数（weak,medium,strong，单位 pp），如 8,12,16");
  const [weak, medium, strong] = parts;
  if (!(weak <= medium && medium <= strong))
    die("--dev-ladder 三档必须递增（weak ≤ medium ≤ strong）");
  return { weak, medium, strong };
}

function parseJsonLadder(raw) {
  if (raw == null) return { ...DEFAULT_DEV_LADDER_PP };
  if (!Array.isArray(raw) || raw.length !== 3)
    die("devLadder 需要 [weak, medium, strong] 三个数（单位 pp）");
  const [weak, medium, strong] = raw.map(Number);
  if ([weak, medium, strong].some((x) => !Number.isFinite(x) || x < 0))
    die("devLadder 三个值必须是非负数");
  if (!(weak <= medium && medium <= strong))
    die("devLadder 三档必须递增（weak ≤ medium ≤ strong）");
  return { weak, medium, strong };
}

// evidence 条目归一化：字符串格式 "[官方]/[媒体]/[数据] YYYY-MM-DD 一句话事实 https://来源链接"
// 也兼容对象 {src, date, text, url}。
// 返回 {src(official/media/data/null), date(YYYY-MM-DD|null), url(string|null), text}
const EVIDENCE_SRC_MAP = { 官方: "official", 媒体: "media", 数据: "data" };
const URL_RE = /https?:\/\/[^\s"'<>）】]+/;
function normEvidence(e) {
  if (e == null) return [];
  const arr = Array.isArray(e) ? e : [e];
  return arr
    .map((x) => {
      if (x && typeof x === "object") {
        const raw = String(x.src ?? x.source ?? "").trim();
        const date = String(x.date ?? "").match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
        const body = String(x.text ?? "").trim();
        const url =
          String(x.url ?? x.link ?? "").match(URL_RE)?.[0] ??
          body.match(URL_RE)?.[0] ??
          null;
        if (!raw && !body && !date && !url) return null;
        const src =
          EVIDENCE_SRC_MAP[raw] ??
          (/official/i.test(raw) ? "official" : raw ? "media" : null);
        const text = [raw ? `[${raw}]` : "", date ?? "", body, url && !body.includes(url) ? url : ""]
          .filter(Boolean)
          .join(" ");
        return { src, date, url, text };
      }
      const s = String(x).trim();
      if (!s) return null;
      const pm = s.match(/^\[(官方|媒体|数据)\]\s*/);
      const rest = pm ? s.slice(pm[0].length) : s;
      const date = rest.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
      const url = rest.match(URL_RE)?.[0] ?? null;
      return { src: pm ? EVIDENCE_SRC_MAP[pm[1]] : null, date, url, text: s };
    })
    .filter(Boolean);
}

// ---------------- fetch ----------------

function parseHistoryList(list) {
  return (list ?? [])
    .map((x) => ({
      t: x.updateDate && x.updateTime ? `${x.updateDate} ${x.updateTime}` : null,
      h: num(x.h),
      d: num(x.d),
      a: num(x.a),
      goalLine: num(x.goalLine),
    }))
    .filter((x) => x.t && [x.h, x.d, x.a].every((v) => v && v > 1))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

async function fetchHistory(matchId) {
  const v = await getJson(historyUrl(matchId), "赔率历史", {
    retries: 1,
    timeoutMs: 10000,
  });
  const h = v?.oddsHistory ?? {};
  return { had: parseHistoryList(h.hadList), hhad: parseHistoryList(h.hhadList) };
}

// 结构筛查只排除规则内不可能推荐的场次，不按人工 dev 上限猜测可达价值。
function screenMatchFeasibility(m, opts) {
  const {
    devigMethod = "shin",
    minFair = 0.18,
    minEv = 0.08,
    favMinEv = 0.04,
    favMinFair = 0.6,
    nowMs = Date.now(),
  } = opts ?? {};
  const deepLine = m.hhad?.goalLine;
  if (deepLine != null && Math.abs(deepLine) >= 3)
    return { skip: true, skipReason: `深盘(让球${deepLine})` };
  const kickoffMs = beijingTimestamp(`${m.matchDate} ${m.matchTime}`);
  if (!Number.isFinite(kickoffMs)) return { skip: true, skipReason: "开赛时间未知" };
  if (nowMs >= kickoffMs)
    return { skip: true, skipReason: "已开赛" };

  const laneOpen = favMinEv < minEv - 1e-12;
  const favEvLine = laneOpen ? favMinEv : minEv;
  const fav = favInfo(m, devigMethod);
  let hasSellablePool = false;
  let feasible = false;

  for (const poolKey of ["had", "hhad"]) {
    const pl = m[poolKey];
    if (pl?.selling !== true || pl.bettingAllup !== true ||
        (pl.closesAt != null && !(nowMs < beijingTimestamp(pl.closesAt))) ||
        (poolKey === "hhad" && !Number.isInteger(pl.goalLine))) continue;
    const fair = poolFair(pl, devigMethod);
    if (!fair) continue;
    hasSellablePool = true;
    for (const dir of DIRS) {
      const odds = pl[dir];
      const market = fair[dir];
      const lane = laneOf(fav, favMinFair, poolKey, pl.goalLine, dir);
      const evLine = lane === "fav" ? favEvLine : minEv;
      if (market >= minFair - 1e-9 && odds - 1 > evLine) {
        feasible = true;
        break;
      }
    }
    if (feasible) break;
  }

  if (!hasSellablePool) return { skip: true, skipReason: "无可串玩法/价格不全" };
  if (!feasible) return { skip: true, skipReason: "上限内无可达正EV方向" };
  return { skip: false, skipReason: null };
}

async function fetchMatches() {
  const date = arg("--date", beijingDate());
  if (!validDate(date)) die("--date 需要有效的 YYYY-MM-DD 日期");
  const devigMethod = String(arg("--devig", "shin")).toLowerCase();
  if (!["shin", "proportional"].includes(devigMethod))
    die("--devig 只支持 shin 或 proportional");
  const shrink = Number(arg("--shrink", 0.7));
  if (!Number.isFinite(shrink) || shrink < 0 || shrink > 1)
    die("--shrink 必须在 0~1 之间");
  const devCapPp = Number(arg("--dev-cap", 20));
  if (!Number.isFinite(devCapPp) || devCapPp <= 0) die("--dev-cap 必须为正数（百分点）");
  const devRelCap = Number(arg("--dev-rel-cap", 0.5));
  if (!Number.isFinite(devRelCap) || devRelCap <= 0) die("--dev-rel-cap 必须为正数");
  const hhadCapPp = Number(arg("--hhad-cap", 12));
  if (!Number.isFinite(hhadCapPp) || hhadCapPp <= 0) die("--hhad-cap 必须为正数（pp）");
  const noLoseCapPp = Number(arg("--nolose-cap", 16));
  if (!Number.isFinite(noLoseCapPp) || noLoseCapPp <= 0) die("--nolose-cap 必须为正数（pp）");
  const minFair = Number(arg("--min-fair", 0.18));
  if (!Number.isFinite(minFair) || minFair < 0 || minFair >= 1)
    die("--min-fair 必须在 0~1 之间");
  const minEv = Number(arg("--min-ev", 0.08));
  if (!Number.isFinite(minEv) || minEv <= 0 || minEv >= 1) die("--min-ev 必须在 0~1 之间");
  const favMinEv = Number(arg("--fav-min-ev", 0.04));
  if (!Number.isFinite(favMinEv) || favMinEv <= 0 || favMinEv >= 1)
    die("--fav-min-ev 必须在 0~1 之间");
  const favMinFair = Number(arg("--fav-min-fair", 0.6));
  if (!Number.isFinite(favMinFair) || favMinFair <= 0 || favMinFair >= 1)
    die("--fav-min-fair 必须在 0~1 之间");
  const showSkipped = hasFlag("--show-skipped");
  const screenOpts = {
    devigMethod,
    shrink,
    devCap: devCapPp / 100,
    devRelCap,
    hhadCap: hhadCapPp / 100,
    noLoseCap: noLoseCapPp / 100,
    minFair,
    minEv,
    favMinEv,
    favMinFair,
  };
  const value = await getJson(API_URL, "竞彩网赛事 API ");
  const quoteObservedAt = new Date().toISOString();
  const quoteMs = timestamp(quoteObservedAt);
  const days = value?.matchInfoList ?? [];

  const day = days.find((d) => d.businessDate === date);
  if (!day) {
    console.error(
      `业务日 ${date} 无可售赛事。API 返回的业务日：${days
        .map((d) => d.businessDate)
        .join("、") || "无"}`
    );
    process.exitCode = 1;
    return;
  }

  const trend = (f) => (String(f) === "1" ? 1 : String(f) === "-1" ? -1 : 0);
  const raw = day.subMatchList ?? [];
  const matches = raw
    .filter((m) => m.matchStatus === "Selling")
    .map((m) => {
      const meta = new Map((m.poolList ?? []).map((x) => [x.poolCode, x]));
      // 按方向保留价格。注意 hf/df/af 是固定奖金涨跌箭头（1 升 / -1 降 / 0 不变），
      // 不是单关标记；单关标志在 poolList[].single，串关门槛在 poolList[].bettingAllup
      // （投注端标志）。poolList[].allUp 是渠道位标志，实测跨 2 个业务日 29 场恒为 0、
      // 同期 bettingAllup 恒为 1（v1.13.1 修复前用它当门槛 → 全场误标「不可串」，
      // 无损剪枝后 0 场直接弃盘）；顶层 subMatchList[].bettingAllUp 同样恒为 0，均不可用。
      // 字段缺失/空串记 null，正式推荐要求明确可串、在售。
      const pool = (src, code) => {
        if (!src) return null;
        const pm = meta.get(code);
        return {
          h: num(src.h),
          d: num(src.d),
          a: num(src.a),
          goalLine: num(src.goalLine),
          single: pm ? Number(pm.single) === 1 : null,
          bettingAllup: pm
            ? pm.bettingAllup == null || pm.bettingAllup === ""
              ? null
              : Number(pm.bettingAllup) === 1
            : null,
          selling: pm ? pm.poolStatus === "Selling" : null,
          closesAt: pm?.poolCloseDate || pm?.poolCloseTime
            ? `${pm.poolCloseDate ?? ""} ${pm.poolCloseTime ?? ""}` : null,
          trendH: trend(src.hf),
          trendD: trend(src.df),
          trendA: trend(src.af),
          updatedAt:
            src.updateDate && src.updateTime
              ? `${src.updateDate} ${src.updateTime}`
              : null,
        };
      };
      const had = pool(m.had, "HAD");
      const hhad = pool(m.hhad, "HHAD");
      const hasPrice = (o) => o && [o.h, o.d, o.a].some((x) => x != null);
      const item = {
        matchId: m.matchId ?? null,
        leagueId: m.leagueId ?? null,
        matchNumStr: m.matchNumStr,
        matchDate: m.matchDate,
        matchTime: (m.matchTime ?? "").slice(0, 5),
        league: m.leagueAbbName ?? "",
        leagueAll: m.leagueAllName ?? "",
        home: m.homeTeamAbbName,
        away: m.awayTeamAbbName,
        homeRank: m.homeRank ?? "",
        awayRank: m.awayRank ?? "",
        had: hasPrice(had) ? had : null,
        hhad: hasPrice(hhad) ? hhad : null,
        history: null,
      };
      item.screen = screenMatchFeasibility(item, { ...screenOpts, nowMs: quoteMs });
      return item;
    });

  // 赔率变动历史（初盘 → 当前）：客观的"证据是否已被定价"参照，失败不影响主流程
  let historyFail = 0;
  if (!hasFlag("--no-history")) {
    await inBatches(matches, 4, async (m) => {
      if (m.matchId == null) return;
      try {
        m.history = await fetchHistory(m.matchId);
      } catch {
        historyFail++;
      }
    });
  }

  const out = {
    fetchedAt: nowBeijing(),
    quoteObservedAt,
    businessDate: day.businessDate,
    source: API_URL,
    matches,
  };

  const outFile =
    arg("--out") ?? `./sporttery-matches-${day.businessDate}.json`;
  if (fs.existsSync(outFile)) die(`快照已存在：${outFile}，请用 --out 指定新的文件，不覆盖赛前记录`);
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), { encoding: "utf8", flag: "wx" });

  const activeMatches = matches.filter((m) => !m.screen?.skip);
  const skippedMatches = matches.filter((m) => m.screen?.skip);
  const activeLeagues = [...new Set(activeMatches.map((m) => m.leagueId ?? m.league).filter(Boolean))];

  console.log(`抓取时间：${out.fetchedAt}（北京时间）`);
  console.log(
    `业务日：${out.businessDate}｜可售赛事：${matches.length} 场｜无损剪枝后待筛查：${activeMatches.length} 场（跨 ${activeLeagues.length} 个联赛；确定性跳过 ${skippedMatches.length} 场）`
  );
  console.log(`数据已写入：${outFile}`);
  console.log();
  console.log(
    "编号".padEnd(9) +
      "开赛".padEnd(7) +
      "联赛".padEnd(7) +
      "对阵".padEnd(24) +
      "HAD 胜/平/负".padEnd(20) +
      "让球".padEnd(6) +
      "HHAD 胜/平/负".padEnd(20) +
      "单关/标记"
  );
  const fmt = (x) => (x == null ? "-" : x.toFixed(2));
  let favCount = 0;
  for (const m of matches) {
    const teams = `${m.home} vs ${m.away}`;
    const hadText = m.had
      ? `${fmt(m.had.h)}/${fmt(m.had.d)}/${fmt(m.had.a)}`
      : "-";
    const hhadText = m.hhad
      ? `${fmt(m.hhad.h)}/${fmt(m.hhad.d)}/${fmt(m.hhad.a)}`
      : "-";
    const line =
      m.hhad && m.hhad.goalLine != null
        ? `${m.hhad.goalLine > 0 ? "+" : ""}${m.hhad.goalLine}`
        : "-";
    const marks = [];
    const singles = [
      m.had?.single ? "胜平负" : "",
      m.hhad?.single ? "让球" : "",
    ].filter(Boolean);
    marks.push(singles.length ? singles.join("+") : "无");
    if (m.had?.bettingAllup === false) marks.push("胜平负不可串");
    if (m.hhad?.bettingAllup === false) marks.push("让球不可串");
    if (m.screen?.skip) {
      marks.push(`⛔跳过(${m.screen.skipReason})`);
    } else {
      const fav = favInfo(m, devigMethod);
      if (fav && fav.fair >= favMinFair) {
        favCount++;
        marks.push(`正路候选(${fav.dir === "h" ? "主" : "客"}胜 公允${pct(fav.fair, 0)})`);
      }
    }
    console.log(
      m.matchNumStr.padEnd(9) +
        m.matchTime.padEnd(7) +
        m.league.padEnd(7) +
        teams.padEnd(24) +
        hadText.padEnd(20) +
        line.padEnd(6) +
        hhadText.padEnd(20) +
        marks.join(" ")
    );
  }
  console.log(
    `\n说明：⛔跳过 = 确定性无损剪枝（深盘|让球|≥3 / 已开赛 / 无可串玩法 / 结构上限内无可达正EV方向，共 ${skippedMatches.length} 场），Step 4 直接跳过不搜新闻（未暴露任何方向缺口）。`
  );
  console.log(
    `「正路候选」= 待筛查场次中胜平负热门方公允 ≥${pct(favMinFair, 0)}（共 ${favCount} 场）：第一段对称查弱队与热门队（对称 2 条 + 战术克制 1 条），标记本身不是 evidence。`
  );
  if (activeLeagues.length < 2) {
    console.log(
      `⚠ 待筛查场次仅覆盖 ${activeLeagues.length} 个联赛（跨联赛 2串1 至少需 2 个不同联赛）→ 今日无跨联赛 2串1 可配，可直接输出今日弃盘，无需搜索新闻。`
    );
  } else {
    const byLeague = new Map();
    for (const m of activeMatches) {
      const k = m.league || "未分类";
      if (!byLeague.has(k)) byLeague.set(k, []);
      const fav = favInfo(m, devigMethod);
      const tag = fav && fav.fair >= favMinFair ? "[正路]" : "";
      byLeague.get(k).push(`${m.matchNumStr} ${m.home}vs${m.away}${tag}`);
    }
    console.log("\n== 待筛查清单（按联赛分组，同联赛动机/赛程查询合并 1 次） ==");
    for (const [lg, list] of byLeague) console.log(`  ${lg}（${list.length}场）：${list.join("；")}`);
  }

  const historyTargets = showSkipped ? matches : activeMatches;
  const withHistory = historyTargets.filter((m) => m.history);
  if (withHistory.length) {
    console.log(
      "\n== 盘口走势（初盘 → 当前，Shin 去水公允概率变化 pp；任一方向变化 ≥1.5pp 即视同有信号须深查，★异动 = ≥2pp 重点标记；本身不是 evidence） =="
    );
    for (const m of withHistory) {
      const parts = [];
      let bigMove = false;
      for (const [key, label] of [
        ["had", "胜平负"],
        ["hhad", "让球"],
      ]) {
        const hs = historySeries(m, key, devigMethod, quoteMs);
        if (!hs) continue;
        const deltas = DIRS.map((k) => (hs.now[k] - hs.open.p[k]) * 100);
        if (deltas.some((x) => Math.abs(x) >= 2)) bigMove = true;
        const d = deltas.map((x) => signed(x)).join("/");
        parts.push(
          `${label} 胜/平/负 ${d}（初盘 ${hs.open.t.slice(5, 16)}，变盘 ${hs.series.length - 1} 次，最近 ${hs.last.t.slice(5, 16)}）`
        );
      }
      if (parts.length)
        console.log(`${m.matchNumStr.padEnd(9)}${bigMove ? "★异动 " : ""}${parts.join("｜")}`);
    }
    if (!showSkipped && skippedMatches.length)
      console.log(`（已省略 ${skippedMatches.length} 场 ⛔跳过 场次的盘口走势；加 --show-skipped 可显示全部）`);
  }
  if (historyFail)
    console.log(
      `\n⚠ ${historyFail} 场赔率历史抓取失败：这些场次仅可观察，不出推荐。`
    );

  const lessons = loadLessons();
  if (lessons.items.length) {
    const st = lessonsReceiptState(lessons, arg("--receipt", LESSONS_RECEIPT));
    console.log(
      st.ok
        ? `\n经验教训：lessons/ 下共 ${lessons.items.length} 个文件，本次已读（${st.receipt.readAt.slice(0, 16)}，回执有效）。`
        : `\n⚠ 经验教训尚未就绪：${st.reason}。calc 会因此拒绝计算——提交候选前先运行本脚本的 lessons --compact 子命令读完行动清单（SKILL.md Step 0）。`
    );
  }
}

// ---------------- lessons ----------------
// 经验教训：每次复盘一个文件，放在技能目录的 lessons/ 下（不再追加进 SKILL.md）。
// 推荐分析前用 lessons 子命令一次输出全部，避免逐个文件读取时漏读。

const LESSONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "lessons"
);

// README.md 与下划线开头的文件是说明/模板，不算教训文件
function lessonFiles(dir = LESSONS_DIR) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.md$/i.test(f) && !/^readme\.md$/i.test(f) && !f.startsWith("_"))
    .sort()
    .map((f) => ({ name: f, path: path.join(dir, f) }));
}

function extractSection(text, heading) {
  const re = new RegExp(`^##\\s+${heading}\\s*$`, "m");
  const m = re.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(/^##\s+/m);
  const body = (next >= 0 ? rest.slice(0, next) : rest).trim();
  return body || null;
}

// 读取回执：lessons 子命令（--compact 或全文）读完后写入，calc 开头校验。
// 没有回执 / 回执过期 / 教训目录在读取之后有变动 → calc 拒绝计算（Step 0 不再只靠文字约束）
const SELF = fileURLToPath(import.meta.url);
const LESSONS_RECEIPT = "./sporttery-lessons-read.json";
const LESSONS_RECEIPT_MAX_AGE_H = 4;

// 教训头部「适用」标签 → 候选特征。calc 按合格候选的特征匹配有效教训，
// 在出推荐的那一刻把对应的「分析时怎么用」再打印到候选旁（读过 ≠ 用上）
// tactical 来自 picks.json 的可选字段 "tactical": true（候选引用了战术克制印证）
const LESSON_HIGH_DEV = 0.12;
const LESSON_TAGS = {
  全部: () => true,
  正路: (e) => e.lane === "fav",
  逆正路: (e) => e.lane === "anti-fav",
  不败方向: (e) => e.kind === "nolose",
  净胜球方向: (e) => e.kind === "margin",
  让球盘: (e) => e.pool === "hhad",
  胜平负: (e) => e.pool === "had",
  高偏离: (e) => e.dev >= LESSON_HIGH_DEV - 1e-9,
  早于开盘: (e) =>
    !!e.mv?.evidenceDate && !!e.mv?.openAt && e.mv.evidenceDate < e.mv.openAt.slice(0, 10),
  盘口已动: (e) => e.mv?.tag === "with" || e.mv?.tag === "against",
  战术克制: (e) => e.tactical === true,
};

// 一次读入全部教训文件并算出「实际生效状态」：
//   - 自身「状态」行含「有效」且不含「已作废」→ 自身有效（与此前口径一致）
//   - 另一份自身有效的教训在头部写了「- 作废：<本文件名>」→ 视为已作废；写了「- 修正：<本文件名>」→ 仍有效但标注以对方为准
//     （作废/修正关系记在新文件里：zip 覆盖安装把旧文件的状态行还原成「有效」时，本地新增的教训仍能让它保持作废）
function loadLessons(dir = LESSONS_DIR) {
  const items = lessonFiles(dir).map((f) => {
    const text = fs.readFileSync(f.path, "utf8").replace(/^﻿/, "");
    const head = text.split(/^##\s+/m)[0];
    const field = (label) =>
      head.match(new RegExp(`^[-*]\\s*${label}[：:]\\s*(.+)$`, "m"))?.[1].trim() ?? null;
    const fileNames = (s) => (s ? (s.match(/[A-Za-z0-9._-]+\.md/g) ?? []) : []);
    const status = field("状态") ?? "未标注";
    const tags = (field("适用") ?? "").split(/[,，、;；\s]+/).filter(Boolean);
    return {
      ...f,
      text,
      title: text.match(/^#\s+(.+)$/m)?.[1].trim() ?? "（无标题）",
      status,
      selfEffective: /有效/.test(status) && !/已作废/.test(status),
      tags,
      unknownTags: tags.filter((t) => !Object.hasOwn(LESSON_TAGS, t)),
      retires: fileNames(field("作废")),
      amends: fileNames(field("修正")),
      retiredBy: [],
      amendedBy: [],
      howTo: extractSection(text, "分析时怎么用") ?? extractSection(text, "教训"),
    };
  });
  const byName = new Map(items.map((i) => [i.name, i]));
  for (const it of items) {
    if (!it.selfEffective) continue;
    for (const n of it.retires) if (n !== it.name) byName.get(n)?.retiredBy.push(it.name);
    for (const n of it.amends) if (n !== it.name) byName.get(n)?.amendedBy.push(it.name);
  }
  for (const it of items) it.effective = it.selfEffective && !it.retiredBy.length;
  const hash = crypto.createHash("sha256");
  for (const it of items) hash.update(`${it.name}\n${it.text}\n`);
  return { dir, items, digest: hash.digest("hex").slice(0, 16) };
}

// 回执是否仍然有效；教训目录为空时无需回执
function lessonsReceiptState(lessons, receiptPath) {
  if (!lessons.items.length) return { ok: true, receipt: null };
  if (!fs.existsSync(receiptPath))
    return { ok: false, reason: `未找到读取回执 ${receiptPath}（本次分析还没有读教训）` };
  let r;
  try {
    r = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  } catch {
    return { ok: false, reason: `读取回执 ${receiptPath} 不是合法 JSON` };
  }
  if (r?.digest !== lessons.digest)
    return {
      ok: false,
      reason: `教训目录在上次读取（${r?.readAt ?? "时间未知"}）之后有变动（新增或修改了教训文件），或回执对应的不是本技能的 lessons/ 目录`,
    };
  const ageH = (Date.now() - Number(r.readAtMs)) / 3600000;
  if (!Number.isFinite(ageH) || ageH < 0 || ageH > LESSONS_RECEIPT_MAX_AGE_H)
    return {
      ok: false,
      reason: `读取回执已过期（读取于 ${r.readAt ?? "?"}，有效期 ${LESSONS_RECEIPT_MAX_AGE_H} 小时）`,
    };
  return { ok: true, receipt: r };
}

function runLessons() {
  const dir = path.resolve(arg("--dir", LESSONS_DIR));
  const lessons = loadLessons(dir);
  const files = lessons.items;
  if (!files.length) {
    console.log(
      `经验教训目录暂无教训文件：${dir}\n复盘后按 lessons/README.md 的命名与格式新增（一次复盘一个文件）。`
    );
    return;
  }
  const listOnly = hasFlag("--list");
  const compact = !listOnly && hasFlag("--compact");
  const modeNote = listOnly
    ? "以下只是清单；推荐分析前须读行动清单（--compact）或全文。"
    : compact
      ? "精简行动清单模式（省 token）：仅输出有效教训的「分析时怎么用」；复盘或需查历史详情时去掉 --compact 读全文。"
      : "全文模式：推荐分析前须全部读完，逐条对照「分析时怎么用」；状态不是「有效」的，以修正它的那份教训为准。";
  console.log(`== 经验教训：共 ${files.length} 个文件（${dir}）==\n${modeNote}`);
  // 实际生效状态：被别的教训声明作废时，以声明为准（旧文件自己的状态行可能已被覆盖安装还原）
  const statusShown = (f) =>
    f.retiredBy.length
      ? `已被 ${f.retiredBy.join("、")} 作废（由该文件头部的「作废」行声明；本文件状态行原文：${f.status}）`
      : f.status;
  const amendNote = (f) =>
    f.amendedBy.length ? `已被 ${f.amendedBy.join("、")} 修正：两者不一致时以后者为准` : null;
  for (const f of files) {
    if (listOnly) {
      console.log(
        `- ${f.name}\n    ${f.title}\n    状态：${statusShown(f)}` +
          (amendNote(f) ? `\n    ${amendNote(f)}` : "") +
          `\n    适用：${f.tags.length ? f.tags.join("、") : "（未标注，calc 不会在候选旁重提）"}`
      );
    } else if (compact) {
      if (!f.effective) {
        console.log(`\n[已失效/已替换] ${f.name}｜状态：${statusShown(f)}`);
        continue;
      }
      const extra = [f.status === "有效" ? null : `状态说明：${f.status}`, amendNote(f)]
        .filter(Boolean)
        .map((x) => `\n  ${x}`)
        .join("");
      console.log(`\n[${f.name}] ${f.title}${extra}\n${f.howTo ?? f.text.trimEnd()}`);
    } else {
      const derived = [f.retiredBy.length ? `状态以此为准：${statusShown(f)}` : null, amendNote(f)]
        .filter(Boolean)
        .map((x) => `\n（脚本判定）${x}`)
        .join("");
      console.log(`\n===== ${f.name} =====${derived}\n${f.text.trimEnd()}`);
    }
  }
  const active = files.filter((f) => f.effective);
  const retiredCount = files.length - active.length;
  if (compact) {
    console.log(
      `\n== 以上共 ${files.length} 份教训（有效 ${active.length} 份，已失效/替换 ${retiredCount} 份；最近一份 ${files.at(-1).name}）==`
    );
  } else if (!listOnly) {
    console.log(`\n== 以上共 ${files.length} 个经验教训文件 ==`);
  }
  for (const f of files)
    if (f.unknownTags.length)
      console.log(
        `⚠ ${f.name}：「适用」里有未识别的标签 ${f.unknownTags.join("、")}（可用：${Object.keys(LESSON_TAGS).join("、")}），calc 不会按它匹配候选`
      );
  const untagged = active.filter((f) => !f.tags.some((t) => Object.hasOwn(LESSON_TAGS, t)));
  if (untagged.length)
    console.log(
      `⚠ ${untagged.length} 份有效教训没有可用的「适用」标签（${untagged.map((f) => f.name).join("、")}）：calc 不会在候选旁重提它们，只能靠本次阅读记住`
    );
  if (listOnly) return;
  // 读取回执：只有真正输出了教训内容（行动清单或全文）才写；--list 不算读过
  const receiptPath = arg("--receipt", LESSONS_RECEIPT);
  const readAt = nowBeijing();
  try {
    fs.writeFileSync(
      receiptPath,
      JSON.stringify(
        {
          readAt,
          readAtMs: Date.now(),
          mode: compact ? "compact" : "full",
          dir,
          total: files.length,
          active: active.length,
          retired: retiredCount,
          latest: files.at(-1).name,
          digest: lessons.digest,
        },
        null,
        2
      ),
      "utf8"
    );
    console.log(
      `读取回执已写入：${receiptPath}（calc 开头会校验：没有回执、超过 ${LESSONS_RECEIPT_MAX_AGE_H} 小时、或教训文件在此之后有变动 → 拒绝计算，需重新运行本命令）`
    );
  } catch (e) {
    console.log(
      `⚠ 读取回执写入失败（${e?.message ?? e}）：calc 将因找不到回执而拒绝计算。请在可写目录运行，或用 --receipt FILE 指定回执路径（calc 传同一路径）`
    );
  }
}

// ---------------- calc ----------------

function loadJson(path, what) {
  if (!fs.existsSync(path)) die(`${what}文件不存在：${path}`);
  try {
    return JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (e) {
    die(`${what}文件不是合法 JSON：${path}`);
  }
}

async function recheckMarket(data, quoteMs, evaluated) {
  const value = await getJson(API_URL, "推荐前实时赛单", { retries: 1, timeoutMs: 5000 });
  const checkedMs = Date.now();
  const day = value?.matchInfoList?.find((item) => item.businessDate === data.businessDate);
  const matches = new Map((day?.subMatchList ?? []).map((match) => [String(match.matchId), match]));
  const at = new Date(checkedMs).toISOString();
  return evaluated.map((leg) => {
    const match = matches.get(String(leg.match.matchId));
    const meta = match?.poolList?.find((pool) => pool.poolCode === leg.pool.toUpperCase());
    const current = match?.[leg.pool];
    const kickoffMs = beijingTimestamp(`${match?.matchDate} ${match?.matchTime}`);
    const closesMs = meta?.poolCloseDate || meta?.poolCloseTime
      ? beijingTimestamp(`${meta.poolCloseDate ?? ""} ${meta.poolCloseTime ?? ""}`) : kickoffMs;
    const selling = match?.matchStatus === "Selling" && meta?.poolStatus === "Selling" && Number(meta.bettingAllup) === 1;
    const sameQuote = current && DIRS.every((dir) => num(current[dir]) === leg.match[leg.pool][dir]) &&
      (leg.pool !== "hhad" || num(current.goalLine) === leg.goalLine);
    const valid = selling && sameQuote && kickoffMs === timestamp(leg.rec.kickoffAt) &&
      checkedMs < kickoffMs && checkedMs < closesMs && checkedMs - quoteMs < SNAPSHOT_TTL_MS;
    return { leg, at, valid };
  });
}

async function runCalc() {
  const dataPath = arg("--data");
  const picksPath = arg("--picks");
  if (!dataPath || !picksPath)
    die("calc 需要 --data <matches.json> 和 --picks <picks.json>");
  const data = loadJson(dataPath, "赛事数据");
  const input = loadJson(picksPath, "候选");

  // Step 0 校验：本次分析必须先读过教训（lessons 子命令写入读取回执），否则不出任何推荐
  const lessonsDoc = loadLessons(path.resolve(arg("--lessons-dir", LESSONS_DIR)));
  const lessonsState = lessonsReceiptState(lessonsDoc, arg("--receipt", LESSONS_RECEIPT));
  if (!lessonsState.ok)
    die(
      `经验教训校验未通过：${lessonsState.reason}。\n` +
        `请先在当前目录运行  node "${SELF}" lessons --compact  读完行动清单（SKILL.md Step 0），再跑 calc。\n` +
        `回执只能由 lessons 子命令写入，不要手写或改动回执文件。`
    );
  const lessonsRead = lessonsState.receipt;

  const bankroll = Number(arg("--bankroll", input.bankroll));
  if (!Number.isFinite(bankroll) || bankroll <= 0) die("银行库 B 必须为正数");
  const legs = Number(arg("--legs", input.legs ?? 2));
  if (![2, 3].includes(legs)) die("--legs 只支持 2 或 3");
  const minEv = Number(arg("--min-ev", 0.08));
  if (!Number.isFinite(minEv) || minEv <= 0 || minEv >= 1) die("--min-ev 必须在 0~1 之间");
  const shrink = Number(arg("--shrink", input.shrink ?? 0.7));
  if (!Number.isFinite(shrink) || shrink < 0 || shrink > 1)
    die("--shrink 必须在 0~1 之间（1 = 关闭收缩）");
  const devCapPp = Number(arg("--dev-cap", input.devCapPp ?? 20));
  if (!Number.isFinite(devCapPp) || devCapPp <= 0)
    die("--dev-cap 必须为正数（百分点）");
  const devCap = devCapPp / 100;
  const devigMethod = String(arg("--devig", input.devig ?? "shin")).toLowerCase();
  if (!["shin", "proportional"].includes(devigMethod))
    die("--devig 只支持 shin 或 proportional");
  // 长赔防护：公允概率低于下限的方向结构性弃盘（实测公允 p<20% 的方向等注 ROI −12%~−42%）
  const minFair = Number(arg("--min-fair", input.minFair ?? 0.18));
  if (!Number.isFinite(minFair) || minFair < 0 || minFair >= 1)
    die("--min-fair 必须在 0~1 之间（0 = 关闭长赔防护）");
  // 相对偏离上限：dev ≤ 公允概率 × 该系数（绝对 pp 在长赔方向上是巨大的相对主张）
  const devRelCap = Number(arg("--dev-rel-cap", input.devRelCap ?? 0.5));
  if (!Number.isFinite(devRelCap) || devRelCap <= 0)
    die("--dev-rel-cap 必须为正数（如 0.5 = 偏离不超过公允概率的 50%）");
  const minHit = Number(arg("--min-hit", input.minHit ?? 0.18));
  if (!Number.isFinite(minHit) || minHit < 0 || minHit > 1)
    die("--min-hit 必须在 0~1 之间");
  const maxShow = Number(arg("--max-show", input.maxShow ?? 8));
  if (!Number.isInteger(maxShow) || maxShow < 1) die("--max-show 必须为正整数");
  const maxTotalRaw = arg("--max-total");
  const maxTotal = maxTotalRaw == null ? null : Number(maxTotalRaw);
  if (maxTotal !== null && (!Number.isFinite(maxTotal) || maxTotal <= 0))
    die("--max-total 必须为正数（元）");
  const showGap = hasFlag("--show-gap");
  // 旧 claim 档位映射表（CLI > 输入 JSON > 默认值），仅兼容用
  const ladderPp =
    parseLadder(arg("--dev-ladder")) ?? parseJsonLadder(input.devLadder);
  const ladder = {
    weak: ladderPp.weak / 100,
    medium: ladderPp.medium / 100,
    strong: ladderPp.strong / 100,
  };
  // 让球盘偏离封顶（pp）：让球线与让球水位是市场为强弱差专门定价的产物，公开强弱差情报通常已被线吸收。
  // 兼容两种写法：pp 数字（如 10）或旧档位名（weak/medium/strong，按 ladder 映射）
  const hhadCapRaw = String(arg("--hhad-cap", input.hhadCap ?? "medium")).trim();
  let hhadCapPp;
  if (/^\d+(\.\d+)?$/.test(hhadCapRaw)) {
    hhadCapPp = Number(hhadCapRaw);
    if (!Number.isFinite(hhadCapPp) || hhadCapPp <= 0)
      die("--hhad-cap 数字必须为正数（pp）");
  } else {
    const capTier = hhadCapRaw.toLowerCase();
    if (!["weak", "medium", "strong"].includes(capTier))
      die("--hhad-cap 支持 pp 数字或 weak/medium/strong 档位名");
    hhadCapPp = ladderPp[capTier];
  }
  const hhadCap = hhadCapPp / 100;
  // 不败方向单独封顶（默认 16pp）：它与胜平负盘定价的是同一件事（让球方胜不胜），不属于"净胜球边际"；
  // 但 2026-12-07 复盘的教训正是在这个方向上用旧伤停新闻给高偏离，所以超过让球盘基础封顶的部分
  // 必须过盘口走势硬门槛（证据早于开盘 / 盘口已顺势移动 / 无赔率历史可核对 → 拒收）
  const noLoseCapPp = Number(arg("--nolose-cap", input.noLoseCap ?? 16));
  if (!Number.isFinite(noLoseCapPp) || noLoseCapPp <= 0)
    die("--nolose-cap 必须为正数（pp）；设为与 --hhad-cap 相同即关闭不败方向的额外空间");
  const noLoseCap = noLoseCapPp / 100;
  // 正路通道：胜平负热门方（公允 ≥ favMinFair）单腿 EV 线降到 favMinEv（两条 +4% 的腿串起来整串 EV 仍 >+8%）。
  // 现行 +8% 单腿线叠加 λ 收缩后，热门方向需要 16pp 以上的偏离，普通证据永远过不了线，候选只剩低命中方向
  const favMinEv = Number(arg("--fav-min-ev", input.favMinEv ?? 0.04));
  if (!Number.isFinite(favMinEv) || favMinEv <= 0 || favMinEv >= 1)
    die("--fav-min-ev 必须在 0~1 之间（如 0.04；设为与 --min-ev 相同即关闭正路通道）");
  const favMinFair = Number(arg("--fav-min-fair", input.favMinFair ?? 0.6));
  if (!Number.isFinite(favMinFair) || favMinFair <= 0 || favMinFair >= 1)
    die("--fav-min-fair 必须在 0~1 之间（正路通道的公允概率下限，默认 0.6）");
  const laneOpen = favMinEv < minEv - 1e-12;
  const favEvLine = laneOpen ? favMinEv : minEv;
  // 含正路腿的串关仓位封顶：短赔下凯利值对概率误差极敏感（奖金 1.25 时 p 差 1pp，凯利差 5pp）
  const favStakeCap = Number(arg("--fav-stake-cap", input.favStakeCap ?? 1));
  if (!Number.isFinite(favStakeCap) || favStakeCap <= 0)
    die("--fav-stake-cap 必须为正数（含正路腿的串关仓位上限，单位 %）");
  // 逆正路硬门槛：对公允 ≥ favMinFair 的热门唱反调，证据必须尚未被定价（off = 退回仅警告）
  const antiFavGateRaw = String(
    arg("--anti-fav-gate", input.antiFavGate ?? "on")
  ).toLowerCase();
  if (!["on", "off"].includes(antiFavGateRaw)) die("--anti-fav-gate 只支持 on 或 off");
  const antiFavGate = antiFavGateRaw === "on";
  if (!validDate(data.businessDate) || !Array.isArray(data.matches)) die("赛事数据缺少有效业务日或赛单");
  if (hasFlag("--open-grace-days")) die("--open-grace-days 已移除；盘口核对按带时区的首次发布时间");
  const nowMs = Date.now();
  const quoteMs = timestamp(data.quoteObservedAt);
  const diagnosticCutoff = Number.isFinite(quoteMs) ? quoteMs : beijingTimestamp(data.fetchedAt);
  const snapshotFresh = data.source === API_URL && quoteMs <= nowMs && nowMs - quoteMs < SNAPSHOT_TTL_MS;
  const noSave = hasFlag("--no-save");
  const diagnosticOnly = noSave || showGap || !antiFavGate || input.exampleOnly === true ||
    minEv < 0.08 || favMinEv < 0.04 || favMinFair < 0.6 || favStakeCap > 1 ||
    minHit < 0.18 || minFair < 0.18 || devCapPp > 20 || devRelCap > 0.5 || hhadCapPp > 12 || noLoseCapPp > 16;
  const screening = selectionScreen(input.screening, data.matches);
  const screeningByNum = new Map(screening.map((entry) => [entry.matchNumStr, entry]));
  const byNum = new Map((data.matches ?? []).map((m) => [m.matchNumStr, m]));
  const picks = (Array.isArray(input.picks) ? input.picks : []).filter(
    (p) => p && typeof p === "object"
  );

  // 上一次运行的快照：用于检测"证据不变而 dev 上调"（凑线）与方向变更，并保留被撤回的候选
  const predOut =
    arg("--pred-out") ?? `./sporttery-predictions-${data.businessDate}.json`;
  let prev = null;
  if (fs.existsSync(predOut)) {
    try {
      const doc = JSON.parse(fs.readFileSync(predOut, "utf8"));
      if (doc?.businessDate === data.businessDate) prev = doc;
    } catch {
      console.log(`⚠ 已有预测快照 ${predOut} 不是合法 JSON，本次不做跨运行比对`);
    }
  }
  const ledgerPath = `./sporttery-dev-ledger-${data.businessDate}.json`;
  if ([ledgerPath, dataPath, picksPath].some((file) => path.resolve(file) === path.resolve(predOut)))
    die("--pred-out 不得覆盖证据账本、赛单或候选输入");
  if (!noSave) {
    const lock = `${ledgerPath}.lock`;
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
    } catch (error) {
      die(`证据账本无法加锁：${error.message}`);
    }
    process.once("exit", () => fs.rmSync(lock, { force: true }));
  }
  const ledger = fs.existsSync(ledgerPath) ? loadJson(ledgerPath, "证据账本") : {};
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) die("证据账本格式无效");

  // 候选池结构：让球盘过度集中 = "追逐高赔缺口"的结构性偏差（2026-12-07 复盘教训）
  const poolSub = { had: 0, hhad: 0, hhadNoLose: 0 };
  const laneSub = { fav: 0, antiFav: 0 };
  const dupCount = new Map();
  for (const p of picks) {
    if (p.pool === "had" || p.pool === "hhad") poolSub[p.pool]++;
    if (
      hhadKind(p.pool, byNum.get(p.matchNumStr)?.hhad?.goalLine, p.pick) === "nolose"
    )
      poolSub.hhadNoLose++;
    dupCount.set(p.matchNumStr, (dupCount.get(p.matchNumStr) ?? 0) + 1);
    const pm = byNum.get(p.matchNumStr);
    const ln = pm
      ? laneOf(favInfo(pm, devigMethod), favMinFair, p.pool, pm.hhad?.goalLine, p.pick)
      : null;
    if (ln === "fav") laneSub.fav++;
    else if (ln === "anti-fav") laneSub.antiFav++;
  }
  const poolTotal = poolSub.had + poolSub.hhad;
  const marginSub = poolSub.hhad - poolSub.hhadNoLose;
  const marginConcWarn = marginSub >= 3 && marginSub / poolTotal > 2 / 3;
  const noLoseConcWarn =
    poolSub.hhadNoLose >= 3 && poolSub.hhadNoLose / poolTotal > 2 / 3;
  const poolConcWarn = marginConcWarn || noLoseConcWarn;
  const antiFavConcWarn =
    laneSub.antiFav >= 3 && laneSub.antiFav / Math.max(1, picks.length) > 2 / 3;

  const gapTable = [];
  let legacyCount = 0;
  let conflictCount = 0;
  let warnCount = 0;
  const evaluated = [];
  const rejected = [];
  const records = [];
  const notes = [];

  for (const p of picks) {
    const m = byNum.get(p.matchNumStr);
    // 每条候选都进快照（含结构性拒收），防止复盘只看到"幸存者"
    const rec = {
      matchNumStr: p.matchNumStr ?? null,
      matchId: m?.matchId ?? null,
      quoteObservedAt: data.quoteObservedAt ?? null,
      pool: p.pool ?? null,
      pick: p.pick ?? null,
      tactical: p.tactical === true, // 可选标记：候选引用了战术克制印证（仅 true 生效）
      status: "弃盘",
      valueState: "unverified",
      structural: true,
    };
    const reject = (reason, state = "rejected") => {
      rec.rejectReason = reason;
      rec.status = state === "unverified" ? "观察" : "弃盘";
      rec.valueState = state;
      rejected.push({ raw: p, match: m, rec, reason });
      records.push(rec);
    };
    if (!m) {
      reject("编号在赛事数据中不存在");
      continue;
    }
    rec.league = m.league;
    if (dupCount.get(p.matchNumStr) > 1) {
      reject(
        `同一场比赛提交了 ${dupCount.get(p.matchNumStr)} 个方向，全部拒收：每场只提交证据最有指向性的一个方向`
      );
      continue;
    }
    // 基础规则：深盘场次强制弃盘（纪律进脚本）
    const deepLine = m.hhad?.goalLine;
    if (deepLine != null && Math.abs(deepLine) >= 3) {
      reject(`基础规则：深盘（让球 ${deepLine}，|让球|≥3），弃盘`);
      continue;
    }
    // 已开赛的场次无法出票
    const kickoffMs = beijingTimestamp(`${m.matchDate} ${m.matchTime}`);
    if (!Number.isFinite(kickoffMs)) {
      reject("开赛时间无效，无法确认可售", "unverified");
      continue;
    }
    rec.kickoffAt = new Date(kickoffMs).toISOString();
    if (nowMs >= kickoffMs) {
      reject(`已开赛（北京时间 ${m.matchDate} ${m.matchTime}），弃盘`);
      continue;
    }
    // 方向缺口表（仅 --show-gap）：各方向过 EV 铁线所需偏离与结构上限内的可行性
    if (showGap && !gapTable.some((g) => g.matchNumStr === m.matchNumStr)) {
      const gapRows = [];
      for (const poolKey of ["had", "hhad"]) {
        const fair = poolFair(m[poolKey], devigMethod);
        if (!fair) continue;
        for (const dir of DIRS) {
          const o = num(m[poolKey][dir]);
          const gapLine =
            laneOf(favInfo(m, devigMethod), favMinFair, poolKey, m.hhad?.goalLine, dir) ===
            "fav"
              ? favEvLine
              : minEv;
          const devNeed =
            shrink > 0 ? Math.max(0, ((1 + gapLine) / o - fair[dir]) / shrink) : Infinity;
          const capDev = Math.min(
            devCap,
            poolKey !== "hhad"
              ? Infinity
              : hhadKind("hhad", m.hhad.goalLine, dir) === "nolose"
                ? noLoseCap
                : hhadCap,
            devRelCap * fair[dir]
          );
          gapRows.push({
            pool: poolKey,
            dir,
            devNeed,
            feasible: fair[dir] >= minFair && devNeed <= capDev + 1e-9,
          });
        }
      }
      gapRows.sort((a, b) => a.devNeed - b.devNeed);
      gapTable.push({ matchNumStr: m.matchNumStr, rows: gapRows });
    }
    if (!["had", "hhad"].includes(p.pool)) {
      reject("pool 必须是 had 或 hhad");
      continue;
    }
    if (!DIRS.includes(p.pick)) {
      reject("pick 必须是 h / d / a（胜 / 平 / 负）");
      continue;
    }
    const pool = m[p.pool];
    const odds = num(pool?.[p.pick]);
    if (!odds || odds <= 1) {
      reject("该玩法此方向无固定奖金数据");
      continue;
    }
    if (pool.selling === false) {
      reject("该玩法当前未开售，弃盘");
      continue;
    }
    if (pool.bettingAllup === false) {
      reject("该玩法不开售串关（过关），无法进入 2串1，弃盘");
      continue;
    }
    if (p.pool === "hhad" && !Number.isInteger(pool.goalLine)) {
      reject("让球线缺失或无效，无法确认该玩法", "unverified");
      continue;
    }
    const closesMs = pool.closesAt == null ? kickoffMs : beijingTimestamp(pool.closesAt);
    if (nowMs >= closesMs) {
      reject("该玩法已过官方停售时间，弃盘");
      continue;
    }
    // 去水公允概率（默认 Shin）；三个方向价格不全时无法去水
    const fair = poolFair(pool, devigMethod);
    if (!fair) {
      reject("该玩法三个方向固定奖金不全，无法去水计算公允概率");
      continue;
    }
    const margin = fair.margin;
    const pMkt = fair[p.pick];
    const pickLabel = { h: "胜", d: "平", a: "负" }[p.pick];
    const poolLabel = p.pool === "had" ? "胜平负" : `让球(${pool.goalLine})`;
    const kind = hhadKind(p.pool, pool.goalLine, p.pick);
    const noLoseLabel =
      kind === "nolose" ? (p.pick === "h" ? "〔主队不败〕" : "〔客队不败〕") : "";
    const fav = favInfo(m, devigMethod);
    const lane = laneOf(fav, favMinFair, p.pool, pool.goalLine, p.pick);
    const evLine = lane === "fav" ? favEvLine : minEv;
    const desc = `${m.matchNumStr} ${m.home} vs ${m.away} ${poolLabel}${pickLabel}${noLoseLabel}${LANE_LABEL[lane] ?? ""} @${odds.toFixed(2)}`;
    Object.assign(rec, {
      desc,
      hhadKind: kind,
      lane,
      favDir: fav?.dir ?? null,
      favFair: fav?.fair ?? null,
      evLine,
      goalLine: p.pool === "hhad" ? (num(pool.goalLine) ?? 0) : null,
      odds,
      pMkt,
      pMktProp: poolFair(pool, "proportional")[p.pick],
      pMktShin: poolFair(pool, "shin")[p.pick],
    });
    if (!p.reason || !String(p.reason).trim()) {
      reject("缺少 reason：每场候选必须写明判断理由");
      continue;
    }
    // 判断 p 的来源：dev 偏离值（模型综合全部证据提交）为主；claim/prob 为兼容格式
    let prob, dev, claim = null, format;
    const evItems = normEvidence(p.evidence);
    if (p.dev != null) {
      dev = Number(p.dev) / 100; // dev 字段单位为 pp，内部统一换算为小数
      if (!Number.isFinite(dev) || dev < 0) {
        reject(
          "dev 必须是 ≥0 的数字（单位 pp）：偏离为负说明提交的方向与证据指向矛盾，请核对 pool/pick"
        );
        continue;
      }
      if (p.claim != null || p.prob != null) conflictCount++;
      format = "dev";
    } else if (p.claim != null) {
      claim = String(p.claim).toLowerCase();
      if (!CLAIMS.includes(claim)) {
        reject(`claim 必须是 ${CLAIMS.join("/")}`);
        continue;
      }
      dev = claim === "none" ? 0 : ladder[claim];
      legacyCount++;
      format = "claim";
    } else if (p.prob != null) {
      prob = Number(p.prob);
      if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) {
        reject("prob 必须是 0~1 之间的真实胜率估计");
        continue;
      }
      dev = prob - pMkt;
      format = "legacy";
      legacyCount++;
    } else {
      reject(
        "缺少 dev 偏离值（pp，模型综合全部证据确定）；旧 claim/prob 格式仍兼容但不再推荐"
      );
      continue;
    }
    if (format !== "legacy") prob = pMkt + dev;
    const signalProbability = pMkt + shrink * dev;
    const evClaimed = prob * odds - 1;
    const signalEv = signalProbability * odds - 1;
    const reason = String(p.reason).trim();
    const evidence = evItems.map((i) => i.text);
    Object.assign(rec, {
      structural: false,
      pClaimed: prob,
      pUsed: null,
      signalProbability,
      signalEv,
      dev,
      evClaimed,
      format,
      claim,
      evidence,
      devWarn: null,
      marketMove: null,
    });
    if (!(prob > 0 && prob < 1)) {
      reject(`判断概率 ${pct(prob, 1)} 不在 (0, 100%)，拒收`);
      continue;
    }
    // 让球盘偏离封顶：让球线与水位已专门定价强弱差，公开强弱差情报通常已被线吸收
    if (kind === "nolose" && dev > noLoseCap + 1e-9) {
      reject(
        `不败方向偏离封顶 ${noLoseCapPp}pp，不接受 +${(dev * 100).toFixed(1)}pp（--nolose-cap 可调）：该方向等价于"让球方胜率被高估了多少"，高于封顶的主张不接受`
      );
      continue;
    }
    if (kind === "margin" && dev > hhadCap + 1e-9) {
      reject(
        `让球盘净胜球方向偏离封顶 ${hhadCapPp}pp，不接受 +${(dev * 100).toFixed(1)}pp：让球线与让球水位是市场为强弱差专门定价的产物，公开强弱差情报通常已被线吸收。若该条证据只指向"谁赢/谁不败"（结果证据），请改用胜平负盘或让球 ±1 盘的不败方向提交；若证据确实指向净胜球边际（大胜/穿盘/恰赢一球），请把 dev 压到封顶内重新提交`
      );
      continue;
    }
    if (Math.abs(dev) > devCap + 1e-9) {
      reject(
        `偏离公允概率 ${(dev * 100).toFixed(1)}pp 超过硬上限 ±${devCapPp}pp，拒收`
      );
      continue;
    }
    // 长赔防护：低公允概率方向是实测最亏的区域，且绝对 pp 偏离在这里最容易"过线"
    if (pMkt < minFair - 1e-9) {
      reject(
        `长赔防护：该方向公允概率 ${pct(pMkt, 1)} 低于下限 ${pct(minFair, 0)}（--min-fair 可调），结构性弃盘——长赔方向等注回报最差，EV 铁线在这里最容易被小偏离"凑过"`
      );
      continue;
    }
    if (dev > devRelCap * pMkt + 1e-9) {
      reject(
        `相对偏离上限：dev=+${(dev * 100).toFixed(1)}pp 超过公允概率 ${pct(pMkt, 1)} 的 ${Math.round(devRelCap * 100)}%（上限 ${(devRelCap * pMkt * 100).toFixed(1)}pp，--dev-rel-cap 可调）。在低概率方向上，同样的 pp 是成倍的相对主张，请下调 dev 或放弃`
      );
      continue;
    }
    const facts = (Array.isArray(p.evidence) ? p.evidence : []).map((item) =>
      evidenceFact(item, m.matchId, Math.min(diagnosticCutoff, nowMs), kickoffMs));
    const primary = facts.filter((fact) => fact?.role === "primary");
    const moves = primary.map((fact) => marketMove(m, p.pool, p.pick, fact, devigMethod, diagnosticCutoff));
    const pending = moves.findIndex((move) => move?.tag !== "flat");
    const mv = moves[pending < 0 ? 0 : pending] ?? null;
    rec.marketMove = mv;
    rec.marketMoves = moves;
    rec.evidenceFacts = facts.filter(Boolean);
    const blockers = [];
    if (!primary.length || facts.includes(null)) {
      blockers.push("主项证据缺失或核验字段/时间无效");
      rec.signalProbability = null;
      rec.signalEv = null;
    }
    if (pending >= 0) {
      const summary = mv?.tag ? MOVE_LABEL[mv.tag] : "缺少截点前的盘口历史";
      const drift = mv?.driftSinceEvPp;
      rec.devWarn = `${primary[pending].factId}：${summary}${drift == null ? "" : ` ${signed(drift)}pp`}，待复核`;
      blockers.push(rec.devWarn);
      warnCount++;
    }
    if (primary.length && snapshotFresh && !diagnosticOnly) {
      const ledgerKey = `match:${m.matchId}`;
      const prior = ledger[ledgerKey];
      const seen = prior?.facts ?? [];
      const direction = `${p.pool}:${p.pick}:${rec.goalLine ?? ""}`;
      const timeKey = (fact) => fact.publishedMs ?? timestamp(`${fact.publishedAt}T00:00:00+08:00`);
      const matchesFact = (left, right) => left.factId === right.factId || left.urlKey === right.urlKey;
      const redated = primary.some((fact) => seen.some((old) => matchesFact(fact, old) &&
        (old.publishedMs === null ? timeKey(fact) >= timeKey(old) + 86_400_000 :
          fact.publishedMs === null || timeKey(fact) > timeKey(old))));
      const newestSeen = Math.max(-Infinity, ...seen.map(timeKey));
      const newPrimary = primary.some((fact, index) => fact.publishedMs > newestSeen && moves[index]?.tag === "flat" &&
        !seen.some((old) => matchesFact(fact, old)));
      if (redated || (prior && !newPrimary && (dev > prior.dev + 1e-9 || direction !== prior.direction))) {
        reject(redated ? "已登记事实不得改写为更晚公开" : "没有已核验的新主项事实，不能提高 dev 或改变方向");
        continue;
      }
      const known = [...seen];
      for (const { factId, urlKey, publishedAt, publishedMs } of primary) {
        const fact = { factId, urlKey, publishedAt, publishedMs };
        if (!known.some((old) => old.factId === factId && old.urlKey === urlKey && timeKey(old) <= timeKey(fact))) known.push(fact);
      }
      ledger[ledgerKey] = { direction, dev, facts: known };
    }
    if (!snapshotFresh || !(quoteMs < kickoffMs)) blockers.push("缺少五分钟内的官方报价快照，请重新 fetch");
    if (pool.selling !== true || pool.bettingAllup !== true || !Number.isFinite(closesMs) ||
        (pool.updatedAt != null && !(beijingTimestamp(pool.updatedAt) <= quoteMs)))
      blockers.push("可售/串关状态未知、停售信息或报价时间无效");
    if (screeningByNum.get(p.matchNumStr)?.stage !== "deep-reviewed") blockers.push("缺少该场的深查记录");
    if (format !== "dev") blockers.push("旧 claim/prob 仅供观察");
    if (diagnosticOnly) blockers.push("诊断模式、示例或放宽参数不输出推荐或仓位");
    const estimate = independentEstimate(p.reference, {
      matchId: m.matchId, pool: p.pool, pick: p.pick, goalLine: rec.goalLine, cutoffMs: quoteMs, kickoffMs,
    });
    if (!estimate) blockers.push("缺少同方向、同截点、经样本外验证的独立概率");
    if (blockers.length) {
      reject(blockers.join("；"), "unverified");
      continue;
    }

    const pUsed = estimate.lowerBound;
    const ev = pUsed * odds - 1;
    const kelly = ev / (odds - 1);
    const tier = tierOf(kelly);
    Object.assign(rec, { pUsed, ev, kelly, tierLabel: tier.label, reference: estimate });

    if (ev <= evLine) {
      reject(
        `独立概率下界 EV=${pct(ev)} 未过 +${+(evLine * 100).toFixed(2)}% ${lane === "fav" && laneOpen ? "正路通道线" : "铁线"}，弃盘`, "no-edge"
      );
      continue;
    }
    if (tier.pct === 0) {
      reject(`独立概率下界凯利=${pct(kelly)} <5% → 「不玩」，弃盘`, "no-edge");
      continue;
    }
    rec.status = "合格";
    rec.valueState = "qualified";
    records.push(rec);
    evaluated.push({
      match: m,
      pool: p.pool,
      pick: p.pick,
      tactical: p.tactical === true,
      goalLine: rec.goalLine,
      desc,
      league: m.league,
      leagueKey: m.leagueId ?? m.league,
      odds,
      prob,
      pUsed,
      pMkt,
      margin,
      dev,
      ev,
      evClaimed,
      kelly,
      tier,
      reason,
      format,
      claim,
      devWarn: rec.devWarn,
      mv,
      lane,
      kind,
      rec,
      evLine,
    });
  }

  if (evaluated.length) {
    let checks;
    try {
      checks = await recheckMarket(data, quoteMs, evaluated);
    } catch (error) {
      checks = evaluated.map((leg) => ({ leg, at: null, valid: false, error: error.message }));
    }
    evaluated.length = 0;
    for (const { leg, at, valid, error } of checks) {
      leg.rec.saleRecheckedAt = at;
      if (valid) {
        evaluated.push(leg);
        continue;
      }
      const reason = error ?? "实时复核不通过（价格或让球变化、开售/串关/停售状态、开赛时间或快照有效期），需重新 fetch";
      Object.assign(leg.rec, { status: "观察", valueState: "unverified", rejectReason: reason,
        pUsed: null, ev: null, kelly: null, tierLabel: null });
      rejected.push({ raw: leg.rec, match: leg.match, rec: leg.rec, reason });
    }
  }

  // 教训对照：按合格候选的特征匹配带「适用」标签的有效教训，命中的教训名写进该候选的快照记录
  const lessonHits = [];
  for (const ls of lessonsDoc.items) {
    if (!ls.effective) continue;
    const hit = evaluated.filter((e) => ls.tags.some((t) => Object.hasOwn(LESSON_TAGS, t) && LESSON_TAGS[t](e)));
    if (!hit.length) continue;
    lessonHits.push({ ls, hit });
    for (const e of hit) (e.rec.lessons ??= []).push(ls.name);
  }

  console.log(`银行库 B：${bankroll} 元｜串关腿数：${legs}｜EV 铁线：+${minEv * 100}%`);
  console.log(`赛事业务日：${data.businessDate}｜官方报价截点：${data.quoteObservedAt ?? "未知"}｜抓取完成：${data.fetchedAt}`);
  if (!snapshotFresh) console.log("⚠ 报价快照缺失、来源/时间无效或超过五分钟，仅供观察。");
  const screenCounts = Object.fromEntries(["structural-skip", "heuristic-stop", "deep-reviewed", "unknown"].map((stage) =>
    [stage, screening.filter((entry) => entry.stage === stage).length]));
  console.log(`筛查漏斗：${screening.length} 场 → 结构跳过 ${screenCounts["structural-skip"]} / 启发式早停 ${screenCounts["heuristic-stop"]} / 深查 ${screenCounts["deep-reviewed"]} / 未记录 ${screenCounts.unknown} → 提交 ${picks.length} → 合格 ${evaluated.length}`);
  console.log(
    `去水：${devigMethod === "shin" ? "Shin 法" : "比例法"}｜偏离硬上限 ±${devCapPp}pp、且不超过公允概率的 ${Math.round(devRelCap * 100)}%｜让球盘封顶 ${hhadCapPp}pp（±1 盘不败方向 ${noLoseCapPp}pp，超 ${hhadCapPp}pp 须过盘口走势门槛）｜长赔防护：公允概率 <${pct(minFair, 0)} 的方向不接受`
  );
  console.log(
    laneOpen
      ? `正路通道：胜平负热门方公允 ≥${pct(favMinFair, 0)} 的方向单腿 EV 线 +${+(favEvLine * 100).toFixed(2)}%（整串 EV 仍须 >+${minEv * 100}%），证据后盘口逆势即拒收，含正路腿的串关仓位封顶 ${favStakeCap}%｜逆正路门槛：${antiFavGate ? `对公允 ≥${pct(favMinFair, 0)} 的热门唱反调，证据须尚未被定价，否则拒收` : "已关闭（仅警告）"}`
      : `正路通道：已关闭（--fav-min-ev ≥ --min-ev）｜逆正路门槛：${antiFavGate ? "开启" : "已关闭（仅警告）"}`
  );
  console.log(
    "证据时效：逐条主项用首次公开前最后一笔报价比对；缺具体时刻、已动或开盘前公开均待复核，不进仓位。"
  );
  if (lessonsRead)
    console.log(
      `已读经验教训：${lessonsRead.total} 份（有效 ${lessonsRead.active} 份，已失效/替换 ${lessonsRead.retired} 份；最近一份 ${lessonsRead.latest}；${lessonsRead.mode === "compact" ? "行动清单" : "全文"}模式，读取于 ${String(lessonsRead.readAt).slice(0, 16)}）——报告头部「已读经验教训」一行照此填写`
    );
  if (!picks.length)
    console.log(
      "picks 为空：今日没有任何场次检索到可核验的信息增量 → 今日弃盘（弃盘本身就是纪律）。"
    );
  if (marginConcWarn)
    console.log(
      `⚠ 候选结构提示：${marginSub}/${poolTotal} 条候选押在让球盘的净胜球方向。逐条核对证据——必须指向净胜球边际（大胜/穿盘/恰赢一球），只指向"谁赢/谁不败"的结果证据应改回胜平负盘或不败方向；若每条都指向边际则属合法使用（2026-12-07 复盘教训）`
    );
  if (noLoseConcWarn)
    console.log(
      `⚠ 候选结构提示：${poolSub.hhadNoLose}/${poolTotal} 条候选押在让球盘的不败方向。逐条核对——每条证据都必须是"让球方被高估"的盘外信息且尚未被定价；不要因为不败腿命中率高就把无关证据往这里放（2026-12-07 复盘：5 条候选里 3 条"让球(+1)"全部来自已被定价的伤停旧闻）`
    );
  if (antiFavConcWarn)
    console.log(
      `⚠ 候选结构提示：${laneSub.antiFav}/${picks.length} 条候选是逆正路方向（对公允 ≥${pct(favMinFair, 0)} 的热门唱反调；正路 ${laneSub.fav} 条）。这类方向基础命中只有 22%~36%，热门一赢全输——逐条核对证据是否真的尚未被定价，并检查检索是否只查了热门队的伤停而没查弱队一方（SKILL.md Step 4 对称筛查）`
    );
  if (legacyCount)
    console.log(
      `⚠ ${legacyCount} 条候选使用旧 claim/prob 格式：claim 按 weak +${ladderPp.weak}pp / medium +${ladderPp.medium}pp / strong +${ladderPp.strong}pp 固定映射（--dev-ladder 可调），prob 为自由概率——均已弃用，请迁移到 dev（模型综合证据提交偏离 pp，见 SKILL.md Step 4）`
    );
  if (conflictCount)
    console.log(
      `⚠ ${conflictCount} 条候选同时提供 dev 与 claim/prob：已按 dev 执行，其余被忽略`
    );
  if (warnCount)
    console.log(
      `⚠ ${warnCount} 条候选的盘口走势提示证据可能已被定价或被市场否定（详见单场评估行内标注），请逐条复核`
    );
  for (const n of notes) console.log(n);
  if (ladderPp.strong > devCapPp)
    console.log(
      `⚠ 旧 strong 档映射 ${ladderPp.strong}pp 超过偏离硬上限 ${devCapPp}pp，旧 strong 档候选将被全部拒收`
    );
  console.log();

  if (showGap && gapTable.length) {
    console.log(
      "== 方向缺口表（旧方向信号口径，不能用于独立价值或推荐） =="
    );
    for (const g of gapTable) {
      const rows = g.rows
        .map((r) => `${r.pool} ${r.dir} ≥${(r.devNeed * 100).toFixed(1)}pp`)
        .join(" ｜ ");
      const feas = g.rows.filter((r) => r.feasible);
      console.log(`🧭 ${g.matchNumStr}：${rows}`);
      console.log(
        `   结构上限内可行方向（偏离上限/让球盘封顶/相对上限/长赔防护）${feas.length}/${g.rows.length}` +
          (feas.length
            ? `：${feas.map((r) => `${r.pool} ${r.dir}`).join("、")}`
            : " ——本场无方向能过 EV 铁线")
      );
    }
    console.log();
  }
  console.log(
    `== 单场候选评估（λ=${shrink} 仅用于方向信号；EV/凯利按独立概率下界） ==`
  );
  for (const e of evaluated) {
    // 正路腿的单关参考仓位同样封顶（串关封顶的 2 倍）：短赔凯利值虚高，不按原表给大仓
    const singleCapped =
      e.lane === "fav" && laneOpen && e.tier.pct > favStakeCap * 2;
    const singlePct = singleCapped ? favStakeCap * 2 : e.tier.pct;
    const singleStake = stakeOf(singlePct, bankroll);
    const devStr =
      e.format === "claim"
        ? `旧档位${e.claim}`
        : `${signed(e.dev * 100)}pp`;
    console.log(
      `✅ ${e.desc}｜公允=${pct(e.pMkt)}(水位${e.margin.toFixed(3)}) 判断p=${pct(e.prob, 1)}(${devStr}) ` +
        `独立p下界=${pct(e.pUsed, 1)} EV=${pct(e.ev)}${e.lane === "fav" && laneOpen ? `（正路线+${+(e.evLine * 100).toFixed(2)}%）` : ""} 凯利=${pct(e.kelly)} → ${e.tier.label} ${singlePct}%${singleCapped ? "(正路腿封顶)" : ""}` +
        `${singleStake >= 2 ? `（约${singleStake}元/单关参考）` : "（单关金额不足2元）"}`
    );
    if (e.mv)
      console.log(
        `   盘口走势：初盘→现 ${signed(e.mv.driftOpenPp)}pp` +
          (e.mv.driftSinceEvPp != null
            ? `｜首次公开后 ${signed(e.mv.driftSinceEvPp)}pp`
            : "") +
          (e.mv.tag ? `（${MOVE_LABEL[e.mv.tag]}）` : "") +
          `｜变盘 ${e.mv.changes} 次，最近 ${e.mv.lastChangeAt.slice(5, 16)}`
      );
    if (e.devWarn) console.log(`   ⚠ ${e.devWarn}`);
    console.log(`   理由：${e.reason}`);
  }
  for (const r of rejected) {
    console.log(
      `${r.rec.valueState === "unverified" ? "观察" : "⛔"} ${r.raw?.matchNumStr ?? "?"}｜${r.reason}` +
      (Number.isFinite(r.rec.signalProbability) ? `｜方向试算 ${pct(r.rec.signalProbability)}（非独立 EV）` : "")
    );
  }
  if (lessonHits.length) {
    console.log(
      "\n== 教训对照（脚本按合格候选的特征匹配有效教训；报告里每条合格候选都要逐条写明对照结论，对照不过的候选归入弃盘） =="
    );
    for (const { ls, hit } of lessonHits) {
      const who =
        hit.length === evaluated.length && ls.tags.includes("全部")
          ? "全部合格候选"
          : hit.map((e) => e.match.matchNumStr).join("、");
      console.log(`[${ls.name}]（适用：${ls.tags.join("、")}）→ ${who}`);
      console.log(ls.howTo ?? `（该教训没有「分析时怎么用」一段，请读全文：lessons 子命令不带 --compact）`);
    }
  }
  console.log();

  const combos = [];
  const sameLeagueSkipped = [];
  let underfunded = 0;
  let belowHit = 0;
  let belowEv = 0;
  const k = evaluated.length;
  const pickIdx = (n, size, start, acc, push) => {
    if (acc.length === size) return push(acc);
    for (let i = start; i < n; i++) pickIdx(n, size, i + 1, [...acc, i], push);
  };
  pickIdx(k, legs, 0, [], (idxs) => {
    const legsSel = idxs.map((i) => evaluated[i]);
    const leagues = new Set(legsSel.map((l) => l.leagueKey));
    const matches = new Set(legsSel.map((l) => l.match.matchId));
    if (leagues.size !== legs || leagues.has(undefined) || leagues.has("") || matches.size !== legs) {
      sameLeagueSkipped.push(legsSel.map((l) => l.desc).join(" + "));
      return; // 铁律一：绝不串同一联赛
    }
    const O = legsSel.reduce((a, l) => a * l.odds, 1);
    const { independent, stressed: P } = stressJoint(legsSel.map((leg) => leg.pUsed));
    if (P < minHit) {
      belowHit++; // 命中率下限：剔除彩票型组合
      return;
    }
    const ev = P * O - 1;
    if (ev <= minEv) {
      belowEv++; // 铁律二在串关层面兜底：含正路腿的组合整串 EV 也必须过线
      return;
    }
    const kelly = (O * P - 1) / (O - 1);
    const tier = tierOf(kelly);
    const hasFavLane = laneOpen && legsSel.some((l) => l.lane === "fav");
    const basePct = Math.min(tier.pct / 2, PCT_CAP_PARLAY); // 铁律三：凯利仓位减半
    const pctValue = hasFavLane ? Math.min(basePct, favStakeCap) : basePct;
    const favCapped = hasFavLane && pctValue < basePct;
    const stake = stakeOf(pctValue, bankroll);
    const sameArch = legsSel.every(
      (l) => l.pool === legsSel[0].pool && l.pick === legsSel[0].pick
    );
    if (stake >= 2)
      combos.push({
        legsSel, O, P, independent, ev, kelly, tier, pctValue, stake, sameArch, hasFavLane, favCapped,
      });
    else underfunded++;
  });

  console.log(
    `== ${legs}串1 组合（压力情景 ρ=−${STRESS_RHO}；跨联赛、压力 EV>+${minEv * 100}% / 命中率≥${pct(minHit, 0)}、凯利表仓位减半） ==`
  );
  let shown = [];
  let starStake = 0;
  if (!combos.length) {
    console.log(
      "无合格组合 → 今日弃盘。投入 0 元；不为出单调整阈值或补腿。"
    );
    console.log(
      "提示：不要为了出单而上调 dev、更换方向或放松参数；λ 等参数是否调整应由 calibrate 的校准数据决定。"
    );
  } else {
    // 按串关凯利排序（= EV ÷ (综合奖金−1)）：同样的 EV，命中率高的组合排前，不再偏向高赔
    combos.sort((a, b) => b.kelly - a.kelly || b.P - a.P);
    shown = combos;
    let overBudget = 0;
    if (maxTotal !== null) {
      shown = [];
      let total = 0;
      for (const c of combos) {
        if (total + c.stake <= maxTotal) {
          shown.push(c);
          total += c.stake;
        } else overBudget++;
      }
    }
    // ⭐ = 按串关凯利从高到低、腿互不重复的组合（最多 MAX_STAR 个）：避免同一场比赛在多个推荐里重复暴露
    const visible = shown.slice(0, maxShow);
    const usedMatches = new Set();
    for (const c of visible) {
      if (c.legsSel.some((leg) => leg.devWarn || leg.rec.valueState !== "qualified")) continue;
      const ids = c.legsSel.map((l) => l.match.matchId);
      if (ids.some((id) => usedMatches.has(id))) continue;
      c.starred = true;
      ids.forEach((id) => usedMatches.add(id));
      if (visible.filter((x) => x.starred).length >= MAX_STAR) break;
    }
    visible.forEach((c) => {
      const ret = Math.round(c.stake * c.O * 100) / 100;
      console.log(
        `${c.starred ? "⭐" : "  "} ${c.legsSel.map((l) => l.desc).join(" 串 ")}`
      );
      console.log(
        `     综合奖金=${c.O.toFixed(2)} 独立假设=${pct(c.independent, 1)} 压力命中率=${pct(c.P, 1)} 压力EV=${pct(c.ev)} 压力凯利=${pct(c.kelly)}` +
          ` → ${c.tier.label}半仓 ${c.pctValue}%${c.favCapped ? `（含正路腿，仓位封顶 ${favStakeCap}%）` : ""} = ${c.stake} 元｜理论返还 ${ret} 元｜最坏亏损 ${c.stake} 元`
      );
      // 全部为正路腿的组合天然同为"胜平负热门胜"，跨联赛下不属于同构盘口风险，不重复提示
      if (c.sameArch && !c.legsSel.every((l) => l.lane === "fav"))
        console.log(
          `     ⚠ 两腿为同玩法同方向（同构盘口），市场误读会一起错，请复核`
        );
    });
    starStake = visible
      .filter((c) => c.starred)
      .reduce((a, c) => a + c.stake, 0);
    const totalStake = shown.reduce((a, c) => a + c.stake, 0);
    console.log(
      `\n⭐ 推荐组合合计 ${starStake} 元（银行库 ${bankroll} 元）｜⭐ = 串关凯利最高且腿互不重复，最多 ${MAX_STAR} 个`
    );
    if (shown.length > visible.filter((c) => c.starred).length)
      console.log(
        `未加 ⭐ 的组合与 ⭐ 组合共用场次，叠加执行会放大单场敞口（全部执行共需 ${totalStake} 元），不建议同时买`
      );
    if (maxTotal !== null && overBudget)
      console.log(`已按 --max-total ${maxTotal} 元截断，剔除 ${overBudget} 个组合`);
    if (shown.length > maxShow)
      console.log(`另有 ${shown.length - maxShow} 个组合未展示（--max-show 可调整）`);
  }
  if (belowHit)
    console.log(
      `（另有 ${belowHit} 个组合因串关命中率低于 ${pct(minHit, 0)} 被过滤，--min-hit 可调）`
    );
  if (belowEv)
    console.log(
      `（另有 ${belowEv} 个组合整串 EV 未过 +${minEv * 100}% 被过滤：正路腿单腿线放宽后，铁律二在串关层面兜底）`
    );
  if (underfunded)
    console.log(
      `（另有 ${underfunded} 个组合因金额不足 2 元被剔除；银行库 0.5% 不足 2 元说明 B 偏小，建议 ≥400 元）`
    );
  if (sameLeagueSkipped.length) {
    console.log(`\n同联赛组合已被铁律一剔除 ${sameLeagueSkipped.length} 个：`);
    sameLeagueSkipped.slice(0, 5).forEach((s) => console.log(`   - ${s}`));
  }
  if (!noSave) {
    // 快照按运行累积：本次未再提交的旧候选标记 dropped 保留，复盘校准用全量而非幸存者
    const keyOf = (c) => `${c.matchId ?? c.matchNumStr}|${c.pool}|${c.goalLine ?? ""}|${c.pick}`;
    const nowKeys = new Set(records.map(keyOf));
    const carried = (prev?.candidates ?? [])
      .filter((c) => !nowKeys.has(keyOf(c)))
      .map((c) => ({ ...c, dropped: true }));
    const calcAt = nowBeijing();
    const storedCombos = combos.map((combo) => ({
      legs: combo.legsSel.map((leg) => leg.match.matchNumStr),
      legDetails: combo.legsSel.map((leg) => ({
        matchNumStr: leg.match.matchNumStr,
        matchId: leg.match.matchId,
        pool: leg.pool,
        pick: leg.pick,
        goalLine: leg.goalLine,
        odds: leg.odds,
      })),
      desc: combo.legsSel.map((leg) => leg.desc).join(" 串 "),
      oddsCombined: combo.O,
      probCombined: combo.P,
      probIndependent: combo.independent,
      ev: combo.ev,
      kelly: combo.kelly,
      stakePct: combo.pctValue,
      stake: combo.stake,
      sameArch: combo.sameArch,
      hasFavLane: combo.hasFavLane,
      starred: !!combo.starred,
    }));
    const runs = [
      ...(Array.isArray(prev?.runs) ? prev.runs : []),
      {
        calcAt,
        dataFetchedAt: data.fetchedAt ?? null,
        quoteObservedAt: data.quoteObservedAt ?? null,
        devig: devigMethod,
        screening,
        candidates: records,
        combos: storedCombos,
      },
    ];
    saveJsonAtomically(ledgerPath, ledger);
    saveJsonAtomically(
      predOut,
        {
          fetchedAt: data.fetchedAt ?? null,
          quoteObservedAt: data.quoteObservedAt ?? null,
          calcAt,
          businessDate: data.businessDate,
          shrink,
          devCapPp,
          devRelCap,
          minFair,
          minEv,
          devig: devigMethod,
          mode: "independent-value",
          devLadderPp: ladderPp,
          hhadCapPp,
          noLoseCapPp,
          favMinEv: favEvLine,
          favMinFair,
          favStakeCapPct: favStakeCap,
          antiFavGate,
          screening,
          screenCounts,
          totalStake: starStake,
          stressRho: STRESS_RHO,
          laneSubmissions: laneSub,
          poolSubmissions: poolSub,
          poolConcentrationWarning: poolConcWarn,
          lessonsRead: lessonsRead
            ? {
                readAt: lessonsRead.readAt,
                mode: lessonsRead.mode,
                total: lessonsRead.total,
                active: lessonsRead.active,
                retired: lessonsRead.retired,
                latest: lessonsRead.latest,
                digest: lessonsRead.digest,
              }
            : null,
          candidates: [...records, ...carried],
          combos: storedCombos,
          runs,
        }
    );
    console.log(
      `\n预测快照已写入：${predOut}（第 ${runs.length} 次运行；含全部候选与被撤回候选${carried.length ? ` ${carried.length} 条` : ""}，复盘校准用）`
    );
  }
  console.log(
    "\n提示：只执行 ⭐ 推荐组合或你自己复核过的组合；金额必须为 2 元整数倍；本结果不构成投注建议。"
  );
}

// ---------------- results ----------------

async function fetchResults() {
  const date = arg("--date", beijingDate(-1));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date 需要 YYYY-MM-DD 格式（业务日）");
  const outFile = arg("--out") ?? "./sporttery-results.json";
  // 已有赛果文件在联网前读取并校验（联网之后不再调用 process.exit）
  let doc = { results: {} };
  if (fs.existsSync(outFile)) {
    doc = loadJson(outFile, "赛果");
    if (!doc.results || typeof doc.results !== "object") doc.results = {};
  }
  // 业务日 N 的场次编号以 N 的星期开头（周六001…），实际开赛日为 N ~ N+2
  const weekday = "周" + "日一二三四五六"[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const end = addDays(date, 2);
  const rows = [];
  let pageNo = 1;
  let pages = 1;
  while (pageNo <= pages) {
    const v = await getJson(resultUrl(date, end, pageNo), "竞彩网赛果 API ");
    pages = Number(v?.pages ?? 1) || 1;
    rows.push(...(v?.matchResult ?? []));
    pageNo++;
    if (pageNo <= pages) await sleep(300);
  }
  const dayRows = rows.filter(
    (r) => String(r.matchNumStr ?? "").startsWith(weekday) && r.matchDate >= date
  );
  if (!dayRows.length) {
    console.error(
      `业务日 ${date}（${weekday}）在官方赛果接口中无记录：比赛可能尚未结束，稍后重试。`
    );
    process.exitCode = 1;
    return;
  }

  // 让球盘收盘固定奖金需逐场查赔率历史：只查预测快照里出现过的场次
  const predPath = arg("--pred") ?? `./sporttery-predictions-${date}.json`;
  const wanted = new Set();
  if (fs.existsSync(predPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(predPath, "utf8"));
      for (const c of doc.candidates ?? []) if (c.matchNumStr) wanted.add(c.matchNumStr);
    } catch {
      console.log(`⚠ 预测快照 ${predPath} 不是合法 JSON，跳过让球盘收盘固定奖金`);
    }
  }

  const dayOut = {};
  let pending = 0;
  for (const r of dayRows) {
    const sc = String(r.sectionsNo999 ?? "").match(/^(\d+):(\d+)$/);
    if (!sc) {
      pending++;
      continue;
    }
    const half = String(r.sectionsNo1 ?? "").match(/^(\d+):(\d+)$/);
    const o = { h: num(r.h), d: num(r.d), a: num(r.a) };
    dayOut[r.matchNumStr] = {
      score: `${sc[1]}-${sc[2]}`,
      half: half ? `${half[1]}-${half[2]}` : null,
      home: r.homeTeam ?? null,
      away: r.awayTeam ?? null,
      league: r.leagueNameAbbr ?? null,
      matchId: r.matchId ?? null,
      source: "sporttery",
      closing: { had: DIRS.every((k) => o[k] && o[k] > 1) ? o : null, hhad: null },
    };
  }
  let closingFail = 0;
  const need = Object.entries(dayOut).filter(
    ([n, v]) => wanted.has(n) && v.matchId != null
  );
  await inBatches(need, 4, async ([, v]) => {
    try {
      const h = await fetchHistory(v.matchId);
      const last = h.hhad.at(-1);
      if (last)
        v.closing.hhad = { h: last.h, d: last.d, a: last.a, goalLine: last.goalLine };
      const lastHad = h.had.at(-1);
      if (lastHad && !v.closing.had)
        v.closing.had = { h: lastHad.h, d: lastHad.d, a: lastHad.a };
    } catch {
      closingFail++;
    }
  });

  doc.results[date] = { ...(doc.results[date] ?? {}), ...dayOut };
  fs.writeFileSync(outFile, JSON.stringify(doc, null, 2), "utf8");

  console.log(
    `业务日 ${date}（${weekday}）官方赛果：${Object.keys(dayOut).length} 场已完赛` +
      (pending ? `，${pending} 场尚无全场比分（未完赛/延期/取消）` : "")
  );
  console.log(`已写入：${outFile}（按业务日累积）`);
  if (wanted.size)
    console.log(
      `收盘固定奖金：胜平负来自赛果接口；让球盘按预测快照 ${predPath} 涉及的 ${need.length} 场逐场查询` +
        (closingFail ? `（${closingFail} 场失败）` : "")
    );
  else
    console.log(
      `未找到预测快照 ${predPath}：只记录胜平负收盘固定奖金（让球盘 CLV 需要快照，可用 --pred 指定）`
    );
  console.log();
  for (const [n, v] of Object.entries(dayOut).sort(([a], [b]) => (a < b ? -1 : 1)))
    console.log(
      `${n.padEnd(9)}${String(v.league ?? "").padEnd(7)}${`${v.home} vs ${v.away}`.padEnd(24)}${v.score}`
    );
}

// ---------------- calibrate ----------------

function runCalibrate() {
  const predPaths = new Set();
  const matchPaths = new Set();
  for (let i = 0; i < process.argv.length - 1; i++) {
    if (process.argv[i] === "--pred" && process.argv[i + 1])
      predPaths.add(fs.realpathSync(process.argv[i + 1]));
    if (process.argv[i] === "--matches" && process.argv[i + 1])
      matchPaths.add(fs.realpathSync(process.argv[i + 1]));
  }
  const resultsPath = arg("--results");
  if (!predPaths.size || !resultsPath)
    die("calibrate 需要 --pred <预测快照.json>（可多次传入）和 --results <赛果.json>");
  const resultsDoc = loadJson(resultsPath, "赛果");
  const sampleIndex = new Map();
  const parlayIndex = new Map();
  const horizonIndex = new Map();
  const screenByDate = new Map();
  let duplicateSelections = 0;
  let usedFiles = 0;
  let structuralSkipped = 0;
  const submittedByDate = new Map(); // 业务日 → 出现过候选记录的场次编号（含被拒收/撤回，即"经过处理"的场）
  const devigByDate = new Map();
  const selectionKey = (businessDate, leg, result) =>
    JSON.stringify([businessDate, result?.matchId ?? leg.matchId ?? leg.matchNumStr, leg.pool, leg.goalLine ?? null, leg.pick]);
  const keepEarliest = (index, key, sample) => {
    if (sample.observedMs < (index.get(key)?.observedMs ?? Infinity) || !index.has(key)) index.set(key, sample);
  };
  const outcomeOf = (score, pool, goalLine) => {
    const m = String(score ?? "").match(/^\s*(\d+)\s*[-:]\s*(\d+)\s*$/);
    if (!m || (pool === "hhad" && (goalLine == null || !Number.isInteger(Number(goalLine))))) return null;
    const hg = Number(m[1]) + (pool === "hhad" ? Number(goalLine) : 0);
    const ag = Number(m[2]);
    return hg > ag ? "h" : hg === ag ? "d" : "a";
  };
  for (const path of predPaths) {
    const doc = loadJson(path, "预测快照");
    const dayResults = resultsDoc.results?.[doc.businessDate];
    if (!dayResults) {
      console.log(
        `⚠ ${path}（业务日 ${doc.businessDate}）在赛果文件中无对应日期，跳过`
      );
      continue;
    }
    usedFiles++;
    const runs = (doc.runs ?? []).filter((run) => Array.isArray(run.candidates));
    const legacy = (doc.candidates ?? []).filter((candidate) => !Object.hasOwn(candidate, "quoteObservedAt"));
    const views = runs.length ? [...runs, ...(legacy.length ? [{ ...doc, candidates: legacy, combos: [] }] : [])] : [doc];
    const stageMap = screenByDate.get(doc.businessDate) ?? new Map();
    for (const entry of views.flatMap((view) => view.screening ?? [])) {
      const key = entry.matchNumStr;
      if (!stageMap.has(key) || stageMap.get(key) === "unknown") stageMap.set(key, entry.stage);
    }
    screenByDate.set(doc.businessDate, stageMap);
    if (!submittedByDate.has(doc.businessDate))
      submittedByDate.set(doc.businessDate, new Set());
    for (const c of views.flatMap((view) => view.candidates ?? []))
      if (c.matchNumStr) submittedByDate.get(doc.businessDate).add(c.matchNumStr);
    devigByDate.set(doc.businessDate, doc.devig ?? "proportional");
    for (const view of views) {
      const method = view.devig ?? doc.devig ?? "proportional";
      for (const c of view.candidates ?? []) {
        const signal = c.signalProbability ?? c.pUsed;
        if (!Number.isFinite(signal) || !Number.isFinite(c.pMkt)) {
          structuralSkipped++; // 结构性拒收（编号不存在/深盘/已开赛等）无概率字段
          continue;
        }
        const r = dayResults[c.matchNumStr];
        if (!r?.score || r.cancelled) continue;
        const actual = outcomeOf(r.score, c.pool, c.goalLine);
        if (!actual) {
          console.log(`⚠ 比分无法解析：${doc.businessDate} ${c.matchNumStr} "${r.score}"`);
          continue;
        }
        // CLV：收盘公允概率 − 下注时公允概率（同一去水方法、同一让球线）
        let clv = null;
        const cl = r.closing?.[c.pool];
        if (
          cl &&
          (c.pool === "had" || Number(cl.goalLine ?? 0) === Number(c.goalLine ?? 0))
        ) {
          const fairClose = poolFair(cl, method);
          if (fairClose) clv = fairClose[c.pick] - c.pMkt;
        }
        // 正路 / 逆正路归类：新快照直接带 lane / favDir；旧快照用胜平负收盘价现算热门方
        const favClose = r.closing?.had ? favInfo({ had: r.closing.had }, method) : null;
        const lane =
          "lane" in c
            ? c.lane
            : laneOf(favClose, doc.favMinFair ?? 0.6, c.pool, c.goalLine, c.pick);
        const favDir = c.favDir ?? favClose?.dir ?? null;
        const hadActual = outcomeOf(r.score, "had", 0);
        const observed = timestamp(c.quoteObservedAt ?? view.quoteObservedAt);
        const kickoff = timestamp(c.kickoffAt);
        if (observed >= kickoff) continue;
        const observedMs = Number.isFinite(observed) ? observed :
          Number.isFinite(beijingTimestamp(view.dataFetchedAt ?? view.fetchedAt)) ? beijingTimestamp(view.dataFetchedAt ?? view.fetchedAt) : Infinity;
        const lead = (kickoff - observed) / 60_000;
        const horizon = !Number.isFinite(lead) ? "未知" : lead <= 90 ? "≤90分" : lead <= 360 ? "90分–6小时" : ">6小时";
        const sample = {
          ...c,
          businessDate: doc.businessDate,
          matchId: r.matchId ?? c.matchId ?? c.matchNumStr,
          observedMs,
          independentProbability: c.reference?.probability ?? null,
          pUsed: signal,
          actual,
          hit: actual === c.pick ? 1 : 0,
          clv,
          lane: lane ?? null,
          favWon: favDir ? (hadActual === favDir ? 1 : 0) : null,
        };
        const key = selectionKey(doc.businessDate, c, r);
        if (sampleIndex.has(key)) duplicateSelections++;
        keepEarliest(sampleIndex, key, sample);
        keepEarliest(horizonIndex, JSON.stringify([horizon, key]), { ...sample, horizon });
      }
      // 串关层面：用快照里的组合 + 赛果算实际命中
      for (const cb of view.combos ?? []) {
        const legsD =
          cb.legDetails ??
          (cb.legs ?? []).map((n) =>
            (view.candidates ?? []).find(
              (c) => c.matchNumStr === n && c.status === "合格" && !c.dropped
            )
          );
        if (!legsD.length || legsD.some((l) => !l)) continue;
        const outs = legsD.map((l) => {
          const r = dayResults[l.matchNumStr];
          if (!r?.score || r.cancelled) return null;
          const a = outcomeOf(r.score, l.pool, l.goalLine);
          return a == null ? null : a === l.pick;
        });
        if (outs.some((x) => x == null)) continue;
        const key = JSON.stringify(legsD.map((leg) => selectionKey(doc.businessDate, leg, dayResults[leg.matchNumStr])).sort());
        const quote = timestamp(view.quoteObservedAt);
        keepEarliest(parlayIndex, key, {
          observedMs: Number.isFinite(quote) ? quote : Infinity,
          P: cb.probCombined,
          O: cb.oddsCombined,
          stake: cb.stake ?? 0,
          starred: cb.starred === true,
          hasStarFlag: typeof cb.starred === "boolean",
          hit: outs.every(Boolean) ? 1 : 0,
        });
      }
    }
  }
  const samples = [...sampleIndex.values()];
  const parlays = [...parlayIndex.values()];
  if (!samples.length) {
    console.log(
      "没有可校准的样本：赛果文件需包含对应业务日与场次编号的比分（score: \"主-客\"）。可先跑 results 子命令抓官方赛果。"
    );
  } else {
  const n = samples.length;
  const sum = (list, f) => list.reduce((a, s) => a + f(s), 0);
  const brier = (key, list = samples) =>
    sum(list, (s) => (s[key] - s.hit) ** 2) / list.length;
  const roi = (list) =>
    list.length
      ? `${((sum(list, (s) => s.hit * s.odds - 1) / list.length) * 100).toFixed(1)}%`
      : "n/a";
  const final = samples.filter((s) => s.status === "合格" && !s.dropped);
  const fixtures = new Set(samples.map((sample) => `${sample.businessDate}:${sample.matchId}`));

  console.log(
    `样本：${n} 条（${fixtures.size} 场、${usedFiles} 个预测快照；重复选项 ${duplicateSelections} 条，仅保留最早；其中合格 ${final.length} 条）｜赛果来源：${resultsPath}`
  );
  if (structuralSkipped)
    console.log(`（另有 ${structuralSkipped} 条结构性拒收候选无概率字段，不计入）`);
  if (fixtures.size < 100)
    console.log(
      `⚠ 样本仅 ${n} 条：以下指标噪声很大，只能看方向，不足以据此调参（累计 100+ 条再下结论）`
    );
  console.log(
    `\n方向信号 Brier（不是独立价值验证）：判断p=${brier("pClaimed").toFixed(4)}｜收缩信号=${brier("pUsed").toFixed(4)}｜市场公允p=${brier("pMkt").toFixed(4)}`
  );
  const independent = samples.filter((sample) => Number.isFinite(sample.independentProbability));
  if (independent.length) console.log(`独立概率 Brier：${brier("independentProbability", independent).toFixed(4)}｜同批市场 ${brier("pMkt", independent).toFixed(4)}｜n=${independent.length}`);
  for (const horizon of [">6小时", "90分–6小时", "≤90分", "未知"]) {
    const group = [...horizonIndex.values()].filter((sample) => sample.horizon === horizon);
    if (group.length) console.log(`  ${horizon}：${group.length} 条｜信号 Brier ${brier("pUsed", group).toFixed(4)}，时段样本不相加`);
  }
  const mk = brier("pMkt");
  const mu = brier("pUsed");
  if (mu < mk)
    console.log(
      `→ 判断优于市场基准（Brier 低 ${(100 * (mk - mu)).toFixed(2)}pp）`
    );
  else
    console.log(
      `→ 判断不及市场基准（Brier 高 ${(100 * (mu - mk)).toFixed(2)}pp）：应调低 λ 或收敛偏离`
    );
  const both = samples.filter(
    (s) => Number.isFinite(s.pMktProp) && Number.isFinite(s.pMktShin)
  );
  if (both.length)
    console.log(
      `去水方法对比（n=${both.length}）：Shin Brier=${brier("pMktShin", both).toFixed(4)}｜比例法 Brier=${brier("pMktProp", both).toFixed(4)}（低者更贴近真实概率，可据此选 --devig）`
    );

  // 命中数 vs 预期命中数：直接回答"命中率有没有比市场预期高"
  console.log("\n命中数对比（实际 vs 市场预期 vs 采信预期）：");
  const hitLine = (label, list) => {
    if (!list.length) return;
    const hits = sum(list, (s) => s.hit);
    const eMkt = sum(list, (s) => s.pMkt);
    const eUsed = sum(list, (s) => s.pUsed);
    const sd = Math.sqrt(sum(list, (s) => s.pMkt * (1 - s.pMkt)));
    const z = sd > 0 ? (hits - eMkt) / sd : 0;
    console.log(
      `  ${label}：n=${list.length} 实际命中 ${hits}（${pct(hits / list.length, 1)}）｜市场预期 ${eMkt.toFixed(1)}｜采信预期 ${eUsed.toFixed(1)}｜相对市场 ${signed(z, 2)}σ`
    );
  };
  hitLine("全部候选", samples);
  hitLine("最终合格", final);
  console.log(
    "  → 实际命中长期高于市场预期（≥+2σ）才算有真实边际；实际落在市场预期附近而低于采信预期 = 偏离是噪声。"
  );

  // 经验最优 λ：使 Brier 最小的采信系数（闭式解 Σdev·(hit−p_mkt) / Σdev²）
  const withDev = samples.filter((s) => Number.isFinite(s.dev) && s.dev > 0);
  const den = sum(withDev, (s) => s.dev * s.dev);
  if (den > 0) {
    const lam = sum(withDev, (s) => s.dev * (s.hit - s.pMkt)) / den;
    console.log(
      `\n经验最优 λ（n=${withDev.length}）：${lam.toFixed(2)}` +
        `（当前快照 λ 见各文件；λ*≤0 = 偏离没有预测力，应大幅收缩；λ*≥当前值 = 可维持或放宽）` +
        (withDev.length < 100 ? "｜样本不足，仅供参考" : "")
    );
  }

  console.log("\n校准分桶（按采信p）：预测概率 vs 实际命中率");
  const edges = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.001];
  for (let i = 0; i < edges.length - 1; i++) {
    const g = samples.filter((s) => s.pUsed >= edges[i] && s.pUsed < edges[i + 1]);
    if (!g.length) continue;
    const avgP = sum(g, (s) => s.pUsed) / g.length;
    const hit = sum(g, (s) => s.hit) / g.length;
    console.log(
      `  ${pct(edges[i], 0)}–${pct(Math.min(1, edges[i + 1]), 0)}: n=${String(g.length).padEnd(3)} 平均p=${pct(avgP, 1).padEnd(7)} 实际=${pct(hit, 1)}`
    );
  }

  console.log("\n按偏离幅度分组（你的判断有没有跑赢市场）：");
  const devEdges = [0, 0.05, 0.1, 0.15, 1.001];
  for (let i = 0; i < devEdges.length - 1; i++) {
    const g = samples.filter((s) => {
      const d = Math.abs(s.pClaimed - s.pMkt);
      return d >= devEdges[i] && d < devEdges[i + 1];
    });
    if (!g.length) continue;
    console.log(
      `  |偏离| ${pct(devEdges[i], 0)}–${pct(Math.min(1, devEdges[i + 1]), 0)}: n=${String(g.length).padEnd(3)} ` +
        `判断Brier=${brier("pClaimed", g).toFixed(3)} 市场=${brier("pMkt", g).toFixed(3)} ` +
        (brier("pClaimed", g) < brier("pMkt", g) ? "✅判断更准" : "❌市场更准")
    );
  }

  // 盘口走势分组：顺势/逆势/未动的候选各自表现如何
  const moved = samples.filter((s) => s.marketMove?.tag);
  if (moved.length) {
    console.log("\n按盘口走势分组（提交时证据日期之后盘口的移动）：");
    for (const tag of ["priced-at-open", "with", "flat", "against"]) {
      const g = moved.filter((s) => s.marketMove.tag === tag);
      if (!g.length) continue;
      console.log(
        `  ${MOVE_LABEL[tag]}: n=${String(g.length).padEnd(3)} 命中=${pct(sum(g, (s) => s.hit) / g.length, 1)} 等注ROI=${roi(g)}`
      );
    }
  }

  // CLV：下注后市场是否朝你的方向移动——比赛果收敛快得多的边际信号
  const clvS = samples.filter((s) => Number.isFinite(s.clv));
  if (clvS.length) {
    const avg = sum(clvS, (s) => s.clv) / clvS.length;
    const pos = clvS.filter((s) => s.clv > 0).length;
    const fc = clvS.filter((s) => s.status === "合格" && !s.dropped);
    console.log(
      `\nCLV（收盘公允p − 提交时公允p）：n=${clvS.length} 平均 ${signed(avg * 100, 2)}pp｜收盘朝你方向移动 ${pos}/${clvS.length}` +
        (fc.length
          ? `｜最终合格 n=${fc.length} 平均 ${signed((sum(fc, (s) => s.clv) / fc.length) * 100, 2)}pp`
          : "")
    );
    console.log(
      "  → 平均 CLV 持续为正 = 你比收盘价更早拿到了信息（真实边际的最强早期信号）；≈0 或为负 = 证据在提交时已被定价。"
    );
  } else {
    console.log(
      "\nCLV：赛果文件无收盘固定奖金（用 results 子命令抓官方赛果即可自动带上）。"
    );
  }

  console.log(
    `\n等注单关 ROI 假设（每条候选 1 单位，非实际串关）：全部候选=${roi(samples)}｜最终合格=${roi(final)}`
  );
  const hadS = samples.filter((s) => s.pool === "had");
  const hhadS = samples.filter((s) => s.pool === "hhad");
  // 旧快照没有 hhadKind 字段，按让球线与方向现算
  const kindOf = (x) => x.hhadKind ?? hhadKind(x.pool, x.goalLine, x.pick);
  const noLoseS = hhadS.filter((x) => kindOf(x) === "nolose");
  const marginS = hhadS.filter((x) => kindOf(x) === "margin");
  const hitRate = (list) =>
    list.length ? pct(sum(list, (x) => x.hit) / list.length, 1) : "n/a";
  console.log(
    `分池等注 ROI：had=${roi(hadS)}（n=${hadS.length}）｜hhad 不败方向=${roi(noLoseS)}（n=${noLoseS.length}，命中 ${hitRate(noLoseS)}）｜hhad 净胜球方向=${roi(marginS)}（n=${marginS.length}，命中 ${hitRate(marginS)}）`
  );
  console.log(
    "→ 净胜球方向长期跑输 had：混入了结果证据，收缩到「边际证据」场景；持平或跑赢：边际证据筛选有效。"
  );
  console.log(
    "→ 不败方向长期跑输 had，或实际命中明显低于采信预期：超过 12pp 的偏离没有兑现，把 --nolose-cap 调回 12；持平或跑赢：维持。"
  );

  // 正路 / 逆正路分组：候选是不是被结构性推向反热门方向、正路通道有没有跑输
  console.log(
    "\n正路 / 逆正路分组（正路 = 胜平负热门方且公允 ≥ 下限；逆正路 = 存在这样的热门而本方向在它赢球时必输）："
  );
  for (const [key, label] of [
    ["fav", "正路"],
    ["anti-fav", "逆正路"],
    [null, "其他"],
  ]) {
    const g = samples.filter((s) => (s.lane ?? null) === key);
    if (!g.length) {
      console.log(`  ${label}：n=0`);
      continue;
    }
    console.log(
      `  ${label}：n=${g.length} 实际命中 ${sum(g, (s) => s.hit)}（${hitRate(g)}）｜市场预期 ${sum(g, (s) => s.pMkt).toFixed(1)}｜采信预期 ${sum(g, (s) => s.pUsed).toFixed(1)}｜等注ROI ${roi(g)}`
    );
  }
  const favKnown = samples.filter((s) => s.favWon != null);
  if (favKnown.length) {
    const won = favKnown.filter((s) => s.favWon === 1);
    const lost = favKnown.filter((s) => s.favWon === 0);
    console.log(
      `  正路打出（热门方赢球）的场次：n=${won.length} 我方命中 ${hitRate(won)}｜热门方未赢的场次：n=${lost.length} 我方命中 ${hitRate(lost)}`
    );
  }
  console.log(
    "→ 候选长期集中在逆正路、且「正路打出」场次里命中接近 0：检索只查到了热门方的利空，回到 Step 4 做对称筛查。"
  );
  console.log(
    "→ 正路组实际命中长期低于市场预期，或等注 ROI 明显差于其他组：放宽的 EV 线没有兑现，--fav-min-ev 调回 0.08 关闭通道；逆正路组跑输则维持 --anti-fav-gate on。"
  );

  // 串关层面：实际命中率 vs 预测命中率（用户真正买的是串关）
  if (parlays.length) {
    console.log("\n串关层面（快照中的组合 × 实际赛果）：");
    const pl = (label, list) => {
      if (!list.length) return;
      const hits = sum(list, (c) => c.hit);
      const exp = sum(list, (c) => c.P);
      const flat = sum(list, (c) => c.hit * c.O - 1) / list.length;
      const staked = sum(list, (c) => c.stake);
      const pnl = sum(list, (c) => c.stake * (c.hit * c.O - 1));
      console.log(
        `  ${label}：n=${list.length} 实际命中 ${hits}（${pct(hits / list.length, 1)}）｜预测命中 ${exp.toFixed(1)}（${pct(exp / list.length, 1)}）｜等注ROI ${signed(flat * 100)}%` +
          (staked > 0 ? `｜按注金盈亏 ${signed(pnl, 0)} 元 / 投入 ${staked} 元` : "")
      );
    };
    pl("全部组合", parlays);
    if (parlays.some((c) => c.hasStarFlag)) pl("⭐ 推荐组合", parlays.filter((c) => c.starred));
    console.log(
      "  → 实际命中率长期低于压力命中率时，检查独立概率与联合情景，而非调整人工 λ 促成出单。"
    );
  }
  }

  // 弃盘侧对照：待筛查但未提交任何候选的场次（早停 / 无信号弃盘）。此前校准只看提交过的候选，
  // 早停的假阴性完全不可测——需 --matches 指向 fetch 写出的赛事数据文件才能统计
  if (!matchPaths.size) {
    console.log(
      "\n弃盘侧对照：未提供 --matches（fetch 写出的 sporttery-matches-<业务日>.json，可多次传入），无法统计早停 / 无信号弃盘场次的实际赛果。"
    );
  } else {
    console.log(
      "\n弃盘侧对照（待筛查但未提交任何候选的场次；冷门率 = 实际赛果 ≠ 收盘公允最高方向，检验早停 / 无信号弃盘是否过激）："
    );
    const ab = { n: 0, up: 0 };
    const sb = { n: 0, up: 0 };
    const seenMarkets = new Set();
    const stageResults = new Map();
    const upsetRows = [];
    let favProfit = 0;
    const resLabel = { h: "主胜", d: "平", a: "客胜" };
    for (const mp of matchPaths) {
      const md = loadJson(mp, "赛事数据");
      const dayResults = resultsDoc.results?.[md.businessDate];
      if (!dayResults) {
        console.log(`  ⚠ ${mp}（业务日 ${md.businessDate}）在赛果文件中无对应日期，跳过`);
        continue;
      }
      if (!submittedByDate.has(md.businessDate))
        console.log(
          `  ⚠ 业务日 ${md.businessDate} 没有传入对应的 --pred 快照：已提交场次无法识别，会全部计为弃盘`
        );
      const submitted = submittedByDate.get(md.businessDate) ?? new Set();
      const method = devigByDate.get(md.businessDate) ?? "shin";
      const screened = (md.matches ?? []).filter((m) => !m.screen?.skip);
      let aN = 0,
        sN = 0,
        aUp = 0,
        sUp = 0,
        matched = 0;
      const dayUpsets = [];
      for (const m of screened) {
        const r = dayResults[m.matchNumStr];
        if (!r?.score || r.cancelled) continue;
        const cl = r.closing?.had;
        if (!cl || !DIRS.every((k) => cl[k] && cl[k] > 1)) continue;
        const fav = favInfo({ had: cl }, method);
        const actual = outcomeOf(r.score, "had", 0);
        if (!fav || !actual) continue;
        const matchKey = `${md.businessDate}:${r.matchId ?? m.matchId ?? m.matchNumStr}`;
        if (seenMarkets.has(matchKey)) continue;
        seenMarkets.add(matchKey);
        matched++;
        const upset = actual !== fav.dir;
        const stage = screenByDate.get(md.businessDate)?.get(m.matchNumStr) ?? "unknown";
        const row = stageResults.get(stage) ?? { n: 0, upset: 0 };
        row.n++;
        if (upset) row.upset++;
        stageResults.set(stage, row);
        if (submitted.has(m.matchNumStr)) {
          sN++;
          if (upset) sUp++;
        } else {
          aN++;
          if (upset) {
            aUp++;
            dayUpsets.push({
              num: m.matchNumStr,
              teams: `${m.home} vs ${m.away}`,
              score: r.score,
              actual,
              odds: cl[actual],
              favFair: fav.fair,
            });
          }
          favProfit += upset ? -1 : cl[fav.dir] - 1;
        }
      }
      ab.n += aN;
      ab.up += aUp;
      sb.n += sN;
      sb.up += sUp;
      upsetRows.push(...dayUpsets);
      console.log(
        `  业务日 ${md.businessDate}：待筛查 ${screened.length} 场（对上赛果 ${matched} 场）｜弃盘 ${aN} 场冷门率 ${aN ? pct(aUp / aN, 1) : "n/a"}｜已提交 ${sN} 场冷门率 ${sN ? pct(sUp / sN, 1) : "n/a"}`
      );
      for (const x of dayUpsets.slice(0, 8))
        console.log(
          `    ${x.num} ${x.teams} ${x.score}（${resLabel[x.actual]} @${x.odds.toFixed(2)}，热门方向收盘公允 ${pct(x.favFair, 0)}）`
        );
    }
    for (const [stage, row] of stageResults) console.log(`  筛查记录 ${stage}：n=${row.n}｜热门不胜 ${pct(row.upset / row.n, 1)}（不是漏掉的正 EV 数）`);
    if (ab.n) {
      let zLine = "";
      if (sb.n) {
        const pp = (ab.up + sb.up) / (ab.n + sb.n);
        const se = Math.sqrt(pp * (1 - pp) * (1 / ab.n + 1 / sb.n));
        const z = se > 0 ? (ab.up / ab.n - sb.up / sb.n) / se : 0;
        zLine =
          `｜两比例差 ${signed(z, 2)}σ` +
          (z >= 2
            ? " → 弃盘场冷门率显著偏高：早停 / 无信号弃盘可能过激（漏状态 / xG 类信号），检查 Step 4 的豁免通道"
            : "");
      }
      console.log(
        `  合计：弃盘场 n=${ab.n} 冷门率 ${pct(ab.up / ab.n, 1)}` +
          (sb.n ? `｜已提交场 n=${sb.n} 冷门率 ${pct(sb.up / sb.n, 1)}` : "") +
          `｜等注买弃盘场收盘热门方向 ROI ${signed((favProfit / ab.n) * 100, 1)}%` +
          zLine
      );
      if (ab.n < 30 || (sb.n && sb.n < 30))
        console.log("  （样本不足 30 场，统计意义有限，只看方向，累计后再下结论）");
      if (upsetRows.length > 8)
        console.log(`  （冷门明细仅逐日展示前 8 条，合计 ${upsetRows.length} 条）`);
    } else {
      console.log("  弃盘场次均未完赛 / 无收盘固定奖金，暂无可对照样本。");
    }
  }

  console.log(
    "\n说明：样本量小时统计意义有限，累计 100+ 条再下结论；把结论写成一个新的经验教训文件放进 lessons/ 目录（格式见 lessons/README.md），用于调整 --shrink、--dev-cap、--min-fair 与 --devig。"
  );
}

// ---------------- main ----------------

const cmd = process.argv[2];
const failAsync = (e) => {
  console.error(`错误：${e?.message ?? e}`);
  process.exitCode = 1;
};
if (cmd === "fetch") {
  fetchMatches().catch(failAsync);
} else if (cmd === "calc") {
  runCalc().catch(failAsync);
} else if (cmd === "results") {
  fetchResults().catch(failAsync);
} else if (cmd === "calibrate") {
  runCalibrate();
} else if (cmd === "lessons") {
  runLessons();
} else {
  console.log(
    "用法:\n" +
      "  node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE] [--no-history] [--show-skipped] [--devig shin|proportional] [--shrink 0.7] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-ev 0.08] [--fav-min-ev 0.04] [--fav-min-fair 0.6]\n" +
      "  node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08] [--shrink 0.7] [--devig shin|proportional] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-hit 0.18] [--max-show 8] [--max-total N] [--show-gap] [--no-save] [--pred-out FILE] [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off]\n" +
      "  node sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE]\n" +
      "  node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE [--matches FILE ...]\n" +
      "  node sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]\n" +
      "  （calc 开头校验 lessons 写入的读取回执，可用 --receipt FILE / --lessons-dir DIR 指定路径）"
  );
  process.exit(cmd ? 1 : 0);
}
