import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/sporttery_2c1.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./fixtures/mock-market.cjs', import.meta.url));
const beijing = (offset = 0) => new Date(Date.now() + 8 * 3600000 + offset).toISOString();

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'sporttery-fallback-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);
  const kickoff = beijing(6 * 3600000);
  const match = (id, leagueId, odds = { h: '1.60', d: '4.50', a: '5.40' }) => ({
    matchId: id, leagueId, leagueAbbName: `联赛${leagueId}`, leagueAllName: `联赛${leagueId}全称`,
    matchNumStr: `测试00${id}`, matchDate: kickoff.slice(0, 10), matchTime: kickoff.slice(11, 19),
    matchStatus: 'Selling', homeTeamAbbName: `主队${id}`, awayTeamAbbName: `客队${id}`,
    had: odds, poolList: [{ poolCode: 'HAD', poolStatus: 'Selling', allUp: '0', bettingAllup: '1' }],
  });
  const matches = [match(1, 10), match(2, 20), match(3, 30, { h: '1.30', d: '5.50', a: '9.50' })];
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const market = (list = matches, options = {}) => write('market-fixture.json', { date, matches: list, ...options });
  const run = (...args) => {
    const result = spawnSync(process.execPath, ['--require', mock, script, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  };
  const requestCount = () => readFileSync(join(root, 'market-requests.txt'), 'utf8').trim().split('\n').length;
  const assess = (entry, dev = 11) => ({
    matchNumStr: entry.matchNumStr, pool: 'had', pick: 'h', dev,
    evidence: [`[官方] ${date} 隔离测试中的合成停赛公告 https://example.com/${entry.matchId}`],
    reason: '合成证据：对手核心缺阵；测试使用非真实赛单',
  });
  const picks = matches.slice(0, 2).map((entry) => assess(entry));
  const calc = (entries, ...args) => {
    write('picks.json', { picks: entries });
    const output = run('calc', '--data', 'data.json', '--picks', 'picks.json', '--bankroll', args.includes('--bankroll') ? args[args.indexOf('--bankroll') + 1] : '4000',
      '--devig', 'proportional', '--pred-out', 'pred.json', ...args);
    return { output, prediction: read('pred.json') };
  };
  market();
  run('lessons', '--compact');
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  return { root, matches, market, calc, picks, assess, requestCount, run, read, write, date };
}

test('默认每日模式实时复核 A 级，仅一组星标且不重复计额', (context) => {
  const { calc, picks, requestCount } = fixture(context);
  const { output, prediction } = calc(picks);
  assert.equal(requestCount(), 2);
  assert.equal(prediction.mode, 'daily-required');
  assert.equal(prediction.daily.tier, 'A');
  assert.equal(prediction.daily.stakeType, 'kelly');
  assert.equal(prediction.daily.stake, 40);
  assert.equal(prediction.combos.filter((combo) => combo.starred).length, 1);
  assert.equal(prediction.combos[0].stake, prediction.daily.stake);
  assert.doesNotMatch(output, /今日弃盘/);
  // v1.27.0：腿距开球 >2h → 待临场复核标记（教训 12-30）
  assert.equal(prediction.daily.preKickoffReview, 'pending');
  assert.match(output, /待临场复核/);
});

test('严格模式保留原星标，不产生每日组合', (context) => {
  const { calc, picks, requestCount } = fixture(context);
  const { prediction } = calc(picks, '--mode', 'strict');
  assert.equal(prediction.mode, 'strict');
  assert.equal(prediction.daily, null);
  assert.equal(prediction.combos[0].stake, 40);
  const result = calc(picks.map((pick) => ({ ...pick, dev: 4 })), '--mode', 'strict');
  assert.equal(result.prediction.daily, null);
  assert.match(result.output, /今日弃盘/);
  assert.equal(requestCount(), 1);
});

test('空候选、单腿、否决、过期、无有效证据或无正偏离，不补腿', (context) => {
  const { calc, picks, requestCount } = fixture(context);
  const old = beijing(-5 * 86400000).slice(0, 10);
  const invalid = [{ evidence: [] }, { dev: 0 }, { dev: 25 }, { veto: true },
    { evidence: [picks[1].evidence[0].replace(/\d{4}-\d{2}-\d{2}/, old)] },
    { dev: 13, evidence: [picks[1].evidence[0].replace('[官方]', '[媒体]')] }];
  for (const entries of [[], picks.slice(0, 1), ...invalid.map((update) => [picks[0], { ...picks[1], ...update }])]) {
    const { output, prediction } = calc(entries);
    assert.match(output, /今日弃盘/);
    assert.equal(prediction.daily, null);
    assert.deepEqual(prediction.combos, []);
  }
  assert.equal(calc(picks, '--shrink', '0').prediction.daily, null);
  assert.equal(requestCount(), 1);
});

test('B 级按收缩后联合概率排序，非星标，保留原方向和原因', (context) => {
  const { calc, assess, matches } = fixture(context);
  const { output, prediction } = calc([assess(matches[0], 4),
    { ...assess(matches[1], 7), pick: 'd' }, assess(matches[2], 5)], '--fav-min-fair', '0.8');
  const { daily } = prediction;
  assert.equal([...output.matchAll(/每日推荐：/g)].length, 1);
  assert.doesNotMatch(output, /今日弃盘/);
  assert.equal(daily.tier, 'B');
  assert.deepEqual(daily.legDetails.map((leg) => [leg.matchId, leg.pick]), [['1', 'h'], ['3', 'h']]);
  assert.match(daily.legDetails[0].rejectReason, /未过/);
  assert.ok(Math.abs(daily.ev - (daily.legDetails.reduce((product, leg) => product * (1 + leg.ev), 1) - 1)) < 1e-12);
  assert.equal(daily.stake, 2);
  assert.equal(daily.starred, false);
  assert.equal(daily.formalRecommendation, false);
  // v1.27.0：两腿均被正式单腿线拒收 → 双废腿标注（教训 12-29/12-30）
  assert.equal(daily.bothRejected, true);
  assert.match(output, /两腿均未过正式单腿线/);
  assert.deepEqual(prediction.combos, []);
});

test('B 优于概率更高的弱证据组合；仅剩混合组合时归为 C', (context) => {
  const { calc, assess, matches } = fixture(context);
  const legs = matches.map((entry) => assess(entry, 4));
  legs[2].strength = 'weak';
  legs[2].risk = '测试风险';
  assert.equal(calc(legs).prediction.daily.tier, 'B');
  const { daily } = calc(legs.slice(1)).prediction;
  assert.equal(daily.tier, 'C');
  assert.equal(daily.stake, 2);
  assert.equal(daily.legDetails[1].risk, '测试风险');
  assert.ok(daily.legDetails.every((leg) => leg.evidence.length));
});

test('三腿参数仍需三场跨联赛评估', (context) => {
  const { calc, picks, assess, matches } = fixture(context);
  assert.equal(calc(picks, '--legs', '3').prediction.daily, null);
  const { prediction } = calc([...picks, assess(matches[2], 5)], '--legs', '3');
  assert.equal(prediction.daily.legDetails.length, 3);
  assert.equal(new Set(prediction.daily.legDetails.map((leg) => leg.leagueId)).size, 3);
});

test('不足 2 元只展示，预算挡住星标时不超额', (context) => {
  const { calc, picks } = fixture(context);
  const { prediction } = calc(picks, '--max-total', '1');
  assert.equal(prediction.daily.stake, 0);
  assert.equal(prediction.combos[0].starred, false);
  assert.equal(prediction.daily.ev, prediction.combos[0].ev);
  assert.equal(calc(picks, '--max-total', '2').prediction.daily.stake, 2);
  assert.equal(calc(picks.map((pick) => ({ ...pick, dev: 4 })), '--bankroll', '1999').prediction.daily.stake, 0);
});

test('实时变盘剔除 A 级腿，剩余候选重新配对', (context) => {
  const { calc, picks, matches, market, assess } = fixture(context);
  matches[1].had.d = '4.60';
  market();
  const { prediction } = calc([...picks, assess(matches[2], 4)]);
  assert.equal(prediction.daily.tier, 'B');
  assert.deepEqual(prediction.daily.legDetails.map((leg) => leg.matchId), ['1', '3']);
  assert.deepEqual(prediction.combos, []);
});

test('只用不同联赛且实时明确可串的未开赛评估腿', (context) => {
  const { calc, picks, matches, market } = fixture(context);
  const closed = beijing(-3600000);
  for (const mutate of [
    (leg) => { leg.leagueId = matches[0].leagueId; },
    (leg) => { leg.leagueId = null; },
    (leg) => { leg.matchStatus = 'StopSelling'; },
    (leg) => { leg.poolList[0].poolStatus = 'StopSelling'; },
    (leg) => { delete leg.poolList[0].bettingAllup; },
    (leg) => { Object.assign(leg.poolList[0], { poolCloseDate: closed.slice(0, 10), poolCloseTime: closed.slice(11, 19) }); },
    (leg) => { Object.assign(leg, { matchDate: closed.slice(0, 10), matchTime: closed.slice(11, 19) }); },
    (leg) => { leg.had.a = '5.40x'; },
  ]) {
    const changed = structuredClone(matches[1]);
    mutate(changed);
    market([matches[0], changed, matches[2]]);
    const { prediction } = calc(picks);
    assert.equal(prediction.daily, null);
    assert.deepEqual(prediction.combos, []);
  }
});

test('实时数据异常时不回退到旧报价，仍保留弃盘快照', (context) => {
  const { calc, market, picks } = fixture(context);
  market([], { malformed: true });
  const { output, prediction } = calc(picks.map((pick) => ({ ...pick, dev: 4 })));
  assert.match(output, /实时复核失败/);
  assert.equal(prediction.daily, null);
  assert.deepEqual(prediction.combos, []);
});

test('分级回测按业务日去重，B/C 不计入正式串关，取消场次不结算', (context) => {
  const { calc, picks, run, write, date } = fixture(context);
  calc(picks.map((pick) => ({ ...pick, dev: 4 })));
  const scores = { 测试001: { score: '1-0' }, 测试002: { score: '2-1' } };
  const calibrate = () => run('calibrate', '--pred', 'pred.json', '--pred', 'pred.json', '--results', 'results.json');
  write('results.json', { results: { [date]: scores } });
  const output = calibrate();
  assert.match(output, /每日 B：n=1.*命中率 100.00%.*市场基准.*ROI 156.00%/);
  assert.doesNotMatch(output, /串关层面（快照中的组合/);
  scores.测试002.cancelled = true;
  write('results.json', { results: { [date]: scores } });
  assert.doesNotMatch(calibrate(), /每日 B：/);
});

test('抓取时只因正式 EV 不可达的场次保留给每日评估', (context) => {
  const { run, read, date } = fixture(context);
  for (const mode of ['daily-required', 'strict']) {
    run('fetch', '--no-history', '--date', date, '--dev-cap', '0.01', '--mode', mode, '--out', 'data.json');
    const data = read('data.json');
    assert.equal(data.mode, mode);
    assert.ok(data.matches.every((entry) => mode === 'strict' ? entry.screen.skip : entry.screen.dailyOnly));
  }
});

test('模型反方硬否决：高置信模型比市场低 ≥8pp 的方向直接拒收，不进每日回退', (context) => {
  const { calc, picks, write, date } = fixture(context);
  const modelReport = (pH) => ({
    generatedAt: beijing(), businessDate: date, divergencePp: 8, kinds: ['poisson-club'],
    dataSources: { baseSource: '内置快照(20260816)', xgSource: '内置快照(20260914)', xgDataDate: '2026-09-14',
      liveCollection: { requested: 1, ok: 1, failed: 0, channelsUsed: [] } },
    matches: {
      测试001: { matchNumStr: '测试001', kind: 'poisson-club', confidence: 'ok',
        pModel: { h: pH, d: 0.25, a: 0.3 - pH + 0.45 }, pMkt: { h: 0.6, d: 0.22, a: 0.18 },
        goalLine: null, hhadGrid: null, notes: [] },
    },
  });
  // 模型主胜 45% vs 市场公允 60% → −15pp ≤ −8pp → 硬否决
  write('model-veto.json', modelReport(0.45));
  const { output, prediction } = calc(picks, '--model', 'model-veto.json');
  assert.match(output, /模型反方否决/);
  const vetoed = prediction.candidates.find((c) => c.matchNumStr === '测试001');
  assert.match(vetoed.rejectReason, /模型反方否决/);
  assert.equal(vetoed.modelOppositePp, -15);
  // 剩余合法候选不足两腿 → 今日弃盘（被否决候选不进 B/C 回退）
  assert.equal(prediction.daily, null);
  assert.deepEqual(prediction.combos, []);
  // 模型反方仅 −3pp（未达阈值）→ 不否决，正常评估
  write('model-soft.json', modelReport(0.57));
  const ok = calc(picks, '--model', 'model-soft.json');
  assert.doesNotMatch(ok.output, /模型反方否决/);
  const kept = ok.prediction.candidates.find((c) => c.matchNumStr === '测试001');
  assert.equal(kept.status, '合格');
  assert.equal(kept.modelOppositePp, -3);
});

test('赛果聚合漏场时按赛单逐场兜底 sectionsNo999，取消场不记分', (context) => {
  const { run, read, write, market, matches, date } = fixture(context);
  const kickoffDate = date;
  market(matches, {
    history: {
      1: { isCancel: 0, sectionsNo999: '2:1',
        oddsHistory: { hadList: [{ h: '1.70', d: '3.60', a: '4.80', updateDate: kickoffDate, updateTime: '23:00:00' }], hhadList: [] } },
      2: { isCancel: 1, sectionsNo999: '0:0', oddsHistory: { hadList: [], hhadList: [] } },
      3: { isCancel: 0, sectionsNo999: '', oddsHistory: { hadList: [], hhadList: [] } },
    },
  });
  const output = run('results', '--date', date, '--matches', 'data.json', '--out', 'results.json');
  assert.match(output, /逐场兜底补全/);
  assert.match(output, /取消/);
  const day = read('results.json').results[date];
  // 聚合接口漏场：测试001 由逐场兜底补全（比分 + 收盘价），测试002 取消不记分，测试003 无终场比分
  assert.deepEqual(Object.keys(day), ['测试001']);
  const row = day['测试001'];
  assert.equal(row.source, 'sporttery-per-match');
  assert.equal(row.score, '2-1');
  assert.equal(row.half, null);
  assert.deepEqual(row.closing.had, { h: 1.7, d: 3.6, a: 4.8 });
  assert.equal(row.closing.hhad, null);
  assert.equal(row.matchId, 1);
  assert.match(output, /1 场无终场比分/);
});

test('临场复核 review：报价未动全过；公允逆动 ≥1.5pp 剔除并写台账状态', (context) => {
  const { root, calc, assess, matches, market, read, date } = fixture(context);
  const { prediction } = calc([assess(matches[0], 4),
    { ...assess(matches[1], 7), pick: 'd' }, assess(matches[2], 5)], '--fav-min-fair', '0.8');
  assert.equal(prediction.daily.tier, 'B');
  const review = () => spawnSync(process.execPath, ['--require', mock, script,
    'review', '--date', date, '--pred', 'pred.json', '--out', 'review.json'],
    { cwd: root, encoding: 'utf8' });
  // 正式合格候选 + 每日回退腿都进入复核（002d 为正式合格，001h/003h 来自每日 B 回退）
  const review1 = review();
  assert.equal(review1.status, 0, review1.stderr || review1.error?.message);
  const first = read('review.json');
  assert.equal(first.summary.total, 3);
  assert.equal(first.summary.drop, 0);
  assert.equal(first.ledgerFields.preKickoffReviewStatus, 'passed');
  assert.ok(first.legs.every((leg) => leg.status === 'pass' && leg.early));
  // 主胜奖金 1.60 → 1.72：测试001 目标方向公允约 −1.75pp ≤ −1.5pp → 剔除，退出码 2
  matches[0].had.h = '1.72';
  market();
  const review2 = review();
  assert.equal(review2.status, 2);
  const second = read('review.json');
  const dropped = second.legs.find((leg) => leg.matchNumStr === '测试001');
  assert.equal(dropped.status, 'drop');
  assert.ok(dropped.fairDeltaPp <= -1.5);
  assert.equal(second.summary.drop, 1);
  assert.equal(second.ledgerFields.preKickoffReviewStatus, 'dropped');
  assert.match(review2.stdout, /作废，不补腿/);
});

test('方向轨：全场每场覆盖双列，证据方向覆盖与状态分离', (context) => {
  const { calc, picks } = fixture(context);
  // 3 场可售：001/002 为 1.60/4.50/5.40，003 为 1.30/5.50/9.50（比例去水公允最高方向均为主胜）
  const { output, prediction } = calc(picks);
  assert.match(output, /逐场方向参考/);
  assert.match(output, /方向轨汇总：/);
  const dirs = prediction.perMatchDirections;
  assert.equal(dirs.length, 3);
  for (const d of dirs) {
    assert.ok(['strong', 'moderate', 'slight'].includes(d.state), `state=${d.state}`);
    assert.ok(['candidate', 'watch', 'no_edge'].includes(d.valueState), `value=${d.valueState}`);
    assert.ok(['h', 'd', 'a'].includes(d.dir), `dir=${d.dir}`);
    // v1.28.2：每场固定带胜平负与让球两列；无让球报价也要显式给出不可用状态
    assert.equal(d.had.dir, d.dir);
    assert.equal(d.had.pool, 'had');
    assert.equal(d.hhad.pool, 'hhad');
    assert.equal(d.hhad.dir, null);
    assert.equal(d.hhad.state, 'unavailable');
    assert.equal(d.hhad.hasQuote, false);
  }
  // 合格候选同时是 A 级串关腿：001/002 提交 had 主胜 → 方向跟随腿〔串关腿〕+ 来源 evidence + 价值 candidate
  for (const num of ['测试001', '测试002']) {
    const d = dirs.find((x) => x.matchNumStr === num);
    assert.equal(d.dir, 'h');
    assert.equal(d.pool, 'had');
    assert.equal(d.basis, 'parlay');
    assert.equal(d.source, 'evidence');
    assert.equal(d.valueState, 'candidate');
    assert.match(d.note, /串关腿（A 级合格腿）/);
    assert.equal(d.parlayLeg.sameDirection, true);
    assert.equal(d.conflict.parlay, false);
    assert.equal(d.modelAgree, null);
  }
  assert.match(output, /推荐：胜〔串关腿〕｜状态：★强/);
  assert.match(output, /两轨一致性：与串关腿方向不一致 0 场（推荐腿方向已同步到逐场推荐）/);
  // 无证据场：市场基准方向 + no_edge + 状态 strong（003 比例去水公允约 0.73，领先次方向约 56pp）
  const m3 = dirs.find((d) => d.matchNumStr === '测试003');
  assert.equal(m3.dir, 'h');
  assert.equal(m3.source, 'market-baseline');
  assert.equal(m3.valueState, 'no_edge');
  assert.equal(m3.state, 'strong');
  assert.ok(m3.leadPp >= 18, `leadPp=${m3.leadPp}`);
  assert.ok(m3.pFair != null);
  assert.match(output, /测试003.*推荐：胜.*‖ 让球：无推荐结果｜状态：无报价（无让球报价）/);
  assert.match(output, /让球推荐汇总：.*无推荐结果 3/);
});

test('方向轨：非弱候选未过线仍跟随其方向（来源 evidence-watch）；无报价场 unavailable', (context) => {
  const { calc, matches, market, assess, run, date } = fixture(context);
  // dev=4 → EV 未过正式线被拒收（每日模式）但为非弱证据 → 方向轨跟随候选；003 改为无 had 报价 → 方向轨 unavailable
  market([matches[0], matches[1], { ...matches[2], had: undefined }]);
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  const { output, prediction } = calc([assess(matches[0], 4)]);
  assert.match(output, /逐场方向参考/);
  const dirs = prediction.perMatchDirections;
  assert.equal(dirs.length, 3);
  const m1 = dirs.find((d) => d.matchNumStr === '测试001');
  assert.equal(m1.valueState, 'watch');
  assert.equal(m1.source, 'evidence-watch');
  assert.equal(m1.basis, 'candidate');
  assert.equal(m1.dir, 'h');
  assert.equal(m1.evidenceCheck, 'watch');
  assert.equal(m1.candDir, 'h');
  assert.equal(m1.conflict.candidate, false);
  assert.match(m1.note, /^跟随证据候选（未过线：采信p后 EV=/);
  const m3 = dirs.find((d) => d.matchNumStr === '测试003');
  assert.equal(m3.dir, null);
  assert.equal(m3.state, 'unavailable');
  assert.equal(m3.had.dir, null);
  assert.equal(m3.had.hasQuote, false);
  assert.equal(m3.hhad.dir, null);
  assert.equal(m3.hhad.state, 'unavailable');
  assert.match(m3.note, /无可串玩法/);
  assert.match(output, /无推荐结果｜状态：无报价/);
});

test('方向轨与价值轨必须一致（v1.28.1）：推荐腿 > 非弱候选 > 市场基准；弱/模型否决候选不跟随并标注', (context) => {
  const { calc, assess, matches, run, write, read, date, market } = fixture(context);
  const altEvidence = (entry, dev) => ({ ...assess(entry, dev), evidence: [`[官方] ${date} 合成公告 https://example.org/${entry.matchId}`] });
  // 场景 A：B 级回退组 [001 平 dev3（非弱、EV 未过线）] + [003 胜 dev5] → 逐场推荐跟随腿：001 推荐平（弱，落后市场最高方向）
  const { output, prediction } = calc([{ ...assess(matches[0], 3), pick: 'd' }, assess(matches[2], 5)], '--fav-min-fair', '0.8');
  assert.equal(prediction.daily.tier, 'B');
  const m1 = prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(m1.pool, 'had');
  assert.equal(m1.dir, 'd');
  assert.equal(m1.basis, 'parlay');
  assert.equal(m1.source, 'evidence-watch');
  assert.equal(m1.state, 'slight');
  assert.ok(m1.leadPp < 0, `leadPp=${m1.leadPp}`);
  assert.equal(m1.runnerUpDir, 'h');
  assert.equal(m1.parlayLeg.sameDirection, true);
  assert.deepEqual(m1.conflict, { model: false, candidate: false, parlay: false });
  assert.match(m1.note, /^串关腿（B 级回退腿·未过正式线）/);
  assert.match(output, /测试001.*推荐：平〔串关腿〕｜状态：弱｜公允 22%（最高方向 胜 61%，落后 39\.0pp）｜价值：证据未过线｜串关腿（B 级回退腿·未过正式线）/);
  const m3 = prediction.perMatchDirections.find((d) => d.matchNumStr === '测试003');
  assert.equal(m3.dir, 'h');
  assert.equal(m3.source, 'evidence-watch');
  assert.equal(m3.basis, 'parlay');
  assert.match(m3.note, /串关腿（B 级回退腿·未过正式线）/);
  assert.match(output, /两轨一致性：与串关腿方向不一致 0 场（推荐腿方向已同步到逐场推荐）｜模型看低推荐方向（★分歧）0 场｜候选方向未跟随 0 场/);
  // calibrate：按来源分组含「证据候选（未过线/回退腿）」；001 开出 0-0 → 跟随的候选方向命中
  write('results.json', { results: { [date]: { 测试001: { score: '0-0' }, 测试002: { score: '0-1' }, 测试003: { score: '1-0' } } } });
  const cal = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(cal, /方向轨评分（逐场推荐结果 × 实际赛果，v1\.28\.0；n=3，跨 1 个业务日）：命中 2（66\.7%）/);
  assert.match(cal, /按来源：证据方向（合格） n=0｜证据候选（未过线\/回退腿） 2\/2=100\.0%｜市场基准方向 0\/1=0\.0%/);
  assert.doesNotMatch(cal, /冲突行对照/);
  // 场景 B：无展示组合（单腿）时，非弱候选方向仍跟随——候选方向就是分析员对该场的推荐结果
  const single = calc([{ ...assess(matches[0], 3), pick: 'd' }], '--fav-min-fair', '0.8');
  assert.equal(single.prediction.daily, null);
  const s1 = single.prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(s1.dir, 'd');
  assert.equal(s1.basis, 'candidate');
  assert.equal(s1.source, 'evidence-watch');
  assert.equal(s1.parlayLeg, null);
  assert.match(single.output, /测试001.*推荐：平〔证据候选〕｜状态：弱｜公允 22%（最高方向 胜 61%，落后 39\.0pp）｜价值：证据未过线｜跟随证据候选（未过线：采信p后 EV=/);
  // 场景 C：弱证据候选不成串 → 不跟随，推荐回到市场基准并 ⚠ 标注、计数
  const weakOnly = calc([{ ...altEvidence(matches[0], 4), pick: 'd', strength: 'weak' }], '--fav-min-fair', '0.8');
  const w = weakOnly.prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(w.dir, 'h');
  assert.equal(w.basis, 'market');
  assert.equal(w.source, 'market-baseline');
  assert.equal(w.state, 'strong');
  assert.equal(w.candDir, 'd');
  assert.equal(w.notFollowed, 'weak');
  assert.equal(w.conflict.candidate, true);
  assert.match(w.note, /^有候选未过线：候选方向 胜平负平（弱证据仅可参与每日 C 级）；⚠候选方向 平 未跟随（弱证据）/);
  assert.match(weakOnly.output, /测试001.*推荐：胜｜状态：★强｜.*｜价值：证据未过线｜有候选未过线：候选方向 胜平负平（弱证据仅可参与每日 C 级）；⚠候选方向 平 未跟随（弱证据）/);
  assert.match(weakOnly.output, /候选方向未跟随 1 场（测试001）/);
  // 场景 D：弱证据腿进了 C 级展示组 → 跟随腿（推荐腿优先级最高）
  const weakLegs = calc([{ ...altEvidence(matches[0], 4), pick: 'd', strength: 'weak' }, { ...altEvidence(matches[1], 4), strength: 'weak' }], '--fav-min-fair', '0.8');
  assert.equal(weakLegs.prediction.daily.tier, 'C');
  const wl = weakLegs.prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(wl.dir, 'd');
  assert.equal(wl.basis, 'parlay');
  assert.equal(wl.source, 'evidence-watch');
  assert.equal(wl.evidenceCheck, 'weak');
  assert.equal(wl.conflict.candidate, false);
  assert.match(wl.note, /^串关腿（C 级回退腿·未过正式线）/);
  assert.match(weakLegs.output, /与串关腿方向不一致 0 场（推荐腿方向已同步到逐场推荐）｜模型看低推荐方向（★分歧）0 场｜候选方向未跟随 0 场/);
  // 场景 E：高置信模型对候选方向看低 ≥8pp → 模型反方硬否决，候选不跟随；calibrate 输出冲突行对照
  write('model.json', { generatedAt: beijing(), businessDate: date, divergencePp: 8, kinds: ['poisson-club'],
    dataSources: { baseSource: '内置快照(20260816)', xgSource: '内置快照(20260914)', xgDataDate: '2026-09-14',
      liveCollection: { requested: 1, ok: 1, failed: 0, channelsUsed: [] } },
    matches: { 测试001: { matchNumStr: '测试001', kind: 'poisson-club', confidence: 'ok',
      pModel: { h: 0.75, d: 0.12, a: 0.13 }, pMkt: { h: 0.605, d: 0.215, a: 0.18 }, goalLine: null, hhadGrid: null, notes: [],
      divergence: { maxAbs: 14.5 }, divergent: true } } });
  const vetoed = calc([{ ...assess(matches[0], 3), pick: 'd' }], '--fav-min-fair', '0.8', '--model', 'model.json');
  const v = vetoed.prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(v.dir, 'h');
  assert.equal(v.source, 'market-baseline');
  assert.equal(v.notFollowed, 'model-veto');
  assert.equal(v.modelCheck, 'confirm');
  assert.equal(v.state, 'strong');
  assert.equal(v.conflict.candidate, true);
  assert.match(vetoed.prediction.candidates[0].rejectReason, /模型反方硬否决|模型/);
  assert.match(v.note, /⚠候选方向 平 未跟随（模型反方硬否决）/);
  assert.match(vetoed.output, /候选方向未跟随 1 场（测试001）/);
  write('results.json', { results: { [date]: { 测试001: { score: '0-0' }, 测试003: { score: '1-0' } } } });
  const calV = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(calV, /冲突行对照（模型★分歧看低或候选未跟随）：推荐方向 0\/1=0\.0%｜未跟随候选方向 1\/1=100\.0%/);
  // 场景 F：让球腿按让球口径展示与评分（001 让球(-1)负 @2.18 未过线 → B 级腿）
  const withHhad = { ...matches[0], hhad: { h: '2.80', d: '3.10', a: '2.18', goalLine: '-1' },
    poolList: [...matches[0].poolList, { poolCode: 'HHAD', poolStatus: 'Selling', allUp: '0', bettingAllup: '1' }] };
  market([withHhad, matches[1], matches[2]]);
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  const hp = calc([{ ...assess(matches[0], 3), pool: 'hhad', pick: 'a' }, { ...assess(matches[2], 5), evidence: [`[官方] ${date} 合成公告 https://example.net/${matches[2].matchId}`] }], '--fav-min-fair', '0.8');
  assert.equal(hp.prediction.daily.tier, 'B');
  assert.deepEqual(hp.prediction.daily.legDetails.map((leg) => [leg.pool, leg.pick, leg.goalLine]), [['hhad', 'a', -1], ['had', 'h', null]]);
  const h1 = hp.prediction.perMatchDirections.find((d) => d.matchNumStr === '测试001');
  assert.equal(h1.pool, 'hhad');
  assert.equal(h1.goalLine, -1);
  assert.equal(h1.dir, 'a');
  assert.equal(h1.basis, 'parlay');
  assert.equal(h1.state, 'moderate');
  assert.equal(h1.modelCheck, 'none');
  assert.equal(h1.parlayLeg.sameDirection, true);
  assert.match(hp.output, /测试001.*推荐：让球\(-1\)盘负〔串关腿〕｜状态：中｜公允 40%（次方向 胜 31%，领先 \+8\.9pp）｜价值：证据未过线｜串关腿（B 级回退腿·未过正式线）/);
  // v1.28.2 双列：让球腿同步到让球列；同场胜平负列独立保留市场基准，不丢让球结果也不覆盖胜平负
  assert.equal(h1.hhad.dir, 'a');
  assert.equal(h1.hhad.pool, 'hhad');
  assert.equal(h1.hhad.goalLine, -1);
  assert.equal(h1.hhad.basis, 'parlay');
  assert.equal(h1.had.pool, 'had');
  assert.equal(h1.had.dir, 'h');
  assert.equal(h1.had.goalLine, null);
  assert.equal(h1.had.basis, 'market');
  assert.equal(h1.had.source, 'market-baseline');
  assert.equal(h1.had.state, 'strong');
  assert.equal(h1.had.parlayLeg, null);
  assert.equal(h1.had.legFollowed, false);
  assert.match(hp.output, /测试001.*推荐：让球\(-1\)盘负〔串关腿〕.*‖ 胜平负：胜｜状态：★强.*｜价值：无证据/);
  assert.match(hp.output, /测试002.*推荐：胜｜状态：★强.*｜价值：无证据 ‖ 让球：无推荐结果｜状态：无报价（无让球报价）/);
  assert.match(hp.output, /测试003.*推荐：胜〔串关腿〕.*‖ 让球：无推荐结果｜状态：无报价（无让球报价）/);
  write('results.json', { results: { [date]: { 测试001: { score: '0-1' }, 测试003: { score: '1-0' } } } });
  const calH = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(calH, /方向轨评分（逐场推荐结果 × 实际赛果，v1\.28\.0；n=2，跨 1 个业务日）：命中 2（100\.0%）/);
  assert.match(calH, /让球方向评分（每场让球列 × 实际赛果，v1\.28\.2；n=1，跨 1 个业务日）：命中 1（100\.0%）/);
  assert.match(calH, /按来源：证据方向（合格） n=0｜证据候选（未过线\/回退腿） 1\/1=100\.0%｜市场基准方向 n=0/);
  assert.equal(read('pred.json').perMatchDirections.length, 3);
});

test('方向轨模型锚交叉核对：按符号+幅度降级，低置信不参与，方向仍以市场为底', (context) => {
  const { calc, write, date } = fixture(context);
  const modelReport = (pModel, { divergent = false, confidence = 'ok' } = {}) => ({
    generatedAt: beijing(), businessDate: date, divergencePp: 8, kinds: ['poisson-club'],
    dataSources: { baseSource: '内置快照(20260816)', xgSource: '内置快照(20260914)', xgDataDate: '2026-09-14',
      liveCollection: { requested: 1, ok: 1, failed: 0, channelsUsed: [] } },
    matches: {
      测试003: { matchNumStr: '测试003', kind: 'poisson-club', confidence,
        pModel, pMkt: { h: 0.73, d: 0.17, a: 0.1 },
        goalLine: null, hhadGrid: null, notes: [],
        divergence: divergent ? { maxAbs: 25 } : null, divergent },
    },
  });
  const row = (prediction) => prediction.perMatchDirections.find((x) => x.matchNumStr === '测试003');
  // 空候选：只看方向轨的模型锚交叉核对（模型反方硬否决只作用于候选，不影响方向轨）
  // oppose：模型最大方向 a（主胜 20% < 客胜 50%）与市场基准 h 分歧且 ★分歧 → strong 降为 moderate，dir 仍 h
  write('model.json', modelReport({ h: 0.2, d: 0.3, a: 0.5 }, { divergent: true }));
  const { output, prediction } = calc([], '--model', 'model.json');
  const d = row(prediction);
  assert.equal(d.dir, 'h');
  assert.equal(d.modelAgree, false);
  assert.equal(d.modelCheck, 'oppose');
  assert.equal(d.modelDeltaPp, -52.8);
  assert.equal(d.state, 'moderate');
  assert.match(d.note, /模型分歧（模型方向负）/);
  assert.match(d.note, /模型对推荐方向-52\.8pp/);
  assert.match(d.note, /★分歧，状态降一级/);
  assert.equal(d.valueState, 'no_edge');
  assert.equal(d.conflict.model, true);
  assert.equal(d.altDir, 'a');
  assert.match(output, /｜反向指向 负/);
  assert.match(output, /两轨一致性：.*模型看低推荐方向（★分歧）1 场（测试003）/);
  // undermine（v1.28.1）：最大方向同为 h，但模型比市场看低 13pp（≥8pp）→ 同样降一级，不再标 ★强
  write('model.json', modelReport({ h: 0.6, d: 0.3, a: 0.1 }));
  const u = row(calc([], '--model', 'model.json').prediction);
  assert.equal(u.dir, 'h');
  assert.equal(u.modelAgree, true);
  assert.equal(u.modelCheck, 'undermine');
  assert.equal(u.state, 'moderate');
  assert.match(u.note, /模型同向但看低 -12\.8pp（★分歧，状态降一级）/);
  assert.equal(u.conflict.model, true);
  assert.equal(u.altDir, null);
  // agree：模型同向且只差 2pp → 维持 strong
  write('model.json', modelReport({ h: 0.75, d: 0.18, a: 0.07 }));
  const a = row(calc([], '--model', 'model.json').prediction);
  assert.equal(a.modelCheck, 'agree');
  assert.equal(a.state, 'strong');
  assert.match(a.note, /模型同向（\+2\.2pp）/);
  assert.equal(a.conflict.model, false);
  // confirm：模型更看好 +12pp → 只标注不升级，状态门槛仍由市场公允决定
  write('model.json', modelReport({ h: 0.85, d: 0.08, a: 0.07 }, { divergent: true }));
  const c = row(calc([], '--model', 'model.json').prediction);
  assert.equal(c.modelCheck, 'confirm');
  assert.equal(c.state, 'strong');
  assert.match(c.note, /模型同向且更看好 \+12\.2pp（★分歧，不升级）/);
  assert.equal(c.conflict.model, false);
  // 低置信锚（纯基准/映射缺失）不作交叉核对：即使模型方向相反也不降级（与「低置信不得引用」一致）
  write('model.json', modelReport({ h: 0.2, d: 0.3, a: 0.5 }, { divergent: true, confidence: 'low' }));
  const lowRun = calc([], '--model', 'model.json');
  const l = row(lowRun.prediction);
  assert.equal(l.modelCheck, 'low-confidence');
  assert.equal(l.state, 'strong');
  assert.match(l.note, /模型锚低置信，未作交叉核对/);
  assert.match(lowRun.output, /测试003.*｜模型低置信（未交叉核对）｜/);
  assert.doesNotMatch(lowRun.output, /两轨一致性：.*（测试003）/);
});

test('calibrate 方向轨评分：逐场方向 × 赛果输出命中率/Brier/分层', (context) => {
  const { calc, picks, run, write, read, date } = fixture(context);
  calc(picks);
  const prediction = read('pred.json');
  assert.equal(prediction.perMatchDirections.length, 3);
  // 001/002 证据方向 h；003 市场基准方向 h
  write('results.json', { results: { [date]: {
    测试001: { score: '1-0' },
    测试002: { score: '0-1' },
    测试003: { score: '2-0' },
  } } });
  const output = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(output, /方向轨评分（逐场推荐结果 × 实际赛果，v1\.28\.0；n=3，跨 1 个业务日）：命中 2（66\.7%）/);
  assert.match(output, /按状态：★强 2\/3=66\.7%｜中 n=0｜弱 n=0/);
  assert.match(output, /按来源：证据方向（合格） 1\/2=50\.0%｜证据候选（未过线\/回退腿） n=0｜市场基准方向 1\/1=100\.0%/);
  assert.match(output, /状态没有信息量的信号/);
  // 取消场不进方向轨评分（001 取消后剩余 002/003 两场）
  write('results.json', { results: { [date]: {
    测试001: { score: '1-0', cancelled: true },
    测试002: { score: '0-1' },
    测试003: { score: '2-0' },
  } } });
  const output2 = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(output2, /方向轨评分（逐场推荐结果 × 实际赛果，v1\.28\.0；n=2，跨 1 个业务日）：命中 1（50\.0%）/);
});

test('逐场双列（v1.28.2）：每场固定胜平负+让球，无让球报价显式标注，让球列独立结算', (context) => {
  const { calc, assess, matches, market, run, write, read, date } = fixture(context);
  const withHhad = (entry) => ({
    ...entry,
    hhad: { h: '2.80', d: '3.10', a: '2.18', goalLine: '-1' },
    poolList: [...entry.poolList, { poolCode: 'HHAD', poolStatus: 'Selling', allUp: '0', bettingAllup: '1' }],
  });
  // 001 有让球腿、003 有胜平负腿且让球列只有市场基准、002 完全无让球报价
  market([withHhad(matches[0]), matches[1], withHhad(matches[2])]);
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  const { output, prediction } = calc([
    { ...assess(matches[0], 3), pool: 'hhad', pick: 'a' },
    assess(matches[2], 5),
  ], '--fav-min-fair', '0.8');
  assert.equal(prediction.daily.tier, 'B');
  const rows = prediction.perMatchDirections;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.had.pool, 'had');
    assert.equal(row.hhad.pool, 'hhad');
    assert.ok(['h', 'd', 'a', null].includes(row.had.dir));
    assert.ok(['h', 'd', 'a', null].includes(row.hhad.dir));
  }
  const m1 = rows.find((x) => x.matchNumStr === '测试001');
  assert.equal(m1.pool, 'hhad');
  assert.equal(m1.dir, 'a');
  assert.equal(m1.hhad.basis, 'parlay');
  assert.equal(m1.hhad.dir, 'a');
  assert.equal(m1.hhad.goalLine, -1);
  assert.equal(m1.hhad.legFollowed, true);
  assert.equal(m1.had.basis, 'market');
  assert.equal(m1.had.dir, 'h');
  assert.equal(m1.had.valueState, 'no_edge');
  assert.equal(m1.had.parlayLeg, null);
  assert.match(output, /测试001.*推荐：让球\(-1\)盘负〔串关腿〕.*‖ 胜平负：胜｜状态：★强.*｜价值：无证据/);
  const m2 = rows.find((x) => x.matchNumStr === '测试002');
  assert.equal(m2.pool, 'had');
  assert.equal(m2.had.basis, 'market');
  assert.equal(m2.had.dir, 'h');
  assert.equal(m2.had.valueState, 'no_edge');
  assert.equal(m2.hhad.dir, null);
  assert.equal(m2.hhad.state, 'unavailable');
  assert.equal(m2.hhad.hasQuote, false);
  assert.equal(m2.hhad.quoteAvailable, false);
  assert.match(output, /测试002.*推荐：胜｜状态：★强.*｜价值：无证据 ‖ 让球：无推荐结果｜状态：无报价（无让球报价）/);
  const m3 = rows.find((x) => x.matchNumStr === '测试003');
  assert.equal(m3.pool, 'had');
  assert.equal(m3.had.basis, 'parlay');
  assert.equal(m3.hhad.basis, 'market');
  assert.equal(m3.hhad.dir, 'a');
  assert.equal(m3.hhad.source, 'market-baseline');
  assert.equal(m3.hhad.valueState, 'no_edge');
  assert.match(output, /测试003.*推荐：胜〔串关腿〕.*‖ 让球\(-1\)：负｜状态：中.*｜价值：无证据/);
  assert.match(output, /两轨一致性：与串关腿方向不一致 0 场（推荐腿方向已同步到逐场推荐）/);
  assert.match(output, /让球推荐汇总：.*无推荐结果 1｜来源：/);
  // 001 让球(-1)负在 1-0 时折算为让球平（未中）；003 胜平负主胜在 2-0 命中，但让球(-1)主胜才中、基准客胜未中。
  // 让球列 n=2（001 回退腿 + 003 市场基准）按各自让球线独立结算，不复用胜平负命中。
  write('results.json', { results: { [date]: {
    测试001: { score: '1-0' },
    测试002: { score: '2-1' },
    测试003: { score: '2-0' },
  } } });
  const cal = run('calibrate', '--pred', 'pred.json', '--results', 'results.json');
  assert.match(cal, /让球方向评分（每场让球列 × 实际赛果，v1\.28\.2；n=2，跨 1 个业务日）：命中 0（0\.0%）/);
  assert.match(cal, /按来源：证据方向（合格） n=0｜证据候选（未过线\/回退腿） 0\/1=0\.0%｜市场基准方向 0\/1=0\.0%/);
  assert.match(cal, /让球列与主推荐列独立评分.*让球线折算/);
  // 弱让球候选不跟随：让球列回到该盘口市场基准，⚠ 写进让球列与双列一致性汇总，胜平负列不受影响
  const altEvidence = { ...assess(matches[0], 3), pool: 'hhad', pick: 'h', strength: 'weak',
    evidence: [`[官方] ${date} 合成公告 https://example.org/${matches[0].matchId}`] };
  const weak = calc([altEvidence], '--fav-min-fair', '0.8');
  assert.equal(weak.prediction.daily, null);
  const w = weak.prediction.perMatchDirections.find((x) => x.matchNumStr === '测试001');
  assert.equal(w.pool, 'hhad');
  assert.equal(w.hhad.basis, 'market');
  assert.equal(w.hhad.dir, 'a');
  assert.equal(w.hhad.source, 'market-baseline');
  assert.equal(w.hhad.notFollowed, 'weak');
  assert.equal(w.hhad.conflict.candidate, true);
  assert.equal(w.had.basis, 'market');
  assert.equal(w.had.dir, 'h');
  assert.equal(w.had.notFollowed, null);
  assert.match(w.hhad.note, /⚠候选方向 胜 未跟随（弱证据）/);
  assert.match(weak.output, /推荐：让球\(-1\)盘负｜状态：中.*｜价值：证据未过线｜.*⚠候选方向 胜 未跟随（弱证据）/);
  assert.match(weak.output, /候选方向未跟随 1 场（测试001）/);
  // 胜平负未开售、只有让球盘时，主推荐也能自动落到让球列，胜平负列如实写无报价
  const hhadOnly = { ...withHhad(matches[0]), had: undefined,
    poolList: withHhad(matches[0]).poolList.filter((pool) => pool.poolCode === 'HHAD') };
  market([hhadOnly, matches[1], matches[2]]);
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  const onlyHhad = calc([], '--fav-min-fair', '0.8');
  const onlyRow = onlyHhad.prediction.perMatchDirections.find((x) => x.matchNumStr === '测试001');
  assert.equal(onlyRow.pool, 'hhad');
  assert.equal(onlyRow.dir, 'a');
  assert.equal(onlyRow.hhad.basis, 'market');
  assert.equal(onlyRow.had.dir, null);
  assert.equal(onlyRow.had.state, 'unavailable');
  assert.equal(onlyRow.had.hasQuote, false);
  assert.match(onlyHhad.output, /测试001.*推荐：让球\(-1\)盘负｜.*‖ 胜平负：无推荐结果｜状态：无报价（无报价）/);
});

