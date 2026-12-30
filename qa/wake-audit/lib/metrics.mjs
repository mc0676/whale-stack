/**
 * Pure ESM statistical & sample-size engine for offline WakePipeline evaluation.
 * Zero external dependencies, zero network access, zero mutations.
 */

const LOG_FACTORIAL_CACHE = [0];

function logFactorial(n) {
  if (n < 0 || !Number.isInteger(n)) return Number.NaN;
  if (n < LOG_FACTORIAL_CACHE.length) return LOG_FACTORIAL_CACHE[n];
  if (n > 2000) {
    // Stirling approximation for large n (with correction term)
    return n * Math.log(n) - n + 0.5 * Math.log(2 * Math.PI * n) + 1 / (12 * n);
  }
  for (let i = LOG_FACTORIAL_CACHE.length; i <= n; i += 1) {
    LOG_FACTORIAL_CACHE[i] = LOG_FACTORIAL_CACHE[i - 1] + Math.log(i);
  }
  return LOG_FACTORIAL_CACHE[n];
}

function logBinomPmf(i, n, p) {
  if (p <= 0) return i === 0 ? 0 : -Infinity;
  if (p >= 1) return i === n ? 0 : -Infinity;
  const logChoose = logFactorial(n) - logFactorial(i) - logFactorial(n - i);
  return logChoose + i * Math.log(p) + (n - i) * Math.log(1 - p);
}

/**
 * Exact Binomial CDF: P(X <= k) for X ~ Binomial(n, p).
 */
export function binomialCdf(k, n, p) {
  if (!Number.isInteger(n) || n < 0) return Number.NaN;
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  const kk = Math.floor(k);
  const terms = [];
  let maxLog = -Infinity;
  for (let i = 0; i <= kk; i += 1) {
    const lp = logBinomPmf(i, n, p);
    terms.push(lp);
    if (lp > maxLog) maxLog = lp;
  }
  let sum = 0;
  for (const lp of terms) sum += Math.exp(lp - maxLog);
  return Math.min(1, Math.max(0, Math.exp(maxLog) * sum));
}

function binomialUpperTail(k, n, p) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  return Math.min(1, Math.max(0, 1 - binomialCdf(k - 1, n, p)));
}

function bisect(fn, lo, hi, tol = 1e-10, maxIter = 80) {
  let a = lo;
  let b = hi;
  for (let i = 0; i < maxIter; i += 1) {
    const mid = (a + b) / 2;
    if (fn(mid) > 0) a = mid;
    else b = mid;
    if (b - a < tol) break;
  }
  return (a + b) / 2;
}

/**
 * Wilson score confidence interval for binomial proportion k / n.
 */
export function wilsonCI(k, n, z = 1.959963984540054) {
  if (!Number.isFinite(n) || n <= 0) return { low: null, high: null };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

/**
 * Exact two-sided Clopper-Pearson confidence interval for k / n.
 */
export function clopperPearsonCI(k, n, alpha = 0.05) {
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(k) || k < 0 || k > n) {
    return { low: null, high: null };
  }
  const half = alpha / 2;
  const low = k === 0 ? 0 : bisect((p) => half - binomialUpperTail(k, n, p), 0, 1);
  const high = k === n ? 1 : bisect((p) => binomialCdf(k, n, p) - half, 0, 1);
  return { low, high };
}

/**
 * Exact one-sided upper confidence bound for binomial proportion k / n at given confidence level.
 * When k === 0, equals 1 - (1 - confidence)^(1/n).
 */
export function oneSidedUpperBound(k, n, confidence = 0.95) {
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(k) || k < 0 || k > n) {
    return null;
  }
  if (k === n) return 1;
  const alpha = 1 - confidence;
  if (k === 0) return 1 - Math.pow(alpha, 1 / n);
  return bisect((p) => binomialCdf(k, n, p) - alpha, 0, 1);
}

/**
 * Minimum sample size needed so that observing 0 misses proves missRate <= maxMissRate
 * at the given one-sided confidence level.
 */
