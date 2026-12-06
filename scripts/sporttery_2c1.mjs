#!/usr/bin/env node
// 竞彩足球 2串1 · 正EV + 凯利仓位 工具脚本
//
// fetch: 从竞彩网官方 API 抓取指定业务日的可售赛事（固定奖金数据）
// calc : 按"每场EV>+8%、不同联赛、凯利仓位减半"三条铁律评估候选、生成 2串1 组合
//
// 用法:
//   node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE]
//   node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08]
//       [--shrink 0.7] [--dev-cap 20] [--dev-ladder 8,12,16] [--hhad-cap weak|medium|strong] [--min-hit 0.18]

import fs from "node:fs";

const API_URL =
  "https://webapi.sporttery.cn/gateway/uniform/football/getMatchCalculatorV1.qry?channel=c";
const TZ = "Asia/Shanghai";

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
const pct = (x, d = 2) => `${(x * 100).toFixed(d)}%`;

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function nowBeijing() {
  return new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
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

// ---------------- 跨模型一致性常量 ----------------
// 证据档位 → 固定偏离（pp）：模型只贴标签，数值由脚本映射（--dev-ladder 可调）
const DEFAULT_DEV_LADDER_PP = { weak: 8, medium: 12, strong: 16 };
const CLAIMS = ["none", "weak", "medium", "strong"];
const TIER_RANK = { none: 0, weak: 1, medium: 2, strong: 3 };

function parseLadder(raw) {
  if (raw == null) return null;
  const parts = String(raw).split(/[,，]/).map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x) || x < 0))
    die("--dev-ladder 需要 3 个非负数（weak,medium，strong，单位 pp），如 8,12,16");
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

// evidence 条目归一化：推荐字符串格式 "[官方]/[媒体]/[数据] YYYY-MM-DD 一句话事实"
// 也兼容对象 {src, date, text}。返回 {src(official/media/data/null), date(YYYY-MM-DD|null), text}
const EVIDENCE_SRC_MAP = { 官方: "official", 媒体: "media", 数据: "data" };
function normEvidence(e) {
  if (e == null) return [];
  const arr = Array.isArray(e) ? e : [e];
  return arr
    .map((x) => {
      if (x && typeof x === "object") {
        const raw = String(x.src ?? x.source ?? "").trim();
        const date = String(x.date ?? "").match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
        const text = String(x.text ?? "").trim();
        if (!raw && !text && !date) return null;
        const src =
          EVIDENCE_SRC_MAP[raw] ??
          (/official/i.test(raw) ? "official" : raw ? "media" : null);
        return { src, date, text: text || `[${raw}] ${date ?? ""}`.trim() };
      }
      const s = String(x).trim();
      if (!s) return null;
      const pm = s.match(/^\[(官方|媒体|数据)\]\s*/);
      const rest = pm ? s.slice(pm[0].length) : s;
      const date = rest.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
      return { src: pm ? EVIDENCE_SRC_MAP[pm[1]] : null, date, text: s };
    })
    .filter(Boolean);
}

// ---------------- fetch ----------------

