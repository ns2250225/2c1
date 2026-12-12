import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, evidenceHash } from '../scripts/analysis_guards.mjs';
import { evaluationHash } from '../scripts/model_artifact.mjs';

const entry = fileURLToPath(new URL('../scripts/sporttery_2c1.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./fixtures/mock-market.cjs', import.meta.url));
const clock = Date.now() - 1000;
const at = (minutes) => new Date(clock + minutes * 60_000).toISOString();
const local = (minutes) => new Date(clock + (minutes + 480) * 60_000).toISOString().slice(0, 19).replace('T', ' ');
const [matchDate, time] = local(120).split(' ');
const matchTime = `${time.slice(0, 5)}:31`;
const kickoffAt = `${matchDate}T${matchTime}+08:00`;
const date = local(0).slice(0, 10);
const weekday = `周${'日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
const odds = { h: 2.5, d: 3.28, a: 2.72 };
const keys = generateKeyPairSync('ed25519');
const reviewerKeys = generateKeyPairSync('ed25519');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const row = (offset, prices = odds) => {
  const [updateDate, updateTime] = local(offset).split(' ');
  return { updateDate, updateTime, ...prices };
};
const market = {
  date,
  matches: [1, 2, 3, 4].map((id) => ({ matchId: id, matchNumStr: `${weekday}00${id}`, matchDate, matchTime,
    matchStatus: 'Selling', leagueId: id, leagueAbbName: `模拟联盟${id}`, homeTeamAbbName: `主队${id}`,
    awayTeamAbbName: `客队${id}`, had: row(-15), poolList: [{ poolCode: 'HAD', poolStatus: 'Selling', bettingAllup: '1' }] })),
  histories: Object.fromEntries([1, 2, 3, 4].map((id) => [id, { hadList: [row(-50, { ...odds, h: 2.8 }), row(-15)] }])),
};
const model = {
  schema: 1, modelId: 'fixture', modelVersion: '2026.1', dataVersion: 'fixture-v1', strategy: 'news',
  usesTargetOdds: false, features: ['fixture-scores'], evaluatedThrough: at(-2880),
  folds: [{ id: 'one', trainedThrough: at(-18000), start: at(-14000), end: at(-13000) },
    { id: 'two', trainedThrough: at(-12500), start: at(-11500), end: at(-10500) }],
  evaluation: Array.from({ length: 120 }, (_, index) => {
    const first = index < 60;
    const observed = (first ? -13900 : -11400) + index * 3;
    return { matchId: `oos-${index}`, foldId: first ? 'one' : 'two', pool: 'had', pick: 'h', horizon: 't6h',
      observedAt: at(observed), benchmarkObservedAt: at(observed), kickoffAt: at(observed + 120), settledAt: at(observed + 270),
      probability: 0.66, benchmarkProbability: 0.28, hit: +(index % 60 < 39) };
  }),
  forecasts: market.matches.map((match) => ({ matchId: match.matchId, businessDate: date, pool: 'had', pick: 'h',
    observedAt: at(-3), featureThrough: at(-7), eventKeys: [`event-${match.matchId}`], kickoffAt, horizon: 't6h', probability: 0.66 })),
};

function harness(context) {
  const root = mkdtempSync(join(tmpdir(), 'sporttery-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const run = (...args) => {
    const result = spawnSync(process.execPath, ['--require', mock, entry, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const setArtifact = (doc, tweak) => {
    const payload = Buffer.from(JSON.stringify(doc));
    const envelope = { keyId: 'fixture-key', payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') };
    tweak?.(envelope);
    write('model.json', envelope);
    write('trust.json', { reviewers: [{ id: 'fixture-reviewer', publicKey: reviewerKeys.publicKey.export({ type: 'spki', format: 'pem' }) }],
      models: [{ keyId: envelope.keyId, modelId: doc.modelId,
      modelVersion: doc.modelVersion, dataVersion: doc.dataVersion, strategy: doc.strategy, features: doc.features, evaluationHash: evaluationHash(doc),
      publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }), auditUrl: 'https://fixture-model.info/audit' }] });
  };
  run('lessons', '--compact');
  const lessonDigest = read('sporttery-lessons-read.json').digest;
  const input = { bankroll: 4000, screening: market.matches.map((match) => ({ matchId: match.matchId, matchNumStr: match.matchNumStr,
    stage: 'deep-reviewed', reason: '隔离测试已查' })), picks: market.matches.map((match) => ({
    matchNumStr: match.matchNumStr, pool: 'had', pick: 'h', dev: 8, reason: '虚构赛前信息',
    evidence: [{ matchId: match.matchId, factId: `fact-${match.matchId}`, eventKey: `event-${match.matchId}`,
      src: 'official', role: 'primary', text: '隔离测试中的合成球队队长停赛', url: `https://fixture-source.info/first/${match.matchId}`,
      publishedAt: at(-10), review: { at: at(-5), by: 'fixture-reviewer', status: 'confirmed' } }],
    review: { status: 'approved', at: at(-1), by: 'fixture-reviewer', matchId: match.matchId, pool: 'had', pick: 'h',
      factIds: [`fact-${match.matchId}`], lessonDigest, counterevidence: { status: 'checked-none',
        reason: '已检索测试中的反证', sources: ['https://fixture-source.info/counter'] } },
  })) };
  write('market-fixture.json', market);
  setArtifact(model);
  run('fetch', '--date', date, '--out', 'data.json');
  const calc = (name, change, args = [], useArtifact = true, state = 'state') => {
    const picks = structuredClone(input);
    change?.(picks);
    const artifactHash = createHash('sha256').update(Buffer.from(read('model.json').payload, 'base64')).digest('hex');
    for (const pick of picks.picks) if (pick.review) {
      Object.assign(pick.review, { strategy: picks.strategy ?? 'news', artifactHash, factsHash: evidenceHash(pick.evidence),
        devPp: pick.dev ?? 0, reason: pick.reason.trim() });
      pick.review.signature = sign(null, Buffer.from(canonicalJson(pick.review)), reviewerKeys.privateKey).toString('base64');
    }
    write('picks.json', picks);
    const output = run('calc', '--data', 'data.json', '--picks', 'picks.json', '--state-dir', state, '--pred-out', `${name}.json`,
      ...(useArtifact ? ['--model-artifact', 'model.json', '--model-trust', 'trust.json'] : []), ...args);
    return args.includes('--no-save') ? output : read(`${name}.json`);
  };
  return { root, run, read, write, calc, setArtifact };
}

