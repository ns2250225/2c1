export const SNAPSHOT_TTL_MS = 5 * 60_000;
export const STRESS_RHO = 0.10;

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
  return { ...evidence, text: evidence.text.trim(), publishedMs: date ? null : publishedMs, urlKey: source.key };
}

export function independentEstimate(reference, { matchId, pool, pick, goalLine, cutoffMs, kickoffMs }) {
  const calibration = reference?.calibration;
  const observedMs = timestamp(reference?.observedAt);
  const evaluatedMs = timestamp(calibration?.evaluatedThrough);
  const reviewedMs = timestamp(reference?.review?.at);
  if (!reference || !IDENTIFIER.test(reference.modelId ?? '') || !matchId ||
      String(reference.matchId) !== String(matchId) || reference.pool !== pool || reference.pick !== pick ||
      (pool === 'hhad' && (!Number.isInteger(goalLine) || reference.goalLine !== goalLine)) ||
      reference.usesTargetOdds !== false || !sourceUrl(reference.url) || !sourceUrl(calibration?.url) ||
      !(evaluatedMs < observedMs && observedMs <= reviewedMs && reviewedMs <= cutoffMs &&
        observedMs < kickoffMs && cutoffMs - observedMs <= REFERENCE_MAX_AGE_MS) ||
      reference.review?.status !== 'confirmed' || typeof reference.review.by !== 'string' || !reference.review.by.trim() ||
      calibration?.method !== 'rolling-oos' || !Number.isInteger(calibration.sampleSize) || calibration.sampleSize < 100 ||
      !Number.isFinite(calibration.brier) || !Number.isFinite(calibration.benchmarkBrier) ||
      !(calibration.brier >= 0 && calibration.brier <= calibration.benchmarkBrier && calibration.benchmarkBrier <= 1) ||
      !Number.isFinite(reference.probability) || !Number.isFinite(reference.lowerBound) ||
      !(reference.lowerBound > 0 && reference.lowerBound <= reference.probability && reference.probability < 1)) return null;
  return reference;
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
    const valid = STAGES.has(entry?.stage) && typeof entry.reason === 'string' && entry.reason.trim();
    const stage = match.screen?.skip ? 'structural-skip' : valid ? entry.stage : 'unknown';
    const reason = match.screen?.skip ? match.screen.skipReason : valid ? entry.reason.trim() : '未记录或重复记录筛查';
    return { matchNumStr: match.matchNumStr, matchId: match.matchId ?? null, stage, reason };
  });
}

export function stressJoint(probabilities) {
  const independent = probabilities.reduce((product, value) => product * value, 1);
  const deviations = probabilities.map((value) => Math.sqrt(value * (1 - value)));
  const pairStress = deviations.reduce((total, value, index) => total +
    deviations.slice(index + 1).reduce((sum, other) => sum + value * other, 0), 0);
  const floor = Math.max(0, 1 - probabilities.reduce((sum, value) => sum + 1 - value, 0));
  return { independent, stressed: Math.max(floor, independent - STRESS_RHO * pairStress) };
}
