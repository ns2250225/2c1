import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibrate, outcomeOf, resultIndex } from '../scripts/evaluation.mjs';

const businessDate = '2026-12-12';
const quote = '2026-12-12T10:00:00Z';
const earlier = '2026-12-12T09:59:00Z';
const decisionAt = '2026-12-12T10:01:00Z';
const late = '2026-12-12T13:00:00Z';
const kickoffAt = '2026-12-12T12:00:00Z';
const closesAt = '2026-12-12T11:30:00Z';
const saleRecheckedAt = '2026-12-12T10:00:30Z';
const legs = [1, 2].map((matchId) => ({ matchId, matchNumStr: `same00${matchId}`, pool: 'had', pick: 'h', goalLine: null,
  home: `fixture-${matchId}`, away: 'fixture-away', odds: 2.5, kickoffAt, closesAt, saleRecheckedAt }));
const policy = { version: '1.15.0', strategy: 'news', devig: 'shin' };
const official = Object.fromEntries(legs.map((leg) => [leg.matchNumStr, { matchId: leg.matchId, kickoffAt,
  home: leg.home, away: leg.away, status: 'settled', score: '1-0', closing: { had: { h: 2.1, d: 3.6, a: 3.5, basis: 'proxy' } } }]));
const combo = { legDetails: legs, oddsCombined: 6.25, probCombined: 0.30, starred: true, stake: 20, decisionId: 'decision-one' };
const booked = { id: combo.decisionId, businessDate, quoteObservedAt: quote, decisionAt, policy, snapshotHash: 'hash', combos: [combo] };
const run = {
  ...booked, decisionId: booked.id,
  candidates: legs.map((leg) => ({ ...leg, quoteObservedAt: quote, signalProbability: 0.42, pMkt: 0.38,
    reference: { observedAt: earlier, horizon: 't6h', modelId: 'fixture', modelVersion: 'one', dataVersion: 'one',
      artifactHash: 'hash', probability: 0.61, lowerBound: 0.55 } })),
  screening: legs.map((leg) => ({ ...leg, stage: 'deep-reviewed' })),
};
const prediction = (...runs) => ({ businessDate, runs });
const review = (predictions, results = official, journal = [booked], orders = []) => calibrate({ predictions, results: { [businessDate]: results }, journal, orders });

test('使用官方 ID，不采用同编号冲突赛果；让球按已绑定整数线结算', () => {
  const mismatch = structuredClone(official);
  mismatch.same001.matchId = 500;
  assert.equal(resultIndex(mismatch)(legs[0]).status, 'identity-conflict');
  const output = review([prediction(run)], mismatch);
  assert.match(output, /候选排除：identity-conflict=1/);
  assert.match(output, /⭐ 正式决策组合（非成交）：总 1，已结算 0，未结算\/未核对 1（identity-conflict=1）/);
  assert.equal(outcomeOf('1-0', 'hhad', -1), 'd');
  assert.equal(outcomeOf('1-0', 'hhad', -0.5), null);
});

test('赛后组合和缺时点排除，较早备选与正式决策不互相去重', () => {
  const backup = { ...run, decisionId: null, quoteObservedAt: earlier, candidates: [],
    combos: [{ ...combo, starred: false, decisionId: null, stake: null }], screening: [{ ...legs[0], stage: 'heuristic-stop' }] };
  const fake = { ...backup, quoteObservedAt: late, decisionAt: late };
  const items = [prediction(backup), prediction(fake), prediction(run, run)];
  const output = review(items);
  assert.match(output, /备选组合（等注反事实）：总 1，已结算 1/);
  assert.match(output, /⭐ 正式决策组合（非成交）：总 1，已结算 1/);
  assert.match(output, /已结算假设建议注金 20 元/);
  assert.match(output, /invalid-time=1/);
  assert.match(output, /t6h \/ heuristic-stop \/ 同期未提交：n=1/);
  assert.equal(output, review(items.reverse()));
  assert.match(review([prediction(run)], official, []), /missing-journal=1/);
});

test('无效腿保留在不可理论结算分母；实际盈亏只采用确认票据的金额', () => {
  const results = structuredClone(official);
  results.same002.status = 'void';
  const order = { ticketId: 'receipt-one', decisionId: booked.id, legs, stake: 10, payout: 25, acceptedAt: decisionAt,
    settledAt: late, settlementRef: 'operator-confirmed-ticket', status: 'settled' };
  const output = review([prediction(run)], results, [booked], [order]);
  assert.match(output, /已结算 0，未结算\/未核对 1（void=1）/);
  assert.match(output, /人工录入成交：1；已结算 1.*投入 10 元，盈亏 15.00 元/);
  assert.match(review([prediction(run)], results, [booked], [order, order]), /已结算 0，待结算 0，排除 2/);
});
