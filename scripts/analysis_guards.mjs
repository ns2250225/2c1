import { createHash, createPublicKey, verify } from 'node:crypto';

export const SNAPSHOT_TTL_MS = 5 * 60_000;
export const STRESS_RHO = 0.10;
export const STRESS_SCENARIOS = [0, STRESS_RHO, 0.20];

const SOURCES = new Set(['official', 'media', 'data']);
const STAGES = new Set(['deep-reviewed', 'heuristic-stop', 'unknown']);
const IDENTIFIER = /^[\w:-]{3,120}$/;
const REFERENCE_MAX_AGE_MS = 6 * 60 * 60_000;

export function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

export function timestamp(value) {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.exec(value);
  return parts && validDate(parts[1]) ? Date.parse(value) : NaN;
}

export function beijingTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(value);
  return parts ? timestamp(`${parts[1]}T${parts[2]}${parts[2].length === 5 ? ':00' : ''}+08:00`) : NaN;
}

export function sourceUrl(value) {
  if (typeof value !== 'string' || value.trim() !== value) return null;
  try {
    const url = new URL(value);
    const domain = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.port || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) ||
        /\.(?:invalid|test|example|localhost|local|internal|onion)$/.test(domain) ||
        /^(?:.*\.)?example\.(?:com|net|org)$/.test(domain) ||
        /(?:^|\.)sporttery\.cn$/.test(domain)) return null;
    const root = domain.replace(/^www\./, '');
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.+|fbclid|gclid|ref|ref_src)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return { domain: root, key: `${root}${url.pathname.replace(/\/+$/, '')}${url.search}` };
  } catch {
    return null;
  }
}

export function evidenceFact(evidence, matchId, cutoffMs, kickoffMs) {
  if (!evidence || typeof evidence !== 'object' || !SOURCES.has(evidence.src) ||
      !IDENTIFIER.test(evidence.factId ?? '') || !['primary', 'support'].includes(evidence.role) ||
      !matchId || String(evidence.matchId) !== String(matchId) ||
      typeof evidence.text !== 'string' ||
      (evidence.text.replace(/https?:\/\/\S+/gi, '').match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 6) return null;
  const source = sourceUrl(evidence.url);
  const review = evidence.review;
  const checkedMs = timestamp(review?.at);
  if (!source || review?.status !== 'confirmed' || typeof review.by !== 'string' || !review.by.trim() ||
      !(checkedMs <= cutoffMs && checkedMs < kickoffMs)) return null;
  const publishedMs = timestamp(evidence.publishedAt);
  const date = validDate(evidence.publishedAt) ? evidence.publishedAt : null;
  const earliestMs = date ? Date.parse(`${date}T00:00:00+08:00`) : publishedMs;
  if (!(earliestMs <= checkedMs && earliestMs < kickoffMs)) return null;
  const textKey = evidence.text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/gi, '').replace(/[^\p{L}\p{N}]/gu, '');
  const eventKey = typeof evidence.eventKey === 'string' && IDENTIFIER.test(evidence.eventKey) ? evidence.eventKey : null;
  return { ...evidence, text: evidence.text.trim(), publishedMs: date ? null : publishedMs, urlKey: source.key, textKey, eventKey };
}

export function canonicalJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function evidenceHash(evidence) {
  return createHash('sha256').update(canonicalJson(evidence ?? [])).digest('hex');
}