export function minSampleSizeForZeroMiss(maxMissRate, confidence = 0.95) {
  if (!(maxMissRate > 0 && maxMissRate < 1) || !(confidence > 0 && confidence < 1)) {
    return null;
  }
  return Math.ceil(Math.log(1 - confidence) / Math.log(1 - maxMissRate));
}

/**
 * Estimated number of ambient turns required to collect minReplied reply events.
 */
export function estimateAmbientTurnsRequired(minReplied, baseReplyRate) {
  if (!(minReplied > 0) || !(baseReplyRate > 0 && baseReplyRate <= 1)) return null;
  return Math.ceil(minReplied / baseReplyRate);
}

function ratioOrNull(num, den) {
  return den > 0 ? num / den : null;
}

function buildMetricsFromMatrix(tp, fp, tn, fn) {
  const total = tp + fp + tn + fn;
  const repliedTotal = tp + fn;
  const silentTotal = tn + fp;
  const speakTotal = tp + fp;
  const blockTotal = tn + fn;

  const replyMissRate = ratioOrNull(fn, repliedTotal);
  const replyRecall = ratioOrNull(tp, repliedTotal);
  const silentBlockRate = ratioOrNull(tn, silentTotal);
  const speakPrecision = ratioOrNull(tp, speakTotal);
  const agreementRate = ratioOrNull(tp + tn, total);
  const speakRate = ratioOrNull(speakTotal, total);
  const coreTurnReductionRate = ratioOrNull(blockTotal, total);

  return {
    matrix: { tp, fp, tn, fn },
    totals: {
      total,
      repliedTotal,
      silentTotal,
      speakTotal,
      blockTotal,
    },
    replyMissRate,
    replyMissCI95: clopperPearsonCI(fn, repliedTotal, 0.05),
    replyMissUpper95: oneSidedUpperBound(fn, repliedTotal, 0.95),
    replyRecall,
    silentBlockRate,
    silentBlockWilson95: wilsonCI(tn, silentTotal),
    speakPrecision,
    agreementRate,
    speakRate,
    coreTurnReductionRate,
  };
}

/**
 * Algebraically reconstruct the 2x2 confusion matrix from WakePipeline.stats().gate counters.
 *
 * Definitions in wake-pipeline.mjs:
 *   shadowWouldBlockSilent = count(!speak && !replied) = tn
 *   shadowWouldMissReply   = count(!speak && replied)  = fn
 *   shadowMatchedCore      = count(speak === replied)  = tp + tn
 *   shadowChecks           = tp + fp + tn + fn
 */
export function reconstructShadowMatrix(gateCounters = {}) {
  const keys = [
    'shadowChecks',
    'shadowMatchedCore',
    'shadowWouldBlockSilent',
    'shadowWouldMissReply',
  ];
  const errors = [];
  const vals = {};
  for (const k of keys) {
    const v = Number(gateCounters?.[k] ?? 0);
    if (!Number.isInteger(v) || v < 0) {
      errors.push(`${k} must be a non-negative integer, got ${gateCounters?.[k]}`);
    }
    vals[k] = v;
  }
  if (errors.length > 0) {
    return { valid: false, errors, input: vals };
  }

  const tn = vals.shadowWouldBlockSilent;
  const fn = vals.shadowWouldMissReply;
  const tp = vals.shadowMatchedCore - tn;
  const fp = vals.shadowChecks - tp - tn - fn;

  if (tp < 0) errors.push(`implied tp=${tp} < 0 (shadowMatchedCore=${vals.shadowMatchedCore} < shadowWouldBlockSilent=${tn})`);
  if (fp < 0) errors.push(`implied fp=${fp} < 0 (shadowChecks=${vals.shadowChecks} < tp+tn+fn=${tp + tn + fn})`);
  if (tp + tn + fp + fn !== vals.shadowChecks) {
    errors.push(`matrix sum ${tp + tn + fp + fn} !== shadowChecks ${vals.shadowChecks}`);
  }

  if (errors.length > 0) {
    return { valid: false, errors, input: vals, matrix: { tp, fp, tn, fn } };
  }

  const computed = buildMetricsFromMatrix(tp, fp, tn, fn);
  const warnings = [];
  if (computed.totals.repliedTotal === 0) {
    warnings.push('repliedTotal=0: no core-replied samples observed; shadowWouldMissReply=0 does NOT imply 0% miss rate.');
  }
  if (computed.totals.silentTotal === 0) {
    warnings.push('silentTotal=0: no core-silent samples observed; silentBlockRate is undefined.');
  }

  return {
    valid: true,
    errors: [],
    warnings,
    input: vals,
    ...computed,
  };
}

