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
    const output = run('calc', '--data', 'data.json', '--picks', 'picks.json', '--bankroll', '4000',
      '--devig', 'proportional', '--pred-out', 'pred.json', ...args);
    return { output, prediction: read('pred.json') };
  };
  market();
  run('lessons', '--compact');
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  return { matches, market, calc, picks, assess, requestCount };
}

test('正常星标保持旧版输出，不查询备选赛单', (context) => {
  const { calc, picks, requestCount } = fixture(context);
  const { output, prediction } = calc(picks);
  assert.equal(requestCount(), 1);
  assert.doesNotMatch(output, /弃盘备选推荐/);
  assert.equal(prediction.fallback, null);
  assert.equal(prediction.combos.length, 1);
  assert.equal(prediction.combos[0].starred, true);
  assert.equal(prediction.combos[0].stake, 40);
});

test('空候选、单腿候选或没有有效证据时，不从市场补腿', (context) => {
  const { calc, picks, requestCount } = fixture(context);
  for (const entries of [[], picks.slice(0, 1), [picks[0], { ...picks[1], evidence: [] }],
    [picks[0], { ...picks[1], dev: 0 }], [picks[0], { ...picks[1], dev: 25 }],
    [picks[0], { ...picks[1], dev: 13, evidence: [picks[1].evidence[0].replace('[官方]', '[媒体]')] }]]) {
    const { output, prediction } = calc(entries, '--max-total', '1');
    assert.match(output, /今日弃盘/);
    assert.match(output, /没有足够的有证据/);
    assert.doesNotMatch(output, /弃盘备选推荐/);
    assert.equal(prediction.fallback, null);
  }
  assert.equal(calc(picks, '--shrink', '0').prediction.fallback, null);
  assert.equal(requestCount(), 1);
});

test('备选保留只差收益门槛的评估方向，按组合 EV 选一组', (context) => {
  const { calc, assess, matches } = fixture(context);
  const { output, prediction } = calc([assess(matches[0], 4),
    { ...assess(matches[1], 7), pick: 'd' }, assess(matches[2], 5)], '--fav-min-fair', '0.8');
  const { fallback } = prediction;
  assert.match(output, /未过正式单腿门槛/);
  assert.equal([...output.matchAll(/弃盘备选推荐/g)].length, 1);
  assert.equal(fallback.basis, 'model-dev');
  assert.deepEqual(fallback.legDetails.map((leg) => [leg.matchId, leg.pick]), [['2', 'd'], ['1', 'h']]);
  assert.match(fallback.legDetails[1].rejectReason, /未过/);
  assert.ok(Math.abs(fallback.ev - (fallback.legDetails.reduce((product, leg) => product * (1 + leg.ev), 1) - 1)) < 1e-12);
  assert.equal(fallback.stake, 0);
  assert.equal(fallback.starred, false);
  assert.deepEqual(prediction.combos, []);
});

test('保留旧版三腿参数，只有评估结果够三条才给备选', (context) => {
  const { calc, picks, assess, matches } = fixture(context);
  assert.equal(calc(picks, '--legs', '3').prediction.fallback, null);
  const { prediction } = calc([...picks, assess(matches[2], 5)], '--legs', '3');
  assert.equal(prediction.fallback.legDetails.length, 3);
  assert.equal(new Set(prediction.fallback.legDetails.map((leg) => leg.leagueId)).size, 3);
  assert.deepEqual(prediction.combos, []);
});

test('预算挡住全部星标时，优先复核后未变盘的 dev 腿', (context) => {
  const { calc, picks, matches, market } = fixture(context);
  const { output, prediction } = calc(picks, '--max-total', '1');
  assert.match(output, /预算内没有星标组合 → 今日弃盘/);
  assert.equal(prediction.fallback.basis, 'model-dev');
  assert.equal(prediction.fallback.stake, 0);
  assert.deepEqual(prediction.fallback.legDetails.map((leg) => leg.matchId), ['1', '2']);
  assert.equal(prediction.combos.length, 1);
  assert.equal(prediction.combos[0].starred, false);
  assert.equal(prediction.fallback.ev, prediction.combos[0].ev);
  matches[1].had.d = '4.60';
  market();
  assert.equal(calc(picks, '--max-total', '1').prediction.fallback, null);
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
    assert.equal(calc(picks, '--max-total', '1').prediction.fallback, null);
  }
});

test('实时数据异常时不回退到旧报价，仍保留弃盘快照', (context) => {
  const { calc, market, picks } = fixture(context);
  market([], { malformed: true });
  const { output, prediction } = calc(picks.map((pick) => ({ ...pick, dev: 4 })));
  assert.match(output, /弃盘备选实时复核失败/);
  assert.equal(prediction.fallback, null);
  assert.deepEqual(prediction.combos, []);
});
