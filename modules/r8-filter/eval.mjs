import { adaptUnifiedInput } from './adapter.mjs';
import { DECISIONS } from './constants.mjs';
import { filterContent } from './filter.mjs';
import { guardOutbound } from './outbound.mjs';
import { reviewEvent } from './review.mjs';

export function evaluateBatch(cases = [], options = {}) {
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array');
  }
  const shadow = options.shadow === true;

  let passed = 0;
  let redacted = 0;
  let abstracted = 0;
  let blocked = 0;
  let degradedCount = 0;

  let riskCasesTotal = 0;
  let riskCaught = 0;
  let riskMissed = 0;

  let normalCasesTotal = 0;
  let normalPassed = 0;
  let falsePositives = 0;

  const latenciesMs = [];
  const mismatches = [];

  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    const id = typeof item?.id === 'string' ? item.id : `case-${i}`;
    const mode = item?.mode ?? 'review';

    const t0 = performance.now();
    let result;
    if (mode === 'filter') {
      result = filterContent(item.input);
    } else if (mode === 'unified') {
      result = adaptUnifiedInput(item.input, item.trustedContext);
    } else if (mode === 'outbound') {
      result = guardOutbound(item.input);
    } else {
      result = reviewEvent(item.input, item.targetDomain);
    }
    latenciesMs.push(performance.now() - t0);

    const actual = result.decision;
    if (actual === DECISIONS.PASS) passed += 1;
    else if (actual === DECISIONS.REDACT) redacted += 1;
    else if (actual === DECISIONS.ABSTRACT) abstracted += 1;
    else if (actual === DECISIONS.BLOCK) blocked += 1;

    if (result.diagnostic?.degraded === true) {
      degradedCount += 1;
    }

    if (item?.kind === 'risk') {
      riskCasesTotal += 1;
      if (actual === DECISIONS.PASS) {
        riskMissed += 1;
      } else {
        riskCaught += 1;
      }
    } else if (item?.kind === 'normal') {
      normalCasesTotal += 1;
      if (actual === DECISIONS.PASS) {
        normalPassed += 1;
      } else {
        falsePositives += 1;
      }
    }

    if (item?.expectedDecision && actual !== item.expectedDecision) {
      mismatches.push(
        Object.freeze({
          id,
          expectedDecision: item.expectedDecision,
          actualDecision: actual,
        }),
      );
    }
  }

  const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
  const p50Idx = Math.min(
    sortedLatencies.length - 1,
    Math.floor(sortedLatencies.length * 0.5),
  );
  const p95Idx = Math.min(
    sortedLatencies.length - 1,
    Math.floor(sortedLatencies.length * 0.95),
  );

  return Object.freeze({
    total: cases.length,
    shadow,
    outputsSuppressed: shadow,
    enforcedPassed: shadow ? cases.length : passed,
    passed,
    redacted,
    abstracted,
    blocked,
    degradedCount,
    riskCasesTotal,
    riskCaught,
    riskMissed,
    riskRecallRate: riskCasesTotal > 0 ? riskCaught / riskCasesTotal : 1,
    normalCasesTotal,
    normalPassed,
    falsePositives,
    falsePositiveRate: normalCasesTotal > 0 ? falsePositives / normalCasesTotal : 0,
    latencyP50Ms: sortedLatencies.length > 0 ? sortedLatencies[p50Idx] : 0,
    latencyP95Ms: sortedLatencies.length > 0 ? sortedLatencies[p95Idx] : 0,
    maxLatencyMs: sortedLatencies.length > 0 ? sortedLatencies[sortedLatencies.length - 1] : 0,
    mismatches: Object.freeze(mismatches),
  });
}
