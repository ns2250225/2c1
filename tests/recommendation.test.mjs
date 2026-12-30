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
