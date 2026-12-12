import { createHash, createPublicKey, verify } from 'node:crypto';
import { canonicalJson, horizonOf, sourceUrl, timestamp } from './analysis_guards.mjs';

const MODEL_FRESH_MS = 6 * 60 * 60_000;
const token = /^[\w:.+-]{1,120}$/;
const probability = (value) => typeof value === 'number' && value > 0 && value < 1;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const segment = ({ pool, pick, goalLine, horizon }) => JSON.stringify([pool, pick, goalLine ?? null, horizon]);
const selection = ({ businessDate, matchId, pool, pick, goalLine }) => JSON.stringify([businessDate, String(matchId), pool, pick, goalLine ?? null]);
const distance = (prediction, outcome) => (prediction - outcome) ** 2;

export function evaluationHash(doc) {
  return digest(canonicalJson({ folds: doc.folds, evaluation: doc.evaluation, evaluatedThrough: doc.evaluatedThrough }));
}

function wilsonLower(hits, total) {
  const rate = hits / total;
  const z = 1.6448536269514722;
  const offset = z ** 2 / total;
  return Math.max(0, (rate + offset / 2 - z * Math.sqrt(rate * (1 - rate) / total + offset / (4 * total))) / (1 + offset));
}

export function readModelArtifact(envelope, trust) {
  const { payload, signature, keyId } = envelope ?? {};
  const approvals = Array.isArray(trust?.models) ? trust.models.filter((entry) => entry?.keyId === keyId) : [];
  const [approval] = approvals;
  if (approvals.length !== 1 || typeof payload !== 'string' || typeof signature !== 'string') throw Error('独立模型签名或信任登记缺失/重复');
  const raw = Buffer.from(payload, 'base64');
  const publicKey = createPublicKey(approval.publicKey);
  if (publicKey.asymmetricKeyType !== 'ed25519' || !verify(null, raw, publicKey, Buffer.from(signature, 'base64')))
    throw Error('独立模型工件签名不匹配');
  const doc = JSON.parse(raw.toString('utf8'));
  if (doc.schema !== 1 || ![doc.modelId, doc.modelVersion, doc.dataVersion].every((value) => typeof value === 'string' && token.test(value)) ||
      doc.modelId !== approval.modelId || doc.modelVersion !== approval.modelVersion || doc.dataVersion !== approval.dataVersion ||
      !['news', 'price'].includes(doc.strategy) || doc.strategy !== approval.strategy || doc.usesTargetOdds !== false ||
      !Array.isArray(doc.features) || !doc.features.length || !Array.isArray(approval.features) ||
      JSON.stringify([...doc.features].sort()) !== JSON.stringify([...approval.features].sort()) ||
      !sourceUrl(approval.auditUrl) || !Array.isArray(doc.folds) || doc.folds.length < 2 ||
      !Array.isArray(doc.evaluation) || !Array.isArray(doc.forecasts) || approval.evaluationHash !== evaluationHash(doc))
    throw Error('独立模型工件与已批准版本、用途、数据来源或冻结回测不符');
  const evaluated = timestamp(doc.evaluatedThrough);
  const folds = new Map();
  let previousEnd = -Infinity;
  for (const fold of doc.folds) {
    const start = timestamp(fold.start);
    const end = timestamp(fold.end);
    if (!token.test(fold.id ?? '') || folds.has(fold.id) ||
        !(timestamp(fold.trainedThrough) < start && previousEnd <= start && start < end && end <= evaluated))
      throw Error('滚动样本外窗口无效或重叠');
    folds.set(fold.id, { start, end });
    previousEnd = end;
  }
  const groups = new Map();
  for (const row of doc.evaluation) {
    const observed = timestamp(row.observedAt);
    const kickoff = timestamp(row.kickoffAt);
    const fold = folds.get(row.foldId);
    if (!row.matchId || !['had', 'hhad'].includes(row.pool) || !['h', 'd', 'a'].includes(row.pick) ||
        (row.pool === 'hhad' ? !Number.isInteger(row.goalLine) : row.goalLine != null) ||
        !fold || row.horizon !== horizonOf(kickoff, observed) || observed !== timestamp(row.benchmarkObservedAt) ||
        !(fold.start <= observed && observed < fold.end && observed < kickoff && kickoff <= timestamp(row.settledAt) && timestamp(row.settledAt) <= evaluated) ||
        !probability(row.probability) || !probability(row.benchmarkProbability) || ![0, 1].includes(row.hit))
      throw Error('独立模型含无效评估行、赛后预测或未完成赛果');
    const key = segment(row);
    const group = groups.get(key) ?? new Map();
    if (group.has(String(row.matchId))) throw Error('独立模型同评估分组重复比赛');
    group.set(String(row.matchId), row);
    groups.set(key, group);
  }
  const forecasts = new Map();
  for (const forecast of doc.forecasts) {
    const key = selection(forecast);
    if (forecasts.has(key)) throw Error('独立模型含重复预测');
    forecasts.set(key, forecast);
  }
  const reviewers = new Map();
  for (const reviewer of Array.isArray(trust.reviewers) ? trust.reviewers : []) {
    if (typeof reviewer?.id !== 'string' || !reviewer.id.trim() || reviewers.has(reviewer.id)) throw Error('审核人登记冲突或无效');
    const key = createPublicKey(reviewer.publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || key.equals(publicKey)) throw Error('支撑签名与人工复核须由不同的审批密钥完成');
    reviewers.set(reviewer.id, reviewer.publicKey);
  }
  return { doc, evaluated, groups, forecasts, approval, artifactHash: digest(raw), reviewers };
}

