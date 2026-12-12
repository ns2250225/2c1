#!/usr/bin/env node
// 竞彩足球 2串1 · 正EV + 凯利仓位 工具脚本
//
// fetch    : 从竞彩网官方 API 抓取指定业务日的可售赛事（固定奖金 + 赔率变动历史）
// calc     : 评估签名模型与候选、复核实时销售、选出受累计额度限制的组合
// results  : 从竞彩网官方 API 抓取指定业务日的赛果与收盘固定奖金
// calibrate: 按赛前截点分组比较预测、已记录建议和成交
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
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  SNAPSHOT_TTL_MS, STRESS_SCENARIOS, beijingTimestamp, evidenceFact, evidenceHash,
  selectionScreen, selectPortfolio, stressJoint, timestamp, validDate, validReview,
} from "./analysis_guards.mjs";
import { independentEstimate, readModelArtifact } from "./model_artifact.mjs";
import { calibrate } from "./evaluation.mjs";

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
const MOVE_PP = 0.015; // 盘口"已移动"判定阈值（去水公允概率变化 ≥1.5pp）
const POLICY_VERSION = "1.15.0";
const stateDefault = path.join(os.homedir(), ".sporttery-2c1");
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
  if (typeof v !== "number" && (typeof v !== "string" || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(v.trim()))) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

