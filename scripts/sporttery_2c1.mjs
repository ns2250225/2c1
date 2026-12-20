#!/usr/bin/env node
// 竞彩足球 2串1 · 正EV + 凯利仓位 工具脚本
//
// fetch: 从竞彩网官方 API 抓取指定业务日的可售赛事（固定奖金数据）
// calc : 按"每场EV>+5%、不同联赛、凯利仓位减半"三条铁律评估候选、生成 2串1 组合；
//        合格组合默认按 价值×命中率（EV×P）平衡排序——纯 EV 排序会漂向高赔率长射，
//        纯命中率排序会漂向超低赔率白给票（两个极端都被实际反馈验证过）；--sort hit/ev 可切换单一口径
//        护栏：单腿赔率 ≤ --max-leg-odds（默认 3.0）、组合命中率 ∈
//        [--min-combined-prob, --max-combined-prob]（默认 20%~40%，3串1 下限 10%）
//        默认"每天必出"——严格规则无合格组合时自动放水出单（命中率最高者，可为负EV，
//        最小仓位、逐条标注放松了哪些规则）；--strict 恢复纯纪律模式（无合格组合→今日弃盘）
//
// 用法:
//   node sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE]
//   node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.05]
//        [--sort balanced|hit|ev] [--max-leg-odds 3] [--min-combined-prob 0.2] [--max-combined-prob 0.4] [--strict]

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
      const had =
        num(m.had?.h) && num(m.had?.d) && num(m.had?.a)
          ? {
              h: num(m.had.h),
              d: num(m.had.d),
              a: num(m.had.a),
              singleH: m.had.hf === "1",
              singleD: m.had.df === "1",
              singleA: m.had.af === "1",
            }
          : null;
      const hhad =
        num(m.hhad?.h) && num(m.hhad?.d) && num(m.hhad?.a)
          ? {
              goalLine: num(m.hhad.goalLine) ?? 0,
              h: num(m.hhad.h),
              d: num(m.hhad.d),
              a: num(m.hhad.a),
            }
          : null;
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
        had,
        hhad,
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
  for (const m of matches) {
    const teams = `${m.home} vs ${m.away}`;
    const hadText = m.had
      ? `${m.had.h.toFixed(2)}/${m.had.d.toFixed(2)}/${m.had.a.toFixed(2)}`
      : "-";
    const hhadText = m.hhad
      ? `${m.hhad.h.toFixed(2)}/${m.hhad.d.toFixed(2)}/${m.hhad.a.toFixed(2)}`
      : "-";
    const line = m.hhad ? `${m.hhad.goalLine > 0 ? "+" : ""}${m.hhad.goalLine}` : "-";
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
    (m) => m.hhad && Math.abs(m.hhad.goalLine) >= 3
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
  const minEv = Number(arg("--min-ev", 0.05));
  // 收缩与硬上限：判断 p 只采信 λ 倍偏离，EV/凯利/仓位一律用采信概率计算
  const shrink = Number(arg("--shrink", input.shrink ?? 0.5));
  if (!Number.isFinite(shrink) || shrink < 0 || shrink > 1)
    die("--shrink 必须在 0~1 之间（1 = 关闭收缩）");
  const devCapPp = Number(arg("--dev-cap", input.devCapPp ?? 15));
  if (!Number.isFinite(devCapPp) || devCapPp <= 0)
    die("--dev-cap 必须为正数（百分点）");
  const devCap = devCapPp / 100;
  // 运行模式：默认"每天必出"（无合格组合→放水出单）；--strict 恢复纯纪律（无合格组合→弃盘）
  const strict = hasFlag("--strict");
  // 组合选择：默认 价值×命中率（EV×P）平衡排序——纯 EV 排序会漂向高赔率长射，
  // 纯命中率排序会漂向超低赔率白给票（实测两头都被抱怨过）；EV×P 在合格集合内有内点最优
  const sortMode = arg("--sort", input.sort ?? "balanced");
  if (!["balanced", "hit", "ev"].includes(sortMode))
    die("--sort 只支持 balanced（价值×命中率，默认）、hit（纯命中率优先）或 ev（纯 EV，旧行为）");
  // 护栏防长射：单腿赔率上限、组合命中率下限（超限的合格组合不进推荐，全部被滤光时兜底输出命中率最高者）
  const maxLegOdds = Number(arg("--max-leg-odds", input.maxLegOdds ?? 3.0));
  if (!Number.isFinite(maxLegOdds) || maxLegOdds <= 1)
    die("--max-leg-odds 必须大于 1（单腿赔率上限）");
  const minProb = Number(
    arg("--min-combined-prob", input.minCombinedProb ?? (legs === 3 ? 0.1 : 0.2))
  );
  if (!Number.isFinite(minProb) || minProb <= 0 || minProb >= 1)
    die("--min-combined-prob 必须在 0~1 之间（组合命中率下限）");
  // 命中率上限：剔除"两场大热门白给票"（命中率过高 ↔ 综合奖金过低），与下限构成推荐区
  const maxProb = Number(arg("--max-combined-prob", input.maxCombinedProb ?? 0.4));
  if (!Number.isFinite(maxProb) || maxProb <= 0 || maxProb >= 1)
    die("--max-combined-prob 必须在 0~1 之间（组合命中率上限）");
  if (minProb >= maxProb)
    die("--min-combined-prob 必须小于 --max-combined-prob（命中率推荐区上下限）");
  // 显式传入护栏参数 = 硬性要求（全部被滤光时不兜底）；默认护栏才是建议性的（可兜底 rescue）
  const guardrailsCustomized =
    process.argv.includes("--max-leg-odds") ||
    process.argv.includes("--min-combined-prob") ||
    process.argv.includes("--max-combined-prob") ||
    input.maxLegOdds !== undefined ||
    input.minCombinedProb !== undefined ||
    input.maxCombinedProb !== undefined;

  const byNum = new Map(data.matches.map((m) => [m.matchNumStr, m]));
  const picks = input.picks ?? [];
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
    const prob = Number(p.prob);
    if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) {
      rejected.push({ raw: p, reason: "prob 必须是 0~1 之间的真实胜率估计" });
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
    const dev = prob - pMkt;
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
    // 该方向是否可单关（仅胜平负有官方单关标记，单关兜底用）
    const singleOk =
      p.pool === "had"
        ? { h: m.had.singleH, d: m.had.singleD, a: m.had.singleA }[p.pick] === "1"
        : false;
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
      singleOk,
      status: "合格",
    };
    if (Math.abs(dev) > devCap) {
      record.status = "弃盘";
      record.rejectReason = `偏离公允概率 ${(dev * 100).toFixed(1)}pp 超过硬上限 ±${devCapPp}pp，拒收`;
      rejected.push({ raw: p, match: m, reason: record.rejectReason });
    } else if (ev <= minEv) {
      record.status = "弃盘";
      record.rejectReason = `采信p后 EV=${pct(ev)} 未过 +${minEv * 100}% 铁线（主张EV=${pct(evClaimed)}，公允 ${pct(pMkt)}，需采信p≥${pct(pMin)}），弃盘`;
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
      });
    }
    records.push(record);
  }

  console.log(`银行库 B：${bankroll} 元｜串关腿数：${legs}｜EV 铁线：+${minEv * 100}%`);
  console.log(`赛事业务日：${data.businessDate}｜抓取时间：${data.fetchedAt}`);
  console.log(
    `运行模式：${strict ? "严格纪律 --strict（无合格组合→今日弃盘）" : "每天必出（无合格组合→放水出单，最小仓位；--strict 可关闭）"}`
  );
  const sortLabel =
    sortMode === "ev"
      ? "按串关 EV 排序（--sort ev，旧行为）"
      : sortMode === "hit"
        ? "按串关命中率优先（--sort hit）"
        : "按 价值×命中率 平衡排序（EV×P，--sort balanced）";
  console.log(
    `组合选择：${sortLabel}｜护栏：单腿赔率≤${maxLegOdds}、组合命中率 ${pct(minProb, 0)}~${pct(maxProb, 0)}`
  );
  console.log();

  console.log(
    `== 单场候选评估（采信p = 公允 + λ×偏离，λ=${shrink}；EV/凯利/仓位一律按采信p计算） ==`
  );
  for (const e of evaluated) {
    const singleStake = stakeOf(e.tier.pct, bankroll);
    const devStr = `${e.dev >= 0 ? "+" : ""}${(e.dev * 100).toFixed(1)}pp`;
    console.log(
      `✅ ${e.desc}｜公允=${pct(e.pMkt)}(水位${e.margin.toFixed(3)}) 判断p=${pct(e.prob, 1)}(${devStr}) ` +
        `采信p=${pct(e.pUsed, 1)} EV=${pct(e.ev)}(主张${pct(e.evClaimed)}) 凯利=${pct(e.kelly)} → ${e.tier.label} ${e.tier.pct}%` +
        `${singleStake >= 2 ? `（约${singleStake}元/单关参考）` : "（单关金额不足2元）"}；EV铁线需采信p≥${pct(e.pMin)}`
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
  let overOddsCombos = 0; // 单腿赔率超护栏被剔除的合格组合数
  let underProbCombos = 0; // 组合命中率低于下限被剔除的合格组合数
  let overProbCombos = 0; // 组合命中率高于上限（白给票）被剔除的合格组合数
  let guardBest = null; // 护栏全滤光时的兜底：离命中率推荐区最近的超护栏合格组合
  // 离命中率推荐区 [minProb, maxProb] 的距离（rescue 兜底选"最接近推荐区"的组合）
  const bandDist = (p) => (p < minProb ? minProb - p : p > maxProb ? p - maxProb : 0);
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
    const ev = P * O - 1;
    const kelly = (O * P - 1) / (O - 1);
    const tier = tierOf(kelly);
    let pctValue = Math.min(tier.pct / 2, PCT_CAP_PARLAY); // 铁律三：凯利仓位减半
    const stake = stakeOf(pctValue, bankroll);
    if (stake >= 2) {
      const combo = { legsSel, O, P, ev, kelly, tier, pctValue, stake };
      const overOdds = legsSel.some((l) => l.odds > maxLegOdds);
      const outOfBand = P < minProb || P > maxProb;
      if (overOdds) overOddsCombos++;
      else if (P > maxProb) overProbCombos++;
      else if (P < minProb) underProbCombos++;
      else combos.push(combo);
      // 超护栏合格组合仍留档：全部被滤光时兜底输出离推荐区最近者（优于放水单）
      if (overOdds || outOfBand) {
        if (!guardBest) guardBest = combo;
        else {
          const d = bandDist(P);
          const dBest = bandDist(guardBest.P);
          if (d < dBest || (d === dBest && ev > guardBest.ev)) guardBest = combo;
        }
      }
    } else underfunded++;
  });

  // 护栏兜底：默认护栏下合格组合全部超护栏时，输出其中命中率最高者并如实标注
  // （它仍是铁律合格的正EV组合，按纪律优于放水单，因此不触发强制单；
  //   显式调过护栏参数则视为硬性要求，不兜底）
  let rescued = false;
  if (!combos.length && guardBest && !guardrailsCustomized) {
    combos.push({ ...guardBest, rescued: true });
    rescued = true;
  }

  // ---- 每天必出：严格规则无合格组合时的强制回退（--strict 关闭） ----
  // 回退池 = 全部数据合法的候选（含被铁律拒收者）；偏离超 ±devCap 的判断截断到上限参与计算，
  // 防止靠编造超高概率凑单；EV 铁线与凯利表门槛放水忽略；仓位压到最小娱乐仓。
  let forced = null;
  let forcedPoolSize = 0;
  if (!combos.length && !strict) {
    const pool = records
      .map((r) => {
        const clamped = Math.abs(r.dev) > devCap;
        const devC = clamped ? Math.sign(r.dev) * devCap : r.dev;
        const pUsedF = r.pMkt + shrink * devC;
        const evF = pUsedF * r.odds - 1;
        const kellyF = (r.odds * pUsedF - 1) / (r.odds - 1);
        const failNotes = [];
        if (clamped)
          failNotes.push(
            `判断偏离 ${(r.dev * 100).toFixed(1)}pp 超 ±${devCapPp}pp 上限，已截断为 ${(devC * 100).toFixed(1)}pp 参与计算`
          );
        if (evF <= minEv)
          failNotes.push(`EV ${pct(evF)} 未过 +${minEv * 100}% 铁线（放水保留）`);
        if (tierOf(kellyF).pct === 0)
          failNotes.push(`凯利 ${pct(kellyF)} <5%「不玩」档（放水保留）`);
        if (!failNotes.length)
          failNotes.push("通过全部单场铁律（仅因组合条件不满足进入强制单）");
        return {
          ...r,
          devClamped: devC,
          pUsedF,
          evF,
          kellyF,
          relaxed: clamped || evF <= minEv || tierOf(kellyF).pct === 0,
          failNotes,
        };
      })
      .sort((a, b) => b.evF - a.evF);
    forcedPoolSize = pool.length;

    const comboFrom = (idxs, allowSameLeague) => {
      const legsSel = idxs.map((i) => pool[i]);
      const ms = new Set(legsSel.map((l) => l.matchNumStr));
      if (ms.size !== legsSel.length) return null; // 同一场比赛不能串自己（不放松）
      const leagues = new Set(legsSel.map((l) => l.league));
      if (!allowSameLeague && leagues.size !== legsSel.length) return null;
      const O = legsSel.reduce((a, l) => a * l.odds, 1);
      const P = legsSel.reduce((a, l) => a * l.pUsedF, 1);
      return {
        legsSel,
        O,
        P,
        ev: P * O - 1,
        kelly: (O * P - 1) / (O - 1),
        sameLeague: leagues.size !== legsSel.length,
      };
    };
    // 放水单是娱乐仓：按命中率最高选取（并列比 EV），不再按 EV 排序——
    // EV"最高"的放水单往往只是赔率最高的长射，命中率最差
    const bestParlay = (allowSameLeague) => {
      let best = null;
      const rec = (start, acc) => {
        if (acc.length === legs) {
          const c = comboFrom(acc, allowSameLeague);
          if (c && (!best || c.P > best.P || (c.P === best.P && c.ev > best.ev))) best = c;
          return;
        }
        for (let i = start; i < pool.length; i++) rec(i + 1, [...acc, i]);
      };
      rec(0, []);
      return best;
    };
    // 兜底顺序：a 跨联赛 2串1 → b 同联赛 2串1（违反铁律一，最后手段）→ c 单关
    const parlay = bestParlay(false) ?? bestParlay(true);
    if (parlay) {
      const pctValue = 0.25; // 强制单固定最小仓位（娱乐档减半），不走凯利表（负凯利会被归「不玩」）
      forced = {
        type: "parlay",
        ...parlay,
        pctValue,
        stake: Math.max(2, roundDownEven((pctValue / 100) * bankroll)),
      };
    } else {
      const singleCand = pool
        .filter((r) => r.singleOk)
        .sort((a, b) => b.pUsedF - a.pUsedF || b.evF - a.evF)[0]; // 命中率最高的可单关候选（娱乐仓求稳）
      if (singleCand) {
        const pctValue = 0.5;
        forced = {
          type: "single",
          legsSel: [singleCand],
          O: singleCand.odds,
          P: singleCand.pUsedF,
          ev: singleCand.evF,
          kelly: singleCand.kellyF,
          sameLeague: false,
          pctValue,
          stake: Math.max(2, roundDownEven((pctValue / 100) * bankroll)),
        };
      }
    }
  }

  console.log(
    `== 2串1 组合（按采信p计算；已自动执行：EV>+${minEv * 100}%、跨联赛、命中率 ${pct(minProb, 0)}~${pct(maxProb, 0)}、单腿≤${maxLegOdds}、凯利减半、2元取整） ==`
  );
  if (!combos.length && forced) {
    console.log("严格规则下无合格组合（候选不足、同联赛、仓位不足 2 元、护栏过滤，或判断的边际经收缩后站不住）。");
    console.log();
  } else if (!combos.length) {
    console.log(
      "无合格组合。候选不足、同联赛、仓位不足 2 元、护栏过滤（可调 --max-leg-odds/--min-combined-prob），或判断的边际经收缩后站不住，都会导致空结果——弃盘本身就是纪律。"
    );
    if (!strict)
      console.log(
        "每天必出模式已尝试放水回退仍无法出单（候选不足、全部集中在同一场、均不可单关，或数据非法）——今日确实无单可出，如实弃盘。"
      );
    if (shrink < 1)
      console.log(
        `提示：当前 λ=${shrink}。可用 --shrink 1 对比未收缩视角；是否调整 λ 应由 calibrate 的校准数据决定，不要为了出单而放松参数。`
      );
  } else {
    if (rescued)
      console.log(
        "⚠ 护栏兜底：合格组合全部超出护栏（单腿赔率或组合命中率超限），以下为其中离命中率推荐区最近者——它仍是铁律合格的正EV组合，优于放水单，但建议按娱乐仓对待。\n"
      );
    if (sortMode === "ev") combos.sort((a, b) => b.ev - a.ev);
    else if (sortMode === "hit") combos.sort((a, b) => b.P - a.P || b.ev - a.ev);
    else combos.sort((a, b) => b.ev * b.P - a.ev * a.P || b.P - a.P);
    combos.forEach((c, i) => {
      const legsText = c.legsSel.map((l) => l.desc).join(" 串 ");
      const ret = Math.round(c.stake * c.O * 100) / 100;
      const scoreText =
        sortMode === "balanced" ? ` 评分(EV×命中)=${(c.ev * c.P).toFixed(4)}` : "";
      console.log(
        `${i < 3 ? "⭐" : "  "} ${legsText}`
      );
      console.log(
        `     综合奖金=${c.O.toFixed(2)} 串关命中率=${pct(c.P, 1)} 串关EV=${pct(c.ev)} 串关凯利=${pct(c.kelly)}${scoreText}` +
          ` → ${c.tier.label}半仓 ${c.pctValue}% = ${c.stake} 元｜理论返还 ${ret} 元｜最坏亏损 ${c.stake} 元`
      );
    });
    const dropped = underfunded;
    if (dropped)
      console.log(`（另有 ${dropped} 个组合因金额不足 2 元被剔除；银行库 0.5% 不足 2 元说明 B 偏小，建议 ≥400 元）`);
    const guardDropped = overOddsCombos + underProbCombos + overProbCombos;
    if (guardDropped)
      console.log(
        `（护栏剔除合格组合 ${guardDropped} 个：单腿赔率超 ${maxLegOdds} 的 ${overOddsCombos} 个、命中率低于 ${pct(minProb, 0)} 的 ${underProbCombos} 个、高于 ${pct(maxProb, 0)} 的 ${overProbCombos} 个）`
      );
  }
  if (forced) {
    const legsText = forced.legsSel
      .map((l) => l.desc)
      .join(forced.type === "parlay" ? " 串 " : " + ");
    const ret = Math.round(forced.stake * forced.O * 100) / 100;
    console.log(
      `== ⚠ 今日强制出单（每天必出模式：严格规则下无合格组合，已放水；回退池 ${forcedPoolSize} 条候选） ==`
    );
    console.log(`⚠ ${legsText}`);
    console.log(
      `     综合奖金=${forced.O.toFixed(2)} ${forced.type === "parlay" ? "串关命中率" : "命中率"}=${pct(forced.P, 1)} ${forced.type === "parlay" ? "串关EV" : "单关EV"}=${pct(forced.ev)} 凯利=${pct(forced.kelly)}` +
        ` → 强制最小仓位 ${forced.pctValue}% = ${forced.stake} 元｜理论返还 ${ret} 元｜最坏亏损 ${forced.stake} 元`
    );
    console.log(`   选取规则：回退池按命中率最高选取（娱乐仓求稳，并列比 EV），不再按 EV 排序`);
    console.log(`   放水说明：`);
    if (forced.type === "single")
      console.log(
        `     - 2串1 原料不足（可用候选少于 ${legs} 场或无法跨场组合），单关兜底（仅官方开放单关的方向）`
      );
    if (forced.sameLeague)
      console.log(`     - 组合来自同一联赛（违反铁律一，最后手段）`);
    for (const l of forced.legsSel)
      l.failNotes.forEach((n) => console.log(`     - ${l.desc}：${n}`));
    console.log();
  }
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
          mode: forced ? "forced" : "normal",
          strict,
          shrink,
          devCapPp,
          minEv,
          sort: sortMode,
          maxLegOdds,
          minCombinedProb: minProb,
          maxCombinedProb: maxProb,
          candidates: records,
          combos: [
            ...combos.map((c) => ({
              legs: c.legsSel.map((l) => l.match.matchNumStr),
              desc: c.legsSel.map((l) => l.desc).join(" 串 "),
              oddsCombined: c.O,
              probCombined: c.P,
              ev: c.ev,
              kelly: c.kelly,
              stakePct: c.pctValue,
              stake: c.stake,
              guardrailRescued: !!c.rescued,
              forced: false,
            })),
            ...(forced
              ? [
                  {
                    legs: forced.legsSel.map((l) => l.matchNumStr),
                    desc: forced.legsSel
                      .map((l) => l.desc)
                      .join(forced.type === "parlay" ? " 串 " : " + "),
                    oddsCombined: forced.O,
                    probCombined: forced.P,
                    ev: forced.ev,
                    kelly: forced.kelly,
                    stakePct: forced.pctValue,
                    stake: forced.stake,
                    type: forced.type,
                    forced: true,
                    relaxNotes: [
                      ...(forced.sameLeague
                        ? ["组合来自同一联赛（违反铁律一，最后手段）"]
                        : []),
                      ...(forced.type === "single" ? ["2串1 原料不足，单关兜底"] : []),
                      ...forced.legsSel.flatMap((l) =>
                        l.failNotes.map((n) => `${l.desc}：${n}`)
                      ),
                    ],
                  },
                ]
              : []),
          ],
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
  if (forced) {
    const anyRelaxed = forced.legsSel.some((l) => l.relaxed);
    const anyNegative = forced.ev <= 0 || forced.legsSel.some((l) => l.evF <= 0);
    const tail = "想要严格纪律请加 --strict。";
    if (anyNegative)
      console.log(
        "⚠ 放水提示：本单 EV 为负（长期期望为亏），仅为满足每日出单的娱乐仓，不建议加注；" +
          tail
      );
    else if (anyRelaxed || forced.sameLeague)
      console.log(
        "⚠ 放水提示：本单未通过全部铁律（见放水说明），期望弱于标准 ⭐ 串关，仅为满足每日出单的最小仓位娱乐仓，不建议加注；" +
          tail
      );
    else
      console.log(
        "⚠ 兜底提示：本单为结构性兜底（单关或同联赛组合），并非标准跨联赛正EV串关；" + tail
      );
  }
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
      samples.push({ ...c, mode: doc.mode ?? "normal", actual, hit: actual === c.pick ? 1 : 0 });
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

  console.log("\n按赔率分桶（检验高赔率长射是否在亏钱）：");
  const oddsEdges = [1, 1.5, 2, 2.5, 3, 4, Infinity];
  for (let i = 0; i < oddsEdges.length - 1; i++) {
    const g = samples.filter((s) => s.odds >= oddsEdges[i] && s.odds < oddsEdges[i + 1]);
    if (!g.length) continue;
    const hit = g.reduce((a, s) => a + s.hit, 0) / g.length;
    const label = `${oddsEdges[i]}–${oddsEdges[i + 1] === Infinity ? "+" : oddsEdges[i + 1]}`;
    console.log(
      `  ${label.padEnd(8)} n=${String(g.length).padEnd(3)} 命中=${pct(hit, 1).padEnd(7)} 等注ROI=${roi(g)}`
    );
  }

  console.log(
    `\n等注单关 ROI 假设（每条候选 1 单位，非实际串关）：全部候选=${roi(samples)}｜铁律合格=${roi(samples.filter((s) => s.status === "合格"))}`
  );
  if (samples.some((s) => s.mode === "forced"))
    console.log(
      `按运行模式分组：normal（严格日）=${roi(samples.filter((s) => s.mode === "normal"))}｜forced（放水日，检验强制单是否在亏钱）=${roi(samples.filter((s) => s.mode === "forced"))}`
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
      "  node sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N [--legs 2|3] [--min-ev 0.05]\n" +
      "        [--sort balanced|hit|ev] [--max-leg-odds 3] [--min-combined-prob 0.2] [--max-combined-prob 0.4] [--shrink 0.5] [--dev-cap 15] [--strict] [--no-save]\n" +
      "    （合格组合默认按 价值×命中率 平衡排序，护栏：单腿≤3.0、命中率 20%~40%；每天必出：无合格组合时放水出单；--strict 恢复纯纪律模式）\n" +
      "  node sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE"
  );
  process.exit(cmd ? 1 : 0);
}
