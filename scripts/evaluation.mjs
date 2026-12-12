import { SNAPSHOT_TTL_MS, beijingTimestamp, horizonOf, timestamp, validDate } from './analysis_guards.mjs';

const outcomes = new Set(['h', 'd', 'a']);
const probability = (value) => typeof value === 'number' && value >= 0 && value <= 1;
const price = (value) => typeof value === 'number' && Number.isFinite(value) && value > 1;
const normalize = (value) => typeof value === 'string' ? value.trim().normalize('NFKC') : '';
const idOf = (value) => value?.matchId == null || value.matchId === '' ? null : String(value.matchId);
const gameKey = (day, row) => JSON.stringify([day, idOf(row) ?? row.matchNumStr]);
const optionKey = (day, row) => JSON.stringify([gameKey(day, row), row.pool, row.goalLine ?? null, row.pick]);
const pct = (value) => `${(value * 100).toFixed(1)}%`;
const mean = (values) => values.reduce((total, value) => total + value, 0) / values.length;

export function outcomeOf(score, pool, line) {
  const parts = /^(\d{1,2})[-:](\d{1,2})$/.exec(String(score ?? '').trim());
  if (!parts || pool !== 'had' && (pool !== 'hhad' || !Number.isInteger(line))) return null;
  const difference = Number(parts[1]) - Number(parts[2]) + (pool === 'hhad' ? line : 0);
  return difference > 0 ? 'h' : difference < 0 ? 'a' : 'd';
}

export function resultIndex(entries) {
  const byId = new Map();
  for (const row of Object.values(entries ?? {})) {
    const id = idOf(row);
    if (id) byId.set(id, byId.has(id) ? null : row);
  }
  return (leg, { requireId = false } = {}) => {
    const id = idOf(leg);
    const byNumber = Object.hasOwn(entries ?? {}, leg.matchNumStr) ? entries[leg.matchNumStr] : null;
    if (id && idOf(byNumber) && id !== idOf(byNumber) || id && byId.has(id) && !byId.get(id)) return { status: 'identity-conflict' };
    const exact = byId.get(id);
    const row = exact ?? byNumber;
    if (!row) return { status: 'missing' };
    const expectedTeams = [normalize(leg.home), normalize(leg.away)];
    const actualTeams = [normalize(row.home), normalize(row.away)];
    if (!exact && (requireId || !expectedTeams.every((team, index) => team && team === actualTeams[index]))) return { status: 'identity-unknown' };
    if (row.status === 'void' || row.cancelled === true) return { status: 'void', row };
    if (row.status && row.status !== 'settled' || !outcomeOf(row.score, 'had')) return { status: 'pending', row };
    return { status: 'settled', row };
  };
}

function preMatch(leg, quote, decision, official, formal) {
  const kickoff = timestamp(leg.kickoffAt);
  const officialKickoff = timestamp(official?.kickoffAt);
  const closes = formal ? timestamp(leg.closesAt) : leg.closesAt == null ? kickoff : timestamp(leg.closesAt);
  if (!(quote <= decision && decision < Math.min(kickoff, closes)) || (Number.isFinite(officialKickoff) && decision >= officialKickoff)) return false;
  const checked = timestamp(leg.saleRecheckedAt);
  return !formal || decision - quote < SNAPSHOT_TTL_MS && quote <= checked && checked <= decision;
}

function keepEarliest(map, key, item) {
  const current = map.get(key);
  if (!current || item.quote < current.quote || item.quote === current.quote && item.tie < current.tie) map.set(key, item);
}

function scoreForecasts(rows, field) {
  const values = rows.filter((row) => probability(row[field]) && probability(row.market));
  if (!values.length) return null;
  const buckets = new Map();
  for (const item of values) {
    const bin = Math.min(9, Math.floor(item[field] * 10));
    const bucket = buckets.get(bin) ?? [];
    bucket.push(item);
    buckets.set(bin, bucket);
  }
  return {
    count: values.length,
    brier: mean(values.map((item) => (item[field] - item.hit) ** 2)),
    benchmark: mean(values.map((item) => (item.market - item.hit) ** 2)),
    buckets: [...buckets.entries()].sort(([left], [right]) => left - right).map(([bin, group]) =>
      ({ bin, count: group.length, predicted: mean(group.map((item) => item[field])), observed: mean(group.map((item) => item.hit)) })),
  };
}