const hashJson = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function rankFallback(data, records, options) {
  const { nowMs, devigMethod, minFair, legs, used } = options;
  const known = new Map(records.filter((rec) => rec.reference && rec.review && ["no-edge", "qualified"].includes(rec.valueState)).map((rec) =>
    [JSON.stringify([String(rec.matchId), rec.pool, rec.pick]), rec.reference]));
  const pairs = [];
  for (const match of data.matches) {
    if (!match.matchId || match.leagueId == null || !String(match.leagueId).trim() || used.has(String(match.matchId)) ||
        !match.home || !match.away || Math.abs(match.hhad?.goalLine ?? 0) >= 3) continue;
    const kickoffMs = beijingTimestamp(`${match.matchDate} ${match.matchTime}`);
    for (const key of ["had", "hhad"]) {
      const pool = match[key];
      const goalLine = key === "hhad" ? pool?.goalLine : null;
      const closesMs = pool?.closesAt == null ? kickoffMs : beijingTimestamp(pool.closesAt);
      if (pool?.selling !== true || pool.bettingAllup !== true || !(nowMs < Math.min(kickoffMs, closesMs)) ||
          key === "hhad" && !Number.isInteger(goalLine)) continue;
      const fair = poolFair(pool, devigMethod);
      if (!fair) continue;
      for (const pick of DIRS) {
        if (fair[pick] < minFair) continue;
        const reference = known.get(JSON.stringify([String(match.matchId), key, pick]));
        const odds = num(pool[pick]);
        pairs.push({ match, pool: key, pick, goalLine, odds, market: fair[pick], reference,
          rec: { kickoffAt: new Date(kickoffMs).toISOString(), closesAt: new Date(closesMs).toISOString() } });
      }
    }
  }
  const comparison = (left, right) => Number(Boolean(right.reference)) - Number(Boolean(left.reference)) ||
    right.market - left.market || left.odds - right.odds;
  const groups = new Map();
  if (new Set(pairs.map((leg) => String(leg.match.leagueId))).size < legs) return null;
  const checks = await recheckMarket(data, options.quoteMs, pairs, devigMethod, "price");
  for (const { leg, valid, at } of checks) {
    if (!valid) continue;
    leg.rec.saleRecheckedAt = at;
    const key = String(leg.match.leagueId);
    const group = groups.get(key) ?? [];
    group.push(leg);
    groups.set(key, group);
  }
  let bestMarket = null;
  let bestModel = null;
  const walk = (groups, index, chosen, accept) => {
    if (chosen.length === legs) return accept(chosen);
    for (let next = index; next <= groups.length - (legs - chosen.length); next++)
      for (const leg of groups[next]) walk(groups, next + 1, [...chosen, leg], accept);
  };
  const markets = [...groups.values()].map((group) => [[...group].sort((left, right) => right.market - left.market || left.odds - right.odds)[0]]);
  walk(markets, 0, [], (chosen) => {
    const probability = chosen.reduce((result, leg) => result * leg.market, 1);
    if (!bestMarket || probability > bestMarket.probability) bestMarket = { basis: "market-only", probability, chosen };
  });
  const verified = [...groups.values()].map((group) => group.filter((leg) => leg.reference).sort(comparison)).filter((group) => group.length);
  walk(verified, 0, [], (chosen) => {
    const probability = stressJoint(chosen.map((leg) => leg.reference.lowerBound), STRESS_SCENARIOS.at(-1)).stressed;
    const ev = probability * chosen.reduce((result, leg) => result * leg.odds, 1) - 1;
    if (!bestModel || ev > bestModel.ev || ev === bestModel.ev && probability > bestModel.probability)
      bestModel = { basis: "independent-stress", probability, ev, chosen };
  });
  return bestModel ?? bestMarket;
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
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function lockFile(file) {
  fs.writeFileSync(file, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  const release = () => {
    try {
      if (fs.readFileSync(file, "utf8") === `${process.pid}\n`) fs.rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
  process.once("exit", release);
  return release;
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
    out.tag = "pre-open";
    return out;
  }
  const base = hs.series.filter((entry) => entry.ms < fact.publishedMs).at(-1);
  const drift = pNow - base.p[pick];
  out.baselineAt = base.t;
  out.driftSinceEvPp = drift * 100;
  const movements = hs.series.filter((entry) => entry.ms >= fact.publishedMs).map((entry) => entry.p[pick] - base.p[pick]);
  const min = Math.min(0, drift, ...movements);
  const max = Math.max(0, drift, ...movements);
  out.minSinceEvPp = min * 100;
  out.maxSinceEvPp = max * 100;
  const changedLine = poolKey === "hhad" && m.history.hhad.some((entry) => {
    const time = beijingTimestamp(entry.t);
    return base.ms <= time && time <= cutoffMs && entry.goalLine !== m.hhad.goalLine;
  });
  const conflict = hs.series.some((entry, index) => index && entry.ms >= base.ms && entry.ms === hs.series[index - 1].ms &&
    DIRS.some((dir) => entry.p[dir] !== hs.series[index - 1].p[dir]));
  out.tag = conflict ? "unknown" : changedLine ? "line-change" : drift >= MOVE_PP ? "with" : drift <= -MOVE_PP ? "against" :
    (max >= MOVE_PP || min <= -MOVE_PP) ? "reversal" : "flat";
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
  "pre-open": "证据不晚于首条可比报价",
  with: "顺势(盘口已朝该方向动)",
  against: "逆势(盘口反向动)",
  flat: "已观测路径未越过阈值",
  reversal: "盘口明显变动后回撤",
  "line-change": "证据后出现让球换线",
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
  return (Array.isArray(list) ? list : []).filter((row) => row && typeof row === "object")
    .map((x) => ({
      t: x.updateDate && x.updateTime ? `${x.updateDate} ${x.updateTime}` : null,
      h: num(x.h),
      d: num(x.d),
      a: num(x.a),
      goalLine: num(x.goalLine),
    }))
    .filter((x) => Number.isFinite(beijingTimestamp(x.t)) && [x.h, x.d, x.a].every((v) => v && v > 1))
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
  if (!Array.isArray(value?.matchInfoList) || value.matchInfoList.some((item) => !validDate(item?.businessDate)))
    die("上游赛单结构不可用，不能判断是否无赛");
  const days = value.matchInfoList;

  const day = days.find((d) => d.businessDate === date);
  if (!day) {
    console.error(
      `业务日 ${date} 未出现在当前赛单响应，不能确认无赛事。API 返回的业务日：${days
        .map((d) => d.businessDate)
        .join("、") || "无"}`
    );
    process.exitCode = 1;
    return;
  }

  const trend = (f) => (String(f) === "1" ? 1 : String(f) === "-1" ? -1 : 0);
  if (!Array.isArray(day.subMatchList)) die("上游业务日缺少场次列表，不能判断是否无赛");
  const raw = day.subMatchList;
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
        matchTime: m.matchTime ?? "",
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
  out.snapshotHash = hashJson(out);

  const outFile =
    arg("--out") ?? `./sporttery-matches-${day.businessDate}.json`;
  if (fs.existsSync(outFile)) die(`快照已存在：${outFile}，请用 --out 指定新的文件，不覆盖赛前记录`);
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), { encoding: "utf8", flag: "wx" });

  const activeMatches = matches.filter((m) => !m.screen?.skip);
  const skippedMatches = matches.filter((m) => m.screen?.skip);
  const activeLeagues = [...new Set(activeMatches.map((m) => m.leagueId ?? m.league).filter(Boolean))];

  console.log(`抓取时间：${out.fetchedAt}（北京时间）`);
  console.log(
    `业务日：${out.businessDate}｜可售赛事：${matches.length} 场｜规则内待筛查：${activeMatches.length} 场（跨 ${activeLeagues.length} 个联赛；规则排除 ${skippedMatches.length} 场）`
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
    `\n说明：⛔跳过 = 按当前策略规则或报价/销售状态排除（${skippedMatches.length} 场）；不是对真实机会的无损判断。`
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

async function recheckMarket(data, quoteMs, evaluated, devigMethod, strategy) {
  const value = await getJson(API_URL, "推荐前实时赛单", { retries: 1, timeoutMs: 5000 });
  const day = value?.matchInfoList?.find((item) => item.businessDate === data.businessDate);
  const matches = new Map();
  for (const match of day?.subMatchList ?? []) {
    const id = String(match.matchId);
    matches.set(id, matches.has(id) ? null : match);
  }
  const result = new Map();
  await inBatches(evaluated, 4, async (leg) => {
    const match = matches.get(String(leg.match.matchId));
    const meta = match?.poolList?.find((pool) => pool.poolCode === leg.pool.toUpperCase());
    const current = match?.[leg.pool];
    const kickoffMs = beijingTimestamp(`${match?.matchDate} ${match?.matchTime}`);
    const closesMs = meta?.poolCloseDate || meta?.poolCloseTime
      ? beijingTimestamp(`${meta.poolCloseDate ?? ""} ${meta.poolCloseTime ?? ""}`) : kickoffMs;
    const selling = match?.matchStatus === "Selling" && meta?.poolStatus === "Selling" && Number(meta.bettingAllup) === 1;
    const sameQuote = current && DIRS.every((dir) => num(current[dir]) === leg.match[leg.pool][dir]) &&
      (leg.pool !== "hhad" || num(current.goalLine) === leg.goalLine);
    const sameIdentity = match?.matchNumStr === leg.match.matchNumStr &&
      typeof match.homeTeamAbbName === "string" && match.homeTeamAbbName === leg.match.home &&
      typeof match.awayTeamAbbName === "string" && match.awayTeamAbbName === leg.match.away &&
      match.leagueId != null && String(match.leagueId) === String(leg.match.leagueId);
    const sameDeadline = closesMs === timestamp(leg.rec.closesAt);
    const valid = selling && sameQuote && sameIdentity && sameDeadline && kickoffMs === timestamp(leg.rec.kickoffAt);
    let pathValid = true;
    if (valid && strategy === "news") {
      try {
        const live = { ...leg.match, history: await fetchHistory(leg.match.matchId) };
        pathValid = leg.primary.every((fact) => marketMove(live, leg.pool, leg.pick, fact, devigMethod, Date.now())?.tag === "flat");
      } catch {
        pathValid = false;
      }
    }
    result.set(leg, { valid: valid && pathValid, kickoffMs, closesMs });
  });
  const checkedMs = Date.now();
  return evaluated.map((leg) => {
    const check = result.get(leg);
    return { leg, at: new Date(checkedMs).toISOString(), valid: check?.valid && checkedMs < check.kickoffMs &&
      checkedMs < check.closesMs && checkedMs - quoteMs < SNAPSHOT_TTL_MS };
  });
}

async function runCalc() {
  const dataPath = arg("--data");
  const picksPath = arg("--picks");
  if (!dataPath || !picksPath)
    die("calc 需要 --data <matches.json> 和 --picks <picks.json>");
  const { snapshotHash, ...data } = loadJson(dataPath, "赛事数据");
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
  const snapshotFresh = snapshotHash === hashJson(data) && data.source === API_URL && quoteMs <= nowMs && nowMs - quoteMs < SNAPSHOT_TTL_MS;
  const noSave = hasFlag("--no-save");
  const diagnosticOnly = noSave || showGap || !antiFavGate || input.exampleOnly === true ||
    minEv < 0.08 || favMinEv < 0.04 || favMinFair < 0.6 || favStakeCap > 1 ||
    minHit < 0.18 || minFair < 0.18 || devCapPp > 20 || devRelCap > 0.5 || hhadCapPp > 12 || noLoseCapPp > 16;
  const strategy = input.strategy ?? "news";
  if (!["news", "price"].includes(strategy)) die("strategy 只支持 news 或 price");
  const stateDir = path.resolve(arg("--state-dir", stateDefault));
  const trustPath = path.resolve(arg("--model-trust", path.join(stateDir, "model-trust.json")));
  const installedModel = path.join(stateDir, "model-artifact.json");
  const modelPath = arg("--model-artifact", fs.existsSync(installedModel) ? installedModel : null);
  let model = null;
  if (modelPath) {
    try {
      model = readModelArtifact(JSON.parse(fs.readFileSync(modelPath, "utf8")), JSON.parse(fs.readFileSync(trustPath, "utf8")));
    } catch (error) {
      console.log(`⚠ 独立模型校验失败：${error.message}；不给仓位。`);
    }
  }
  const screening = selectionScreen(input.screening, data.matches);
  const screeningByNum = new Map(screening.map((entry) => [entry.matchNumStr, entry]));
  const byNum = new Map((data.matches ?? []).map((m) => [m.matchNumStr, m]));
  const ids = data.matches.filter((match) => match.matchId != null).map((match) => String(match.matchId));
  if (byNum.size !== data.matches.length || new Set(ids).size !== ids.length)
    die("赛单含重复比赛 ID 或编号，不能安全匹配");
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
      if (doc?.businessDate !== data.businessDate) die("已有预测快照属于其他业务日；请换 --pred-out");
      prev = doc;
    } catch {
      die(`已有预测快照 ${predOut} 无法读取；不会覆盖`);
    }
  }
  const statePath = path.join(stateDir, "decisions.json");
  const lock = `${statePath}.lock`;
  if ([statePath, lock, trustPath, dataPath, picksPath, modelPath].filter(Boolean).some((file) => path.resolve(file) === path.resolve(predOut)))
    die("--pred-out 不得覆盖账本或输入文件");
  let state = { schema: 1, accepted: {}, decisions: [] };
  const reserve = Boolean(snapshotFresh && !diagnosticOnly && model);
  const mayRecommend = snapshotFresh && !diagnosticOnly;
  if (mayRecommend) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      lockFile(lock);
    } catch (error) {
      die(`决策账本无法加锁：${error.message}`);
    }
    if (fs.existsSync(statePath)) state = loadJson(statePath, "决策账本");
    if (state?.schema !== 1 || !state.accepted || typeof state.accepted !== "object" || !Array.isArray(state.decisions) ||
        state.decisions.some((decision) => !validDate(decision?.businessDate) || !Array.isArray(decision.combos) ||
          decision.combos.some((combo) => !Number.isSafeInteger(combo.stake) || combo.stake < 2 || !Array.isArray(combo.legDetails))))
      die("决策账本格式不明；不给仓位");
  }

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
    Object.assign(rec, { league: m.league, leagueId: m.leagueId, home: m.home, away: m.away });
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
    rec.closesAt = Number.isFinite(closesMs) ? new Date(closesMs).toISOString() : null;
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
    if (p.dev != null || strategy === "price" && p.claim == null && p.prob == null) {
      dev = (num(p.dev ?? 0) ?? NaN) / 100; // dev 字段单位为 pp，内部统一换算为小数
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
    const facts = (Array.isArray(p.evidence) ? p.evidence : (p.evidence == null ? [] : [null])).map((item) =>
      evidenceFact(item, m.matchId, Math.min(diagnosticCutoff, nowMs), kickoffMs));
    const primary = facts.filter((fact) => fact?.role === "primary");
    const moves = primary.map((fact) => marketMove(m, p.pool, p.pick, fact, devigMethod, diagnosticCutoff));
    const pending = moves.findIndex((move) => move?.tag !== "flat");
    const mv = moves[pending < 0 ? 0 : pending] ?? null;
    rec.marketMove = mv;
    rec.marketMoves = moves;
    rec.evidenceFacts = facts.filter(Boolean);
    const blockers = [];
    if (((strategy === "news" || dev > 0) && !primary.length) || facts.includes(null) || primary.some((fact) => !fact.eventKey) ||
        new Set(primary.map((fact) => fact.eventKey)).size !== primary.length ||
        new Set(rec.evidenceFacts.map((fact) => fact.factId)).size !== rec.evidenceFacts.length) {
      blockers.push("主项证据缺失或核验字段/时间无效");
      rec.signalProbability = null;
      rec.signalEv = null;
    }
    if (pending >= 0) {
      const summary = mv?.tag ? MOVE_LABEL[mv.tag] : "缺少截点前的盘口历史";
      const drift = mv?.driftSinceEvPp;
      rec.devWarn = `${primary[pending].factId}：${summary}${drift == null ? "" : ` ${signed(drift)}pp`}`;
      if (strategy === "news") blockers.push(`${rec.devWarn}；新闻路径不达准入条件`);
      warnCount++;
    }
    if (!snapshotFresh || !(quoteMs < Math.min(kickoffMs, closesMs))) blockers.push("缺少五分钟内的官方报价快照，请重新 fetch");
    if (!m.matchId || m.leagueId == null || !String(m.leagueId).trim()) blockers.push("缺少可核对的官方比赛/联赛 ID");
    if (pool.selling !== true || pool.bettingAllup !== true || !Number.isFinite(closesMs) ||
        (pool.updatedAt != null && !(beijingTimestamp(pool.updatedAt) <= quoteMs)))
      blockers.push("可售/串关状态未知、停售信息或报价时间无效");
    if (screeningByNum.get(p.matchNumStr)?.stage !== "deep-reviewed") blockers.push("缺少该场的深查记录");
    if (format !== "dev") blockers.push("旧 claim/prob 仅供观察");
    if (diagnosticOnly) blockers.push("诊断模式、示例或放宽参数不输出推荐或仓位");
    const estimate = independentEstimate(model, {
      businessDate: data.businessDate, matchId: m.matchId, pool: p.pool, pick: p.pick, goalLine: rec.goalLine, quoteMs, kickoffMs, strategy, primary,
    });
    if (!estimate) blockers.push("缺少已签名、同方向、同截点、通过样本外校准的独立概率");
    if (estimate) rec.reference = estimate;
    const sinceMs = Math.max(timestamp(estimate?.observedAt), ...rec.evidenceFacts.map((fact) => timestamp(fact.review.at)));
    const reviewed = validReview(p.review, { reviewers: model?.reviewers, strategy, cutoffMs: quoteMs, sinceMs,
      lessonDigest: lessonsRead.digest, matchId: m.matchId, pool: p.pool, pick: p.pick, goalLine: rec.goalLine, facts: rec.evidenceFacts,
      factsHash: evidenceHash(p.evidence), artifactHash: model?.artifactHash, devPp: dev * 100, reason });
    if (!reviewed) blockers.push("缺少已审批的反证、教训与策略复核记录");
    const ledgerKey = `match:${m.matchId}`;
    const prior = state.accepted[ledgerKey];
    const seen = prior?.facts ?? [];
    const direction = `${p.pool}:${p.pick}:${rec.goalLine ?? ""}`;
    const matchesFact = (left, right) => left.eventKey === right.eventKey || left.factId === right.factId ||
      left.urlKey === right.urlKey || left.textKey === right.textKey;
    const redated = primary.some((fact) => seen.some((old) => matchesFact(fact, old) && fact.publishedMs > old.publishedMs));
    const newest = Math.max(-Infinity, ...seen.map((fact) => fact.publishedMs));
    const newPrimary = primary.some((fact) => fact.publishedMs > newest && !seen.some((old) => matchesFact(fact, old)));
    const isCorrection = reviewed && p.review.correction?.decisionId === prior?.decisionId && prior?.decisionId &&
      typeof p.review.correction.reason === "string" && p.review.correction.reason.trim() &&
      timestamp(estimate?.observedAt) > timestamp(prior.reference?.observedAt);
    if (redated || (prior && !newPrimary && !isCorrection && (dev > prior.dev + 1e-9 || direction !== prior.direction)))
      blockers.push(redated ? "已登记事实不得改写为更晚公开" : "没有新主项或获准更正，不能提高 dev 或改变方向");
    if (reviewed) rec.review = p.review;
    if (blockers.length) {
      reject(blockers.join("；"), "unverified");
      continue;
    }

    const factRecord = (fact) => ({ factId: fact.factId, eventKey: fact.eventKey, urlKey: fact.urlKey,
      textKey: fact.textKey, publishedMs: fact.publishedMs });
    const known = [...seen, ...primary.filter((fact) => !seen.some((old) => matchesFact(fact, old))).map(factRecord)];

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
      leagueKey: String(m.leagueId),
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
      primary,
      ledgerKey,
      accepted: { direction, dev, facts: known, reference: estimate, correction: isCorrection ? p.review.correction : null },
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
      checks = await recheckMarket(data, quoteMs, evaluated, devigMethod, strategy);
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
  console.log(laneOpen
    ? `正路通道：热门公允 ≥${pct(favMinFair, 0)} 单腿 EV 线 +${+(favEvLine * 100).toFixed(2)}%，含正路腿串关上限 ${favStakeCap}%`
    : "正路通道：已关闭（--fav-min-ev ≥ --min-ev）");
  console.log(
    `策略：${strategy === "news" ? "新闻路径要求可比盘口路径未越过阈值" : "模型定价路径要求签名模型与显式盘口复核，不把旧闻或变盘当作自动拒绝"}；盘口描述不证明新闻已定价。`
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
      `⚠ 候选结构提示：${poolSub.hhadNoLose}/${poolTotal} 条候选押在受让方不败。复核让球方优势有无被高估，不能用盘口走势单独判断新闻是否已定价。`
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
      `⚠ ${warnCount} 条候选的盘口走势未达到“已观测路径平静”的条件（见各条记录）`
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
    const devStr =
      e.format === "claim"
        ? `旧档位${e.claim}`
        : `${signed(e.dev * 100)}pp`;
    console.log(
      `✅ ${e.desc}｜公允=${pct(e.pMkt)}(水位${e.margin.toFixed(3)}) 判断p=${pct(e.prob, 1)}(${devStr}) ` +
        `独立p下界=${pct(e.pUsed, 1)} EV=${pct(e.ev)}${e.lane === "fav" && laneOpen ? `（正路线+${+(e.evLine * 100).toFixed(2)}%）` : ""} 凯利=${pct(e.kelly)}`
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
    const matches = new Set(legsSel.map((l) => String(l.match.matchId)));
    if (leagues.size !== legs || leagues.has(undefined) || leagues.has("") || matches.size !== legs) {
      sameLeagueSkipped.push(legsSel.map((l) => l.desc).join(" + "));
      return; // 铁律一：绝不串同一联赛
    }
    const O = legsSel.reduce((a, l) => a * l.odds, 1);
    const probabilities = legsSel.map((leg) => leg.pUsed);
    const scenarios = STRESS_SCENARIOS.map((rho) => ({ rho: rho === 0 ? 0 : -rho, probability: stressJoint(probabilities, rho).stressed }));
    const independent = scenarios[0].probability;
    const P = Math.min(...scenarios.map((scenario) => scenario.probability));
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
        legsSel, O, P, independent, scenarios, ev, kelly, tier, pctValue, stake, sameArch, hasFavLane, favCapped,
      });
    else underfunded++;
  });

  const legRecord = (leg) => ({ matchId: leg.match.matchId, matchNumStr: leg.match.matchNumStr, home: leg.match.home,
    away: leg.match.away, leagueId: leg.match.leagueId, pool: leg.pool, pick: leg.pick, odds: leg.odds, goalLine: leg.goalLine,
    kickoffAt: leg.rec.kickoffAt, closesAt: leg.rec.closesAt, saleRecheckedAt: leg.rec.saleRecheckedAt });
  const comboRecord = (combo, decisionId) => ({ legs: combo.legsSel.map((leg) => leg.match.matchNumStr),
    legDetails: combo.legsSel.map(legRecord), desc: combo.legsSel.map((leg) => leg.desc).join(" 串 "),
    oddsCombined: combo.O, probCombined: combo.P, probIndependent: combo.independent, scenarios: combo.scenarios,
    ev: combo.ev, kelly: combo.kelly, stake: decisionId ? combo.stake : null, stakePct: decisionId ? combo.pctValue : null,
    starred: Boolean(decisionId), decisionId: decisionId ?? null });
  const daily = state.decisions.filter((saved) => saved.businessDate === data.businessDate);
  const dailyCount = daily.reduce((sum, item) => sum + item.combos.length, 0);
  const outstanding = state.decisions.flatMap((saved) => saved.combos.map((combo) => ({ combo, businessDate: saved.businessDate })))
    .filter(({ combo, businessDate }) => businessDate === data.businessDate ||
      combo.legDetails.some((leg) => !(timestamp(leg.kickoffAt) + 48 * 3600_000 < nowMs)));
  const used = new Set(outstanding.flatMap(({ combo }) => combo.legDetails.map((leg) => String(leg.matchId))));
  const usedStake = outstanding.reduce((sum, { combo }) => sum + combo.stake, 0);
  const dailyLimit = Math.min(roundDownEven(bankroll * 0.035), maxTotal ?? Infinity);
  const budget = Math.max(0, dailyLimit - usedStake);
  combos.sort((left, right) => right.kelly - left.kelly || right.P - left.P);
  const available = combos.filter((combo) => !combo.legsSel.some((leg) => used.has(String(leg.match.matchId))));
  let stars = reserve ? selectPortfolio(available, bankroll, budget, 2 - dailyCount) : [];
  const decisionMs = Date.now();
  const decisionAt = new Date(decisionMs).toISOString();
  if (decisionMs - quoteMs >= SNAPSHOT_TTL_MS || stars.some((combo) => combo.legsSel.some((leg) =>
    !(decisionMs < Math.min(timestamp(leg.rec.kickoffAt), timestamp(leg.rec.closesAt)))))) stars = [];
  const policy = { version: POLICY_VERSION, strategy, legs, shrink, devig: devigMethod, minEv, minHit, minFair, favMinEv: favEvLine,
    favMinFair, favStakeCap, devCapPp, devRelCap, hhadCapPp, noLoseCapPp, antiFavGate, bankroll, maxTotal, maxShow,
    dailyLimit, stressScenarios: STRESS_SCENARIOS, lessonDigest: lessonsRead.digest };
  const inputHash = hashJson(input);
  let decision = null;
  if (stars.length) {
    const id = hashJson({ snapshotHash, inputHash, strategy, combos: stars.map((combo) => combo.legsSel.map((leg) =>
      [leg.match.matchId, leg.pool, leg.goalLine, leg.pick])) });
    decision = { id, businessDate: data.businessDate, decisionAt, quoteObservedAt: data.quoteObservedAt, snapshotHash, inputHash,
      modelArtifactHash: model.artifactHash, policy, combos: stars.map((combo) => comboRecord(combo, id)) };
    for (const leg of stars.flatMap((combo) => combo.legsSel)) state.accepted[leg.ledgerKey] = { ...leg.accepted, decisionId: id };
    state.decisions.push(decision);
    saveJsonAtomically(statePath, state);
  }
  const starStake = stars.reduce((sum, combo) => sum + combo.stake, 0);
  let fallback = null;
  if (!starStake && !dailyCount && !diagnosticOnly && snapshotFresh) {
    try {
      const runnerUp = await rankFallback(data, records, { nowMs: Date.now(), quoteMs, devigMethod, minFair, legs, used });
      if (runnerUp && Date.now() - quoteMs < SNAPSHOT_TTL_MS && runnerUp.chosen.every((leg) =>
        Date.now() < Math.min(timestamp(leg.rec.kickoffAt), timestamp(leg.rec.closesAt)))) fallback = {
          basis: runnerUp.basis, probability: runnerUp.probability, ev: runnerUp.ev ?? null, stake: 0, starred: false,
          legDetails: runnerUp.chosen.map(legRecord),
      };
    } catch (error) {
      console.log(`⚠ 弃盘备选实时复核失败：${error.message}`);
    }
  }
  console.log(`== ${legs}串1（跨联赛、情景 EV>+${minEv * 100}% / 命中率≥${pct(minHit, 0)}；不是联合概率下界） ==`);
  for (const combo of [...stars, ...combos.filter((candidate) => !stars.includes(candidate)).slice(0, maxShow)]) {
    const starred = stars.includes(combo);
    console.log(`${starred ? "⭐" : "备选，仅供比较"} ${combo.legsSel.map((leg) => leg.desc).join(" 串 ")}`);
    console.log(`   奖金=${combo.O.toFixed(2)} 情景=${combo.scenarios.map((entry) => `${entry.rho}: ${pct(entry.probability, 1)}`).join(" / ")} 最不利测试情景 EV=${pct(combo.ev)}` +
      (starred ? `｜建议金额与该串最大亏损 ${combo.stake} 元` : ""));
  }
  if (!starStake) console.log("无新合格组合或累计敞口已达上限 → 本次无新增投入，投入 0 元。");
  else console.log(`⭐ 本次建议金额 ${starStake} 元｜已占建议额度 ${usedStake} 元｜总上限 ${dailyLimit} 元｜决策 ${decision.id}`);
  if (fallback) {
    console.log(`弃盘备选推荐（非星标，0 元）：${fallback.legDetails.map((leg) =>
      `${leg.matchNumStr} ${leg.home} vs ${leg.away} ${leg.pool === "had" ? "胜平负" : `让球(${leg.goalLine})`}${{ h: "胜", d: "平", a: "负" }[leg.pick]} @${leg.odds.toFixed(2)}`).join(" 串 ")}`);
    console.log(fallback.basis === "market-only" ? `  按去水公允概率的独立乘积排序：${pct(fallback.probability)}；未验证独立价值，不报 EV。` :
      `  按已核验模型的情景 EV 排序：${pct(fallback.ev)}；未获正式推荐，不等于正 EV。`);
  } else if (!starStake && !dailyCount && !diagnosticOnly) console.log("没有可实时核对的跨联赛弃盘备选，不凑单。");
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
    const exportPath = path.resolve(predOut);
    lockFile(`${exportPath}.lock`);
    const current = fs.existsSync(exportPath) ? loadJson(exportPath, "已有预测快照") : null;
    if (current && current.businessDate !== data.businessDate) die("预测快照业务日冲突；不会覆盖");
    prev = current;
    // 快照按运行累积：本次未再提交的旧候选标记 dropped 保留，复盘校准用全量而非幸存者
    const keyOf = (c) => `${c.matchId ?? c.matchNumStr}|${c.pool}|${c.goalLine ?? ""}|${c.pick}`;
    const nowKeys = new Set(records.map(keyOf));
    const carried = (prev?.candidates ?? [])
      .filter((c) => !nowKeys.has(keyOf(c)))
      .map((c) => ({ ...c, dropped: true }));
    const calcAt = nowBeijing();
    const storedCombos = combos.map((combo) => comboRecord(combo, stars.includes(combo) ? decision.id : null));
    const runs = [
      ...(Array.isArray(prev?.runs) ? prev.runs : []),
      {
        calcAt,
        dataFetchedAt: data.fetchedAt ?? null,
        quoteObservedAt: data.quoteObservedAt ?? null,
        decisionAt,
        decisionId: decision?.id ?? null,
        businessDate: data.businessDate,
        snapshotHash,
        inputHash,
        modelArtifactHash: model?.artifactHash ?? null,
        policy,
        devig: devigMethod,
        screening,
        candidates: records,
        combos: storedCombos,
        fallback,
      },
    ];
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
          policy,
          snapshotHash,
          inputHash,
          decisionAt,
          decisionId: decision?.id ?? null,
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
          fallback,
          stressScenarios: STRESS_SCENARIOS,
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
    "\n提示：星标是建议，不是成交记录；固定奖金和售卖状态以实际出票为准。本工具不代为下注。"
  );
}