async function fetchMatches() {
  const res = await fetch(API_URL, {
    headers: { "User-Agent": "Mozilla/5.0 (sporttery-2c1 skill)" },
  });
  if (!res.ok) die(`竞彩网 API 请求失败：HTTP ${res.status}`);
  const payload = await res.json();
  if (!payload?.success || payload?.errorCode !== "0")
    die(`竞彩网 API 返回异常：${payload?.errorMessage ?? "未知错误"}`);

  const days = payload.value.matchInfoList ?? [];
  const date = arg("--date", beijingToday());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date 需要 YYYY-MM-DD 格式");

  const day = days.find((d) => d.businessDate === date);
  if (!day) {
    console.error(
      `业务日 ${date} 无可售赛事。API 返回的业务日：${days
        .map((d) => d.businessDate)
        .join("、") || "无"}`
    );
    process.exit(1);
  }

  const raw = day.subMatchList ?? [];
  const matches = raw
    .filter((m) => m.matchStatus === "Selling")
    .map((m) => {
      // 按方向保留价格：某方向缺价不再整池丢弃
      const pool = (src) =>
        src
          ? {
              h: num(src.h),
              d: num(src.d),
              a: num(src.a),
              singleH: src.hf === "1",
              singleD: src.df === "1",
              singleA: src.af === "1",
              goalLine: num(src.goalLine) ?? null,
            }
          : null;
      const had = pool(m.had);
      const hhad = pool(m.hhad);
      const hasPrice = (o) => o && [o.h, o.d, o.a].some((x) => x != null);
      return {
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
      };
    });

  const out = {
    fetchedAt: nowBeijing(),
    businessDate: day.businessDate,
    source: API_URL,
    matches,
  };

  const outFile =
    arg("--out") ?? `./sporttery-matches-${day.businessDate}.json`;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), "utf8");

  console.log(`抓取时间：${out.fetchedAt}（北京时间）`);
  console.log(`业务日：${out.businessDate}｜可售赛事：${matches.length} 场`);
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
      "单关"
  );
  const fmt = (x) => (x == null ? "-" : x.toFixed(2));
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
    const deep = m.hhad && Math.abs(m.hhad.goalLine) >= 3 ? "⚠深盘" : "";
    let singles = "";
    if (m.had) {
      if (m.had.singleH) singles += "胜";
      if (m.had.singleD) singles += "平";
      if (m.had.singleA) singles += "负";
    }
    console.log(
      m.matchNumStr.padEnd(9) +
        m.matchTime.padEnd(7) +
        m.league.padEnd(7) +
        teams.padEnd(24) +
        hadText.padEnd(20) +
        line.padEnd(6) +
        hhadText.padEnd(20) +
        (singles || "无") +
        deep
    );
  }
  const deepCount = matches.filter(
    (m) => m.hhad && m.hhad.goalLine != null && Math.abs(m.hhad.goalLine) >= 3
  ).length;
  console.log(
    `\n说明：让球线绝对值≥3 的深盘场次已标 ⚠（基础规则默认排除，共 ${deepCount} 场）。`
  );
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