function comboStatus(combo, lookup, quote, decision, formal) {
  const legs = combo.legDetails;
  if (!Array.isArray(legs) || ![2, 3].includes(legs.length) || legs.some((leg) => !idOf(leg) || !outcomes.has(leg.pick)) ||
      new Set(legs.map(idOf)).size !== legs.length || !probability(combo.probCombined) || !price(combo.oddsCombined) ||
      legs.some((leg) => !price(leg.odds) || typeof leg.matchNumStr !== 'string' || !outcomeOf('0-0', leg.pool, leg.goalLine)) ||
      Math.abs(legs.reduce((product, leg) => product * leg.odds, 1) - combo.oddsCombined) > 1e-8) return { status: 'invalid-combo' };
  const results = legs.map((leg) => lookup(leg, { requireId: formal }));
  if (legs.some((leg, index) => !preMatch(leg, quote, decision, results[index].row, formal))) return { status: 'invalid-time' };
  for (const status of ['identity-conflict', 'identity-unknown', 'void', 'missing', 'pending']) {
    if (results.some((result) => result.status === status)) return { status };
  }
  const hit = legs.every((leg, index) => outcomeOf(results[index].row.score, leg.pool, leg.goalLine) === leg.pick) ? 1 : 0;
  return { status: 'settled', hit };
}

function clusterRange(rows) {
  const groups = new Map();
  for (const { day, net, stake } of rows) {
    const group = groups.get(day) ?? { net: 0, stake: 0 };
    group.net += net;
    group.stake += stake;
    groups.set(day, group);
  }
  if (groups.size < 20) return '';
  const totalStake = rows.reduce((sum, row) => sum + row.stake, 0);
  const roi = rows.reduce((sum, row) => sum + row.net, 0) / totalStake;
  const squares = [...groups.values()].reduce((sum, group) => sum + (group.net - roi * group.stake) ** 2, 0);
  const margin = 1.96 * Math.sqrt(groups.size / (groups.size - 1) * squares) / totalStake;
  return `｜按业务日聚类的近似 95% 区间 ${pct(roi - margin)} 至 ${pct(roi + margin)}（${groups.size} 天）`;
}

function drawdown(rows) {
  const dates = new Map();
  for (const row of rows) dates.set(row.day, (dates.get(row.day) ?? 0) + row.net);
  let pnl = 0;
  let high = 0;
  let largest = 0;
  for (const day of [...dates.keys()].sort()) {
    pnl += dates.get(day);
    high = Math.max(high, pnl);
    largest = Math.max(largest, high - pnl);
  }
  return largest;
}

