#!/usr/bin/env node
// 竞彩足球 2串1 · 正EV + 凯利仓位 工具脚本
//
// fetch    : 从竞彩网官方 API 抓取指定业务日的可售赛事（固定奖金 + 赔率变动历史；国际赛场次打 ⚑国际赛 标记）
// model    : 俱乐部泊松模型锚（λ 公式改编自 MattCheng23/football-analysis MIT 代码）：
//            模型概率 vs 市场公允分歧、净胜球参考、规范证据行（model:// 引用，
//            calc --model 字节级校验）；模型锚单独最多支撑 dev +4pp
// calc     : 按"每场EV>+8%、不同联赛、凯利仓位减半"三条铁律评估候选、生成 2串1 组合
// results  : 从竞彩网官方 API 抓取指定业务日的赛果与收盘固定奖金
// calibrate: 用实际赛果校准判断质量（Brier/命中数/串关命中率/经验 λ/CLV/分池 ROI/模型锚分组）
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
//       [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off] [--open-grace-days 1]
//       [--receipt FILE] [--lessons-dir DIR]
//   node sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE] [--matches FILE]
//   node sporttery_2c1.mjs review [--date YYYY-MM-DD] [--pred FILE] [--out FILE] [--drop-pp 1.5] [--devig shin|proportional]
//            （临场复核：开球前 1~2 小时重拉官方赛单，目标方向公允下降 ≥1.5pp / 让球线变动 / 未在售 → 作废不补腿）
//   node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE [--matches FILE ...]
//   node sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

// ---------------- 俱乐部泊松模型锚（football-analysis 桥接，v1.19.0；v1.20.0 起为唯一锚） ----------------
// λ 公式改编自 MattCheng23/football-analysis（MIT 代码，含署名）。v1.22.0 起**状态数据每次
// 运行实时采集**（v1.23.0 起为 results_collect.py 多通道回退链：fd（football-data.co.uk 赛果
// CSV）→ fxdl（fixturedownload.com JSON）→ fotmob_collect.py 方案A（FotMob SSR 兜底），算
// 每队联赛内近 5 主/客场场均进失；采集失败回退内置 xG 快照→低置信，或纯基准锚）；联赛攻防
// 基准为内置快照（scripts/ 下 league-base/league-xg JSON，随技能分发；技能包仅支持两级目录，
// scripts/ 目录扁平，不得再建子目录）。
// 定位：分歧筛查指引 + 净胜球定量参考 + 受限 [数据] 类证据——模型大概率不比市场准，
// 模型证据单独最多支撑 dev +4pp（够不到 +8% 铁线），永远不可能只靠模型出票；
// 快照回退/纯基准/近似参数/映射缺失的锚为低置信（仅研究参考）；真实增益由 calibrate 的
// 模型锚分组用赛果回答，长期跑输就收紧或停用。
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = SCRIPT_DIR; // 模型锚桥接与映射表/快照同在 scripts/（扁平，两级目录约束）
const MODEL_ANCHOR_CAP_PP = 4; // 模型锚单独支撑的偏离上限（pp），保守红线
const MODEL_VETO_PP = 8; // 模型反方硬否决阈值：高置信模型在候选方向比市场公允低 ≥8pp → 拒收（教训 12-27/12-30）
const PRE_KICKOFF_REVIEW_PP = 0.015; // 临场复核剔除线：目标方向公允下降 ≥1.5pp 即作废（教训 12-23/27/28/29/30）
const MODEL_REF_RE = /model:\/\/[^\s"'<>）】]+/;

function loadModelLeagues() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "leagues_zh2en.json"), "utf8"));
    const byLeague = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k.startsWith("_") && v.kind === "club") byLeague[k] = v;
    }
    return {
      byLeague,
      clubSet: new Set(Object.keys(byLeague)),
      intlNames: new Set(Array.isArray(raw._intlNames) ? raw._intlNames : []),
    };
  } catch {
    return { byLeague: {}, clubSet: new Set(), intlNames: new Set() };
  }
}
const MODEL_LEAGUES = loadModelLeagues();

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
function historySeries(m, poolKey, method) {
  const pl = m?.[poolKey];
  const list = m?.history?.[poolKey];
  const now = poolFair(pl, method);
  if (!now || !Array.isArray(list)) return null;
  const series = list
    .filter(
      (e) => poolKey === "had" || (e.goalLine ?? null) === (pl.goalLine ?? null)
    )
    .map((e) => ({ t: e.t, p: poolFair(e, method) }))
    .filter((e) => e.t && e.p);
  if (!series.length) return null;
  return { now, series, open: series[0], last: series.at(-1) };
}