test('正常推荐、预算与显示分离、跨输出去重，备选无注金', (context) => {
  const harnessed = harness(context);
  const base = harnessed.calc('base', null, [], true, 'compare');
  assert.equal(harnessed.read('data.json').matches[0].matchTime, matchTime);
  assert.equal(base.combos.filter((item) => item.starred).length, 2);
  assert.equal(base.fallback, null);
  assert.ok(base.totalStake > 0);
  assert.ok(base.combos.filter((item) => !item.starred).every((item) => item.stake === null));
  assert.ok(base.candidates.every((item) => item.saleRecheckedAt && item.reference.lowerBound < item.reference.probability));
  const budget = harnessed.calc('budget', null, ['--max-total', String(base.totalStake), '--max-show', '1']);
  assert.equal(budget.totalStake, base.totalStake);
  assert.equal(budget.combos.filter((item) => item.starred).length, 2);
  const replay = harnessed.calc('replay');
  assert.equal(replay.totalStake, 0);
  assert.equal(replay.fallback, null);
  assert.equal(harnessed.read('state/decisions.json').decisions.length, 1);
  harnessed.write('actual.json', { results: { [date]: Object.fromEntries(market.matches.map((match) =>
    [match.matchNumStr, { matchId: match.matchId, kickoffAt, score: '1-0' }])) } });
  const summary = harnessed.run('calibrate', '--pred', 'budget.json', '--pred', 'replay.json', '--results', 'actual.json', '--state-dir', 'state');
  assert.match(summary, /⭐ 正式决策组合（非成交）：总 2，已结算 2/);
});

test('当日弃盘自动给一组实时核对的最优备选，数据不足不凑单', (context) => {
  const harnessed = harness(context);
  const fallback = harnessed.calc('fallback', (input) => { input.picks = []; }, [], false);
  assert.equal(fallback.totalStake, 0);
  assert.equal(fallback.fallback.basis, 'market-only');
  assert.equal(fallback.fallback.ev, null);
  assert.equal(fallback.fallback.stake, 0);
  assert.equal(fallback.fallback.legDetails.length, 2);
  assert.equal(new Set(fallback.fallback.legDetails.map((leg) => leg.leagueId)).size, 2);
  assert.ok(fallback.fallback.legDetails.every((leg) => leg.saleRecheckedAt));
  const strict = harnessed.calc('under-line', null, ['--min-hit', '0.99']);
  assert.equal(strict.fallback.basis, 'independent-stress');
  const fixture = structuredClone(market);
  const first = fallback.fallback.legDetails[0].matchId;
  fixture.matches.find((match) => match.matchId === first).poolList[0].poolStatus = 'Closed';
  harnessed.write('market-fixture.json', fixture);
  const alternate = harnessed.calc('alternate', null, [], false);
  assert.ok(alternate.fallback.legDetails.every((leg) => leg.matchId !== first));
  for (const match of fixture.matches) match.poolList[0].poolStatus = 'Closed';
  harnessed.write('market-fixture.json', fixture);
  assert.equal(harnessed.calc('not-selling', null, [], false).fallback, null);
});