function normalizeHistSide(side = {}) {
  const out = {};
  for (const [k, v] of Object.entries(side || {})) {
    const score = Number(k);
    const count = Number(v);
    if (!Number.isFinite(score) || !Number.isInteger(count) || count < 0) continue;
    if (count === 0) continue;
    out[String(score)] = (out[String(score)] || 0) + count;
  }
  return out;
}

/**
 * Merge multiple anonymized score histograms ({ silent: {score: count}, replied: {score: count} }).
 */
export function mergeHistograms(...histograms) {
  const silent = {};
  const replied = {};
  for (const h of histograms) {
    for (const [k, v] of Object.entries(normalizeHistSide(h?.silent))) {
      silent[k] = (silent[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(normalizeHistSide(h?.replied))) {
      replied[k] = (replied[k] || 0) + v;
    }
  }
  return { silent, replied };
}

/**
 * Summarize basic stats of a histogram side.
 */
export function summarizeScoreSide(side = {}) {
  const norm = normalizeHistSide(side);
  let n = 0;
  let sum = 0;
  const scores = [];
  for (const [k, v] of Object.entries(norm)) {
    const s = Number(k);
    n += v;
    sum += s * v;
    for (let i = 0; i < v; i += 1) scores.push(s);
  }
  scores.sort((a, b) => a - b);
  return {
    count: n,
    mean: n > 0 ? sum / n : null,
    min: n > 0 ? scores[0] : null,
    max: n > 0 ? scores[n - 1] : null,
    median: n > 0 ? (n % 2 === 1 ? scores[(n - 1) / 2] : (scores[n / 2 - 1] + scores[n / 2]) / 2) : null,
  };
}

/**
 * Sweep integer score thresholds T (speak when score >= T, equivalent to minConfidence = T / 10).
 */
export function sweepScoreThresholds(histogram, thresholds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
  const silent = normalizeHistSide(histogram?.silent);
  const replied = normalizeHistSide(histogram?.replied);
  return thresholds.map((threshold) => {
    let tp = 0;
    let fn = 0;
    let fp = 0;
    let tn = 0;
    for (const [k, count] of Object.entries(replied)) {
      if (Number(k) >= threshold) tp += count;
      else fn += count;
    }
    for (const [k, count] of Object.entries(silent)) {
      if (Number(k) >= threshold) fp += count;
      else tn += count;
    }
    return {
      threshold,
      minConfidence: Number((threshold / 10).toFixed(2)),
      ...buildMetricsFromMatrix(tp, fp, tn, fn),
    };
  });
}

export const DEFAULT_GO_NO_GO_THRESHOLDS = Object.freeze({
  minShadowChecks: 60,
  minRepliedSamples: 20,
  minSilentSamples: 40,
  maxMissRatePoint: 0.10,
  maxMissRateUpper95: 0.20,
  minSilentBlockRate: 0.35,
  maxErrorRate: 0.02,
});

/**
 * Evaluate Go/No-Go readiness for switching WakeGate from shadow: true to active Mode A.
 */
export function evaluateGoNoGo(matrixResult, opts = {}) {
  const cfg = { ...DEFAULT_GO_NO_GO_THRESHOLDS, ...(opts.thresholds || opts) };
  if (!matrixResult || matrixResult.valid === false) {
    return {
      verdict: 'INVALID_INPUT',
      checks: {},
      reasons: matrixResult?.errors?.length ? [...matrixResult.errors] : ['invalid matrix result'],
      gaps: {
        moreShadowChecks: null,
        moreReplied: null,
        moreSilent: null,
        zeroMiss29Gap: null,
      },
    };
  }

  const total = matrixResult.totals?.total ?? 0;
  const repliedTotal = matrixResult.totals?.repliedTotal ?? 0;
  const silentTotal = matrixResult.totals?.silentTotal ?? 0;
  const missRate = matrixResult.replyMissRate;
  const missUpper95 = matrixResult.replyMissUpper95;
  const blockRate = matrixResult.silentBlockRate;

  const hasCallErrorInfo = Number.isFinite(opts.callsTotal) && opts.callsTotal > 0 && Number.isFinite(opts.callsErrors);
  const errorRate = hasCallErrorInfo ? opts.callsErrors / opts.callsTotal : null;

  const checks = {
    sampleTotal: total >= cfg.minShadowChecks,
    sampleReplied: repliedTotal >= cfg.minRepliedSamples,
    sampleSilent: silentTotal >= cfg.minSilentSamples,
    errorRateOk: hasCallErrorInfo ? errorRate <= cfg.maxErrorRate : null,
    missRatePointOk: missRate !== null ? missRate <= cfg.maxMissRatePoint : null,
    missRateUpper95Ok: missUpper95 !== null ? missUpper95 <= cfg.maxMissRateUpper95 : null,
    silentBlockRateOk: blockRate !== null ? blockRate >= cfg.minSilentBlockRate : null,
  };

  const zeroMissNeed = minSampleSizeForZeroMiss(cfg.maxMissRatePoint, 0.95);
  const gaps = {
    moreShadowChecks: Math.max(0, cfg.minShadowChecks - total),
    moreReplied: Math.max(0, cfg.minRepliedSamples - repliedTotal),
    moreSilent: Math.max(0, cfg.minSilentSamples - silentTotal),
    zeroMiss29Gap: Math.max(0, (zeroMissNeed ?? 29) - repliedTotal),
  };

  const reasons = [];
  if (!checks.sampleTotal) reasons.push(`total shadowChecks=${total} < ${cfg.minShadowChecks}`);
  if (!checks.sampleReplied) reasons.push(`repliedTotal=${repliedTotal} < ${cfg.minRepliedSamples}`);
  if (!checks.sampleSilent) reasons.push(`silentTotal=${silentTotal} < ${cfg.minSilentSamples}`);
  if (checks.errorRateOk === false) reasons.push(`smallLlm errorRate=${(errorRate * 100).toFixed(2)}% > ${(cfg.maxErrorRate * 100).toFixed(1)}%`);

  const hasEnoughSample = checks.sampleTotal && checks.sampleReplied && checks.sampleSilent;
  const hardQualityFail = (
    checks.errorRateOk === false ||
    (checks.missRatePointOk === false) ||
    (hasEnoughSample && checks.missRateUpper95Ok === false) ||
    (hasEnoughSample && checks.silentBlockRateOk === false)
  );

  let verdict = 'GO';
  if (!hasEnoughSample) {
    verdict = (checks.errorRateOk === false || (repliedTotal >= 3 && checks.missRatePointOk === false))
      ? 'NO_GO_QUALITY'
      : 'HOLD_INSUFFICIENT_SAMPLE';
  } else if (hardQualityFail) {
    verdict = 'NO_GO_QUALITY';
  }

  if (checks.missRatePointOk === false) {
    reasons.push(`replyMissRate=${(missRate * 100).toFixed(1)}% > ${(cfg.maxMissRatePoint * 100).toFixed(1)}%`);
  }
  if (hasEnoughSample && checks.missRateUpper95Ok === false) {
    reasons.push(`replyMissUpper95=${(missUpper95 * 100).toFixed(1)}% > ${(cfg.maxMissRateUpper95 * 100).toFixed(1)}%`);
  }
  if (hasEnoughSample && checks.silentBlockRateOk === false) {
    reasons.push(`silentBlockRate=${(blockRate * 100).toFixed(1)}% < ${(cfg.minSilentBlockRate * 100).toFixed(1)}%`);
  }

  return {
    verdict,
    thresholds: cfg,
    errorRate,
    checks,
    reasons,
    gaps,
  };
}