test('逐场双列模型交叉核对（v1.28.2）：让球列要求模型同线并独立降级，按盘口计入冲突汇总', (context) => {
  const { calc, matches, market, run, write, date } = fixture(context);
  const withHhad = {
    ...matches[0],
    hhad: { h: '2.80', d: '3.10', a: '2.18', goalLine: '-1' },
    poolList: [...matches[0].poolList, { poolCode: 'HHAD', poolStatus: 'Selling', allUp: '0', bettingAllup: '1' }],
  };
  market([withHhad, matches[1], matches[2]]);
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  const report = (goalLine) => ({
    generatedAt: beijing(), businessDate: date, divergencePp: 8, kinds: ['poisson-club'],
    dataSources: { baseSource: '内置快照(20260816)', xgSource: '内置快照(20260914)', xgDataDate: '2026-09-14',
      liveCollection: { requested: 1, ok: 1, failed: 0, channelsUsed: [] } },
    matches: {
      测试001: { matchNumStr: '测试001', kind: 'poisson-club', confidence: 'ok',
        pModel: { h: 0.605, d: 0.215, a: 0.18 }, pMkt: { h: 0.605, d: 0.215, a: 0.18 },
        goalLine, hhadGrid: { homeCover: 0.66, push: 0.19, awayCover: 0.15 }, notes: [],
        divergence: { maxAbs: 34.6 }, divergent: true },
    },
  });
  write('model.json', report(-1));
  const { output, prediction } = calc([], '--model', 'model.json');
  const m1 = prediction.perMatchDirections.find((x) => x.matchNumStr === '测试001');
  assert.equal(m1.pool, 'had');
  assert.equal(m1.had.modelCheck, 'agree');
  assert.equal(m1.had.state, 'strong');
  assert.equal(m1.hhad.modelCheck, 'oppose');
  assert.equal(m1.hhad.modelAgree, false);
  assert.equal(m1.hhad.modelDir, 'h');
  assert.equal(m1.hhad.altDir, 'h');
  assert.equal(m1.hhad.state, 'slight');
  assert.equal(m1.hhad.divergenceMaxAbs, 34.6);
  assert.equal(m1.hhad.conflict.model, true);
  assert.equal(m1.had.conflict.model, false);
  assert.match(output, /测试001.*推荐：胜.*‖ 让球\(-1\)：负｜状态：弱.*模型分歧（模型方向胜）.*反向指向 胜/);
  assert.match(output, /模型看低推荐方向（★分歧）1 场（测试001（让球））/);
  // 模型让球网格不是当前盘口：不作交叉核对、不降级，也不冒充冲突
  write('model.json', report(-2));
  const changed = calc([], '--model', 'model.json');
  const lineChanged = changed.prediction.perMatchDirections.find((x) => x.matchNumStr === '测试001');
  assert.equal(lineChanged.hhad.modelCheck, 'line-changed');
  assert.equal(lineChanged.hhad.state, 'moderate');
  assert.equal(lineChanged.hhad.altDir, null);
  assert.equal(lineChanged.hhad.conflict.model, false);
  assert.match(changed.output, /让球\(-1\)：负.*让球线变动（未交叉核对）/);
  assert.match(changed.output, /模型看低推荐方向（★分歧）0 场/);
});