// 盘口走势 vs 证据日期：客观判断证据是否已被定价（替代"模型自报日期 vs 抓取日"的弱校验）
//   priced-at-open：证据日期比开盘日早超过 graceDays 天 → 初盘已含该信息
//                   （宽限期内的证据——默认开盘前一天——不算已定价：新闻很少是当天的，
//                     改为对照开盘以来的盘口走势判断 with / against / flat）
//   with / against：证据日期之后盘口朝该方向 / 反方向移动 ≥1.5pp
//   flat          ：证据日期之后盘口未动
function marketMove(m, poolKey, pick, evDate, method, graceDays = 0) {
  const hs = historySeries(m, poolKey, method);
  if (!hs) return null;
  const pNow = hs.now[pick];
  const out = {
    tag: null,
    openAt: hs.open.t,
    lastChangeAt: hs.last.t,
    changes: hs.series.length - 1,
    driftOpenPp: (pNow - hs.open.p[pick]) * 100,
    driftSinceEvPp: null,
    evidenceDate: evDate ?? null,
  };
  if (!evDate) return out;
  if (hs.open.t.slice(0, 10) > addDays(evDate, graceDays)) {
    out.tag = "priced-at-open";
    return out;
  }
  const before = hs.series.filter((e) => e.t.slice(0, 10) < evDate);
  const base = before.length ? before.at(-1) : hs.open;
  const drift = pNow - base.p[pick];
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

// ---------------- 逐场方向参考（方向轨，v1.28.0） ----------------
// 方向 / 价值双轨分离（方法参照 JetQiao/football-prediction-skill 的方向状态轨）：
//   价值轨 = 既有 A/B/C 串关候选——必须有盘外证据，缺证据弃盘，全部规则不变；
//   方向轨 = 全场每一场都给一个推荐结果：市场公允基准方向（去水后最高概率）打底，
//            模型锚交叉核对（同向印证；★分歧状态降一级），胜平负证据合格候选覆盖方向并标注来源。
// 方向轨不是串关腿依据、不是单关购买指令；它的准确率由复盘 calibrate 的「方向轨评分」回答。
// 两轨一致性（v1.28.1，修复 2027-01-01 方向轨与串关腿同场反向却无标注、模型看低 ≥8pp 仍标 ★强的问题）：
//   ① 模型交叉核对只认高置信锚，且按「符号 + 幅度」判定而不只比最大方向——最大方向相同但对基准方向
//      看低 ≥8pp 同样是 ★分歧、同样降一级；更看好只标注不升级；低置信锚不作交叉核对（与「低置信不得引用」一致）
//   ② 提交候选（含未过线）的方向一律写进备注；非弱、非结构性拒收的胜平负候选与基准方向相反 → ⚠ 并降一级
//   ③ 展示组合（A/B/C）的胜平负腿与方向轨方向不一致 → ⚠ 与串关腿方向不一致，并在汇总行计数（B/C 回退腿才会出现）
// 每场双列（v1.28.2，用户要求"每场推荐的结果应该有让球的结果"）：
//   每场同时解析胜平负（had）与让球（hhad）两个盘口，优先展示组合腿 > 本盘口可跟随候选 > 本盘口市场公允基准；
//   推荐腿只同步到其所在盘口那一列，另一列独立给出结果，不再出现"总推荐有让球、每场推荐没让球"的错位。
const PICK_LABEL = { h: "胜", d: "平", a: "负" };
const DIR_STATE_LABEL = { strong: "★强", moderate: "中", slight: "弱", unavailable: "无报价" };
const VALUE_STATE_LABEL = { candidate: "证据合格", watch: "证据未过线", no_edge: "无证据" };
const DIR_DIVERGENCE_PP = 8; // 与 model 子命令的 ★分歧阈值一致

// 方向状态双门槛（推荐方向自身的公允概率 + 与"最佳其他方向"的差距，参照外部技能 strong/moderate/slight 阈值）：
//   strong：公允 ≥50% 且领先 ≥18pp｜moderate：≥40% 且领先 ≥8pp｜slight：其余有报价场次
//   推荐方向不是市场最高方向时领先为负（显示"落后"），状态自然落到 slight——价值候选多是这种情形
function directionStateOf(fair, dir) {
  const others = DIRS.filter((k) => k !== dir).sort((a, b) => fair[b] - fair[a]);
  const p = fair[dir];
  const leadPp = (p - fair[others[0]]) * 100;
  const state =
    p >= 0.5 && leadPp >= 18 ? "strong" : p >= 0.4 && leadPp >= 8 ? "moderate" : "slight";
  return { state, leadPp, runnerUpDir: others[0], runnerUpFair: fair[others[0]] };
}

// 单个盘口的推荐方向优先级（v1.28.1 起与价值轨强制一致；v1.28.2 起按胜平负、让球两个盘口分别执行）：
//   ① 展示组合（A/B/C）落在本盘口的腿（含弱腿；让球腿按让球口径展示与评分）
//   ② 本盘口非弱、非结构性拒收、未被人工/模型反方否决的候选方向（未过线也跟随；合格候选同样跟随）
//   ③ 本盘口市场公允基准方向（去水后最高概率）
//   候选方向不被跟随的唯一情形：弱证据 / 结构性格式拒收 / 人工否决 / 模型反方硬否决——备注显式写明并计数
const NOT_FOLLOW_LABEL = {
  weak: "弱证据", structural: "结构性拒收", veto: "人工否决", "model-veto": "模型反方硬否决",
};
const pickTextOf = (pool, pick, goalLine) =>
  pool === "had" && pick ? `胜平负${PICK_LABEL[pick]}` : `让球(${goalLine ?? "?"})盘${PICK_LABEL[pick] ?? "?"}`;
const truncateNote = (text) => String(text ?? "").slice(0, 48);
// 候选不跟随的原因：null 表示可跟随（任一盘口通用）
function candidateNotFollowReason(rec) {
  if (!rec || !rec.pick || rec.status === "合格") return null;
  if (/人工否决/.test(rec.rejectReason ?? "")) return "veto";
  // 模型反方硬否决发生在 structural 翻转与证据强度评定之前（modelOppositePp 只在通过格式校验后才会赋值），须最先判断
  if (rec.modelOppositePp != null && rec.modelOppositePp <= -MODEL_VETO_PP) return "model-veto";
  if (rec.structural || !["weak", "normal", "strong"].includes(rec.strength)) return "structural";
  if (rec.strength === "weak") return "weak";
  return null;
}
const topDirOf = (f) => [...DIRS].sort((a, b) => f[b] - f[a])[0];

const downgradeState = (state) =>
  state === "strong" ? "moderate" : state === "moderate" ? "slight" : state;

// 单个盘口（had 胜平负 / hhad 让球）的推荐方向解析（v1.28.2：每场同时给出两条结果，推荐腿落在哪个盘口哪一列标〔串关腿〕）：
//   ① 展示组合腿 > ② 本盘口非弱候选（未过线也跟随；合格候选同样跟随）> ③ 本盘口市场公允基准
//   候选不跟随仅限弱证据 / 结构性拒收 / 人工否决 / 模型反方硬否决，备注显式写明；
//   模型交叉核对按"符号 + 幅度"（让球盘用模型锚 hhadGrid，且要求让球线一致），低置信锚不核对
function resolvePoolDirection({ pool, fair, goalLine, rec, leg, tier, me, skipReason, hasQuote = false }) {
  const front = []; // 候选 / 串关腿（与价值轨的一致性）
  const back = []; // 模型 / 剪枝
  let dir = null;
  let pFair = null;
  let runnerUpDir = null;
  let runnerUpFair = null;
  let state = "unavailable";
  let leadPp = null;
  let source = null; // market-baseline | evidence | evidence-watch | model-anchor
  let basis = "market"; // market | candidate | parlay
  const setDir = (f, d) => {
    dir = d;
    if (!f) return;
    ({ state, leadPp, runnerUpDir, runnerUpFair } = directionStateOf(f, d));
    pFair = f[d];
  };
  const valueState = rec ? (rec.status === "合格" ? "candidate" : "watch") : "no_edge";
  let candDir = null;
  let notFollowed = null;
  let evidenceCheck = "none"; // none | candidate | watch | weak | structural | veto | model-veto
  let legFollowed = false;
  if (leg) {
    // ① 展示组合腿：每场推荐必须与推荐腿一致
    setDir(fair, leg.pick);
    legFollowed = true;
    basis = "parlay";
    const qualified = rec?.status === "合格" && rec.pick === leg.pick;
    source = qualified ? "evidence" : "evidence-watch";
    if (rec) {
      candDir = rec.pick;
      evidenceCheck = rec.status === "合格" ? "candidate" : (candidateNotFollowReason(rec) ?? "watch");
    }
    front.push(`串关腿（${tier ?? "?"} 级${qualified ? "合格腿" : "回退腿·未过正式线"}）`);
  } else if (rec?.status === "合格" && rec.pick) {
    // ②a 合格候选（未进展示组合）：证据方向覆盖
    setDir(fair, rec.pick);
    source = "evidence";
    basis = "candidate";
    candDir = rec.pick;
    evidenceCheck = "candidate";
    front.push(`证据方向（dev ${signed((rec.dev ?? 0) * 100)}pp，合格）`);
  } else if (rec && !candidateNotFollowReason(rec)) {
    // ②b 非弱候选（未过线）：跟随——候选方向就是分析员对该场该盘口的推荐结果
    setDir(fair, rec.pick);
    source = "evidence-watch";
    basis = "candidate";
    candDir = rec.pick;
    evidenceCheck = "watch";
    front.push(`跟随证据候选（未过线：${truncateNote(rec.rejectReason)}）`);
  } else {
    // ③ 本盘口市场公允基准
    if (fair) setDir(fair, topDirOf(fair));
    source = fair ? "market-baseline" : null;
    if (rec) {
      notFollowed = candidateNotFollowReason(rec);
      candDir = rec.pick;
      evidenceCheck = notFollowed ?? "structural";
      front.push(`有候选未过线：候选方向 ${pickTextOf(pool, rec.pick, rec.goalLine ?? goalLine)}（${truncateNote(rec.rejectReason)}）`);
      if (candDir !== dir)
        front.push(`⚠候选方向 ${PICK_LABEL[candDir]} 未跟随（${NOT_FOLLOW_LABEL[evidenceCheck] ?? evidenceCheck}）`);
    }
  }
  // 模型锚交叉核对：胜平负用 pModel；让球用 hhadGrid（要求让球线与模型一致）
  let modelAgree = null;
  let modelDir = null;
  let divergenceMaxAbs = null;
  let modelDeltaPp = null;
  // none | low-confidence | oppose | oppose-mild | undermine | confirm | agree | line-changed
  let modelCheck = "none";
  const gridOk =
    pool === "had" || (me?.hhadGrid && goalLine != null && num(me.goalLine) === num(goalLine));
  const pModel =
    !me ? null
      : pool === "had" ? me.pModel ?? null
        : gridOk ? { h: me.hhadGrid.homeCover, d: me.hhadGrid.push, a: me.hhadGrid.awayCover } : null;
  if (me && pool === "hhad" && !gridOk && fair && dir) {
    modelCheck = "line-changed";
    back.push(me.hhadGrid ? "让球线与模型锚不一致，未作交叉核对" : "模型锚无让球网格，未作交叉核对");
  } else if (pModel && fair && dir) {
    modelDir = topDirOf(pModel);
    divergenceMaxAbs = Number(Math.max(...DIRS.map((k) => Math.abs((pModel[k] - fair[k]) * 100))).toFixed(1));
    modelAgree = modelDir === dir;
    modelDeltaPp = Number(((pModel[dir] - fair[dir]) * 100).toFixed(1));
    if (me.confidence === "low") {
      modelCheck = "low-confidence";
      back.push("模型锚低置信，未作交叉核对");
    } else if (!modelAgree) {
      modelCheck = divergenceMaxAbs >= DIR_DIVERGENCE_PP ? "oppose" : "oppose-mild";
      back.push(`模型分歧（模型方向${PICK_LABEL[modelDir]}）`, `模型对推荐方向${signed(modelDeltaPp)}pp`);
      if (modelCheck === "oppose") {
        state = downgradeState(state);
        back.push("★分歧，状态降一级");
      }
    } else if (modelDeltaPp <= -DIR_DIVERGENCE_PP) {
      modelCheck = "undermine";
      state = downgradeState(state);
      back.push(`模型同向但看低 ${signed(modelDeltaPp)}pp（★分歧，状态降一级）`);
    } else if (modelDeltaPp >= DIR_DIVERGENCE_PP) {
      modelCheck = "confirm";
      back.push(`模型同向且更看好 ${signed(modelDeltaPp)}pp（★分歧，不升级）`);
    } else {
      modelCheck = "agree";
      back.push(`模型同向（${signed(modelDeltaPp)}pp）`);
    }
  } else if (pModel && !fair && !dir) {
    dir = modelDir = topDirOf(pModel);
    source = "model-anchor";
    modelCheck = me.confidence === "low" ? "low-confidence" : "confirm";
    back.push("市场无报价，方向取模型锚（低置信参考）");
  }
  // 反向指向：高置信模型最大方向不同且 ★分歧 时给出
  const altDir = modelCheck === "oppose" ? modelDir : null;
  if (altDir) back.push(`反向指向：${PICK_LABEL[altDir]}（模型）`);
  if (skipReason) back.push(`⛔${skipReason}（剪枝未检索）`);
  const r4 = (x) => (x == null ? null : Number(x.toFixed(4)));
  const parlayLeg = leg
    ? { tier: tier ?? null, pool, pick: leg.pick, goalLine: leg.goalLine ?? goalLine, sameDirection: leg.pick === dir }
    : null;
  const notes = [...front, ...back];
  return {
    pool,
    goalLine: pool === "hhad" ? (leg?.goalLine ?? rec?.goalLine ?? goalLine ?? null) : null,
    hasQuote,
    quoteAvailable: !!fair,
    dir,
    source,
    basis,
    pFair: r4(pFair),
    runnerUpDir,
    runnerUpFair: r4(runnerUpFair),
    leadPp: leadPp == null ? null : Number(leadPp.toFixed(1)),
    state,
    valueState,
    modelAgree,
    modelDir,
    modelDeltaPp,
    modelCheck,
    divergenceMaxAbs,
    divergent: divergenceMaxAbs != null && divergenceMaxAbs >= DIR_DIVERGENCE_PP,
    evidenceCheck,
    candDir,
    notFollowed,
    altDir,
    parlayLeg,
    legFollowed,
    conflict: {
      model: modelCheck === "oppose" || modelCheck === "undermine",
      candidate: !!candDir && candDir !== dir,
      parlay: parlayLeg?.sameDirection === false,
    },
    note: notes.length ? notes.join("；") : null,
  };
}
function buildDirectionTrack(matches, records, modelByNum, devigMethod, daily = null) {
  // 同一场可能提交过多个盘口候选（均按重复提交拒收）：每个盘口各自保留最具体的一条，
  // 避免旧实现只留一条记录导致另一盘口的候选与 ⚠ 备注在逐场双列里消失。
  const bestByPool = new Map();
  const bestByNum = new Map();
  for (const r of records) {
    if (!r.matchNumStr) continue;
    const poolKey = `${r.matchNumStr}|${r.pool ?? "had"}`;
    const prevPool = bestByPool.get(poolKey);
    if (!prevPool || (prevPool.status !== "合格" && r.status === "合格"))
      bestByPool.set(poolKey, r);
    const prev = bestByNum.get(r.matchNumStr);
    // 同场多条候选记录（如重复提交被全拒）取最具代表性的一条：合格优先，其后按提交顺序
    if (!prev || (prev.status !== "合格" && r.status === "合格"))
      bestByNum.set(r.matchNumStr, r);
  }
  const legByNum = new Map();
  for (const leg of daily?.legDetails ?? []) if (leg?.matchNumStr) legByNum.set(leg.matchNumStr, leg);
  return (matches ?? []).map((m) => {
    const me = modelByNum.get(m.matchNumStr);
    const rec = bestByNum.get(m.matchNumStr);
    const leg = legByNum.get(m.matchNumStr);
    const tier = daily?.tier ?? null;
    const common = { me, tier, skipReason: m.screen?.skip ? m.screen.skipReason : null };
    // 每场固定两条结果：胜平负推荐 + 让球推荐；无让球报价时让球列显式返回无报价（不省略）
    const hadFair = poolFair(m.had, devigMethod);
    const hhadFair = poolFair(m.hhad, devigMethod);
    const had = resolvePoolDirection({
      ...common, pool: "had", fair: hadFair, goalLine: null, hasQuote: !!m.had,
      rec: bestByPool.get(`${m.matchNumStr}|had`) ?? null,
      leg: leg?.pool === "had" ? leg : null,
    });
    const hhad = resolvePoolDirection({
      ...common, pool: "hhad", fair: hhadFair, goalLine: m.hhad?.goalLine ?? null, hasQuote: !!m.hhad,
      rec: bestByPool.get(`${m.matchNumStr}|hhad`) ?? null,
      leg: leg?.pool === "hhad" ? leg : null,
    });
    // 主推荐 = 价值轨对该场的方向所在盘口（腿 > 候选 > 有报价的盘口，默认胜平负）；
    // 顶层字段保留给已有报告/旧脚本读取，完整双列在 had / hhad 内。
    let primaryPool = leg?.pool ?? rec?.pool ?? null;
    const chosenHasDir = primaryPool === "hhad" ? !!hhad.dir : primaryPool === "had" ? !!had.dir : false;
    if (!primaryPool || !chosenHasDir)
      primaryPool = had.dir ? "had" : hhad.dir ? "hhad" : primaryPool ?? "had";
    const primary = primaryPool === "hhad" ? hhad : had;
    return {
      matchNumStr: m.matchNumStr ?? null,
      league: m.league ?? null,
      home: m.home ?? null,
      away: m.away ?? null,
      matchDate: m.matchDate ?? null,
      matchTime: m.matchTime ?? null,
      ...primary,
      note: primary.note,
      had,
      hhad,
    };
  });
}

function printDirectionTrack(dirTrack) {
  const counts = { strong: 0, moderate: 0, slight: 0, unavailable: 0 };
  const values = { candidate: 0, watch: 0, no_edge: 0 };
  const hCounts = { strong: 0, moderate: 0, slight: 0, unavailable: 0 };
  let hNoDirection = 0;
  let hEvidence = 0;
  let hMarket = 0;
  // 冲突按场次去重、按盘口记明细；旧快照只有顶层单行时退化为单盘口
  const conflictMap = { parlay: new Map(), model: new Map(), candidate: new Map() };
  const noteConflict = (kind, d, r) => {
    if (!r?.conflict?.[kind]) return;
    let entry = conflictMap[kind].get(d.matchNumStr);
    if (!entry) {
      entry = { primaryPool: d.pool, pools: new Set() };
      conflictMap[kind].set(d.matchNumStr, entry);
    }
    entry.pools.add(r.pool);
  };
  const poolName = (pool) => (pool === "had" ? "胜平负" : "让球");
  const srcTagOf = (r) =>
    r.basis === "parlay"
      ? "〔串关腿〕"
      : r.source === "evidence"
        ? "〔证据方向〕"
        : r.source === "evidence-watch"
          ? "〔证据候选〕"
          : r.source === "model-anchor"
            ? "〔模型锚〕"
            : "";
  const segment = (r, lead) => {
    const poolLabel =
      r?.pool === "had" ? "胜平负" : r?.goalLine != null ? `让球(${r.goalLine})` : "让球";
    const prefix = lead ? "推荐" : poolLabel;
    if (!r?.dir) {
      const reason = r?.hasQuote ? "三方向价格不全" : r?.pool === "hhad" ? "无让球报价" : "无报价";
      return `${prefix}：无推荐结果｜状态：无报价（${reason}）`;
    }
    const dirText = r.pool === "had" ? PICK_LABEL[r.dir] : `让球(${r.goalLine ?? "?"})盘${PICK_LABEL[r.dir]}`;
    const fairTxt =
      r.pFair == null
        ? ""
        : r.leadPp < 0
          ? `｜公允 ${pct(r.pFair, 0)}（最高方向 ${PICK_LABEL[r.runnerUpDir]} ${pct(r.runnerUpFair, 0)}，落后 ${Math.abs(r.leadPp).toFixed(1)}pp）`
          : `｜公允 ${pct(r.pFair, 0)}（次方向 ${PICK_LABEL[r.runnerUpDir]} ${pct(r.runnerUpFair, 0)}，领先 ${signed(r.leadPp)}pp）`;
    const modelTxt =
      r.modelCheck === "low-confidence" || r.modelCheck === "line-changed"
        ? `｜${r.modelCheck === "low-confidence" ? "模型低置信（未交叉核对）" : "让球线变动（未交叉核对）"}`
        : r.modelAgree == null
          ? ""
          : r.modelAgree
            ? "｜模型同向"
            : `｜模型分歧（模型方向${PICK_LABEL[r.modelDir]}）`;
    const altTxt = r.altDir ? `｜反向指向 ${PICK_LABEL[r.altDir]}` : "";
    const body = `${srcTagOf(r)}｜状态：${DIR_STATE_LABEL[r.state]}${fairTxt}${modelTxt}${altTxt}｜价值：${VALUE_STATE_LABEL[r.valueState]}${r.note ? `｜${r.note}` : ""}`;
    return lead ? `${prefix}：${dirText}${body}` : `${prefix}：${PICK_LABEL[r.dir]}${body}`;
  };
  for (const d of dirTrack) {
    counts[d.state] = (counts[d.state] ?? 0) + 1;
    if (d.valueState) values[d.valueState] = (values[d.valueState] ?? 0) + 1;
    const rows = d.had || d.hhad ? [d.had, d.hhad].filter(Boolean) : [d];
    for (const r of rows) {
      noteConflict("parlay", d, r);
      noteConflict("model", d, r);
      noteConflict("candidate", d, r);
    }
    const h = d.hhad;
    if (h?.dir) {
      hCounts[h.state] = (hCounts[h.state] ?? 0) + 1;
      if (h.source === "market-baseline") hMarket++;
      else hEvidence++;
    } else hNoDirection++;
    const head = `${d.matchNumStr} ${d.home} vs ${d.away}（${d.league ?? "?"}）`;
    const other = d.pool === "had" ? h : d.had;
    console.log(`→ ${head} ${segment(d, true)} ‖ ${segment(other, false)}`);
  }
  console.log(
    `方向轨汇总：${DIR_STATE_LABEL.strong} ${counts.strong} / ${DIR_STATE_LABEL.moderate} ${counts.moderate} / ${DIR_STATE_LABEL.slight} ${counts.slight} / ${DIR_STATE_LABEL.unavailable} ${counts.unavailable}｜价值：${VALUE_STATE_LABEL.candidate} ${values.candidate}、${VALUE_STATE_LABEL.watch} ${values.watch}、${VALUE_STATE_LABEL.no_edge} ${values.no_edge}——方向轨不构成串关腿依据或单关购买指令，准确率由复盘 calibrate 方向轨评分回答`
  );
  console.log(
    `让球推荐汇总：${DIR_STATE_LABEL.strong} ${hCounts.strong} / ${DIR_STATE_LABEL.moderate} ${hCounts.moderate} / ${DIR_STATE_LABEL.slight} ${hCounts.slight} / 无推荐结果 ${hNoDirection}｜来源：串关腿/证据/模型 ${hEvidence}、市场基准 ${hMarket}——每场同时给出胜平负与让球两条推荐，推荐腿落在哪个盘口哪一列标〔串关腿〕`
  );
  // 两轨一致性汇总（v1.28.1；v1.28.2 双列合并计数）：推荐腿方向已同步到所在盘口列（必须为 0）
  const list = (kind) => {
    const items = [...conflictMap[kind]].map(([num, entry]) => {
      if (entry.pools.size === 1 && entry.pools.has(entry.primaryPool)) return num;
      return `${num}（${[...entry.pools].map(poolName).join("/")}）`;
    });
    return items.length ? `（${items.join("、")}）` : "";
  };
  const countOf = (kind) => conflictMap[kind].size;
  console.log(
    `两轨一致性：与串关腿方向不一致 ${countOf("parlay")} 场${list("parlay")}${countOf("parlay") ? "（⚠ 不应为 0 以外的数，请检查）" : "（推荐腿方向已同步到逐场推荐）"}｜模型看低推荐方向（★分歧）${countOf("model")} 场${list("model")}｜候选方向未跟随 ${countOf("candidate")} 场${list("candidate")}——未跟随仅限弱证据 / 结构性拒收 / 人工否决 / 模型看低否决四类，理由见备注；双列按盘口各计一次`
  );
}

function recommendationMode() {
  const mode = hasFlag("--mode") ? arg("--mode") : "daily-required";
  if (!["daily-required", "strict"].includes(mode)) die("--mode 只支持 daily-required 或 strict");
  return mode;
}

const MOVE_LABEL = {
  "priced-at-open": "证据早于开盘",
  with: "顺势(盘口已朝该方向动)",
  against: "逆势(盘口反向动)",
  flat: "盘口未动",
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

const evKey = (texts) =>
  JSON.stringify([...(texts ?? [])].map((t) => String(t).trim()).sort());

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
  // 逐场兜底（v1.27.0）：聚合赛果接口经常只返回 1~3 场终场（2026-12-23/27/29/30 复盘验证），
  // getFixedBonusV1 顶层 sectionsNo999 是官方逐场终场比分；isCancel=1 为取消场；该接口无半场字段
  const full = String(v?.sectionsNo999 ?? "").match(/^(\d+):(\d+)$/);
  return {
    had: parseHistoryList(h.hadList),
    hhad: parseHistoryList(h.hhadList),
    finalScore: full ? `${full[1]}-${full[2]}` : null,
    cancelled: Number(v?.isCancel) === 1,
  };
}

// 无损数学/结构剪枝：仅判断是否至少存在一个在结构上限内可过 EV 与凯利下限的合法方向。
// 绝不返回具体方向或所需 dev 缺口（防止凑线），与 calc 规则 100% 同源，命中率零损失。
function screenMatchFeasibility(m, opts) {
  const {
    devigMethod = "shin",
    shrink = 0.7,
    devCap = 0.2,
    devRelCap = 0.5,
    hhadCap = 0.12,
    noLoseCap = 0.16,
    minFair = 0.18,
    minEv = 0.08,
    favMinEv = 0.04,
    favMinFair = 0.6,
    nowMs = Date.now(),
  } = opts ?? {};
  const deepLine = m.hhad?.goalLine;
  if (deepLine != null && Math.abs(deepLine) >= 3)
    return { skip: true, skipReason: `深盘(让球${deepLine})` };
  const kickoffMs = Date.parse(`${m.matchDate}T${m.matchTime || "00:00"}+08:00`);
  if (Number.isFinite(kickoffMs) && nowMs >= kickoffMs)
    return { skip: true, skipReason: "已开赛" };

  const laneOpen = favMinEv < minEv - 1e-12;
  const favEvLine = laneOpen ? favMinEv : minEv;
  const fav = favInfo(m, devigMethod);
  let hasSellablePool = false;
  let feasible = false;
  let dailyEligible = false;

  for (const poolKey of ["had", "hhad"]) {
    const pl = m[poolKey];
    if (!pl || pl.selling === false || pl.bettingAllup === false) continue;
    const fair = poolFair(pl, devigMethod);
    if (!fair) continue;
    hasSellablePool = true;
    for (const dir of DIRS) {
      const o = num(pl[dir]);
      if (!o || o <= 1) continue;
      const pMkt = fair[dir];
      if (pMkt < minFair - 1e-9) continue;
      const kind = hhadKind(poolKey, pl.goalLine, dir);
      const capDev = Math.min(
        devCap,
        poolKey !== "hhad" ? Infinity : kind === "nolose" ? noLoseCap : hhadCap,
        devRelCap * pMkt,
        Math.max(0, 1 - 1e-6 - pMkt)
      );
      if (capDev <= 0) continue;
      if (shrink > 0) dailyEligible = true;
      const pUsedMax = pMkt + shrink * capDev;
      const evMax = pUsedMax * o - 1;
      const kellyMax = (o * pUsedMax - 1) / (o - 1);
      const lane = laneOf(fav, favMinFair, poolKey, pl.goalLine, dir);
      const evLine = lane === "fav" ? favEvLine : minEv;
      if (evMax > evLine + 1e-9 && tierOf(kellyMax).pct > 0) {
        feasible = true;
        break;
      }
    }
    if (feasible) break;
  }

  if (!hasSellablePool) return { skip: true, skipReason: "无可串玩法/价格不全" };
  if (!feasible && dailyEligible && opts.mode === "daily-required")
    return { skip: false, dailyOnly: true, skipReason: null };
  if (!feasible) return { skip: true, skipReason: "上限内无可达正EV方向" };
  return { skip: false, skipReason: null };
}

async function fetchMatches() {
  const t0 = Date.now();
  const date = arg("--date", beijingDate());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date 需要 YYYY-MM-DD 格式");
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
    mode: recommendationMode(),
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
      // 字段缺失/空串记 null 不当作不可串（与 selling 同口径，门槛只拦显式 false）。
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
        intl: MODEL_LEAGUES.intlNames.has(m.league ?? ""),
        history: null,
      };
      item.screen = screenMatchFeasibility(item, screenOpts);
      return item;
    });

  // 赔率变动历史（初盘 → 当前）：客观的"证据是否已被定价"参照，失败不影响主流程
  let historyFail = 0;
  if (!hasFlag("--no-history")) {
    await inBatches(matches, 6, async (m) => {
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
    businessDate: day.businessDate,
    mode: screenOpts.mode,
    source: API_URL,
    matches,
  };

  const outFile =
    arg("--out") ?? `./sporttery-matches-${day.businessDate}.json`;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), "utf8");

  const activeMatches = matches.filter((m) => !m.screen?.skip);
  const skippedMatches = matches.filter((m) => m.screen?.skip);
  const activeLeagues = [...new Set(activeMatches.map((m) => m.league).filter(Boolean))];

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
    if (m.intl) marks.push("⚑国际赛");
    if (m.screen?.dailyOnly) marks.push("仅每日候选，须有盘外证据");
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
      `⚠ 待筛查场次仅覆盖 ${activeLeagues.length} 个联赛 → 无法组成跨联赛 2串1。无需搜索新闻；没有跨联赛评估结果时不补备选。`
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

  const intlActive = activeMatches.filter((m) => m.intl);
  const clubActive = activeMatches.filter((m) => !m.intl && MODEL_LEAGUES.clubSet.has(m.league));
  if (intlActive.length || clubActive.length) {
    const lines = [];
    if (intlActive.length)
      lines.push(`⚑ 国际赛 ${intlActive.length} 场（${intlActive.map((m) => `${m.matchNumStr} ${m.home}vs${m.away}`).join("；")}）——无模型锚，检索注意征召/大名单视角`);
    if (clubActive.length)
      lines.push(`⚽ 俱乐部泊松锚 ${clubActive.length} 场（${[...new Set(clubActive.map((m) => m.league))].join("、")}）`);
    console.log(
      `\n${lines.join("\n")}` +
        `\n  → Step 2.5 建议：node ${path.basename(SELF)} model --data ${outFile} 获取模型锚（分歧筛查指引 + 受限[数据]类证据）。依赖未装时按 references/model-guide.md 安装；不装则如实注明「模型锚不可用」继续流程`
    );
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
        const hs = historySeries(m, key, devigMethod);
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
      `\n⚠ ${historyFail} 场赔率历史抓取失败：这些场次 calc 时无法做盘口走势核对，将回退到证据日期校验。`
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
  console.log(`\nfetch 总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

// ---------------- model（俱乐部泊松模型锚） ----------------
// λ = 联赛攻防基准 × 状态指数 × 主场系数 → 泊松网格（公式改编自
// MattCheng23/football-analysis 的 MIT 代码 poisson_predict.py V10.36，含署名）。
// v1.22.0：状态数据每次运行**实时采集**（FotMob 联赛赛果 SSR，方案A；采集失败回退
// 内置xG快照→低置信）；攻防基准为内置快照（scripts/ 下 league-base JSON，随技能分发）。
// 产出 sporttery-model-<业务日>.json：每场模型概率 vs 市场公允的分歧、净胜球
// 泊松参考、置信度与规范证据行（picks.json 引用时必须逐字复制，calc 字节级校验）。
// 纯 Python 标准库即可运行（无第三方依赖）；不改变任何封顶与铁律。
// --form-file <采集JSON>：离线回放（跳过联网，回归测试/复盘用）。

function findPython() {
  const probe = spawnSync("python", ["-c", "print('ok')"], { encoding: "utf8", timeout: 15000 });
  if (probe.status === 0 && String(probe.stdout).includes("ok")) return "python";
  const probe3 = spawnSync("python3", ["-c", "print('ok')"], { encoding: "utf8", timeout: 15000 });
  if (probe3.status === 0 && String(probe3.stdout).includes("ok")) return "python3";
  return null;
}

function findCurl() {
  const exe = process.platform === "win32" ? "curl.exe" : "curl";
  const probe = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 15000 });
  if (probe.status === 0 && /curl/i.test(String(probe.stdout))) return exe;
  return null;
}

function runModelDoctor() {
  const py = findPython();
  console.log(py ? `Python：✅ ${py}（模型锚只需标准库，无第三方依赖）` : "Python：❌ 未找到 python/python3（任意 Python 3 均可，见 references/model-guide.md）");
  const curl = findCurl();
  console.log(curl
    ? `curl：✅ ${curl}（实时状态采集传输通道；缺失时自动降级 urllib 直连）`
    : "curl：❌ 未找到（实时采集将降级 urllib 直连，可能被 WAF 拦截 → 全部回退快照/纯基准）");
  if (!py) return;
  const probe = spawnSync(
    py,
    [
      "-I",
      "-c",
      "import json,sys\n" +
        "from pathlib import Path\n" +
        "base = Path(sys.argv[1])\n" +
        "out = {}\n" +
        "for name in ('leagues_zh2en.json', 'clubs_zh2en.json', 'team_aliases.json', 'club_poisson.py', 'model_bridge.py',\n" +
        "             'results_collect.py', 'fotmob_collect.py',\n" +
        "             'league-base-20260816.json', 'league-xg-20260914.json'):\n" +
        "    out[name] = (base / name).exists()\n" +
        "print(json.dumps(out))",
      MODEL_DIR,
    ],
    { encoding: "utf8", timeout: 60000 }
  );
  let info = {};
  try {
    info = JSON.parse(probe.stdout.trim());
  } catch {
    console.log(`桥接文件探测失败：${(probe.stderr || "").trim().split("\n").pop() ?? ""}`);
    return;
  }
  for (const name of ["leagues_zh2en.json", "clubs_zh2en.json", "team_aliases.json", "club_poisson.py", "model_bridge.py", "results_collect.py", "fotmob_collect.py"]) {
    console.log(`${info[name] ? "✅" : "❌"} scripts/${name}`);
  }
  console.log(
    info["league-base-20260816.json"] && info["league-xg-20260914.json"]
      ? "内置基准快照：✅ 攻防基准(20260816) + xG回退快照(20260914，仅实时采集失败时回退，低置信)"
      : "❌ 内置基准快照缺失（scripts/ 下 league-base/league-xg JSON，见 references/model-guide.md）"
  );
}

async function runModel() {
  const t0 = Date.now();
  if (hasFlag("--doctor")) return runModelDoctor();
  const date = arg("--date", beijingDate());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date 需要 YYYY-MM-DD 格式");
  const dataPath = arg("--data", `./sporttery-matches-${date}.json`);
  const outFile = arg("--out") ?? `./sporttery-model-${date}.json`;
  const divergencePp = Number(arg("--divergence-pp", 8));
  if (!Number.isFinite(divergencePp) || divergencePp <= 0 || divergencePp >= 50)
    die("--divergence-pp 必须在 0~50 之间（pp）");
  const devigMethod = String(arg("--devig", "shin")).toLowerCase();
  if (!["shin", "proportional"].includes(devigMethod))
    die("--devig 只支持 shin 或 proportional");

  const data = loadJson(dataPath, "赛事数据");
  const anchorMatches = (data.matches ?? []).filter(
    (m) => !m.screen?.skip && MODEL_LEAGUES.clubSet.has(m.league)
  );
  if (!anchorMatches.length) {
    console.log("本日没有俱乐部白名单联赛的可售场次（⚑国际赛无模型锚）——模型锚跳过，Step 4 照常执行。");
    return;
  }
  const pyExe = findPython();
  if (!pyExe)
    die(
      "未找到 python/python3：俱乐部泊松锚只需任意 Python 3（纯标准库，无第三方依赖）。\n" +
        "安装后重试，或在报告注明「模型锚不可用」继续流程（references/model-guide.md）"
    );
  const bridge = path.join(MODEL_DIR, "model_bridge.py");
  const formFile = arg("--form-file");

  const req = {
    businessDate: data.businessDate ?? date,
    divergencePp,
    matches: anchorMatches.map((m) => {
      const fair = m.had ? poolFair(m.had, devigMethod) : null;
      return {
        matchNumStr: m.matchNumStr,
        home: m.home,
        away: m.away,
        league: m.league,
        goalLine: m.hhad?.goalLine ?? null,
        pMkt: fair ? { h: fair.h, d: fair.d, a: fair.a } : null,
      };
    }),
  };

  const bridgeArgs = ["-I", bridge, "--out", outFile, "--divergence-pp", String(divergencePp)];
  if (formFile) bridgeArgs.push("--form-file", formFile);
  const res = spawnSync(pyExe, bridgeArgs, {
    input: JSON.stringify(req),
    encoding: "utf8",
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) die(`模型桥接执行失败：${res.error.message}`);
  if (res.stderr?.trim()) console.error(res.stderr.trim());
  if (res.status !== 0)
    die(
      `模型桥接退出码 ${res.status}，未生成模型锚报告。` +
        "常见原因：映射表缺失 / 采集回放文件无效（可用 --doctor 自检，references/model-guide.md）——或注明「模型锚不可用」继续流程"
    );
  let report;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    die("模型桥接输出不是合法 JSON（详见上方 stderr）");
  }
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), "utf8");

  const ds = report.dataSources ?? {};
  const lc = ds.liveCollection ?? {};
  const lcTxt = lc.requested != null ? `实时采集 ${lc.ok ?? 0}/${lc.requested} 联赛${lc.failed?.length ? `（失败：${lc.failed.map((f) => f.league).join("、")}）` : ""}` : "未联网（无通道场次或离线回放）";
  console.log(
    `\n== 俱乐部泊松模型锚（${lcTxt}｜状态 ${ds.statusMode === "form-file" ? "离线回放" : "实时采集优先"}｜攻防基准 ${ds.baseSource ?? "?"}｜xG回退快照 ${ds.xgDataDate ?? "无"}｜分歧阈值 ${divergencePp}pp） ==`
  );
  if (ds.attribution)
    console.log(
      `λ公式、状态口径与采集方案改编自 MattCheng23/football-analysis（MIT 代码；内置基准/回退快照 JSON 为其内容材料，运行时引用+署名，不入库）`
    );
  const fmtP = (p) => (p == null ? "-" : `${(p.h * 100).toFixed(1)}/${(p.d * 100).toFixed(1)}/${(p.a * 100).toFixed(1)}%`);
  console.log(
    "编号".padEnd(9) +
      "联赛".padEnd(7) +
      "对阵".padEnd(20) +
      "模型 胜/平/负".padEnd(19) +
      "市场公允 胜/平/负".padEnd(19) +
      "最大分歧".padEnd(9) +
      "主赢2+/恰赢1".padEnd(15) +
      "置信/标注"
  );
  const divergent = [];
  for (const m of anchorMatches) {
    const e = report.matches?.[m.matchNumStr];
    if (!e) continue;
    const refs = e.marginRefs ?? {};
    const tags = [];
    if (e.divergent) tags.push("★分歧");
    if (e.confidence === "low") tags.push("⚠低置信");
    if (e.pMkt == null) tags.push("无市场公允");
    if (e.lambda) tags.push(`λ${e.lambda.home.toFixed(2)}-${e.lambda.away.toFixed(2)}`);
    if (e.divergent) divergent.push(e);
    console.log(
      m.matchNumStr.padEnd(9) +
        (m.league ?? "").padEnd(7) +
        `${m.home} vs ${m.away}`.padEnd(20) +
        fmtP(e.pModel).padEnd(19) +
        fmtP(e.pMkt).padEnd(19) +
        (e.divergence ? `${e.divergence.maxAbs >= 0 ? "+" : ""}${e.divergence.maxAbs.toFixed(1)}pp` : "-").padEnd(9) +
        `${(refs.pHomeWin2Plus != null ? (refs.pHomeWin2Plus * 100).toFixed(1) : "-")}%/${refs.pHomeWinExactly1 != null ? (refs.pHomeWinExactly1 * 100).toFixed(1) : "-"}%`.padEnd(15) +
        tags.join(" ")
    );
  }
  for (const u of report.skipped ?? [])
    console.log(`⛔ ${u.matchNumStr} ${u.home} vs ${u.away}：${u.reason}`);
  for (const er of report.errors ?? [])
    console.log(`⚠ ${er.matchNumStr}：模型预测失败（${er.error}）`);
  if (divergent.length)
    console.log(
      `\n★分歧 ${divergent.length} 场（模型与市场差 ≥${divergencePp}pp）：值得优先深查——模型不知道征召/伤停/大名单等阵容信息，分歧常由这些解释（模型指出"哪里值得查"，检索解释"为什么"）。分歧本身不是 evidence，不能直接填 dev`
    );
  if (report.gridNote) console.log(`净胜球参考口径：${report.gridNote}；封顶与铁律全部不变。`);
  console.log(
    `\n== 规范证据行（引用模型锚必须逐字复制整行进 picks.json 的 evidence；calc 做字节级校验） ==\n` +
      `保守红线：模型锚单独最多支撑 dev +${MODEL_ANCHOR_CAP_PP}pp（够不到 +8% 铁线，永不单独出票）；更高偏离必须有真实 URL 证据作主项，模型行只能作印证`
  );
  for (const m of anchorMatches) {
    const e = report.matches?.[m.matchNumStr];
    if (e) console.log(`${m.matchNumStr}：${e.evidenceText}`);
  }
  console.log(`\n模型锚报告已写入：${outFile}（calc 加 --model ${outFile} 启用校验与快照记录）`);
  console.log(`model 总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s（采集侧逐联赛耗时见上方 stderr 日志）`);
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

// 每日必出单的实时复核：重新拉一次官方赛单，逐腿确认仍在售、可串、未开赛且全池报价与评估时一致。
// 复核不过的腿直接剔除，不回退到抓取时的旧报价。
async function loadLiveSlate(businessDate) {
  const value = await getJson(API_URL, "每日必出单实时赛单", { retries: 1, timeoutMs: 5000 });
  if (!Array.isArray(value?.matchInfoList)) throw new Error("缺少业务日列表");
  const day = value.matchInfoList.find((entry) => entry?.businessDate === businessDate);
  if (!day) return null;
  if (!Array.isArray(day.subMatchList)) throw new Error("缺少场次列表");
  const keyOf = (v) => (typeof v === "string" || Number.isSafeInteger(v) ? String(v).trim() : "");
  const matches = day.subMatchList.filter((match) => match && typeof match === "object");
  const counts = [new Map(), new Map()];
  for (const match of matches)
    [keyOf(match.matchId), keyOf(match.matchNumStr)].forEach((key, index) =>
      counts[index].set(key, (counts[index].get(key) ?? 0) + 1));
  return { matches, counts, keyOf };
}

// 返回 { leagueId, deadline, odds }；任何一项对不上返回 null
function verifyLiveLeg(live, stored, pool, pick, goalLineExpected) {
  const { matches, counts, keyOf } = live;
  const quoteNumber = (v) =>
    typeof v === "number" || (typeof v === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(v.trim())) ? Number(v) : NaN;
  const timestamp = (date, time) =>
    /^\d{4}-\d{2}-\d{2}$/.test(date) && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)
      ? Date.parse(`${date}T${time}+08:00`)
      : NaN;
  const match = matches.find((entry) => keyOf(entry.matchNumStr) === stored.matchNumStr);
  if (!match) return null;
  const matchId = keyOf(match.matchId);
  const matchNumStr = keyOf(match.matchNumStr);
  if (keyOf(stored.matchId) !== matchId ||
      (stored.leagueId != null && keyOf(stored.leagueId) !== keyOf(match.leagueId))) return null;
  const leagueId = keyOf(match.leagueId);
  const home = keyOf(match.homeTeamAbbName);
  const away = keyOf(match.awayTeamAbbName);
  const kickoff = timestamp(match.matchDate, match.matchTime);
  const now = Date.now();
  if (match.matchStatus !== "Selling" || !matchId || !matchNumStr || !leagueId || !home || !away ||
      counts[0].get(matchId) !== 1 || counts[1].get(matchNumStr) !== 1 || !(now < kickoff) ||
      Math.abs(num(match.hhad?.goalLine) ?? 0) >= 3 || !Array.isArray(match.poolList)) return null;
  const matching = match.poolList.filter((meta) => meta?.poolCode === pool.toUpperCase());
  const [meta] = matching;
  if (matching.length !== 1 || meta.poolStatus !== "Selling" || ![1, "1"].includes(meta.bettingAllup)) return null;
  const deadline = meta.poolCloseDate || meta.poolCloseTime
    ? Math.min(kickoff, timestamp(meta.poolCloseDate, meta.poolCloseTime)) : kickoff;
  if (!(now < deadline)) return null;
  const quote = match[pool];
  const goalLine = pool === "hhad" ? quoteNumber(quote?.goalLine) : null;
  if (!quote || (pool === "hhad" && !Number.isInteger(goalLine))) return null;
  const sameQuote = stored.home === home && stored.away === away &&
    stored.matchDate === match.matchDate && stored.matchTime?.slice(0, 5) === match.matchTime.slice(0, 5) &&
    goalLineExpected === goalLine && DIRS.every((direction) => {
      const price = quoteNumber(quote[direction]);
      return Number.isFinite(price) && price > 1 && price === quoteNumber(stored[pool][direction]);
    });
  if (!sameQuote) return null;
  return { matchId, leagueId, home, away, deadline, odds: quoteNumber(quote[pick]) };
}

async function reviewSlate(businessDate, candidates, legs) {
  const checked = [];
  const dropped = [];
  if (candidates.length < legs) return { checked, reason: "没有足够的有证据且通过风险检查的候选" };
  try {
    const live = await loadLiveSlate(businessDate);
    if (!live) return { checked, reason: "实时赛单缺少此业务日" };
    for (const candidate of candidates) {
      const { match, rec } = candidate;
      const verified = verifyLiveLeg(live, match, rec.pool, rec.pick, rec.goalLine);
      if (!verified) {
        dropped.push(match.matchNumStr);
        continue;
      }
      checked.push({ ...candidate, ...verified });
    }
  } catch (error) {
    return { checked: [], reason: "实时复核失败：" + error.message };
  }
  const reason = dropped.length ? "实时复核剔除（身份、报价、可售状态或时间不符）：" + dropped.join("、") : null;
  return { checked, reason };
}

// 临场复核状态（教训 2026-12-27/12-30）：距开球 >2 小时的组合在执行前必须完成临场复核——
// 开球前 1~2 小时重跑 review，目标方向公允下降 ≥1.5pp 即作废；未复核不得当作可执行票。
function preKickoffStatus(legsSel, nowMs = Date.now()) {
  const kickoff = (leg) =>
    Date.parse(`${leg.match?.matchDate}T${leg.match?.matchTime || "00:00"}+08:00`);
  return legsSel.some((leg) => Number.isFinite(kickoff(leg)) && kickoff(leg) - nowMs > 2 * 3600 * 1000)
    ? "pending"
    : "due";
}

function dailyRecord(tier, chosen, stake, reasons) {
  const product = (field) => chosen.reduce((value, leg) => value * leg.rec[field], 1);
  const oddsCombined = product("odds");
  const probability = product("pUsed");
  return {
    tier, basis: "model-dev", checkedAt: nowBeijing(), probability, bothRejected: false,
    probabilityMarket: product("pMkt"), oddsCombined, ev: probability * oddsCombined - 1,
    stake, stakeType: tier === "A" ? "kelly" : "fixed", starred: tier === "A",
    formalRecommendation: tier === "A", reasons,
    legDetails: chosen.map(({ match, rec, matchId, leagueId }) => ({
      matchId, leagueId, matchNumStr: match.matchNumStr, league: match.league,
      home: match.home, away: match.away, pool: rec.pool, pick: rec.pick,
      goalLine: rec.goalLine, odds: rec.odds, pMkt: rec.pMkt, pUsed: rec.pUsed,
      ev: rec.ev, evidence: rec.evidence, strength: rec.strength, reason: rec.reason,
      risk: rec.risk, rejectReason: rec.rejectReason ?? null, lessons: rec.lessons ?? [],
    })),
  };
}

async function runCalc() {
  const dataPath = arg("--data");
  const picksPath = arg("--picks");
  if (!dataPath || !picksPath)
    die("calc 需要 --data <matches.json> 和 --picks <picks.json>");
  const data = loadJson(dataPath, "赛事数据");
  const input = loadJson(picksPath, "候选");
  // 模型锚报告（可选）：--model 指向 model 子命令写出的 sporttery-model-<业务日>.json。
  // 引用 model:// 证据的候选会被逐字校验规范证据行 + 保守上限（模型锚单独 ≤4pp）
  const modelPathArg = arg("--model");
  let modelReport = null;
  let modelByNum = new Map();
  if (modelPathArg) {
    modelReport = loadJson(modelPathArg, "模型锚报告");
    if (modelReport.matches == null || modelReport.kinds == null)
      die("--model 指向的文件不是 model 子命令写出的模型锚报告");
    modelByNum = new Map(Object.entries(modelReport.matches ?? {}));
  }
  const mode = recommendationMode();
  const dailyRequired = mode === "daily-required";
  const starLimit = dailyRequired ? 1 : MAX_STAR;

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
  // 收缩与硬上限：判断 p 只采信 λ 倍偏离，EV/凯利/仓位一律用采信概率计算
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
  // 证据时效宽限：证据日期比开盘日早不超过该天数时不算"初盘已定价"，改按开盘以来的盘口走势核对。
  // 新闻很少是当天的——开盘前一天的伤停/名单消息，初盘未必来得及完全反映
  const openGraceDays = Number(arg("--open-grace-days", input.openGraceDays ?? 1));
  if (!Number.isInteger(openGraceDays) || openGraceDays < 0)
    die("--open-grace-days 必须为非负整数（0 = 证据早于开盘日即视为已定价）");
  const pricedAtOpenMsg = (evDate, openAt) =>
    `最新证据日期 ${evDate} 比开盘时间 ${openAt.slice(0, 16)} 早${openGraceDays > 0 ? `超过 ${openGraceDays} 天` : ""}，初盘已包含该信息`;

  const today = beijingDate();
  const fetchDate =
    typeof data.fetchedAt === "string" ? data.fetchedAt.slice(0, 10) : null;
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
  const prevByMatch = new Map();
  for (const c of prev?.candidates ?? [])
    if (!c.dropped && c.matchNumStr) prevByMatch.set(c.matchNumStr, c);

  // 被拒收过的证据：同一场、同一来源链接首次提交时写的日期（按运行累积进快照）。
  // 拒收后把同一链接的日期改晚再提交 = 改写证据日期重提（2026-12-08 教训里靠文字约束的一条，改由脚本拦）
  const evUrlKey = (u) => String(u).replace(/#.*$/, "").replace(/\/+$/, "");
  const rejectedEvDates = {};
  const noteRejectedEv = (matchNum, evidence) => {
    if (!matchNum) return;
    for (const i of normEvidence(evidence)) {
      if (!i.url || !i.date) continue;
      const byUrl = (rejectedEvDates[matchNum] ??= {});
      const k = evUrlKey(i.url);
      if (!byUrl[k] || i.date < byUrl[k]) byUrl[k] = i.date;
    }
  };
  if (prev?.rejectedEvidenceDates && typeof prev.rejectedEvidenceDates === "object")
    for (const [n, byUrl] of Object.entries(prev.rejectedEvidenceDates))
      for (const [u, d] of Object.entries(byUrl ?? {}))
        noteRejectedEv(n, [{ src: "媒体", date: d, url: u }]);
  for (const c of prev?.candidates ?? [])
    if (c.status !== "合格") noteRejectedEv(c.matchNumStr, c.evidence);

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
  const assessed = [];
  const rejected = [];
  const records = [];
  const notes = [];

  for (const p of picks) {
    const m = byNum.get(p.matchNumStr);
    // 每条候选都进快照（含结构性拒收），防止复盘只看到"幸存者"
    const rec = {
      matchNumStr: p.matchNumStr ?? null,
      pool: p.pool ?? null,
      pick: p.pick ?? null,
      tactical: p.tactical === true, // 可选标记：候选引用了战术克制印证（仅 true 生效）
      status: "弃盘",
      structural: true,
    };
    const reject = (reason) => {
      rec.rejectReason = reason;
      rejected.push({ raw: p, match: m, reason });
      records.push(rec);
      if (m) noteRejectedEv(p.matchNumStr, p.evidence);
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
    const kickoffMs = Date.parse(`${m.matchDate}T${m.matchTime || "00:00"}+08:00`);
    if (Number.isFinite(kickoffMs) && Date.now() >= kickoffMs) {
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
    // 模型反方硬否决（教训 2026-12-27/12-30）：高置信模型锚（含状态·实时）在候选方向上
    // 比市场公允低 ≥MODEL_VETO_PP 时，说明该方向只靠公开基本面（伤停/状态/赛程）支撑而
    // 市场已反向定价——正确动作是弃盘，不是把 dev 压档后留在 B 回退或实际票里。
    // 模型不能作 evidence，但它的反方足以否决候选；正 CLV 也不能抵消。
    const modelEntry = modelByNum.get(p.matchNumStr);
    let modelOppositePp = null;
    let modelOppositeProb = null;
    let modelOppositeMkt = null;
    if (modelEntry && modelEntry.confidence === "ok") {
      let mProb = null;
      let kProb = null;
      if (p.pool === "had") {
        mProb = num(modelEntry.pModel?.[p.pick]);
        kProb = num(modelEntry.pMkt?.[p.pick]);
      } else if (
        p.pool === "hhad" &&
        modelEntry.hhadGrid &&
        num(modelEntry.goalLine) === num(pool.goalLine)
      ) {
        mProb = {
          h: modelEntry.hhadGrid.homeCover,
          d: modelEntry.hhadGrid.push,
          a: modelEntry.hhadGrid.awayCover,
        }[p.pick];
        kProb = fair[p.pick];
      }
      if (Number.isFinite(mProb) && Number.isFinite(kProb)) {
        modelOppositeProb = mProb;
        modelOppositeMkt = kProb;
        modelOppositePp = Number(((mProb - kProb) * 100).toFixed(1));
      }
    }
    rec.modelOppositePp = modelOppositePp;
    if (modelOppositePp != null && modelOppositePp <= -MODEL_VETO_PP) {
      reject(
        `模型反方否决：高置信模型锚该方向 ${pct(modelOppositeProb, 1)} 比市场公允 ${pct(modelOppositeMkt, 1)} 低 ` +
          `${Math.abs(modelOppositePp).toFixed(1)}pp（≥${MODEL_VETO_PP}pp）——仅公开基本面不足以支撑该方向，` +
          `弃盘且不进每日回退（2026-12-27/12-30 教训）`
      );
      continue;
    }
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
    const pUsed = pMkt + shrink * dev;
    const evClaimed = prob * odds - 1;
    const ev = pUsed * odds - 1;
    const kelly = (odds * pUsed - 1) / (odds - 1);
    const tier = tierOf(kelly);
    const reason = String(p.reason).trim();
    const evidence = evItems.map((i) => i.text);
    Object.assign(rec, {
      structural: false,
      pClaimed: prob,
      pUsed,
      dev,
      evClaimed,
      ev,
      kelly,
      tierLabel: tier.label,
      format,
      claim,
      evidence,
      devWarn: null,
      marketMove: null,
    });
    // 证据红线：dev>0 必须有可核验的证据（类型前缀 + 日期 + 来源链接）
    const validEv = evItems.filter((item) => {
      if (!item.src || !item.date || !item.url || item.date > today) return false;
      const stamp = Date.parse(item.date);
      if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== item.date) return false;
      try {
        const url = new URL(item.url);
        return !!url.hostname && !!item.text.replace(item.url, "").replace(item.date, "").replace(/^\[[^\]]+\]/, "").trim();
      } catch {
        return false;
      }
    });
    // 模型锚证据（model:// 引用，v1.17.0）：必须逐字复制 model 子命令输出的规范证据行，
    // 并通过报告一致性 / 数据新鲜度 / 置信度校验；保守上限：模型锚单独最多支撑 dev +4pp
    let modelAnchor = null;
    const modelItems = evItems.filter((item) => MODEL_REF_RE.test(item.text));
    if (modelItems.length > 1) {
      reject("同一条候选最多引用一条 model:// 模型锚证据");
      continue;
    }
    if (modelItems.length === 1) {
      const ref = modelItems[0].text.match(MODEL_REF_RE)?.[0];
      const [refFile, refNum] = ref.slice("model://".length).split("#");
      const entry = modelByNum.get(refNum);
      let modelFail = null;
      if (!modelReport)
        modelFail = "引用了 model:// 模型锚证据但 calc 未加 --model <模型锚报告>（model 子命令写出的 sporttery-model-<业务日>.json）";
      else if (refFile !== path.basename(modelPathArg))
        modelFail = `model:// 引用的报告 ${refFile} 与 --model ${path.basename(modelPathArg)} 不一致`;
      else if (refNum !== p.matchNumStr)
        modelFail = `model:// 引用的场次编号 ${refNum} 与本候选 ${p.matchNumStr} 不一致`;
      else if (!entry)
        modelFail = `model:// 引用的场次 ${refNum} 不在模型锚报告里（未跑 model / 已被映射拒收 / 编号不符）`;
      else if (modelItems[0].text.trim() !== String(entry.evidenceText).trim())
        modelFail =
          "模型锚证据必须逐字复制 model 子命令输出的规范证据行（calc 字节级比对）——严禁手写、改数字或改措辞；需要不同口径就重跑 model 子命令";
      else if (entry.confidence === "low")
        modelFail = `模型锚低置信（${(entry.notes ?? []).join("；")}）→ 不得作为 evidence（纯基准/近似参数/映射缺失的锚只作研究参考）`;
      if (modelFail) {
        reject(modelFail);
        continue;
      }
      modelAnchor = {
        ref,
        kind: entry.kind ?? "poisson-club",
        pModel: entry.pModel,
        pMkt: entry.pMkt,
        goalLine: entry.goalLine,
        hhadGrid: entry.hhadGrid,
        divergenceMaxAbs: entry.divergence?.maxAbs ?? null,
        divergent: entry.divergent === true,
        soleBasis: false,
        evidenceText: entry.evidenceText,
      };
    }
    rec.modelAnchor = modelAnchor;
    rec.reason = reason;
    rec.risk = typeof p.risk === "string" ? p.risk.trim() : "";
    if (p.veto === true || (p.strength != null && !["weak", "normal", "strong"].includes(p.strength))) {
      reject("命中人工否决或证据强度无效");
      continue;
    }
    if (dev > 1e-9 && !validEv.length) {
      if (modelAnchor && dev <= MODEL_ANCHOR_CAP_PP / 100 + 1e-9) {
        // 保守规则：模型锚单独最多支撑 +4pp——够不到 +8% 铁线，永远不可能只靠模型出票；
        // 这类候选仅归档进快照供复盘校准，模型锚分组会回答"模型到底有没有增益"
        modelAnchor.soleBasis = true;
      } else {
        reject(
          modelAnchor
            ? `dev=+${(dev * 100).toFixed(1)}pp 超过模型锚单独支撑上限 +${MODEL_ANCHOR_CAP_PP}pp 且没有真实 URL 证据：模型锚只能作印证项，主项必须是可核验的「[官方]/[媒体]/[数据] YYYY-MM-DD 一句话事实 https://来源链接」（保守红线：模型大概率不比市场准，永远不可能只靠模型出票）`
            : `dev=+${(dev * 100).toFixed(1)}pp 但没有可核验的 evidence：每条需写成「[官方]/[媒体]/[数据] YYYY-MM-DD 一句话事实 https://来源链接」（日期不得晚于今天）。盘口/赔率结构本身不是证据；检索不到实质信息就不要提交该场`
        );
        continue;
      }
    }
    // 拒收后改写证据日期重提：同一场、同一来源链接此前随被拒收的候选提交过，这次日期变晚了
    const redated = evItems
      .map((i) => ({
        i,
        first: i.url ? rejectedEvDates[p.matchNumStr]?.[evUrlKey(i.url)] : null,
      }))
      .find((x) => x.first && x.i.date && x.i.date > x.first);
    if (redated) {
      reject(
        `证据日期被改写：来源链接 ${redated.i.url} 在本场此前被拒收的提交里写的日期是 ${redated.first}，本次改成了 ${redated.i.date}。同一篇报道的日期不会变晚——脚本拒收后不得改写证据日期重提；确有更新的消息，请换成那篇新报道自己的链接`
      );
      continue;
    }
    if (!(prob < 1)) {
      reject(`判断概率 ${pct(prob, 1)} ≥ 100%，不成立，拒收`);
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
    if (dev > 1e-9 && pMkt < minFair - 1e-9) {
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
    // 跨运行比对：证据不变而 dev 上调 = 为过线凑数，拒收；方向变更/证据变化后的上调仅标记
    const prevRec = prevByMatch.get(p.matchNumStr);
    rec.devBaseline = dev;
    if (prevRec && Number.isFinite(prevRec.dev)) {
      if (prevRec.pool === p.pool && prevRec.pick === p.pick) {
        const sameEv = evKey(evidence) === evKey(prevRec.evidence);
        const baseline = Number.isFinite(prevRec.devBaseline)
          ? prevRec.devBaseline
          : prevRec.dev;
        if (sameEv) {
          rec.devBaseline = Math.min(baseline, dev);
          if (dev > baseline + 1e-9) {
            rec.devBaseline = baseline;
            reject(
              `证据未变而 dev 较此前运行上调（${(baseline * 100).toFixed(1)}pp → ${(dev * 100).toFixed(1)}pp）= 为过线凑数，拒收。dev 应在看到 EV 结果之前由证据决定；确有新证据请补进 evidence 后再提交`
            );
            continue;
          }
        } else if (dev > prevRec.dev + 1e-9) {
          rec.devRaised = { fromPp: prevRec.dev * 100, toPp: dev * 100 };
          notes.push(
            `⚠ ${m.matchNumStr}：dev 较上次运行上调 ${(prevRec.dev * 100).toFixed(1)}pp → ${(dev * 100).toFixed(1)}pp（证据有变化）。请确认新增证据是实质信息，而不是为过线补的`
          );
        }
      } else {
        rec.directionChanged = { from: `${prevRec.pool} ${prevRec.pick}` };
        notes.push(
          `⚠ ${m.matchNumStr}：方向较上次运行改变（${prevRec.pool} ${prevRec.pick} → ${p.pool} ${p.pick}）。方向必须由证据决定，不能因上一个方向没过线而更换`
        );
      }
    }
    // 盘口走势核对：证据日期之后盘口动没动、朝哪边动（客观的"是否已被定价"参照）
    const evDate = validEv.length
      ? validEv.map((i) => i.date).sort().at(-1)
      : null;
    const mv = marketMove(m, p.pool, p.pick, evDate, devigMethod, openGraceDays);
    rec.marketMove = mv;
    // 逆正路硬门槛：本方向在热门赢球时必输，而该热门公允 ≥ 下限（实测「热门不胜」仅 22%~36%）。
    // 对强热门唱反调的证据多是名气大的球队的公开伤停，通常已被定价 → 必须能用赔率历史证明尚未定价
    if (lane === "anti-fav" && antiFavGate && dev > 1e-9) {
      let gate = null;
      if (!mv?.tag) gate = "本场无赔率变动历史可核对（fetch 未抓到），无法确认证据未被定价";
      else if (mv.tag === "priced-at-open")
        gate = pricedAtOpenMsg(evDate, mv.openAt);
      else if (mv.tag === "with")
        gate = `证据日期 ${evDate} 之后盘口已朝该方向移动 ${signed(mv.driftSinceEvPp)}pp，证据已被定价`;
      if (gate) {
        reject(
          `逆正路门槛：本场热门方（${fav.dir === "h" ? "主" : "客"}队）公允胜率 ${pct(fav.fair, 1)} ≥ ${pct(favMinFair, 0)}，该方向在热门赢球时必输，证据必须尚未被定价——${gate} → 拒收（下调 dev 不能通过：只有今天刚出、盘口还没反应的信息才能对强热门唱反调；--anti-fav-gate off 可退回仅警告）`
        );
        continue;
      }
    }
    // 正路通道的 EV 线已放宽，盘口不能在退：证据之后热门方公允概率下降 = 市场不认可或另有反向信息
    if (lane === "fav" && laneOpen && dev > 1e-9 && mv?.tag === "against") {
      reject(
        `正路通道：证据日期 ${evDate} 之后盘口反向移动 ${signed(mv.driftSinceEvPp)}pp（热门在退盘），市场不认可该证据或另有反向信息 → 通道拒收`
      );
      continue;
    }
    // 不败方向超过让球盘基础封顶的部分：证据必须尚未被定价，且必须有赔率历史可核对
    if (kind === "nolose" && dev > hhadCap + 1e-9) {
      let gate = null;
      if (!mv?.tag) gate = "本场无赔率变动历史可核对（fetch 未抓到），无法确认证据未被定价";
      else if (mv.tag === "priced-at-open")
        gate = pricedAtOpenMsg(evDate, mv.openAt);
      else if (mv.tag === "with")
        gate = `证据日期 ${evDate} 之后盘口已朝该方向移动 ${signed(mv.driftSinceEvPp)}pp，证据已被定价`;
      if (gate) {
        reject(
          `不败方向 dev=+${(dev * 100).toFixed(1)}pp 超过 ${hhadCapPp}pp 的部分须过盘口走势门槛：${gate} → 拒收。把 dev 压到 ${hhadCapPp}pp 内可重新提交（2026-12-07 复盘教训：旧伤停新闻在不败方向给高偏离）`
        );
        continue;
      }
    }
    let devWarn = null;
    if (dev > 1e-9 && mv?.tag) {
      if (mv.tag === "priced-at-open")
        devWarn = `${pricedAtOpenMsg(evDate, mv.openAt)}，偏离大概率已被定价，请下调 dev 或放弃`;
      else if (mv.tag === "with")
        devWarn = `证据日期 ${evDate} 之后盘口已朝该方向移动 ${signed(mv.driftSinceEvPp)}pp：证据已（至少部分）被定价，dev 只应主张尚未兑现的部分`;
      else if (mv.tag === "against")
        devWarn = `逆势：证据日期 ${evDate} 之后盘口反向移动 ${signed(mv.driftSinceEvPp)}pp，市场不认可该证据或另有反向信息，请复核`;
      else if (
        mv.tag === "flat" &&
        fetchDate &&
        addDays(evDate, openGraceDays) < fetchDate &&
        dev >= ladder.medium - 1e-9
      )
        devWarn = `证据（${evDate}）公开已 ${Math.round((Date.parse(fetchDate) - Date.parse(evDate)) / 86400000)} 天而盘口未动（${signed(mv.driftSinceEvPp)}pp）：市场已看到且未调整，+${(dev * 100).toFixed(1)}pp 的高偏离需要额外理由`;
    } else if (!mv && format !== "legacy" && dev >= ladder.medium - 1e-9) {
      // 无赔率历史时回退：高偏离需「[官方] 信源且日期不早于盘口抓取日」
      const freshOfficial = evItems.some(
        (i) =>
          i.src === "official" &&
          i.date &&
          fetchDate &&
          addDays(i.date, openGraceDays) >= fetchDate
      );
      if (!freshOfficial)
        devWarn = `dev=+${(dev * 100).toFixed(1)}pp 无赔率历史可核对，且缺「[官方] 信源 + 日期不早于抓取日 ${fetchDate ?? "?"}${openGraceDays > 0 ? ` 前 ${openGraceDays} 天` : ""}」：无新鲜官方信源的高偏离通常已被市场定价，请复核`;
    }
    if (devWarn) warnCount++;
    rec.devWarn = devWarn;
    const fresh = validEv.filter((item) => item.date >= addDays(today, -2));
    rec.strength = p.strength ?? (fresh.some((item) => item.src === "official") ||
      new Set(fresh.map((item) => new URL(item.url).hostname)).size >= 2 ? "normal" : "weak");
    if (dailyRequired && modelAnchor?.soleBasis) {
      reject("模型锚单独不构成每日模式可提交的盘外证据（须有真实 URL 证据作主项）——本候选仅归档进快照供复盘校准，不进 A/B/C");
      continue;
    }
    if (dailyRequired && (!fresh.length || devWarn || !(pUsed > pMkt) || !Number.isFinite(ev))) {
      reject(devWarn || "每日模式缺少近三日有效证据或正向采信偏离");
      continue;
    }
    if (dailyRequired && format === "dev" && lane !== "anti-fav")
      assessed.push({ match: m, rec, pool: p.pool, pick: p.pick, kind, lane, mv, dev, tactical: rec.tactical });
    if (p.strength === "weak" || (dailyRequired && rec.strength === "weak")) {
      reject("弱证据仅可参与每日 C 级");
      continue;
    }

    if (ev <= evLine) {
      reject(
        `采信p后 EV=${pct(ev)} 未过 +${+(evLine * 100).toFixed(2)}% ${lane === "fav" && laneOpen ? "正路通道线" : "铁线"}（主张EV=${pct(evClaimed)}，公允 ${pct(pMkt)}），弃盘。不要为过线上调 dev——证据不变而上调会被拒收`
      );
      continue;
    }
    if (tier.pct === 0) {
      reject(`采信p后 凯利=${pct(kelly)} <5% → 「不玩」，弃盘`);
      continue;
    }
    rec.status = "合格";
    records.push(rec);
    evaluated.push({
      match: m,
      pool: p.pool,
      pick: p.pick,
      tactical: p.tactical === true,
      goalLine: rec.goalLine,
      desc,
      league: m.league,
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
      devWarn,
      mv,
      lane,
      kind,
      rec,
      evLine,
    });
  }

  // 教训对照：按合格候选的特征匹配带「适用」标签的有效教训，命中的教训名写进该候选的快照记录
  const reviewed = [...evaluated, ...assessed.filter(({ rec }) => rec.status !== "合格")];
  const lessonHits = [];
  for (const ls of lessonsDoc.items) {
    if (!ls.effective) continue;
    const hit = reviewed.filter((e) => ls.tags.some((t) => Object.hasOwn(LESSON_TAGS, t) && LESSON_TAGS[t](e)));
    if (!hit.length) continue;
    lessonHits.push({ ls, hit });
    for (const e of hit) (e.rec.lessons ??= []).push(ls.name);
  }

  console.log(`银行库 B：${bankroll} 元｜串关腿数：${legs}｜EV 铁线：+${minEv * 100}%`);
  console.log(`赛事业务日：${data.businessDate}｜抓取时间：${data.fetchedAt}`);
  const fetchedMs = Date.parse(String(data.fetchedAt).replace(" ", "T") + "+08:00");
  if (Number.isFinite(fetchedMs) && Date.now() - fetchedMs > 2 * 3600 * 1000) {
    const ageH = ((Date.now() - fetchedMs) / 3600000).toFixed(1);
    console.log(`⚠ 距抓取已 ${ageH} 小时，固定奖金可能已漂移，出票前请重新 fetch 核对`);
  }
  console.log(
    `去水：${devigMethod === "shin" ? "Shin 法" : "比例法"}｜偏离硬上限 ±${devCapPp}pp、且不超过公允概率的 ${Math.round(devRelCap * 100)}%｜让球盘封顶 ${hhadCapPp}pp（±1 盘不败方向 ${noLoseCapPp}pp，超 ${hhadCapPp}pp 须过盘口走势门槛）｜长赔防护：公允概率 <${pct(minFair, 0)} 的方向不接受`
  );
  console.log(
    laneOpen
      ? `正路通道：胜平负热门方公允 ≥${pct(favMinFair, 0)} 的方向单腿 EV 线 +${+(favEvLine * 100).toFixed(2)}%（整串 EV 仍须 >+${minEv * 100}%），证据后盘口逆势即拒收，含正路腿的串关仓位封顶 ${favStakeCap}%｜逆正路门槛：${antiFavGate ? `对公允 ≥${pct(favMinFair, 0)} 的热门唱反调，证据须尚未被定价，否则拒收` : "已关闭（仅警告）"}`
      : `正路通道：已关闭（--fav-min-ev ≥ --min-ev）｜逆正路门槛：${antiFavGate ? "开启" : "已关闭（仅警告）"}`
  );
  console.log(
    `证据时效：证据日期比开盘日早不超过 ${openGraceDays} 天的，按开盘以来的盘口走势核对（--open-grace-days 可调）；更早的视为初盘已定价`
  );
  if (modelReport) {
    const ds = modelReport.dataSources ?? {};
    const lc = ds.liveCollection ?? {};
    const lcTxt = lc.requested != null ? `实时采集 ${lc.ok ?? 0}/${lc.requested} 联赛` : "未联网";
    console.log(
      `模型锚（俱乐部泊松）：${path.basename(modelPathArg)}（${lcTxt}｜攻防基准 ${ds.baseSource ?? "?"}｜xG回退快照 ${ds.xgDataDate ?? "无"}——仅实时采集失败时低置信回退）——模型证据单独最多支撑 dev +${MODEL_ANCHOR_CAP_PP}pp，永不单独出票；分歧只是深查指引`
    );
    console.log(
      "λ=联赛基准×状态指数（改编自 MattCheng23/football-analysis MIT 代码；采集方案同源署名；基准/回退快照 JSON 运行时引用其仓库并署名，不入库）——泊松近似为粗粒度参考，封顶与铁律不变"
    );
  }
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
      "== 方向缺口表（--show-gap 诊断用：各方向过 EV 铁线所需偏离。dev 必须先由证据决定，禁止照此表填 dev 或选方向） =="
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
    `== 单场候选评估（采信p = 公允 + λ×偏离，λ=${shrink}；EV/凯利/仓位一律按采信p计算） ==`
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
        `采信p=${pct(e.pUsed, 1)} EV=${pct(e.ev)}(主张${pct(e.evClaimed)}${e.lane === "fav" && laneOpen ? `，正路线+${+(e.evLine * 100).toFixed(2)}%` : ""}) 凯利=${pct(e.kelly)} → ${e.tier.label} ${singlePct}%${singleCapped ? "(正路腿封顶)" : ""}` +
        `${singleStake >= 2 ? `（约${singleStake}元/单关参考）` : "（单关金额不足2元）"}`
    );
    if (e.mv)
      console.log(
        `   盘口走势：初盘→现 ${signed(e.mv.driftOpenPp)}pp` +
          (e.mv.driftSinceEvPp != null
            ? `｜证据日期后 ${signed(e.mv.driftSinceEvPp)}pp`
            : "") +
          (e.mv.tag ? `（${MOVE_LABEL[e.mv.tag]}）` : "") +
          `｜变盘 ${e.mv.changes} 次，最近 ${e.mv.lastChangeAt.slice(5, 16)}`
      );
    if (e.devWarn) console.log(`   ⚠ ${e.devWarn}`);
    if (e.rec?.modelAnchor) {
      const ma = e.rec.modelAnchor;
      console.log(
        `   模型锚〔泊松〕：模型胜平负 ${(ma.pModel.h * 100).toFixed(1)}/${(ma.pModel.d * 100).toFixed(1)}/${(ma.pModel.a * 100).toFixed(1)}%` +
          (ma.pMkt
            ? ` vs 市场公允 ${(ma.pMkt.h * 100).toFixed(1)}/${(ma.pMkt.d * 100).toFixed(1)}/${(ma.pMkt.a * 100).toFixed(1)}%`
            : "") +
          `，最大分歧 ${ma.divergenceMaxAbs != null ? signed(ma.divergenceMaxAbs) + "pp" : "-"}` +
          `（联赛基准泊松，粗粒度参考）${ma.soleBasis ? "——本候选仅由模型锚支撑（≤4pp），只作研究归档，不构成推荐依据" : ""}`
      );
    }
    console.log(`   理由：${e.reason}`);
  }
  for (const r of rejected) {
    console.log(
      `⛔ ${r.raw?.matchNumStr ?? r.match?.matchNumStr ?? "?"}｜${r.reason}`
    );
  }
  if (lessonHits.length) {
    console.log(
      "\n== 教训对照（脚本按合格候选的特征匹配有效教训；报告里每条合格候选都要逐条写明对照结论，对照不过的候选归入弃盘） =="
    );
    for (const { ls, hit } of lessonHits) {
      const who =
        hit.length === reviewed.length && ls.tags.includes("全部")
          ? "全部参选候选"
          : hit.map((e) => e.match.matchNumStr).join("、");
      console.log(`[${ls.name}]（适用：${ls.tags.join("、")}）→ ${who}`);
      console.log(ls.howTo ?? `（该教训没有「分析时怎么用」一段，请读全文：lessons 子命令不带 --compact）`);
    }
  }
  console.log();

  console.log("推荐模式：" + mode);
  const review = dailyRequired ? await reviewSlate(data.businessDate, reviewed, legs) : null;
  if (review?.reason) console.log(review.reason);
  const available = review ? review.checked : evaluated;
  const eligible = available.filter(({ rec }) => rec.status === "合格");
  const combos = [];
  const sameLeagueSkipped = [];
  let underfunded = 0;
  let belowHit = 0;
  let belowEv = 0;
  const k = eligible.length;
  const pickIdx = (n, size, start, acc, push) => {
    if (acc.length === size) return push(acc);
    for (let i = start; i < n; i++) pickIdx(n, size, i + 1, [...acc, i], push);
  };
  pickIdx(k, legs, 0, [], (idxs) => {
    const legsSel = idxs.map((index) => eligible[index]);
    const leagues = new Set(legsSel.map((leg) => leg.leagueId ?? leg.league));
    if (dailyRequired && legsSel.some((leg) => Date.now() >= leg.deadline)) return;
    if (leagues.size !== legs) {
      sameLeagueSkipped.push(legsSel.map((l) => l.desc).join(" + "));
      return; // 铁律一：绝不串同一联赛
    }
    const O = legsSel.reduce((a, l) => a * l.odds, 1);
    const P = legsSel.reduce((a, l) => a * l.pUsed, 1);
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
        legsSel, O, P, ev, kelly, tier, pctValue, stake, sameArch, hasFavLane, favCapped,
      });
    else underfunded++;
  });

  console.log(
    `== ${legs}串1 组合（按采信p计算；已自动执行：EV>+${minEv * 100}%、跨联赛、命中率≥${pct(minHit, 0)}、凯利减半、2元取整；按串关凯利排序） ==`
  );
  let shown = [];
  let starStake = 0;
  if (!combos.length) {
    console.log(
      "正式正 EV 推荐：无合格组合。"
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
    const visible = shown.slice(0, dailyRequired ? 1 : maxShow);
    const usedMatches = new Set();
    for (const c of visible) {
      const ids = c.legsSel.map((l) => l.match.matchNumStr);
      if (ids.some((id) => usedMatches.has(id))) continue;
      c.starred = true;
      ids.forEach((id) => usedMatches.add(id));
      if (visible.filter((x) => x.starred).length >= starLimit) break;
    }
    visible.forEach((c) => {
      const ret = Math.round(c.stake * c.O * 100) / 100;
      console.log(
        `${c.starred ? "⭐" : "  "} ${c.legsSel.map((l) => l.desc).join(" 串 ")}`
      );
      console.log(
        `     综合奖金=${c.O.toFixed(2)} 串关命中率=${pct(c.P, 1)} 串关EV=${pct(c.ev)} 串关凯利=${pct(c.kelly)}` +
          ` → ${c.tier.label}半仓 ${c.pctValue}%${c.favCapped ? `（含正路腿，仓位封顶 ${favStakeCap}%）` : ""} = ${c.stake} 元｜理论返还 ${ret} 元｜最坏亏损 ${c.stake} 元`
      );
      // 全部为正路腿的组合天然同为"胜平负热门胜"，跨联赛下不属于同构盘口风险，不重复提示
      if (c.sameArch && !c.legsSel.every((l) => l.lane === "fav"))
        console.log(
          `     ⚠ 两腿为同玩法同方向（同构盘口），市场误读会一起错，请复核`
        );
      const warned = c.legsSel.filter((l) => l.devWarn);
      if (warned.length)
        console.log(
          `     ⚠ 含待复核腿（${warned.map((l) => l.match.matchNumStr).join("、")}）：盘口走势提示证据可能已被定价或被市场否定，复核通过前不要执行`
        );
    });
    starStake = visible
      .filter((c) => c.starred)
      .reduce((a, c) => a + c.stake, 0);
    const totalStake = shown.reduce((a, c) => a + c.stake, 0);
    console.log(
      `\n⭐ 推荐组合合计 ${starStake} 元（银行库 ${bankroll} 元）｜⭐ = 串关凯利最高且腿互不重复，最多 ${starLimit} 个`
    );
    if (!dailyRequired && shown.length > visible.filter((c) => c.starred).length)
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
  let daily = null;
  const star = combos.find((combo) => combo.starred);
  if (!star && combos.length) console.log("预算内没有星标组合");
  if (dailyRequired && star) {
    daily = dailyRecord("A", star.legsSel, star.stake, []);
    daily.preKickoffReview = preKickoffStatus(star.legsSel);
    console.log("每日推荐：A 级，沿用上述正式星标，不重复计额。");
    if (daily.preKickoffReview === "pending")
      console.log(
        "⚠ 待临场复核：本组含距开球 >2 小时的腿——开球前 1~2 小时必须运行 review 复核（目标方向公允下降 ≥1.5pp 即作废，不补腿）；未完成复核不得执行、不得写入可执行金额（2026-12-30 教训）"
      );
    else
      console.log("临场复核窗口已到：开球前 1~2 小时运行 review 确认报价与公允未逆动后再执行。");
  } else if (dailyRequired) {
    const pool = available.filter(({ rec }) => rec.format === "dev" && rec.lane !== "anti-fav");
    const choices = [];
    pickIdx(pool.length, legs, 0, [], (indices) => {
      const chosen = indices.map((index) => pool[index]);
      if (new Set(chosen.map((leg) => leg.leagueId)).size !== legs ||
          new Set(chosen.map((leg) => leg.matchId)).size !== legs ||
          chosen.some((leg) => Date.now() >= leg.deadline)) return;
      const weak = chosen.some(({ rec }) => rec.strength === "weak");
      const reasons = chosen.filter(({ rec }) => rec.rejectReason)
        .map(({ rec }) => rec.matchNumStr + "：" + rec.rejectReason);
      const stake = Math.min(bankroll * 0.001, maxTotal ?? Infinity) >= 2 ? 2 : 0;
      const choice = dailyRecord(weak ? "C" : "B", chosen, stake, reasons);
      // 双废腿标注（教训 2026-12-29/12-30）：两腿均被正式单腿线拒收的回退组不是"合格"或
      // "更好"的组合，只能当已披露的展示，禁止写成可执行金额
      choice.bothRejected = chosen.length > 0 &&
        chosen.every(({ rec }) => rec.status !== "合格" && rec.rejectReason);
      choice.preKickoffReview = preKickoffStatus(chosen);
      if (!Number.isFinite(choice.ev)) return;
      if (choice.probability < minHit) reasons.push("联合概率低于正式下限");
      if (choice.ev <= minEv) reasons.push("整串 EV 未过正式线");
      if (!reasons.length) reasons.push(combos.length ? "正式仓位超出预算" : "串关凯利或金额不足");
      if (!stake) reasons.push("0.1% 限额或预算不足 2 元，仅展示");
      choice.sameArch = chosen.every(({ rec }) => rec.pool === chosen[0].rec.pool && rec.pick === chosen[0].rec.pick);
      choices.push(choice);
    });
    choices.sort((left, right) => left.tier.localeCompare(right.tier) ||
      right.probability - left.probability || Number(left.sameArch) - Number(right.sameArch) || right.ev - left.ev);
    daily = choices[0] ?? null;
    if (daily) {
      console.log(`每日推荐：${daily.tier} 级（非星标，不计入正式回测）｜固定 ${daily.stake} 元`);
      console.log(daily.legDetails.map((leg) => leg.matchNumStr + " " + leg.home + " vs " + leg.away + " " +
        (leg.pool === "had" ? "胜平负" : "让球(" + leg.goalLine + ")") + ({ h: "胜", d: "平", a: "负" })[leg.pick] + " @" + leg.odds).join(" 串 "));
      console.log(`综合奖金=${daily.oddsCombined.toFixed(2)}｜联合概率=${pct(daily.probability)}｜情景 EV=${pct(daily.ev)}（可能为负）`);
      if (daily.bothRejected)
        console.log(
          "⚠⚠ 两腿均未过正式单腿线（非正式推荐·仅展示）：本组每条腿都已被正式 EV/凯利线拒收，不是\"合格\"或\"更好\"的组合；早盘未临场复核前一律按 0 元待复核观察，不得写入可执行金额（2026-12-29/12-30 教训）"
        );
      if (daily.preKickoffReview === "pending")
        console.log(
          "⚠ 待临场复核：本组含距开球 >2 小时的腿——开球前 1~2 小时必须运行 review 复核（目标方向公允下降 ≥1.5pp 即作废，不补腿）；未完成复核不得执行、不得写入可执行金额（2026-12-30 教训）"
        );
      else
        console.log("临场复核窗口已到：开球前 1~2 小时运行 review 确认报价与公允未逆动后再执行。");
      console.log("未入正式推荐：" + daily.reasons.join("；"));
      for (const leg of daily.legDetails)
        console.log(`  ${leg.matchNumStr} [${leg.strength}] ${leg.reason}｜风险：${leg.risk || "证据影响可能已反映在报价中"}\n  ${leg.evidence.join("；")}`);
    }
  }
  if (!star && !daily) console.log("今日弃盘：" + (review?.reason ?? (dailyRequired ? "缺少可复核的跨联赛证据组合" : "严格模式无星标")));
  // 逐场方向参考（方向轨 v1.28.0；两轨一致性 v1.28.1；每场双列 v1.28.2）：胜平负、让球各一条推荐
  const dirTrack = buildDirectionTrack(data.matches, records, modelByNum, devigMethod, daily);
  console.log(
    "\n== 逐场方向参考（方向轨：每场同时给出胜平负与让球两条推荐结果；推荐腿 > 本盘口可跟随候选 > 本盘口市场公允基准 + 模型锚交叉核对 + 两轨一致性标注。不构成串关腿依据或单关购买指令） =="
  );
  printDirectionTrack(dirTrack);
  if (!hasFlag("--no-save")) {
    // 快照按运行累积：本次未再提交的旧候选标记 dropped 保留，复盘校准用全量而非幸存者
    const keyOf = (c) => `${c.matchNumStr}|${c.pool}|${c.pick}`;
    const nowKeys = new Set(records.map(keyOf));
    const carried = (prev?.candidates ?? [])
      .filter((c) => !nowKeys.has(keyOf(c)))
      .map((c) => ({ ...c, dropped: true }));
    const calcAt = nowBeijing();
    const runs = [
      ...(Array.isArray(prev?.runs) ? prev.runs : []),
      {
        calcAt,
        mode, daily, dataFetchedAt: data.fetchedAt ?? null,
        picks: records.map((r) => ({
          matchNumStr: r.matchNumStr,
          pool: r.pool,
          pick: r.pick,
          devPp: Number.isFinite(r.dev) ? r.dev * 100 : null,
          status: r.status,
        })),
      },
    ];
    fs.writeFileSync(
      predOut,
      JSON.stringify(
        {
          fetchedAt: data.fetchedAt ?? null,
          calcAt,
          businessDate: data.businessDate,
          shrink,
          devCapPp,
          devRelCap,
          minFair,
          minEv,
          devig: devigMethod,
          mode,
          basis: "model-dev",
          devLadderPp: ladderPp,
          hhadCapPp,
          noLoseCapPp,
          favMinEv: favEvLine,
          favMinFair,
          favStakeCapPct: favStakeCap,
          antiFavGate,
          openGraceDays,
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
          rejectedEvidenceDates: rejectedEvDates,
          candidates: [...records, ...carried],
          daily,
          perMatchDirections: dirTrack,
          fallback: null,
          combos: combos.map((c) => ({
            legs: c.legsSel.map((l) => l.match.matchNumStr),
            legDetails: c.legsSel.map((l) => ({
              matchNumStr: l.match.matchNumStr,
              pool: l.pool,
              pick: l.pick,
              goalLine: l.goalLine,
              odds: l.odds,
            })),
            desc: c.legsSel.map((l) => l.desc).join(" 串 "),
            oddsCombined: c.O,
            probCombined: c.P,
            ev: c.ev,
            kelly: c.kelly,
            stakePct: c.pctValue,
            stake: c.stake,
            sameArch: c.sameArch,
            hasFavLane: c.hasFavLane,
            starred: !!c.starred,
          })),
          runs,
        },
        null,
        2
      ),
      "utf8"
    );
    console.log(
      `\n预测快照已写入：${predOut}（第 ${runs.length} 次运行；含全部候选与被撤回候选${carried.length ? ` ${carried.length} 条` : ""}，复盘校准用）`
    );
  }
  console.log(
    "\n提示：B/C 不代表正收益，不叠加、不追损；本结果不构成投注建议。"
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

  // 逐场兜底候选（v1.27.0）：聚合赛果接口漏场时，用赛单文件（fetch 写出的 sporttery-matches-<date>.json）
  // 里本业务日仍缺比分的场次，逐场查 getFixedBonusV1 的 sectionsNo999 补终场比分与收盘价——
  // 这是 2026-12-23/27/29/30 复盘反复手工执行的口径，现落地为脚本。
  const matchesPath = arg("--matches") ?? `./sporttery-matches-${date}.json`;
  const perMatchPool = [];
  let perMatchSource = null;
  if (fs.existsSync(matchesPath)) {
    try {
      const md = JSON.parse(fs.readFileSync(matchesPath, "utf8"));
      const known = new Set(dayRows.map((r) => String(r.matchNumStr)));
      for (const m of md.matches ?? []) {
        if (!m?.matchNumStr || m.matchId == null || known.has(String(m.matchNumStr))) continue;
        perMatchPool.push(m);
      }
      perMatchSource = path.basename(matchesPath);
    } catch {
      console.log(`⚠ 赛单文件 ${matchesPath} 不是合法 JSON，跳过逐场兜底`);
    }
  }

  if (!dayRows.length && !perMatchPool.length) {
    console.error(
      `业务日 ${date}（${weekday}）在官方赛果接口中无记录，也没有可逐场兜底的赛单文件（${matchesPath}）：比赛可能尚未结束，稍后重试。`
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
    ([n, v]) => wanted.has(n) && v.matchId != null && v.source === "sporttery"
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

  // 逐场兜底抓取：聚合接口没给出的场次（含聚合接口完全无记录的业务日）
  let perMatchUsed = 0;
  let perMatchFail = 0;
  let perMatchPending = 0;
  let perMatchCancelled = 0;
  await inBatches(perMatchPool, 4, async (m) => {
    try {
      const h = await fetchHistory(m.matchId);
      if (h.cancelled) {
        perMatchCancelled++;
        return; // 取消场不记比分，calibrate 有取消处理
      }
      if (!h.finalScore) {
        perMatchPending++;
        return;
      }
      const lastHad = h.had.at(-1);
      const lastHhad = h.hhad.at(-1);
      dayOut[String(m.matchNumStr)] = {
        score: h.finalScore,
        half: null, // getFixedBonusV1 无半场比分字段（仅聚合接口有 sectionsNo1）
        home: m.home ?? null,
        away: m.away ?? null,
        league: m.league ?? null,
        matchId: m.matchId,
        source: "sporttery-per-match",
        closing: {
          had: lastHad ? { h: lastHad.h, d: lastHad.d, a: lastHad.a } : null,
          hhad: lastHhad
            ? { h: lastHhad.h, d: lastHhad.d, a: lastHhad.a, goalLine: lastHhad.goalLine }
            : null,
        },
      };
      perMatchUsed++;
    } catch {
      perMatchFail++;
    }
  });

  doc.results[date] = { ...(doc.results[date] ?? {}), ...dayOut };
  fs.writeFileSync(outFile, JSON.stringify(doc, null, 2), "utf8");

  console.log(
    `业务日 ${date}（${weekday}）官方赛果：${Object.keys(dayOut).length} 场已完赛` +
      (pending ? `，${pending} 场聚合接口尚无全场比分` : "") +
      (perMatchUsed ? `；其中 ${perMatchUsed} 场由逐场兜底补全（getFixedBonusV1 sectionsNo999，无半场比分）` : "") +
      (perMatchPending ? `；逐场兜底后仍有 ${perMatchPending} 场无终场比分（未完赛/延期）` : "") +
      (perMatchCancelled ? `；取消场 ${perMatchCancelled} 场不记分` : "") +
      (perMatchFail ? `；逐场兜底失败 ${perMatchFail} 场` : "")
  );
  if (perMatchUsed || perMatchFail || perMatchPending)
    console.log(`逐场兜底来源：${perMatchSource ?? "（未找到赛单文件，可用 --matches 指定）"}`);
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

function reportDaily(rows) {
  if (!rows.length) return;
  rows.sort((left, right) => left.date.localeCompare(right.date));
  console.log("\n每日模式独立统计（每业务日一组；A 与正式星标重合，不可合并计额）：");
  for (const label of ["全部", "A", "B", "C"]) {
    const group = rows.filter((row) => label === "全部" || row.tier === label);
    if (!group.length) continue;
    let streak = 0;
    let longest = 0;
    let cost = 0;
    let pnl = 0;
    for (const row of group) {
      streak = row.hit ? 0 : streak + 1;
      longest = Math.max(longest, streak);
      cost += row.stake;
      pnl += row.stake * (row.hit * row.oddsCombined - 1);
    }
    const mean = (key) => group.reduce((total, row) => total + row[key], 0) / group.length;
    console.log(`  每日 ${label}：n=${group.length}｜命中率 ${pct(mean("hit"))}｜预测联合概率 ${pct(mean("probability"))}` +
      `｜市场基准 ${pct(mean("probabilityMarket"))}｜实际减市场 ${signed(100 * (mean("hit") - mean("probabilityMarket")))}pp` +
      `｜按快照金额 ROI ${cost ? pct(pnl / cost) : "无投入"}｜最长连败 ${longest}`);
  }
  if (rows.length < 50) console.log("每日样本不足 50 组，暂不据此调整门槛。");
}

function runCalibrate() {
  const predPaths = [];
  const matchPaths = [];
  for (let i = 0; i < process.argv.length - 1; i++) {
    if (process.argv[i] === "--pred" && process.argv[i + 1])
      predPaths.push(process.argv[i + 1]);
    if (process.argv[i] === "--matches" && process.argv[i + 1])
      matchPaths.push(process.argv[i + 1]);
  }
  const resultsPath = arg("--results");
  if (!predPaths.length || !resultsPath)
    die("calibrate 需要 --pred <预测快照.json>（可多次传入）和 --results <赛果.json>");
  const resultsDoc = loadJson(resultsPath, "赛果");
  const samples = [];
  const parlays = [];
  const dailyRows = new Map();
  let usedFiles = 0;
  let structuralSkipped = 0;
  const submittedByDate = new Map(); // 业务日 → 出现过候选记录的场次编号（含被拒收/撤回，即"经过处理"的场）
  const devigByDate = new Map();
  const outcomeOf = (score, pool, goalLine) => {
    const m = String(score ?? "").match(/^\s*(\d+)\s*[-:]\s*(\d+)\s*$/);
    if (!m) return null;
    const hg = Number(m[1]) + (pool === "hhad" ? Number(goalLine ?? 0) : 0);
    const ag = Number(m[2]);
    return hg > ag ? "h" : hg === ag ? "d" : "a";
  };
  const snapshots = new Map();
  for (const path of new Set(predPaths)) {
    const doc = loadJson(path, "预测快照");
    const key = doc.businessDate + "|" + (doc.mode ?? "model-dev");
    const previous = snapshots.get(key);
    if (!previous || (doc.calcAt ?? "") >= (previous.doc.calcAt ?? "")) snapshots.set(key, { path, doc });
  }
  for (const { path, doc } of snapshots.values()) {
    const dayResults = resultsDoc.results?.[doc.businessDate];
    if (!dayResults) {
      console.log(
        `⚠ ${path}（业务日 ${doc.businessDate}）在赛果文件中无对应日期，跳过`
      );
      continue;
    }
    usedFiles++;
    const daily = doc.daily;
    if (doc.mode === "daily-required" && ["A", "B", "C"].includes(daily?.tier) &&
        Array.isArray(daily.legDetails) && daily.legDetails.length >= 2) {
      const outcomes = daily.legDetails.map((leg) => {
        const result = dayResults[leg.matchNumStr];
        if (!result || result.cancelled) return null;
        const actual = outcomeOf(result.score, leg.pool, leg.goalLine);
        return actual == null ? null : actual === leg.pick;
      });
      if (!outcomes.includes(null)) dailyRows.set(doc.businessDate, {
        ...daily, date: doc.businessDate, hit: outcomes.every(Boolean) ? 1 : 0,
      });
    }
    if (!submittedByDate.has(doc.businessDate))
      submittedByDate.set(doc.businessDate, new Set());
    for (const c of doc.candidates ?? [])
      if (c.matchNumStr) submittedByDate.get(doc.businessDate).add(c.matchNumStr);
    devigByDate.set(doc.businessDate, doc.devig ?? "proportional");
    const method = doc.devig ?? "proportional"; // 旧快照均为比例去水
    for (const c of doc.candidates ?? []) {
      if (!Number.isFinite(c.pUsed) || !Number.isFinite(c.pMkt)) {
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
      samples.push({
        ...c,
        businessDate: doc.businessDate,
        actual,
        hit: actual === c.pick ? 1 : 0,
        clv,
        lane: lane ?? null,
        favWon: favDir ? (hadActual === favDir ? 1 : 0) : null,
      });
    }
    // 串关层面：用快照里的组合 + 赛果算实际命中
    for (const cb of doc.combos ?? []) {
      const legsD =
        cb.legDetails ??
        (cb.legs ?? []).map((n) =>
          (doc.candidates ?? []).find(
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
      parlays.push({
        P: cb.probCombined,
        O: cb.oddsCombined,
        stake: cb.stake ?? 0,
        starred: cb.starred === true,
        hasStarFlag: typeof cb.starred === "boolean",
        hit: outs.every(Boolean) ? 1 : 0,
      });
    }
  }
  reportDaily([...dailyRows.values()]);
  // 方向轨评分（v1.28.0）：快照里逐场方向参考（每场胜平负 + 让球；主评分取主推荐列）× 实际赛果。
  // 方向轨由市场公允基准方向打底，其 Brier 本身就是市场基准线；有信息量的是：
  // 状态分层命中率（strong 应显著高于 slight，否则双门槛没有区分度）与证据方向 vs 市场基准对照。
  // 放在候选样本早退守卫之前——弃盘日同样有逐场方向，方向轨评分照常输出
  const dirSamples = [];
  for (const { doc } of snapshots.values()) {
    const dayResults = resultsDoc.results?.[doc.businessDate];
    if (!dayResults || !Array.isArray(doc.perMatchDirections)) continue;
    for (const d of doc.perMatchDirections) {
      if (!d?.dir) continue;
      const r = dayResults[d.matchNumStr];
      if (!r?.score || r.cancelled) continue;
      const pool = d.pool ?? "had"; // v1.28.1：让球腿按让球口径评分
      const actual = outcomeOf(r.score, pool, d.goalLine ?? 0);
      if (!actual) continue;
      dirSamples.push({
        businessDate: doc.businessDate,
        state: d.state ?? "slight",
        source: d.source ?? "market-baseline",
        p: Number.isFinite(d.pFair) ? d.pFair : 1 / 3,
        hit: actual === d.dir ? 1 : 0,
        // v1.28.1 两轨一致性字段（旧快照没有这些字段 → 视为无冲突）
        conflict: !!(d.conflict?.model || d.conflict?.candidate),
        altHit: d.altDir ? (actual === d.altDir ? 1 : 0) : null,
        candHit: d.conflict?.candidate && d.candDir ? (actual === d.candDir ? 1 : 0) : null,
        parlayConflict: !!d.conflict?.parlay,
      });
    }
  }
  if (dirSamples.length) {
    const dsum = (list, f) => list.reduce((a, s) => a + f(s), 0);
    const dates = new Set(dirSamples.map((s) => s.businessDate));
    const hits = dsum(dirSamples, (s) => s.hit);
    const brier = dsum(dirSamples, (s) => (s.p - s.hit) ** 2) / dirSamples.length;
    console.log(
      `\n方向轨评分（逐场推荐结果 × 实际赛果，v1.28.0；n=${dirSamples.length}，跨 ${dates.size} 个业务日）：命中 ${hits}（${pct(hits / dirSamples.length, 1)}）｜Brier(方向p)=${brier.toFixed(4)}`
    );
    const grp = (label, list, field = "hit") =>
      list.length
        ? `${label} ${dsum(list, (s) => s[field])}/${list.length}=${pct(dsum(list, (s) => s[field]) / list.length, 1)}`
        : `${label} n=0`;
    console.log(
      `  按状态：${grp("★强", dirSamples.filter((s) => s.state === "strong"))}｜${grp("中", dirSamples.filter((s) => s.state === "moderate"))}｜${grp("弱", dirSamples.filter((s) => s.state === "slight"))}`
    );
    const evList = dirSamples.filter((s) => s.source === "evidence");
    const ewList = dirSamples.filter((s) => s.source === "evidence-watch");
    const mkList = dirSamples.filter((s) => s.source === "market-baseline");
    console.log(
      `  按来源：${grp("证据方向（合格）", evList)}｜${grp("证据候选（未过线/回退腿）", ewList)}｜${grp("市场基准方向", mkList)}` +
        (evList.length + ewList.length && mkList.length
          ? "——证据方向/候选命中率长期不高于市场基准方向 = 跟随价值轨没有增益，届时把方向规则退回市场打底"
          : "")
    );
    // 冲突行对照（v1.28.1）：模型 ★分歧看低推荐方向 / 候选方向未被跟随的场次——
    // 直接回答"冲突时该信推荐方向还是模型·候选指向"，反向/候选长期更准才改方向规则
    const cfList = dirSamples.filter((s) => s.conflict);
    if (cfList.length) {
      const cfAlt = cfList.filter((s) => s.altHit != null);
      const cfAltHits = dsum(cfAlt, (s) => s.altHit);
      const cfCand = cfList.filter((s) => s.candHit != null);
      const cfCandHits = dsum(cfCand, (s) => s.candHit);
      console.log(
        `  冲突行对照（模型★分歧看低或候选未跟随）：推荐方向 ${grp("", cfList).trim()}` +
          (cfAlt.length ? `｜模型反向指向 ${cfAltHits}/${cfAlt.length}=${pct(cfAltHits / cfAlt.length, 1)}` : "") +
          (cfCand.length ? `｜未跟随候选方向 ${cfCandHits}/${cfCand.length}=${pct(cfCandHits / cfCand.length, 1)}` : "") +
          "——模型反向或候选方向长期高于推荐方向 = 对应否决/不跟随规则应放宽（届时再改方向规则）；样本不足 50 场只观察"
      );
    }
    const pcList = dirSamples.filter((s) => s.parlayConflict);
    if (pcList.length)
      console.log(`  与串关腿方向不一致行（应为 0）：推荐方向 ${grp("", pcList).trim()}`);
    console.log(
      "  状态没有信息量的信号：★强命中率长期不高于弱——收紧双门槛（50%/18pp、40%/8pp）或报告只按公允排序；样本不足 50 场只看方向不调参。"
    );
  }
  // 让球方向评分（v1.28.2）：每场「让球列」× 实际赛果（按该场让球线折算，不能用胜平负赛果代替）。
  // 与主推荐列独立统计：主推荐是让球腿时会同时计入两处，但两处回答的问题不同，不做跨列去重。
  const hhadSamples = [];
  for (const { doc } of snapshots.values()) {
    const dayResults = resultsDoc.results?.[doc.businessDate];
    if (!dayResults || !Array.isArray(doc.perMatchDirections)) continue;
    for (const d of doc.perMatchDirections) {
      const h = d?.hhad;
      if (!h?.dir) continue;
      const r = dayResults[d.matchNumStr];
      if (!r?.score || r.cancelled) continue;
      const actual = outcomeOf(r.score, "hhad", Number(h.goalLine ?? 0));
      if (!actual) continue;
      hhadSamples.push({
        businessDate: doc.businessDate,
        state: h.state ?? "slight",
        source: h.source ?? (h.basis === "market" ? "market-baseline" : "evidence"),
        p: Number.isFinite(h.pFair) ? h.pFair : 1 / 3,
        hit: actual === h.dir ? 1 : 0,
        conflict: !!(h.conflict?.model || h.conflict?.candidate),
        altHit: h.altDir ? (actual === h.altDir ? 1 : 0) : null,
        candHit: h.conflict?.candidate && h.candDir ? (actual === h.candDir ? 1 : 0) : null,
      });
    }
  }
  if (hhadSamples.length) {
    const dsum = (list, f) => list.reduce((acc, x) => acc + f(x), 0);
    const hDates = new Set(hhadSamples.map((x) => x.businessDate));
    const hHits = dsum(hhadSamples, (x) => x.hit);
    const hBrier = dsum(hhadSamples, (x) => (x.p - x.hit) ** 2) / hhadSamples.length;
    const grp = (label, list) =>
      list.length ? `${label} ${dsum(list, (x) => x.hit)}/${list.length}=${pct(dsum(list, (x) => x.hit) / list.length, 1)}` : `${label} n=0`;
    console.log(
      `\n让球方向评分（每场让球列 × 实际赛果，v1.28.2；n=${hhadSamples.length}，跨 ${hDates.size} 个业务日）：命中 ${hHits}（${pct(hHits / hhadSamples.length, 1)}）｜Brier(让球方向p)=${hBrier.toFixed(4)}`
    );
    console.log(
      `  按状态：${grp("★强", hhadSamples.filter((x) => x.state === "strong"))}｜${grp("中", hhadSamples.filter((x) => x.state === "moderate"))}｜${grp("弱", hhadSamples.filter((x) => x.state === "slight"))}`
    );
    const hev = hhadSamples.filter((x) => x.source === "evidence");
    const hew = hhadSamples.filter((x) => x.source === "evidence-watch");
    const hmk = hhadSamples.filter((x) => x.source === "market-baseline");
    const hma = hhadSamples.filter((x) => x.source === "model-anchor");
    console.log(
      `  按来源：${grp("证据方向（合格）", hev)}｜${grp("证据候选（未过线/回退腿）", hew)}｜${grp("市场基准方向", hmk)}` +
        (hma.length ? `｜${grp("模型锚参考", hma)}` : "") +
        "——让球基准方向长期不高于证据/腿列 = 让球列只保留有候选或腿的场次；样本不足 50 场只观察"
    );
    const hcf = hhadSamples.filter((x) => x.conflict);
    if (hcf.length) {
      const hAlt = hcf.filter((x) => x.altHit != null);
      const hCand = hcf.filter((x) => x.candHit != null);
      console.log(
        `  冲突行对照（让球列模型★分歧看低或候选未跟随）：推荐方向 ${grp("", hcf).trim()}` +
          (hAlt.length ? `｜模型反向指向 ${dsum(hAlt, (x) => x.altHit)}/${hAlt.length}=${pct(dsum(hAlt, (x) => x.altHit) / hAlt.length, 1)}` : "") +
          (hCand.length ? `｜未跟随候选方向 ${dsum(hCand, (x) => x.candHit)}/${hCand.length}=${pct(dsum(hCand, (x) => x.candHit) / hCand.length, 1)}` : "") +
          "——模型反向或候选方向长期高于推荐方向 = 对应规则应放宽；样本不足 50 场只观察"
      );
    }
    console.log(
      "  让球列与主推荐列独立评分（让球腿同时出现在主推荐与让球列，属正常重叠）：让球结算按本场让球线折算，绝不套用胜平负赛果。"
    );
  }
  if (!samples.length) {
    console.log(
      "没有可校准的样本：赛果文件需包含对应业务日与场次编号的比分（score: \"主-客\"）。可先跑 results 子命令抓官方赛果。"
    );
    return;
  }
  const n = samples.length;
  const sum = (list, f) => list.reduce((a, s) => a + f(s), 0);
  const brier = (key, list = samples) =>
    sum(list, (s) => (s[key] - s.hit) ** 2) / list.length;
  const roi = (list) =>
    list.length
      ? `${((sum(list, (s) => s.hit * s.odds - 1) / list.length) * 100).toFixed(1)}%`
      : "n/a";
  const final = samples.filter((s) => s.status === "合格" && !s.dropped);

  console.log(
    `样本：${n} 条（来自 ${usedFiles} 个预测快照；其中最终合格 ${final.length} 条、被撤回 ${samples.filter((s) => s.dropped).length} 条）｜赛果来源：${resultsPath}`
  );
  if (structuralSkipped)
    console.log(`（另有 ${structuralSkipped} 条结构性拒收候选无概率字段，不计入）`);
  if (n < 100)
    console.log(
      `⚠ 样本仅 ${n} 条：以下指标噪声很大，只能看方向，不足以据此调参（累计 100+ 条再下结论）`
    );
  console.log(
    `\nBrier 分数（越低越准）：判断p=${brier("pClaimed").toFixed(4)}｜采信p=${brier("pUsed").toFixed(4)}｜市场公允p=${brier("pMkt").toFixed(4)}`
  );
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

  // 模型锚分组（v1.17.0）：引用 model:// 模型证据的候选 vs 其余。
  // 模型大概率不比市场准（上游自述收盘赔率最强），模型锚是否真有增益只能由赛果回答：
  // 含锚组的等注 ROI / 实际命中长期跑输"其余"，或方向 Brier 上模型持续劣于市场公允 →
  // 收紧（MODEL_ANCHOR_CAP_PP 下调）或停用模型证据
  const modelS = samples.filter((s) => s.modelAnchor);
  if (modelS.length) {
    const others = samples.filter((s) => !s.modelAnchor);
    console.log(
      "\n模型锚分组（引用 model:// 模型证据的候选 vs 其余；模型锚单独 ≤4pp 保守红线，本组长期跑输就收紧或停用）："
    );
    for (const [label, list] of [["含模型锚", modelS], ["其余候选", others]]) {
      if (!list.length) {
        console.log(`  ${label}：n=0`);
        continue;
      }
      console.log(
        `  ${label}：n=${list.length} 实际命中 ${sum(list, (s) => s.hit)}（${hitRate(list)}）｜市场预期 ${sum(list, (s) => s.pMkt).toFixed(1)}｜采信预期 ${sum(list, (s) => s.pUsed).toFixed(1)}｜等注ROI ${roi(list)}`
      );
    }
    // 方向 Brier：模型 p（胜平负方向直取；让球方向按模型净胜球覆盖）vs 市场公允 vs 采信
    const modelPForPick = (s) => {
      const ma = s.modelAnchor;
      if (!ma?.pModel) return null;
      if (s.pool === "had") return ma.pModel[s.pick];
      if (!ma.hhadGrid) return null;
      return s.pick === "h" ? ma.hhadGrid.homeCover : s.pick === "d" ? ma.hhadGrid.push : ma.hhadGrid.awayCover;
    };
    const withP = modelS.filter((s) => modelPForPick(s) != null);
    if (withP.length) {
      const brierOf = (key, list) => sum(list, (s) => (s[key] - s.hit) ** 2) / list.length;
      const brierModel = sum(withP, (s) => (modelPForPick(s) - s.hit) ** 2) / withP.length;
      const brierMkt = brierOf("pMkt", withP);
      const brierUsed = brierOf("pUsed", withP);
      console.log(
        `  方向 Brier（n=${withP.length}）：模型 ${brierModel.toFixed(3)} vs 市场公允 ${brierMkt.toFixed(3)} vs 采信 ${brierUsed.toFixed(3)}` +
          `——模型持续劣于市场公允 = 模型锚没有真实增益，收紧或停用；模型优于市场且采信不劣化 = 才值得保留`
      );
    }
  }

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
      "  → 实际命中率长期低于预测命中率 = 采信p 仍然过度自信，调低 λ；组合间共用场次，命中并不独立。"
    );
  }

  // 弃盘侧对照：待筛查但未提交任何候选的场次（早停 / 无信号弃盘）。此前校准只看提交过的候选，
  // 早停的假阴性完全不可测——需 --matches 指向 fetch 写出的赛事数据文件才能统计
  if (!matchPaths.length) {
    console.log(
      "\n弃盘侧对照：未提供 --matches（fetch 写出的 sporttery-matches-<业务日>.json，可多次传入），无法统计早停 / 无信号弃盘场次的实际赛果。"
    );
  } else {
    console.log(
      "\n弃盘侧对照（待筛查但未提交任何候选的场次；冷门率 = 实际赛果 ≠ 收盘公允最高方向，检验早停 / 无信号弃盘是否过激）："
    );
    const ab = { n: 0, up: 0 };
    const sb = { n: 0, up: 0 };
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
        matched++;
        const upset = actual !== fav.dir;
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

// ---------------- review（临场复核，v1.27.0） ----------------

// 开球前 1~2 小时对已提交候选做临场复核：重拉官方赛单取当前报价，逐腿对比提交时的公允概率。
// 目标方向公允下降 ≥dropPp（默认 1.5pp）或让球线变动或未在售 → drop（作废，不补腿）。
// 这是 2026-12-23/27/28/29/30 连续 5 次早盘复核落空后的自动化落地：报告里写"待复核"
// 不等于完成复核，必须实际运行本命令并把结果记入实际投注台账的 preKickoffReviewStatus。
async function runReview() {
  const date = arg("--date", beijingDate());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date 需要 YYYY-MM-DD 格式（业务日）");
  const predPath = arg("--pred") ?? `./sporttery-predictions-${date}.json`;
  const outPath = arg("--out") ?? `./sporttery-review-${date}.json`;
  const dropPp = Math.max(0, num(arg("--drop-pp")) ?? PRE_KICKOFF_REVIEW_PP * 100);
  const devigMethod = arg("--devig", "shin") === "proportional" ? "proportional" : "shin";
  if (!fs.existsSync(predPath))
    die(`预测快照不存在：${predPath}（先运行 calc 生成，或用 --pred 指定）`);
  const snap = JSON.parse(fs.readFileSync(predPath, "utf8"));
  if (!snap || typeof snap !== "object" || !Array.isArray(snap.candidates))
    die(`预测快照格式不对：${predPath}（应由 calc 写出）`);
  if (snap.businessDate && snap.businessDate !== date)
    die(`预测快照业务日 ${snap.businessDate} 与 --date ${date} 不一致`);

  // 待复核腿 = 正式合格候选 + 每日回退腿（去重：同一腿以正式候选口径为准）
  const legs = [];
  const seen = new Set();
  const keyOf = (leg) => `${leg.matchNumStr}|${leg.pool}|${leg.pick}`;
  for (const c of snap.candidates) {
    if (c.status !== "合格" || c.dropped) continue;
    if (!c.matchNumStr || !["had", "hhad"].includes(c.pool) || !DIRS.includes(c.pick)) continue;
    seen.add(keyOf(c));
    legs.push({ ...c, origin: "formal" });
  }
  const daily = snap.daily && Array.isArray(snap.daily.legDetails) ? snap.daily : null;
  if (daily)
    for (const l of daily.legDetails) {
      if (!l.matchNumStr || !["had", "hhad"].includes(l.pool) || !DIRS.includes(l.pick)) continue;
      if (seen.has(keyOf(l))) continue;
      seen.add(keyOf(l));
      legs.push({ ...l, origin: `daily-${daily.tier}` });
    }
  if (!legs.length) {
    console.log("预测快照中没有待复核的合格候选或每日回退腿，无需临场复核。");
    return;
  }

  let live;
  try {
    live = await loadLiveSlate(date);
  } catch (e) {
    console.error(`错误：临场复核失败（实时赛单拉取失败）：${e?.message ?? e}`);
    console.error("复核没有完成——早盘票在台账中必须保持「未复核」，不得当作已满足入场条件。");
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        { reviewedAt: nowBeijing(), businessDate: date, status: "error", reason: String(e?.message ?? e), legs: [] },
        null,
        2
      ),
      "utf8"
    );
    process.exitCode = 1;
    return;
  }
  if (!live) {
    console.error(`错误：实时赛单缺少业务日 ${date}，无法复核。`);
    process.exitCode = 1;
    return;
  }

  const timestamp = (d, t) =>
    /^\d{4}-\d{2}-\d{2}$/.test(d ?? "") && /^(?:[01]\d|2[0-3]):[0-5]\d/.test(t ?? "")
      ? Date.parse(`${d}T${String(t).slice(0, 5)}+08:00`)
      : NaN;
  const now = Date.now();
  const reviewed = [];
  for (const leg of legs) {
    const match = live.matches.find((m) => live.keyOf(m.matchNumStr) === String(leg.matchNumStr));
    const row = {
      matchNumStr: leg.matchNumStr,
      pool: leg.pool,
      pick: leg.pick,
      origin: leg.origin,
      desc: leg.desc ?? `${leg.matchNumStr} ${leg.home ?? ""} vs ${leg.away ?? ""}`,
      oddsAt: leg.odds ?? null,
      fairAt: leg.pMkt ?? null,
      goalLineAt: leg.goalLine ?? null,
      kickoff: null,
      oddsNow: null,
      fairNow: null,
      fairDeltaPp: null,
      status: "warn",
      reason: null,
      early: false,
    };
    if (!match) {
      row.reason = "不在实时赛单（可能已开售结束或场次取消），按剔除处理前先人工确认";
      reviewed.push(row);
      continue;
    }
    const kickoffMs = timestamp(match.matchDate, match.matchTime);
    row.kickoff = Number.isFinite(kickoffMs) ? new Date(kickoffMs + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16) : null;
    if (Number.isFinite(kickoffMs) && now >= kickoffMs) {
      row.reason = "已开赛，无法复核（复核必须在开球前完成）";
      reviewed.push(row);
      continue;
    }
    if (Number.isFinite(kickoffMs) && kickoffMs - now > 2 * 3600 * 1000) row.early = true;
    const quote = match[leg.pool];
    const goalLineNow = leg.pool === "hhad" ? num(quote?.goalLine) : null;
    row.goalLineNow = goalLineNow;
    const oddsNow = num(quote?.[leg.pick]);
    row.oddsNow = oddsNow;
    if (!quote || (leg.pool === "hhad" && !Number.isInteger(goalLineNow)) || !oddsNow || oddsNow <= 1) {
      row.reason = "该玩法未在售或无固定奖金报价，无法执行 → 按剔除处理";
      row.status = "drop";
      reviewed.push(row);
      continue;
    }
    if (leg.pool === "hhad" && row.goalLineAt != null && goalLineNow !== num(row.goalLineAt)) {
      row.reason = `让球线变动（${row.goalLineAt} → ${goalLineNow}），提交时依据的盘口已不存在 → 作废`;
      row.status = "drop";
      reviewed.push(row);
      continue;
    }
    const fairNow = poolFair(quote, devigMethod);
    row.fairNow = fairNow ? fairNow[leg.pick] : null;
    if (!fairNow || row.fairAt == null) {
      row.reason = "报价不全或快照缺少提交时公允概率，无法计算公允变动 → 人工复核";
      reviewed.push(row);
      continue;
    }
    row.fairDeltaPp = Number(((row.fairNow - row.fairAt) * 100).toFixed(1));
    if (row.fairDeltaPp <= -dropPp) {
      row.reason = `目标方向公允 ${pct(row.fairAt, 2)} → ${pct(row.fairNow, 2)}（${row.fairDeltaPp}pp）跌破 ${dropPp}pp 剔除线 → 作废，不补腿`;
      row.status = "drop";
    } else {
      row.status = "pass";
      row.reason = `公允 ${row.fairDeltaPp >= 0 ? "+" : ""}${row.fairDeltaPp}pp，未破 ${dropPp}pp 剔除线${row.early ? "；早于建议复核窗口，临场请再复核" : ""}`;
    }
    reviewed.push(row);
  }

  const summary = {
    total: reviewed.length,
    pass: reviewed.filter((r) => r.status === "pass").length,
    drop: reviewed.filter((r) => r.status === "drop").length,
    warn: reviewed.filter((r) => r.status === "warn").length,
  };
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        reviewedAt: nowBeijing(),
        businessDate: date,
        predPath: path.basename(predPath),
        devig: devigMethod,
        dropPp,
        summary,
        legs: reviewed,
        // 实际投注台账必填字段（教训 2026-12-30）：早盘买入的票若未完成复核，结算前必须显示未复核
        ledgerFields: {
          preKickoffReviewStatus: summary.drop ? "dropped" : summary.warn ? "needs-attention" : "passed",
          reviewedAt: nowBeijing(),
          dropCondition: `目标方向公允较提交下降 ≥${dropPp}pp 或让球线变动或未在售即作废`,
        },
      },
      null,
      2
    ),
    "utf8"
  );

  console.log(
    `== 临场复核（${date}｜快照 ${path.basename(predPath)}｜剔除线 ${dropPp}pp｜${devigMethod === "shin" ? "Shin" : "比例"}去水） ==`
  );
  for (const r of reviewed) {
    const icon = r.status === "pass" ? "✅" : r.status === "drop" ? "⛔" : "⚠️";
    const dirLabel = { h: "胜", d: "平", a: "负" }[r.pick];
    const poolLabel = r.pool === "had" ? "胜平负" : `让球(${r.goalLineNow ?? r.goalLineAt ?? "?"})`;
    console.log(
      `${icon} ${r.matchNumStr} ${poolLabel}${dirLabel} [${r.origin}] ` +
        `奖金 ${r.oddsAt ?? "?"} → ${r.oddsNow ?? "?"}｜公允 ${r.fairAt != null ? pct(r.fairAt, 2) : "?"} → ${r.fairNow != null ? pct(r.fairNow, 2) : "?"}` +
        `${r.fairDeltaPp != null ? `（${r.fairDeltaPp >= 0 ? "+" : ""}${r.fairDeltaPp}pp）` : ""}｜开球 ${r.kickoff ?? "?"}${r.early ? "（早于复核窗口）" : ""}`
    );
    console.log(`   ${r.reason}`);
  }
  console.log(`\n复核结果：通过 ${summary.pass}｜作废 ${summary.drop}｜待人工 ${summary.warn}（已写入 ${outPath}）`);
  if (summary.drop)
    console.log(
      "⛔ 触发剔除线的腿一律作废：不得执行、不得补腿、不改票；剩余腿无法成串就按弃盘处理。"
    );
  console.log(
    "台账要求：实际票必须记录 preKickoffReviewStatus（passed/dropped/needs-attention/未复核）与复核时间；" +
      "未完成复核的早盘票结算前必须标「未复核」，不得把早盘静态报价当作已通过临场确认。"
  );
  if (summary.drop) process.exitCode = 2;
}

// ---------------- main ----------------

const cmd = process.argv[2];
const failAsync = (e) => {
  console.error(`错误：${e?.message ?? e}`);
  process.exitCode = 1;
};
if (cmd === "fetch") {
  fetchMatches().catch(failAsync);
} else if (cmd === "model") {
  runModel().catch(failAsync);
} else if (cmd === "calc") {
  runCalc().catch(failAsync);
} else if (cmd === "results") {
  fetchResults().catch(failAsync);
} else if (cmd === "review") {
  runReview().catch(failAsync);
} else if (cmd === "calibrate") {
  runCalibrate();
} else if (cmd === "lessons") {
  runLessons();
} else {
  console.log(
    "用法（fetch / calc 支持 --mode daily-required|strict，默认 daily-required）：\n" +
      "  node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE] [--no-history] [--show-skipped] [--devig shin|proportional] [--shrink 0.7] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-ev 0.08] [--fav-min-ev 0.04] [--fav-min-fair 0.6]\n" +
      "  node sporttery_2c1.mjs model --data FILE [--date YYYY-MM-DD] [--out FILE] [--divergence-pp 8] [--doctor] [--devig shin|proportional]\n" +
      "      （俱乐部泊松模型锚：分歧筛查 + 净胜球参考 + 受限[数据]类证据；--doctor 检查 Python 与映射表）\n" +
      "  node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08] [--shrink 0.7] [--devig shin|proportional] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16] [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-hit 0.18] [--max-show 8] [--max-total N] [--show-gap] [--no-save] [--pred-out FILE] [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off] [--open-grace-days 1] [--model FILE]\n" +
      "  node sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE] [--matches FILE]\n" +
      "  node sporttery_2c1.mjs review [--date YYYY-MM-DD] [--pred FILE] [--out FILE] [--drop-pp 1.5] [--devig shin|proportional]\n" +
      "      （临场复核：开球前 1~2 小时重拉官方赛单，目标方向公允下降 ≥1.5pp / 让球线变动 / 未在售 → 作废不补腿）\n" +
      "  node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE [--matches FILE ...]\n" +
      "  node sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]\n" +
      "  （calc 开头校验 lessons 写入的读取回执，可用 --receipt FILE / --lessons-dir DIR 指定路径）"
  );
  process.exit(cmd ? 1 : 0);
}