// ---------------- results ----------------

async function fetchResults() {
  const date = arg("--date", beijingDate(-1));
  if (!validDate(date)) die("--date 需要有效的 YYYY-MM-DD 业务日");
  const outFile = path.resolve(arg("--out", "./sporttery-results.json"));
  const predPath = arg("--pred") ?? `./sporttery-predictions-${date}.json`;
  const archivePath = arg("--matches");
  if ([predPath, archivePath].filter(Boolean).some((file) => path.resolve(file) === outFile)) die("赛果不能覆盖预测或赛事快照");
  const wanted = new Map();
  const remember = (candidate, archive = false) => {
    if (candidate.matchId == null) return;
    const id = String(candidate.matchId);
    const earlier = wanted.get(id);
    const kickoff = archive ? beijingTimestamp(`${candidate.matchDate} ${candidate.matchTime}`) : timestamp(candidate.kickoffAt);
    const close = archive ? kickoff : timestamp(candidate.closesAt);
    const cutoff = Math.min(kickoff, close);
    wanted.set(id, { cutoff: Math.min(earlier?.cutoff ?? Infinity, Number.isFinite(cutoff) ? cutoff : Infinity),
      archive: archive || Boolean(earlier?.archive), predicted: !archive || Boolean(earlier?.predicted) });
  };
  if (archivePath) {
    const archive = loadJson(archivePath, "赛单");
    if (archive?.businessDate !== date || !Array.isArray(archive.matches)) die("赛单业务日不符或格式无效");
    for (const match of archive.matches) remember(match, true);
  }
  if (fs.existsSync(predPath)) {
    const doc = loadJson(predPath, "预测快照");
    if (doc.businessDate !== date) die("预测快照业务日与赛果查询不符");
    for (const run of doc.runs?.length ? doc.runs : [doc]) for (const candidate of run.candidates ?? []) remember(candidate);
  }
  // 业务日 N 的场次编号以 N 的星期开头（周六001…），实际开赛日为 N ~ N+2
  const weekday = "周" + "日一二三四五六"[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const end = addDays(date, 2);
  const rows = [];
  let pageNo = 1;
  let pages = 1;
  while (pageNo <= pages) {
    const v = await getJson(resultUrl(date, end, pageNo), "竞彩网赛果 API ");
    const count = Number(v?.pages ?? 1);
    if (!Array.isArray(v?.matchResult) || !Number.isSafeInteger(count) || count < 0 || count > 100)
      die("赛果上游结构异常，不覆盖归档");
    pages = count;
    rows.push(...v.matchResult);
    pageNo++;
    if (pageNo <= pages) await sleep(300);
  }
  const dayRows = rows.filter((row) => typeof row?.matchNumStr === "string" && /^[周][日一二三四五六]\d+$/.test(row.matchNumStr) &&
    (validDate(row.businessDate) ? row.businessDate === date : wanted.has(String(row.matchId)) ||
      row.matchNumStr.startsWith(weekday) && validDate(row.matchDate) && row.matchDate >= date && row.matchDate <= end));
  if (!dayRows.length) {
    console.error(
      `业务日 ${date}（${weekday}）在官方赛果接口中无记录：比赛可能尚未结束，稍后重试。`
    );
    process.exitCode = 1;
    return;
  }

  const dayOut = Object.create(null);
  const conflicts = new Set();
  let pending = 0;
  for (const r of dayRows) {
    if (dayOut[r.matchNumStr] && String(dayOut[r.matchNumStr].matchId) !== String(r.matchId)) conflicts.add(r.matchNumStr);
    const sc = String(r.sectionsNo999 ?? "").match(/^(\d+):(\d+)$/);
    const status = r.cancelled === true ? "void" : sc ? "settled" : "pending";
    if (status === "pending") pending++;
    const half = String(r.sectionsNo1 ?? "").match(/^(\d+):(\d+)$/);
    const o = { h: num(r.h), d: num(r.d), a: num(r.a) };
    const kickoffMs = beijingTimestamp(`${r.matchDate} ${r.matchTime}`);
    dayOut[r.matchNumStr] = {
      status,
      score: status === "settled" ? `${sc[1]}-${sc[2]}` : null,
      half: half ? `${half[1]}-${half[2]}` : null,
      home: r.homeTeam ?? null,
      away: r.awayTeam ?? null,
      league: r.leagueNameAbbr ?? null,
      matchId: r.matchId ?? null,
      kickoffAt: Number.isFinite(kickoffMs) ? new Date(kickoffMs).toISOString() : null,
      businessDateBasis: r.businessDate === date ? "official" : wanted.has(String(r.matchId)) ? "match-id" : "inferred-weekday",
      source: "sporttery",
      observedAt: new Date().toISOString(),
      closing: { had: status === "settled" && DIRS.every((k) => o[k] && o[k] > 1) ? { ...o, basis: "result-endpoint-proxy" } : null, hhad: null },
    };
  }
  for (const number of conflicts) delete dayOut[number];
  let closingFail = 0;
  const need = Object.entries(dayOut).filter(
    ([, item]) => item.status === "settled" && wanted.get(String(item.matchId))?.predicted
  );
  await inBatches(need, 4, async ([, v]) => {
    try {
      const h = await fetchHistory(v.matchId);
      const officialKickoff = timestamp(v.kickoffAt);
      const cutoff = Math.min(Number.isFinite(officialKickoff) ? officialKickoff : Infinity, wanted.get(String(v.matchId)).cutoff);
      if (!Number.isFinite(cutoff)) return;
      for (const pool of ["had", "hhad"]) {
        const last = h[pool].filter((entry) => beijingTimestamp(entry.t) < cutoff && (pool === "had" || Number.isInteger(entry.goalLine))).at(-1);
        if (last) v.closing[pool] = { ...last, basis: "last-history-before-known-cutoff", cutoffAt: new Date(cutoff).toISOString() };
      }
    } catch {
      closingFail++;
    }
  });

  const lock = `${outFile}.lock`;
  const release = lockFile(lock);
  try {
    const doc = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : { results: {} };
    if (!doc?.results || typeof doc.results !== "object" || Array.isArray(doc.results)) throw Error("赛果归档结构无效，不覆盖");
    const previous = doc.results[date] ?? {};
    for (const [number, row] of Object.entries(dayOut)) {
      const older = previous[number];
      if (older?.matchId != null && (row.matchId == null || String(older.matchId) !== String(row.matchId))) { conflicts.add(number); continue; }
      if (older && (older.status === "settled" || older.status === "void" || older.score) && row.status === "pending") continue;
      const sameIdentity = older?.matchId != null && String(older.matchId) === String(row.matchId);
      const close = (pool) => sameIdentity && (older.closing?.[pool]?.basis === "last-history-before-known-cutoff" &&
        row.closing[pool]?.basis !== "last-history-before-known-cutoff" || row.closing[pool] == null) ? older.closing?.[pool] ?? null : row.closing[pool];
      previous[number] = { ...row, closing: { had: close("had"), hhad: close("hhad") } };
    }
    doc.results[date] = previous;
    saveJsonAtomically(outFile, doc);
  } finally {
    release();
  }

  console.log(
    `业务日 ${date}（${weekday}）查询赛果：${Object.values(dayOut).filter((row) => row.status === "settled").length} 场已完赛` +
      (pending ? `，${pending} 场未提供可结算比分` : "") + (conflicts.size ? `，${conflicts.size} 个编号身份冲突未覆盖` : "")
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
  const paths = (flag) => [...new Set(process.argv.flatMap((value, index) =>
    value === flag && process.argv[index + 1] ? [fs.realpathSync(process.argv[index + 1])] : []))];
  const predPaths = paths("--pred");
  const matchPaths = paths("--matches");
  const resultsPath = arg("--results");
  const statePath = path.join(path.resolve(arg("--state-dir", stateDefault)), "decisions.json");
  const journal = fs.existsSync(statePath) ? loadJson(statePath, "决策账本")?.decisions ?? [] : [];
  if (!resultsPath || !predPaths.length && !matchPaths.length && !journal.length)
    die("calibrate 需要 --results 和 --pred、--matches 或带正式决策的账本");
  const orders = arg("--orders") ? loadJson(arg("--orders"), "成交记录").orders : [];
  if (!Array.isArray(orders)) die("成交记录缺少 orders 数组");
  console.log(calibrate({ predictions: predPaths.map((file) => loadJson(file, "预测快照")),
    results: loadJson(resultsPath, "赛果").results, archives: matchPaths.map((file) => loadJson(file, "赛单")),
    orders, journal, closingFair: poolFair }));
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
  try { runCalibrate(); } catch (error) { failAsync(error); }
} else if (cmd === "lessons") {
  runLessons();
} else {
  console.log(
    "用法:\n" +
      "  node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE] [--no-history] [--show-skipped] [--devig shin|proportional] [--shrink 0.7] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-ev 0.08] [--fav-min-ev 0.04] [--fav-min-fair 0.6]\n" +
      "  node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08] [--shrink 0.7] [--devig shin|proportional] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-hit 0.18] [--max-show 8] [--max-total N] [--show-gap] [--no-save] [--pred-out FILE] [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off]\n" +
      "      calc 可指定 [--model-artifact FILE] [--model-trust FILE] [--state-dir DIR]\n" +
      "  node sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE] [--matches FILE]\n" +
      "  node sporttery_2c1.mjs calibrate --results FILE [--pred FILE ...] [--matches FILE ...] [--state-dir DIR] [--orders FILE]\n" +
      "  node sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]\n" +
      "  （calc 开头校验 lessons 写入的读取回执，可用 --receipt FILE / --lessons-dir DIR 指定路径）"
  );
  process.exit(cmd ? 1 : 0);
}