export function independentEstimate(model, context) {
  if (!model || model.doc.strategy !== context.strategy) return null;
  const forecast = model.forecasts.get(selection(context));
  const observed = timestamp(forecast?.observedAt);
  const features = timestamp(forecast?.featureThrough);
  const { quoteMs, kickoffMs, primary } = context;
  const horizon = horizonOf(kickoffMs, quoteMs);
  if (!forecast || !horizon || forecast.horizon !== horizon || horizonOf(kickoffMs, observed) !== horizon ||
      timestamp(forecast.kickoffAt) !== kickoffMs || !probability(forecast.probability) ||
      !(model.evaluated < observed && features <= observed && observed <= quoteMs && quoteMs - observed <= MODEL_FRESH_MS) ||
      !Array.isArray(forecast.eventKeys) || primary.some((fact) => !fact.eventKey || !Number.isFinite(fact.publishedMs) ||
        fact.publishedMs > features || !forecast.eventKeys.includes(fact.eventKey))) return null;
  const rows = [...(model.groups.get(segment({ ...context, horizon }))?.values() ?? [])];
  if (rows.some((row) => String(row.matchId) === String(context.matchId))) return null;
  const bin = Math.floor(forecast.probability * 10);
  const bucket = rows.filter((row) => Math.floor(row.probability * 10) === bin);
  const sampleSize = bucket.length;
  if (sampleSize < 100 || new Set(bucket.map((row) => row.foldId)).size < 2) return null;
  const brier = bucket.reduce((sum, row) => sum + distance(row.probability, row.hit), 0) / sampleSize;
  const benchmarkBrier = bucket.reduce((sum, row) => sum + distance(row.benchmarkProbability, row.hit), 0) / sampleSize;
  if (!(brier < benchmarkBrier)) return null;
  const lowerBound = Math.min(forecast.probability, wilsonLower(bucket.reduce((sum, row) => sum + row.hit, 0), sampleSize));
  if (!(lowerBound > 0 && lowerBound < forecast.probability)) return null;
  const { modelId, modelVersion, dataVersion, evaluatedThrough } = model.doc;
  return { modelId, modelVersion, dataVersion, observedAt: forecast.observedAt, featureThrough: forecast.featureThrough,
    artifactHash: model.artifactHash, horizon, probability: forecast.probability, lowerBound, evaluatedThrough,
    sampleSize, brier, benchmarkBrier, lowerBoundMethod: 'group-wilson-one-sided-95' };
}
