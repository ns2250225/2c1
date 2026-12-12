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
  const picks = matches.slice(0, 2).map((entry) => ({
    matchNumStr: entry.matchNumStr, pool: 'had', pick: 'h', dev: 11,
    evidence: [`[官方] ${date} 隔离测试中的合成停赛公告 https://example.com/${entry.matchId}`],
    reason: '合成证据：对手核心缺阵；测试使用非真实赛单',
  }));
  const calc = (entries, ...args) => {
    write('picks.json', { picks: entries });
    const output = run('calc', '--data', 'data.json', '--picks', 'picks.json', '--bankroll', '4000',
      '--devig', 'proportional', '--pred-out', 'pred.json', ...args);
    return { output, prediction: read('pred.json') };
  };
  market();
  run('lessons', '--compact');
  run('fetch', '--no-history', '--date', date, '--out', 'data.json');
  return { match, matches, market, calc, picks, requestCount };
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

test('空候选按市场概率给一组，独立于正式候选清单', (context) => {
  const { calc, requestCount } = fixture(context);
  const { output, prediction } = calc([]);
  assert.equal(requestCount(), 2);
  assert.match(output, /今日弃盘/);
  assert.equal([...output.matchAll(/弃盘备选推荐/g)].length, 1);
  assert.deepEqual(prediction.fallback.legDetails.map((leg) => leg.matchId), ['3', '1']);
  assert.equal(prediction.fallback.basis, 'market-only');
  assert.equal(prediction.fallback.ev, null);
  assert.equal(prediction.fallback.stake, 0);
  assert.equal(prediction.fallback.starred, false);
  assert.deepEqual(prediction.combos, []);
  assert.deepEqual(prediction.candidates, []);
});

test('保留旧版三腿参数，备选仍最多一组且联赛互异', (context) => {
  const { calc } = fixture(context);
  const { prediction } = calc([], '--legs', '3');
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
  const changed = calc(picks, '--max-total', '1').prediction.fallback;
  assert.equal(changed.basis, 'market-only');
  assert.equal(changed.ev, null);
});

test('只返回不同联赛且实时可串的未开赛场次，市场变化使用新价格', (context) => {
  const { calc, match, matches, market } = fixture(context);
  const closed = beijing(-3600000);
  const expired = match(6, 60, matches[2].had);
  Object.assign(expired.poolList[0], { poolCloseDate: closed.slice(0, 10), poolCloseTime: closed.slice(11, 19) });
  const started = { ...match(7, 70, matches[2].had), matchDate: closed.slice(0, 10), matchTime: closed.slice(11, 19) };
  const poolStopped = match(2, 20, matches[2].had);
  poolStopped.poolList[0].poolStatus = 'StopSelling';
  const unconfirmed = match(5, 50, matches[2].had);
  delete unconfirmed.poolList[0].bettingAllup;
  const live = [matches[0], match(4, 10, { h: '1.21', d: '6.00', a: '12.00' }), poolStopped, expired, started,
    unconfirmed, match(8, 80, { h: '1.12x', d: '10.00', a: '12.00' }), match(9, null), match(10, 100), match(10, 110)];
  market(live);
  const noPair = calc([]);
  assert.equal(noPair.prediction.fallback, null);
  assert.match(noPair.output, /没有可实时核对的跨联赛弃盘备选/);
  market([...live, matches[2]]);
  const pair = calc([]).prediction.fallback.legDetails;
  assert.deepEqual(pair.map((leg) => leg.matchId), ['4', '3']);
  assert.equal(pair[0].odds, 1.21);
});

test('实时数据异常时不回退到旧报价，仍保留弃盘快照', (context) => {
  const { calc, market } = fixture(context);
  market([], { malformed: true });
  const { output, prediction } = calc([]);
  assert.match(output, /弃盘备选实时复核失败/);
  assert.equal(prediction.fallback, null);
  assert.deepEqual(prediction.combos, []);
});