export function validReview(review, { reviewers, strategy, cutoffMs, sinceMs, lessonDigest, matchId, pool, pick, goalLine, facts, factsHash, artifactHash, devPp, reason }) {
  const at = timestamp(review?.at);
  const coverage = review?.counterevidence;
  if (!(review?.status === 'approved' && reviewers?.has(review.by) && typeof review.signature === 'string' &&
    sinceMs <= at && at <= cutoffMs && cutoffMs - at <= REFERENCE_MAX_AGE_MS &&
    String(review.matchId) === String(matchId) && review.pool === pool && review.pick === pick &&
    review.strategy === strategy && review.factsHash === factsHash && review.artifactHash === artifactHash &&
    typeof review.devPp === 'number' && Math.abs(review.devPp - devPp) < 1e-9 && review.reason === reason &&
    (review.goalLine ?? null) === goalLine && review.lessonDigest === lessonDigest && typeof lessonDigest === 'string' &&
    ['checked-none', 'resolved'].includes(coverage?.status) && typeof coverage?.reason === 'string' && coverage.reason.trim() &&
    Array.isArray(coverage.sources) && coverage.sources.length && coverage.sources.every(sourceUrl) &&
    Array.isArray(review.factIds) && review.factIds.length === facts.length &&
    facts.every((fact) => review.factIds.includes(fact.factId)) &&
    (strategy !== 'price' || review.market?.status === 'reviewed' && typeof review.market.reason === 'string' && review.market.reason.trim()))) return false;
  try {
    const { signature, ...payload } = review;
    const key = createPublicKey(reviewers.get(review.by));
    return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(canonicalJson(payload)), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function selectionScreen(input, matches) {
  const known = new Map();
  for (const entry of Array.isArray(input) ? input : []) {
    if (!entry || typeof entry.matchNumStr !== 'string') continue;
    if (known.has(entry.matchNumStr)) known.set(entry.matchNumStr, null);
    else known.set(entry.matchNumStr, entry);
  }
  return matches.map((match) => {
    const entry = known.get(match.matchNumStr);
    const valid = STAGES.has(entry?.stage) && typeof entry.reason === 'string' && entry.reason.trim() &&
      String(entry.matchId ?? match.matchId) === String(match.matchId);
    const stage = match.screen?.skip ? 'structural-skip' : valid ? entry.stage : 'unknown';
    const reason = match.screen?.skip ? match.screen.skipReason : valid ? entry.reason.trim() : '未记录或重复记录筛查';
    return { matchNumStr: match.matchNumStr, matchId: match.matchId ?? null, stage, reason,
      kickoffAt: match.matchDate && match.matchTime ? `${match.matchDate}T${match.matchTime.length === 5 ? `${match.matchTime}:00` : match.matchTime}+08:00` : null };
  });
}

export function stressJoint(probabilities, rho = STRESS_RHO) {
  const independent = probabilities.reduce((product, value) => product * value, 1);
  const deviations = probabilities.map((value) => Math.sqrt(value * (1 - value)));
  const pairStress = deviations.reduce((total, value, index) => total +
    deviations.slice(index + 1).reduce((sum, other) => sum + value * other, 0), 0);
  const floor = Math.max(0, 1 - probabilities.reduce((sum, value) => sum + 1 - value, 0));
  return { independent, stressed: Math.max(floor, independent - rho * pairStress) };
}

export function horizonOf(kickoffMs, observedMs) {
  const lead = (kickoffMs - observedMs) / 60_000;
  return Number.isFinite(lead) && lead > 0 ? (lead <= 90 ? 't90m' : lead <= 360 ? 't6h' : 'early') : null;
}

export function selectPortfolio(combos, bankroll, budget, limit = 2) {
  if (limit <= 0) return [];
  const ranked = combos.filter((combo) => combo.stake <= budget).map((combo) => {
    const fraction = combo.stake / bankroll;
    return { combo, growth: combo.P * Math.log1p((combo.O - 1) * fraction) + (1 - combo.P) * Math.log1p(-fraction),
      ids: new Set(combo.legsSel.map((leg) => String(leg.match.matchId))) };
  }).filter((entry) => entry.growth > 0).sort((left, right) => right.growth - left.growth);
  if (!ranked.length) return [];
  let best = [ranked[0].combo];
  if (limit === 1) return best;
  let bestScore = ranked[0].growth;
  for (let first = 0; first + 1 < ranked.length; first++) {
    const left = ranked[first];
    if (left.growth + ranked[first + 1].growth <= bestScore) break;
    for (let second = first + 1; second < ranked.length; second++) {
      const right = ranked[second];
      const score = left.growth + right.growth;
      if (score <= bestScore) break;
      if (left.combo.stake + right.combo.stake > budget || [...right.ids].some((id) => left.ids.has(id))) continue;
      best = [left.combo, right.combo];
      bestScore = score;
      break;
    }
  }
  return best;
}