export function calibrate({ predictions, results, archives = [], orders = [], journal = [], closingFair }) {
  const output = [];
  const samples = new Map();
  const study = new Map();
  const decisions = new Map();
  const official = new Map();
  const officialConflicts = new Set();
  const screens = new Map();
  const unavailable = new Map();
  const downgrades = new Map();
  let unverifiedLegacy = 0;
  let recommendationConflicts = 0;
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const statuses = (map) => [...map].sort().map(([key, count]) => `${key}=${count}`).join('、') || '无';

  for (const decision of journal) {
    if (!decision?.id) continue;
    if (official.has(decision.id) && JSON.stringify(official.get(decision.id)) !== JSON.stringify(decision)) officialConflicts.add(decision.id);
    else official.set(decision.id, decision);
  }
  const sources = [...predictions, ...[...official.values()].filter((decision) => !officialConflicts.has(decision.id)).map((decision) =>
    ({ businessDate: decision.businessDate, runs: [{ ...decision, decisionId: decision.id, candidates: [], screening: [] }] }))];
  for (const doc of sources) {
    const day = doc.businessDate;
    if (!validDate(day)) continue;
    const lookup = resultIndex(results?.[day]);
    for (const run of Array.isArray(doc.runs) && doc.runs.length ? doc.runs : [doc]) {
      if (run.businessDate && run.businessDate !== day) continue;
      const cutoff = timestamp(run.quoteObservedAt ?? doc.quoteObservedAt);
      const decision = timestamp(run.decisionAt ?? doc.decisionAt);
      const verified = run.policy?.version === '1.15.0' && Boolean(run.snapshotHash) && cutoff <= decision;
      if (!verified) {
        unverifiedLegacy += (run.candidates ?? []).length + (run.combos ?? []).length;
        continue;
      }
      const submitted = new Set((run.candidates ?? []).filter((row) => idOf(row)).map(idOf));
      for (const row of run.screening ?? []) {
        const horizon = horizonOf(timestamp(row.kickoffAt), cutoff);
        const result = lookup(row);
        if (!horizon || !preMatch(row, cutoff, decision, result.row, false) || !idOf(row)) continue;
        const key = JSON.stringify([gameKey(day, row), horizon]);
        const stage = row.stage ?? 'unknown';
        keepEarliest(screens, key, { horizon, quote: cutoff, stage, submitted: submitted.has(idOf(row)), result,
          tie: JSON.stringify([decision, run.inputHash ?? '', stage]) });
      }
      for (const leg of run.candidates ?? []) {
        const quote = timestamp(leg.quoteObservedAt ?? run.quoteObservedAt);
        const result = lookup(leg);
        if (quote !== cutoff || !preMatch(leg, quote, decision, result.row, false)) { add(downgrades, 'invalid-time'); continue; }
        if (result.status !== 'settled') { add(downgrades, result.status); continue; }
        const actual = outcomeOf(result.row.score, leg.pool, leg.goalLine);
        if (!actual || !outcomes.has(leg.pick)) continue;
        const horizon = horizonOf(timestamp(leg.kickoffAt), quote);
        const key = JSON.stringify([optionKey(day, leg), horizon, run.policy.strategy, run.policy.devig]);
        const hit = Number(actual === leg.pick);
        const row = { day, horizon, pool: leg.pool, pick: leg.pick, goalLine: leg.goalLine, strategy: run.policy.strategy,
          quote, tie: JSON.stringify([decision, run.inputHash ?? '', leg]), market: leg.pMkt,
          signal: leg.signalProbability, hit, qualified: leg.valueState === 'qualified', odds: leg.odds };
        const closing = result.row.closing?.[leg.pool];
        if (closing?.basis && (leg.pool === 'had' || closing.goalLine === leg.goalLine)) {
          const probabilities = closingFair?.(closing, run.policy.devig);
          if (probability(probabilities?.[leg.pick]) && probability(row.market)) row.clv = probabilities[leg.pick] - row.market;
        }
        if (probability(row.signal)) keepEarliest(samples, JSON.stringify(['signal', key]), row);
        const reference = leg.reference;
        if (reference?.artifactHash && probability(reference.probability) && probability(reference.lowerBound) &&
            timestamp(reference.observedAt) <= quote && reference.horizon === horizon) {
          const model = [reference.modelId, reference.modelVersion, reference.dataVersion].join('/');
          keepEarliest(samples, JSON.stringify(['model', key, model]), { ...row, model, point: reference.probability, lower: reference.lowerBound });
        }
      }
      for (const combo of run.combos ?? []) {
        const isFormal = combo.starred === true;
        if (isFormal && (!run.decisionId || combo.decisionId !== run.decisionId || officialConflicts.has(run.decisionId))) {
          add(unavailable, 'missing-decision-id');
          continue;
        }
        if (isFormal && !official.has(run.decisionId)) { add(unavailable, 'missing-journal'); continue; }
        if (isFormal && (!official.get(run.decisionId).combos?.some((saved) => JSON.stringify(saved) === JSON.stringify(combo)) ||
            official.get(run.decisionId).decisionAt !== run.decisionAt || official.get(run.decisionId).businessDate !== day ||
            official.get(run.decisionId).quoteObservedAt !== run.quoteObservedAt)) { add(unavailable, 'journal-mismatch'); continue; }
        const status = comboStatus(combo, lookup, cutoff, decision, isFormal);
        if (status.status === 'invalid-combo' || status.status === 'invalid-time') { add(unavailable, status.status); continue; }
        const key = JSON.stringify(combo.legDetails.map((leg) => optionKey(day, leg)).sort());
        const item = { ...status, day, stake: isFormal ? combo.stake : null, probability: combo.probCombined, odds: combo.oddsCombined,
          quote: cutoff, decisionAt: decision, legs: combo.legDetails, tie: JSON.stringify([decision, combo]) };
        if (!isFormal) keepEarliest(study, key, item);
        else if (Number.isSafeInteger(item.stake) && item.stake >= 2 && item.stake % 2 === 0) {
          const id = JSON.stringify([run.decisionId, key]);
          if (!decisions.has(id)) decisions.set(id, { ...item, decisionId: run.decisionId, authentic: official.has(run.decisionId) });
          else if (decisions.get(id)?.tie !== item.tie) { decisions.set(id, null); recommendationConflicts++; }
        } else add(unavailable, 'invalid-stake');
      }
    }
  }
  for (const archive of archives) {
    const day = archive.businessDate;
    const quote = timestamp(archive.quoteObservedAt);
    if (!validDate(day) || !Number.isFinite(quote)) continue;
    const lookup = resultIndex(results?.[day]);
    for (const row of archive.matches ?? []) {
      const kickoff = beijingTimestamp(`${row.matchDate} ${row.matchTime}`);
      const horizon = horizonOf(kickoff, quote);
      if (!horizon || !idOf(row)) continue;
      const key = JSON.stringify([gameKey(day, row), horizon]);
      if (!screens.has(key)) screens.set(key, { horizon, quote, stage: 'unknown', submitted: false, result: lookup(row) });
    }
  }
  const groups = new Map();
  for (const value of samples.values()) {
    const key = [value.strategy, value.model ?? '方向信号', value.pool, value.pick, value.goalLine ?? '—', value.horizon].join(' / ');
    const group = groups.get(key) ?? [];
    group.push(value);
    groups.set(key, group);
  }
  output.push(`可核对的赛前预测组 ${groups.size}；缺少新版截点/工件链的旧记录排除 ${unverifiedLegacy}；候选排除：${statuses(downgrades)}`);
  for (const [group, rows] of [...groups].sort(([left], [right]) => left.localeCompare(right))) {
    const field = rows[0].model ? 'point' : 'signal';
    const summarize = (subset, label) => {
      const scores = scoreForecasts(subset, field);
      if (!scores) return;
      output.push(`${group}${label}｜n=${scores.count} Brier ${scores.brier.toFixed(4)} / 同批市场 ${scores.benchmark.toFixed(4)}`);
      for (const bin of scores.buckets) output.push(`  概率档 ${bin.bin * 10}–${bin.bin * 10 + 10}%：n=${bin.count}｜预测 ${pct(bin.predicted)} / 命中 ${pct(bin.observed)}`);
      const lower = subset.filter((row) => probability(row.lower));
      if (lower.length) output.push(`  分组下界均值 ${pct(mean(lower.map((row) => row.lower)))} / 命中 ${pct(mean(lower.map((row) => row.hit)))}；不是单场覆盖验证`);
      const clv = subset.filter((row) => Number.isFinite(row.clv));
      if (clv.length) output.push(`  收盘代理比较 n=${clv.length}｜${(mean(clv.map((row) => row.clv)) * 100).toFixed(2)}pp；不是可执行利润`);
    };
    summarize(rows, '｜全量可核对预测');
    if (rows.some((row) => row.qualified) && rows.some((row) => !row.qualified)) summarize(rows.filter((row) => row.qualified), '｜推荐前合格子集');
  }
  const settledCombos = (label, list, weighted) => {
    const settled = list.filter((row) => row.status === 'settled');
    const counts = new Map();
    for (const row of list.filter((row) => row.status !== 'settled')) add(counts, row.status);
    output.push(`${label}：总 ${list.length}，已结算 ${settled.length}，未结算/未核对 ${list.length - settled.length}（${statuses(counts)}）`);
    if (!settled.length) return;
    const rows = settled.map((row) => ({ day: row.day, stake: weighted ? row.stake : 1,
      net: (row.hit * row.odds - 1) * (weighted ? row.stake : 1) }));
    const staked = rows.reduce((sum, row) => sum + row.stake, 0);
    const profit = rows.reduce((sum, row) => sum + row.net, 0);
    output.push(`  命中 ${pct(mean(settled.map((row) => row.hit)))}｜情景 ${pct(mean(settled.map((row) => row.probability)))}｜假设 ROI ${pct(profit / staked)}` +
      (weighted ? `｜已结算假设建议注金 ${staked} 元｜日末回撤 ${drawdown(rows).toFixed(2)} 元` : '（备选无注金）') + clusterRange(rows));
  };
  settledCombos('备选组合（等注反事实）', [...study.values()], false);
  const recommendations = [...decisions.values()].filter(Boolean);
  settledCombos('⭐ 正式决策组合（非成交）', recommendations, true);
  output.push(`组合数据排除：${statuses(unavailable)}；决策副本冲突 ${recommendationConflicts + officialConflicts.size}`);
  const knownOrders = new Set();
  const duplicateOrders = new Set();
  for (const order of orders) {
    if (knownOrders.has(order?.ticketId)) duplicateOrders.add(order.ticketId);
    knownOrders.add(order?.ticketId);
  }
  const executed = [];
  let excludedOrders = 0;
  for (const order of orders) {
    const acceptedAt = timestamp(order?.acceptedAt);
    const actualKey = Array.isArray(order?.legs) && order.legs.map((leg) => optionKey('', leg)).sort().join('\n');
    const decision = recommendations.find((entry) => entry.authentic && entry.decisionId === order?.decisionId &&
      actualKey && actualKey === entry.legs.map((leg) => optionKey('', leg)).sort().join('\n'));
    if (!decision || typeof order.ticketId !== 'string' || !order.ticketId.trim() || duplicateOrders.has(order.ticketId) ||
        !Number.isSafeInteger(order.stake) || order.stake < 2 || order.stake % 2 || !order.legs.every((leg) => price(leg.odds)) ||
        !(decision.decisionAt <= acceptedAt && decision.legs.every((leg) => acceptedAt < Math.min(timestamp(leg.kickoffAt), timestamp(leg.closesAt))))) {
      excludedOrders++;
      continue;
    }
    if (order.status === 'settled' && Number.isFinite(order.payout) && order.payout >= 0 && timestamp(order.settledAt) >= acceptedAt &&
        typeof order.settlementRef === 'string' && order.settlementRef.trim())
      executed.push({ day: decision.day, stake: order.stake, net: order.payout - order.stake });
  }
  if (orders.length) {
    const stake = executed.reduce((sum, order) => sum + order.stake, 0);
    const net = executed.reduce((sum, order) => sum + order.net, 0);
    output.push(`人工录入成交：${orders.length}；已结算 ${executed.length}，待结算 ${orders.length - executed.length - excludedOrders}，排除 ${excludedOrders}` +
      (stake ? `｜投入 ${stake} 元，盈亏 ${net.toFixed(2)} 元｜日末回撤 ${drawdown(executed).toFixed(2)} 元${clusterRange(executed)}` : ''));
  }
  const screeningStats = new Map();
  for (const row of screens.values()) {
    const key = `${row.horizon} / ${row.stage} / ${row.submitted ? '同期已提交' : '同期未提交'}`;
    const existing = screeningStats.get(key) ?? { count: 0, settled: 0, adverse: 0, comparable: 0 };
    existing.count++;
    if (row.result.status === 'settled') {
      existing.settled++;
      const closing = row.result.row.closing?.had;
      if (closing?.basis && [...outcomes].every((option) => price(closing[option]))) {
        const favorite = [...outcomes].sort((left, right) => closing[left] - closing[right]);
        if (closing[favorite[0]] !== closing[favorite[1]]) {
          existing.comparable++;
          existing.adverse += Number(outcomeOf(row.result.row.score, 'had') !== favorite[0]);
        }
      }
    }
    screeningStats.set(key, existing);
  }
  for (const [key, value] of [...screeningStats].sort()) output.push(`筛查 ${key}：n=${value.count}，有效赛果 ${value.settled}` +
    (value.comparable ? `，收盘最高概率未中 ${pct(value.adverse / value.comparable)}（n=${value.comparable}，非遗漏正 EV）` : ''));
  output.push('分段样本不可累加为独立场次；诊断不自动调参。无效或未完赛票不猜测官方结算倍数。');
  return output.join('\n');
}
