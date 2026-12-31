import { adaptUnifiedInput } from './adapter.mjs';
import { DECISIONS } from './constants.mjs';
import { filterContent } from './filter.mjs';
import { guardOutbound } from './outbound.mjs';
import { reviewEvent } from './review.mjs';

export function evaluateBatch(cases = []) {
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array');
  }

  let passed = 0;
  let redacted = 0;
  let abstracted = 0;
  let blocked = 0;

  let riskCasesTotal = 0;
  let riskCaught = 0;
  let riskMissed = 0;

  let normalCasesTotal = 0;
  let normalPassed = 0;
  let falsePositives = 0;

  const mismatches = [];

  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    const id = typeof item?.id === 'string' ? item.id : `case-${i}`;
    const mode = item?.mode ?? 'review';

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

    const actual = result.decision;
    if (actual === DECISIONS.PASS) passed += 1;
    else if (actual === DECISIONS.REDACT) redacted += 1;
    else if (actual === DECISIONS.ABSTRACT) abstracted += 1;
    else if (actual === DECISIONS.BLOCK) blocked += 1;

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

  return Object.freeze({
    total: cases.length,
    passed,
    redacted,
    abstracted,
    blocked,
    riskCasesTotal,
    riskCaught,
    riskMissed,
    riskRecallRate: riskCasesTotal > 0 ? riskCaught / riskCasesTotal : 1,
    normalCasesTotal,
    normalPassed,
    falsePositives,
    falsePositiveRate: normalCasesTotal > 0 ? falsePositives / normalCasesTotal : 0,
    mismatches: Object.freeze(mismatches),
  });
}