test('未提供工件、签名错误、泄漏时序、重复校准样本与过期快照均不给仓位', (context) => {
  const harnessed = harness(context);
  const missing = harnessed.calc('missing', null, [], false);
  assert.equal(missing.totalStake, 0);
  assert.ok(missing.candidates[0].signalProbability > 0);
  assert.match(missing.candidates[0].rejectReason, /已签名/);
  harnessed.setArtifact(model, (envelope) => { envelope.payload = Buffer.from('{}').toString('base64'); });
  assert.equal(harnessed.calc('tampered').totalStake, 0);
  const early = structuredClone(model);
  early.forecasts.forEach((forecast) => { forecast.observedAt = at(-11); forecast.featureThrough = at(-12); });
  harnessed.setArtifact(early);
  assert.equal(harnessed.calc('early').totalStake, 0);
  const duplicate = structuredClone(model);
  duplicate.evaluation.push(duplicate.evaluation[0]);
  harnessed.setArtifact(duplicate);
  assert.equal(harnessed.calc('duplicate').totalStake, 0);
  harnessed.setArtifact(model);
  const { snapshotHash, ...data } = harnessed.read('data.json');
  data.quoteObservedAt = at(-20);
  harnessed.write('data.json', { ...data, snapshotHash: digest(data) });
  assert.match(harnessed.calc('expired').candidates[0].rejectReason, /五分钟/);
});

test('盘中回撤、开盘前事实、停售或元数据变化不发新闻仓位；旧闻可经模型定价复核', (context) => {
  const harnessed = harness(context);
  const flip = structuredClone(market);
  flip.histories[1].hadList.push(row(-8, { ...odds, h: 1.93 }), row(-4));
  harnessed.write('market-fixture.json', flip);
  harnessed.run('fetch', '--date', date, '--out', 'flip.json');
  harnessed.write('data.json', harnessed.read('flip.json'));
  const reversed = harnessed.calc('reversed', (input) => { input.picks = input.picks.slice(0, 2); });
  assert.equal(reversed.candidates[0].marketMove.tag, 'reversal');
  assert.equal(reversed.totalStake, 0);
  const pricedModel = { ...model, strategy: 'price' };
  harnessed.setArtifact(pricedModel);
  const old = (input) => {
    input.strategy = 'price';
    for (const pick of input.picks) {
      pick.evidence[0].publishedAt = at(-55);
      pick.review.market = { status: 'reviewed', reason: '原有公开信息与独立模型已复核' };
    }
  };
  const priced = harnessed.calc('priced', old, [], true, 'price-state');
  assert.equal(priced.candidates[0].marketMove.tag, 'pre-open');
  assert.equal(priced.combos.filter((combo) => combo.starred).length, 2);
  flip.matches[0].poolList[0].poolStatus = 'Closed';
  flip.matches[1].homeTeamAbbName = '球队经赛单更正';
  harnessed.write('market-fixture.json', flip);
  const stopped = harnessed.calc('stopped', (input) => { old(input); input.picks = input.picks.slice(0, 2); }, [], true, 'stop-state');
  assert.equal(stopped.totalStake, 0);
  assert.ok(stopped.candidates.every((item) => /实时复核不通过/.test(item.rejectReason)));
});

test('观察不锁方向，已提交事实不能改链接与时间假装是新事实', (context) => {
  const harnessed = harness(context);
  harnessed.calc('unreviewed', (input) => { delete input.picks[0].review; input.picks = input.picks.slice(0, 2); });
  assert.throws(() => harnessed.read('state/decisions.json'), /ENOENT/);
  assert.ok(harnessed.calc('accepted').totalStake > 0);
  const redated = harnessed.calc('redated', (input) => {
    const pick = input.picks[0];
    Object.assign(pick.evidence[0], { factId: 'copied-fact', eventKey: 'copied-event', publishedAt: at(-9), url: 'https://fixture-source.info/reprint' });
    pick.review.factIds = ['copied-fact'];
  });
  assert.match(redated.candidates[0].rejectReason, /不得改写为更晚公开/);
  assert.equal(redated.totalStake, 0);
});

test('无业务日和格式错误不是无赛；赛果写入保留已有相同 ID 的收盘代理', (context) => {
  const harnessed = harness(context);
  const fixture = { ...market, malformed: true };
  harnessed.write('market-fixture.json', fixture);
  assert.throws(() => harnessed.run('fetch', '--date', date, '--out', 'bad.json'), /不能判断是否无赛/);
  fixture.malformed = false;
  fixture.results = [{ matchNumStr: market.matches[0].matchNumStr, matchId: 1, matchDate, matchTime, businessDate: date, sectionsNo999: '1:0' }];
  harnessed.write('market-fixture.json', fixture);
  harnessed.write('results.json', { results: { [date]: { [market.matches[0].matchNumStr]: { matchId: 1, score: '1-0', status: 'settled',
    closing: { hhad: { ...odds, goalLine: 1, basis: 'last-history-before-known-cutoff' } } } } } });
  harnessed.run('results', '--date', date, '--out', 'results.json');
  assert.equal(harnessed.read('results.json').results[date][market.matches[0].matchNumStr].closing.hhad.goalLine, 1);
});