function runCalc() {
  const dataPath = arg("--data");
  const picksPath = arg("--picks");
  if (!dataPath || !picksPath)
    die("calc 需要 --data <matches.json> 和 --picks <picks.json>");
  const data = loadJson(dataPath, "赛事数据");
  const input = loadJson(picksPath, "候选");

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
  const minHit = Number(arg("--min-hit", input.minHit ?? 0.18));
  if (!Number.isFinite(minHit) || minHit < 0 || minHit > 1)
    die("--min-hit 必须在 0~1 之间");
  const maxShow = Number(arg("--max-show", input.maxShow ?? 8));
  if (!Number.isInteger(maxShow) || maxShow < 1) die("--max-show 必须为正整数");
  const maxTotalRaw = arg("--max-total");
  const maxTotal = maxTotalRaw == null ? null : Number(maxTotalRaw);
  if (maxTotal !== null && (!Number.isFinite(maxTotal) || maxTotal <= 0))
    die("--max-total 必须为正数（元）");
  // 跨模型一致性参数：证据档位表（CLI > 输入 JSON > 默认值）
  const ladderPp =
    parseLadder(arg("--dev-ladder")) ?? parseJsonLadder(input.devLadder);
  const ladder = {
    weak: ladderPp.weak / 100,
    medium: ladderPp.medium / 100,
    strong: ladderPp.strong / 100,
  };
  // 让球盘档位封顶：让球线与让球水位是市场为强弱差专门定价的产物，strong 只适用于胜平负盘
  const hhadCapClaim = String(
    arg("--hhad-cap", input.hhadCap ?? "medium")
  ).toLowerCase();
  if (!["weak", "medium", "strong"].includes(hhadCapClaim))
    die("--hhad-cap 只支持 weak/medium/strong");
  const gapTable = [];
  let legacyCount = 0;
  let conflictCount = 0;
  let downgradeCount = 0;

  const byNum = new Map(data.matches.map((m) => [m.matchNumStr, m]));
  const picks = input.picks ?? [];
  // 候选池结构：让球盘过度集中 = "追逐高赔缺口"的结构性偏差（2026-12-07 复盘教训）
  const poolSub = { had: 0, hhad: 0 };
  for (const p of picks)
    if (p.pool === "had" || p.pool === "hhad") poolSub[p.pool]++;
  const poolTotal = poolSub.had + poolSub.hhad;
  const poolConcWarn =
    poolSub.hhad >= 3 && poolTotal > 0 && poolSub.hhad / poolTotal > 2 / 3;
  if (!picks.length) die("picks 为空：至少提供 1 条候选");

  const evaluated = [];
  const rejected = [];
  const records = [];
  for (const p of picks) {
    const m = byNum.get(p.matchNumStr);
    if (!m) {
      rejected.push({ raw: p, reason: "编号在赛事数据中不存在" });
      continue;
    }
    // 基础规则：深盘场次强制弃盘（纪律进脚本）
    const deepLine = m.hhad?.goalLine;
    if (deepLine != null && Math.abs(deepLine) >= 3) {
      rejected.push({
        raw: p,
        match: m,
        reason: `基础规则：深盘（让球 ${deepLine}，|让球|≥3），弃盘`,
      });
      continue;
    }
    // 已开赛的场次无法出票
    const kickoffMs = Date.parse(`${m.matchDate}T${m.matchTime || "00:00"}+08:00`);
    if (Number.isFinite(kickoffMs) && Date.now() >= kickoffMs) {
      rejected.push({
        raw: p,
        match: m,
        reason: `已开赛（北京时间 ${m.matchDate} ${m.matchTime}），弃盘`,
      });
      continue;
    }
    // 方向缺口表数据：全部玩法方向过 EV 铁线所需偏离（确定性计算，供模型核对可行性）
    const gapRows = [];
    for (const poolKey of ["had", "hhad"]) {
      const pl = m[poolKey];
      if (!pl) continue;
      const gOuts = ["h", "d", "a"]
        .map((k) => num(pl[k]))
        .filter((x) => x && x > 1);
      if (gOuts.length < 2) continue;
      const gMargin = gOuts.reduce((a, o) => a + 1 / o, 0);
      for (const dir of ["h", "d", "a"]) {
        const o = num(pl[dir]);
        if (!o || o <= 1) continue;
        const gPmkt = 1 / o / gMargin;
        const devNeed = Math.max(0, ((1 + minEv) / o - gPmkt) / shrink);
        gapRows.push({ pool: poolKey, dir, odds: o, devNeed });
      }
    }
    gapRows.sort((a, b) => a.devNeed - b.devNeed);
    gapTable.push({ matchNumStr: m.matchNumStr, rows: gapRows });
    if (!["had", "hhad"].includes(p.pool)) {
      rejected.push({ raw: p, reason: "pool 必须是 had 或 hhad" });
      continue;
    }
    const pool = m[p.pool];
    const odds = num(pool?.[p.pick]);
    if (!odds || odds <= 1) {
      rejected.push({ raw: p, reason: "该玩法此方向无固定奖金数据" });
      continue;
    }
    // 去水公允概率：p_mkt = (1/O) / Σ(1/O_all)
    const outs = ["h", "d", "a"]
      .map((k) => num(pool?.[k]))
      .filter((x) => x && x > 1);
    if (outs.length < 2) {
      rejected.push({ raw: p, reason: "该玩法固定奖金数据不足，无法去水计算公允概率" });
      continue;
    }
    const margin = outs.reduce((a, o) => a + 1 / o, 0);
    const pMkt = 1 / odds / margin;
    if (!p.reason || !String(p.reason).trim()) {
      rejected.push({ raw: p, reason: "缺少 reason：每场候选必须写明判断理由" });
      continue;
    }
    // 判断 p 的来源：claim 证据档位（跨模型一致）或旧版自由 prob（兼容期）
    let prob, dev, claim = null, format, evidence = null;
    let downgradeFrom = null, downgradeWhy = null;
    if (p.claim != null) {
      claim = String(p.claim).toLowerCase();
      if (!CLAIMS.includes(claim)) {
        rejected.push({ raw: p, reason: `claim 必须是 ${CLAIMS.join("/")}` });
        continue;
      }
      if (p.prob != null) conflictCount++;
      const evItems = normEvidence(p.evidence);
      const needEv = { weak: 1, medium: 1, strong: 2 }[claim] ?? 0;
      if (evItems.length < needEv) {
        rejected.push({
          raw: p,
          reason: `claim=${claim} 需要至少 ${needEv} 条 evidence 证据（写明来源与日期），当前 ${evItems.length} 条`,
        });
        continue;
      }
      // 铁律：让球盘档位封顶——让球线与水位已专门定价强弱差，公开强弱差情报通常已被线吸收
      if (p.pool === "hhad" && TIER_RANK[claim] > TIER_RANK[hhadCapClaim]) {
        rejected.push({
          raw: p,
          reason: `让球盘档位封顶 ${hhadCapClaim}，不接受 ${claim}：让球线与让球水位是市场为强弱差专门定价的产物，伤停/停赛/轮换等公开强弱差情报通常已被线吸收，在让球盘上贴 ${claim} 等于与最精细的定价工具对赌。请回胜平负盘核对方向，或按 ${hhadCapClaim} 档重新提交`,
        });
        continue;
      }
      // strong 硬门槛（脚本校验）：≥1 条 [官方] 信源且日期不早于盘口抓取日；
      // 纯媒体多源转载 / 官方公告早于盘口（已被定价）→ 自动降级 medium
      if (claim === "strong") {
        const fetchDate =
          typeof data.fetchedAt === "string" ? data.fetchedAt.slice(0, 10) : null;
        const officialItems = evItems.filter((i) => i.src === "official");
        if (!officialItems.length) {
          downgradeFrom = "strong";
          downgradeWhy =
            "无 [官方] 信源：媒体转载/多源一致属证据完整度，不是边际，市场通常已完全定价";
        } else if (fetchDate == null) {
          downgradeFrom = "strong";
          downgradeWhy = "数据文件缺 fetchedAt，无法核对官方证据是否晚于盘口抓取";
        } else if (!officialItems.some((i) => i.date)) {
          downgradeFrom = "strong";
          downgradeWhy =
            "官方信源未写日期（需 [官方] YYYY-MM-DD 一句话格式），无法核对新鲜度";
        } else if (!officialItems.some((i) => i.date >= fetchDate)) {
          downgradeFrom = "strong";
          downgradeWhy = `官方信源日期早于盘口抓取日 ${fetchDate}（已被市场定价）`;
        }
        if (downgradeFrom) {
          claim = "medium";
          downgradeCount++;
        }
      }
      dev = claim === "none" ? 0 : ladder[claim];
      prob = pMkt + dev;
      evidence = evItems.map((i) => i.text);
      format = "claim";
    } else if (p.prob != null) {
      prob = Number(p.prob);
      if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) {
        rejected.push({ raw: p, reason: "prob 必须是 0~1 之间的真实胜率估计" });
        continue;
      }
      dev = prob - pMkt;
      // 让球盘封顶同样约束旧格式，防止绕过
      if (p.pool === "hhad" && dev > ladder[hhadCapClaim] + 1e-9) {
        rejected.push({
          raw: p,
          reason: `旧版 prob 在让球盘上的偏离 +${(dev * 100).toFixed(1)}pp 超过 hhad 封顶（${hhadCapClaim}=${ladderPp[hhadCapClaim]}pp）：让球线已专门定价强弱差，请回胜平负盘核对方向`,
        });
        continue;
      }
      format = "legacy";
      legacyCount++;
    } else {
      rejected.push({
        raw: p,
        reason: "缺少 claim 证据档位（none/weak/medium/strong）；旧版 prob 格式仍兼容但不再推荐",
      });
      continue;
    }
    const pUsed = pMkt + shrink * dev;
    const evClaimed = prob * odds - 1;
    const ev = pUsed * odds - 1;
    const kelly = (odds * pUsed - 1) / (odds - 1);
    const tier = tierOf(kelly);
    const pickLabel = { h: "胜", d: "平", a: "负" }[p.pick];
    const poolLabel = p.pool === "had" ? "胜平负" : `让球(${pool.goalLine})`;
    const desc = `${m.matchNumStr} ${m.home} vs ${m.away} ${poolLabel}${pickLabel} @${odds.toFixed(2)}`;
    const reason = String(p.reason).trim();
    const pMin = Math.min(1, (1 + minEv) / odds);
    const claimWord =
      format === "claim"
        ? claim === "none"
          ? "档位none=0pp（无信息增量 → EV 恒为负水位，确定性弃盘）"
          : `档位${claim}=${ladderPp[claim]}pp`
        : `你主张${(dev * 100).toFixed(1)}pp`;
    const record = {
      matchNumStr: p.matchNumStr,
      desc,
      league: m.league,
      pool: p.pool,
      pick: p.pick,
      goalLine: p.pool === "hhad" ? (num(pool.goalLine) ?? 0) : null,
      odds,
      pMkt,
      pClaimed: prob,
      pUsed,
      dev,
      evClaimed,
      ev,
      kelly,
      tierLabel: tier.label,
      status: "合格",
      format,
      claim,
      claimDowngradedFrom: downgradeFrom,
      downgradeWhy,
      evidence,
    };
    if (Math.abs(dev) > devCap) {
      record.status = "弃盘";
      record.rejectReason = `偏离公允概率 ${(dev * 100).toFixed(1)}pp 超过硬上限 ±${devCapPp}pp，拒收`;
      rejected.push({ raw: p, match: m, reason: record.rejectReason });
    } else if (ev <= minEv) {
      const devNeedPp = Math.max(0, ((pMin - pMkt) / shrink) * 100);
      record.status = "弃盘";
      record.rejectReason = `采信p后 EV=${pct(ev)} 未过 +${minEv * 100}% 铁线（主张EV=${pct(evClaimed)}，公允 ${pct(pMkt)}，需采信p≥${pct(pMin)}，即偏离≥${devNeedPp.toFixed(1)}pp、${claimWord}），弃盘`;
      rejected.push({ raw: p, match: m, reason: record.rejectReason });
    } else if (tier.pct === 0) {
      record.status = "弃盘";
      record.rejectReason = `采信p后 凯利=${pct(kelly)} <5% → 「不玩」，弃盘`;
      rejected.push({ raw: p, match: m, reason: record.rejectReason });
    } else {
      evaluated.push({
        match: m,
        pool: p.pool,
        pick: p.pick,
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
        pMin,
        format,
        claim,
        claimDowngradedFrom: downgradeFrom,
        downgradeWhy,
      });
    }
    records.push(record);
  }

  console.log(`银行库 B：${bankroll} 元｜串关腿数：${legs}｜EV 铁线：+${minEv * 100}%`);
  console.log(`赛事业务日：${data.businessDate}｜抓取时间：${data.fetchedAt}`);
  const fetchedMs = Date.parse(String(data.fetchedAt).replace(" ", "T") + "+08:00");
  if (Number.isFinite(fetchedMs) && Date.now() - fetchedMs > 2 * 3600 * 1000) {
    const ageH = ((Date.now() - fetchedMs) / 3600000).toFixed(1);
    console.log(`⚠ 距抓取已 ${ageH} 小时，固定奖金可能已漂移，出票前请重新 fetch 核对`);
  }
  console.log(
    `证据档位→偏离：weak +${ladderPp.weak}pp / medium +${ladderPp.medium}pp / strong +${ladderPp.strong}pp`
  );
  console.log(
    `让球盘档位封顶：hhad ≤ ${hhadCapClaim}(${ladderPp[hhadCapClaim]}pp)，strong 仅适用于胜平负盘`
  );
  if (poolConcWarn)
    console.log(
      `⚠ 候选结构偏差：${poolSub.hhad}/${poolTotal} 条候选押在让球盘。让球线是市场为强弱差专门定价的工具，高赔让球方向往往只是 EV 缺口最小、而不是证据最强的地方——回胜平负盘核对证据是否真的指向结果概率（2026-12-07 复盘教训）`
    );
  if (legacyCount)
    console.log(
      `⚠ ${legacyCount} 条候选使用旧版自由 prob 格式：数值因模型而异，跨模型一致性差，请迁移到 claim 档位制（见 SKILL.md Step 4）`
    );
  if (conflictCount)
    console.log(
      `⚠ ${conflictCount} 条候选同时提供 claim 与 prob：已按 claim 档位执行，prob 被忽略`
    );
  if (downgradeCount)
    console.log(
      `⚠ ${downgradeCount} 条 strong 候选未过「官方+新鲜」校验，已自动降级 medium：信源多=证据完整度，不是边际（详见单场评估行内标注）`
    );
  if (ladderPp.strong > devCapPp)
    console.log(
      `⚠ strong 档 ${ladderPp.strong}pp 超过偏离硬上限 ${devCapPp}pp，strong 档候选将被全部拒收`
    );
  console.log();

  if (gapTable.length) {
    console.log(
      "== 方向缺口表（各玩法方向过 EV 铁线所需偏离；仅供核对可行性，方向必须由证据决定） =="
    );
    for (const g of gapTable) {
      const rows = g.rows
        .map((r) => `${r.pool} ${r.dir} ≥${(r.devNeed * 100).toFixed(1)}pp`)
        .join(" ｜ ");
      const feas = g.rows.filter((r) => {
        const capPp =
          r.pool === "hhad" ? ladderPp[hhadCapClaim] : ladderPp.strong;
        return r.devNeed <= capPp && r.devNeed <= devCap;
      });
      console.log(`🧭 ${g.matchNumStr}：${rows}`);
      console.log(
        `   档位制内可行方向（had≤strong ${ladderPp.strong}pp、hhad≤${hhadCapClaim} ${ladderPp[hhadCapClaim]}pp、dev-cap=${devCapPp}pp）${feas.length}/${g.rows.length}` +
          (feas.length
            ? `：${feas.map((r) => `${r.pool} ${r.dir}`).join("、")}`
            : " ——本场无方向能过 EV 铁线，claim 直接给 none 弃盘")
      );
    }
    console.log();
  }
  console.log(
    `== 单场候选评估（采信p = 公允 + λ×偏离，λ=${shrink}；EV/凯利/仓位一律按采信p计算） ==`
  );
  for (const e of evaluated) {
    const singleStake = stakeOf(e.tier.pct, bankroll);
    const devStr =
      e.format === "claim"
        ? `档位${e.claim}`
        : `${e.dev >= 0 ? "+" : ""}${(e.dev * 100).toFixed(1)}pp`;
    const dgNote = e.claimDowngradedFrom
      ? `｜⚠ ${e.claimDowngradedFrom}已降级${e.claim}：${e.downgradeWhy}`
      : "";
    console.log(
      `✅ ${e.desc}｜公允=${pct(e.pMkt)}(水位${e.margin.toFixed(3)}) 判断p=${pct(e.prob, 1)}(${devStr}) ` +
        `采信p=${pct(e.pUsed, 1)} EV=${pct(e.ev)}(主张${pct(e.evClaimed)}) 凯利=${pct(e.kelly)} → ${e.tier.label} ${e.tier.pct}%` +
        `${singleStake >= 2 ? `（约${singleStake}元/单关参考）` : "（单关金额不足2元）"}；EV铁线需采信p≥${pct(e.pMin)}${dgNote}`
    );
    console.log(`   理由：${e.reason}`);
  }
  for (const r of rejected) {
    console.log(
      `⛔ ${r.raw?.matchNumStr ?? r.match?.matchNumStr ?? "?"}｜${r.reason}`
    );
  }
  console.log();

  const combos = [];
  const sameLeagueSkipped = [];
  let underfunded = 0;
  let belowHit = 0;
  const k = evaluated.length;
  const pickIdx = (n, size, start, acc, push) => {
    if (acc.length === size) return push(acc);
    for (let i = start; i < n; i++) pickIdx(n, size, i + 1, [...acc, i], push);
  };
  pickIdx(k, legs, 0, [], (idxs) => {
    const legsSel = idxs.map((i) => evaluated[i]);
    const ms = new Set(legsSel.map((l) => l.match.matchNumStr));
    if (ms.size !== legs) return; // 同一场比赛不能串自己
    const leagues = new Set(legsSel.map((l) => l.league));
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
    const kelly = (O * P - 1) / (O - 1);
    const tier = tierOf(kelly);
    let pctValue = Math.min(tier.pct / 2, PCT_CAP_PARLAY); // 铁律三：凯利仓位减半
    const stake = stakeOf(pctValue, bankroll);
    const sameArch = legsSel.every(
      (l) => l.pool === legsSel[0].pool && l.pick === legsSel[0].pick
    );
    if (stake >= 2)
      combos.push({ legsSel, O, P, ev, kelly, tier, pctValue, stake, sameArch });
    else underfunded++;
  });

  console.log(
    `== 2串1 组合（按采信p计算；已自动执行：EV>+${minEv * 100}%、跨联赛、命中率≥${pct(minHit, 0)}、凯利减半、2元取整） ==`
  );
  if (!combos.length) {
    console.log(
      "无合格组合。候选不足、同联赛、命中率过低、仓位不足 2 元，或判断的边际经收缩后站不住，都会导致空结果——弃盘本身就是纪律。"
    );
    if (shrink < 1)
      console.log(
        `提示：当前 λ=${shrink}。可用 --shrink 1 对比未收缩视角；是否调整 λ 应由 calibrate 的校准数据决定，不要为了出单而放松参数。`
      );
  } else {
    combos.sort((a, b) => b.ev - a.ev);
    let shown = combos;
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
    // ⭐ 双维度：EV 前二 + 命中率第一（在展示范围内取，保证星标可见）
    const visible = shown.slice(0, maxShow);
    const evTop = visible.slice(0, 2);
    let hitTop = null;
    for (const c of visible) if (!hitTop || c.P > hitTop.P) hitTop = c;
    const starred = new Set([...evTop, hitTop].filter(Boolean));
    visible.forEach((c) => {
      const ret = Math.round(c.stake * c.O * 100) / 100;
      console.log(
        `${starred.has(c) ? "⭐" : "  "} ${c.legsSel.map((l) => l.desc).join(" 串 ")}`
      );
      console.log(
        `     综合奖金=${c.O.toFixed(2)} 串关命中率=${pct(c.P, 1)} 串关EV=${pct(c.ev)} 串关凯利=${pct(c.kelly)}` +
          ` → ${c.tier.label}半仓 ${c.pctValue}% = ${c.stake} 元｜理论返还 ${ret} 元｜最坏亏损 ${c.stake} 元`
      );
      if (c.sameArch)
        console.log(
          `     ⚠ 两腿为同玩法同方向（同构盘口），市场误读会一起错，请复核`
        );
    });
    const totalStake = shown.reduce((a, c) => a + c.stake, 0);
    console.log(
      `\n以上组合若全部执行共需 ${totalStake} 元（银行库 ${bankroll} 元）｜⭐ = EV 前二 + 命中率第一`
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
  if (underfunded)
    console.log(
      `（另有 ${underfunded} 个组合因金额不足 2 元被剔除；银行库 0.5% 不足 2 元说明 B 偏小，建议 ≥400 元）`
    );
  if (sameLeagueSkipped.length) {
    console.log(`\n同联赛组合已被铁律一剔除 ${sameLeagueSkipped.length} 个：`);
    sameLeagueSkipped.slice(0, 5).forEach((s) => console.log(`   - ${s}`));
  }
  if (!hasFlag("--no-save")) {
    const predOut =
      arg("--pred-out") ?? `./sporttery-predictions-${data.businessDate}.json`;
    fs.writeFileSync(
      predOut,
      JSON.stringify(
        {
          fetchedAt: nowBeijing(),
          businessDate: data.businessDate,
          shrink,
          devCapPp,
          minEv,
          mode: "claim-ladder",
          devLadderPp: ladderPp,
          hhadCap: hhadCapClaim,
          poolSubmissions: poolSub,
          poolConcentrationWarning: poolConcWarn,
          candidates: records,
          combos: combos.map((c) => ({
            legs: c.legsSel.map((l) => l.match.matchNumStr),
            desc: c.legsSel.map((l) => l.desc).join(" 串 "),
            oddsCombined: c.O,
            probCombined: c.P,
            ev: c.ev,
            kelly: c.kelly,
            stakePct: c.pctValue,
            stake: c.stake,
            sameArch: c.sameArch,
          })),
        },
        null,
        2
      ),
      "utf8"
    );
    console.log(
      `\n预测快照已写入：${predOut}（含全部候选的判断/采信概率，复盘校准用）`
    );
  }
  console.log(
    "\n提示：只执行 ⭐ 推荐组合或你自己复核过的组合；金额必须为 2 元整数倍；本结果不构成投注建议。"
  );
}

// ---------------- calibrate ----------------

function runCalibrate() {
  const predPaths = [];
  for (let i = 0; i < process.argv.length - 1; i++) {
    if (process.argv[i] === "--pred" && process.argv[i + 1])
      predPaths.push(process.argv[i + 1]);
  }
  const resultsPath = arg("--results");
  if (!predPaths.length || !resultsPath)
    die("calibrate 需要 --pred <预测快照.json>（可多次传入）和 --results <赛果.json>");
  const resultsDoc = loadJson(resultsPath, "赛果");
  const samples = [];
  let usedFiles = 0;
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
    for (const c of doc.candidates ?? []) {
      if (!Number.isFinite(c.pUsed) || !Number.isFinite(c.pMkt)) {
        console.log(`⚠ ${doc.businessDate} ${c.matchNumStr ?? "?"}：快照缺少概率字段，跳过`);
        continue;
      }
      const r = dayResults[c.matchNumStr];
      if (!r?.score) continue;
      const m = String(r.score).match(/^\s*(\d+)\s*[-:]\s*(\d+)\s*$/);
      if (!m) {
        console.log(`⚠ 比分无法解析：${doc.businessDate} ${c.matchNumStr} "${r.score}"`);
        continue;
      }
      const hg = Number(m[1]);
      const ag = Number(m[2]);
      let actual;
      if (c.pool === "had") {
        actual = hg > ag ? "h" : hg === ag ? "d" : "a";
      } else {
        const adj = hg + Number(c.goalLine ?? 0);
        actual = adj > ag ? "h" : adj === ag ? "d" : "a";
      }
      samples.push({ ...c, actual, hit: actual === c.pick ? 1 : 0 });
    }
  }
  if (!samples.length) {
    console.log(
      "没有可校准的样本：赛果文件需包含对应业务日与场次编号的比分（score: \"主-客\"）。"
    );
    return;
  }
  const n = samples.length;
  const brier = (key) =>
    samples.reduce((a, s) => a + (s[key] - s.hit) ** 2, 0) / n;
  const roi = (list) =>
    list.length
      ? `${((list.reduce((a, s) => a + s.hit * s.odds - 1, 0) / list.length) * 100).toFixed(1)}%`
      : "n/a";

  console.log(`样本：${n} 条（来自 ${usedFiles} 个预测快照）｜赛果来源：${resultsPath}`);
  console.log(
    `Brier 分数（越低越准）：判断p=${brier("pClaimed").toFixed(4)}｜采信p=${brier("pUsed").toFixed(4)}｜市场公允p=${brier("pMkt").toFixed(4)}`
  );
  const mk = brier("pMkt");
  const mu = brier("pUsed");
  if (mu < mk)
    console.log(
      `→ 判断优于市场基准（Brier 低 ${(100 * (mk - mu)).toFixed(2)}pp）：可考虑调高 λ`
    );
  else
    console.log(
      `→ 判断不及市场基准（Brier 高 ${(100 * (mu - mk)).toFixed(2)}pp）：应调低 λ 或收敛偏离`
    );

  console.log("\n校准分桶（按采信p）：预测概率 vs 实际命中率");
  const edges = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.001];
  for (let i = 0; i < edges.length - 1; i++) {
    const g = samples.filter((s) => s.pUsed >= edges[i] && s.pUsed < edges[i + 1]);
    if (!g.length) continue;
    const avgP = g.reduce((a, s) => a + s.pUsed, 0) / g.length;
    const hit = g.reduce((a, s) => a + s.hit, 0) / g.length;
    console.log(
      `  ${pct(edges[i], 0)}–${pct(edges[i + 1], 0)}: n=${String(g.length).padEnd(3)} 平均p=${pct(avgP, 1).padEnd(7)} 实际=${pct(hit, 1)}`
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
    const b = (key) => g.reduce((a, s) => a + (s[key] - s.hit) ** 2, 0) / g.length;
    console.log(
      `  |偏离| ${pct(devEdges[i], 0)}–${pct(devEdges[i + 1], 0)}: n=${String(g.length).padEnd(3)} ` +
        `判断Brier=${b("pClaimed").toFixed(3)} 市场=${b("pMkt").toFixed(3)} ` +
        (b("pClaimed") < b("pMkt") ? "✅判断更准" : "❌市场更准")
    );
  }

  console.log(
    `\n等注单关 ROI 假设（每条候选 1 单位，非实际串关）：全部候选=${roi(samples)}｜铁律合格=${roi(samples.filter((s) => s.status === "合格"))}`
  );
  const hadS = samples.filter((s) => s.pool === "had");
  const hhadS = samples.filter((s) => s.pool === "hhad");
  console.log(
    `分池等注 ROI：had=${roi(hadS)}（n=${hadS.length}）｜hhad=${roi(hhadS)}（n=${hhadS.length}）`
  );
  console.log(
    "→ hhad 长期跑输 had 就说明让球盘候选是「追逐高赔缺口」而非真边际，把候选结构往胜平负盘收缩。"
  );
  console.log(
    "\n说明：样本量小时统计意义有限，累计 100+ 条再下结论；把结论写进「历史教训」，用于调整 --shrink 与 --dev-cap。"
  );
}

// ---------------- main ----------------

const cmd = process.argv[2];
if (cmd === "fetch") {
  fetchMatches().catch((e) => die(e.message));
} else if (cmd === "calc") {
  runCalc();
} else if (cmd === "calibrate") {
  runCalibrate();
} else {
  console.log(
    "用法:\n" +
      "  node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE]\n" +
      "  node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.08] [--shrink 0.7] [--dev-cap 20] [--dev-ladder 8,12,16] [--hhad-cap weak|medium|strong] [--min-hit 0.18] [--max-show 8] [--max-total N] [--no-save]\n" +
      "  node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE"
  );
  process.exit(cmd ? 1 : 0);
}
