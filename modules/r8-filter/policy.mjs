import { DECISIONS, REASON_CODES, VALID_DECISIONS } from './constants.mjs';
import { hasUnsafePropertyDescriptor, isPlainObject } from './contract.mjs';

const VERIFIED_RESULTS = new WeakSet();

export function registerVerifiedResult(result) {
  if (result && typeof result === 'object' && Object.isFrozen(result)) {
    VERIFIED_RESULTS.add(result);
  }
  return result;
}

export const DECISION_SEVERITY = Object.freeze({
  [DECISIONS.PASS]: 0,
  [DECISIONS.REDACT]: 1,
  [DECISIONS.ABSTRACT]: 2,
  [DECISIONS.BLOCK]: 3,
});

export function maxDecision(a, b) {
  const sa = DECISION_SEVERITY[a] ?? DECISION_SEVERITY[DECISIONS.BLOCK];
  const sb = DECISION_SEVERITY[b] ?? DECISION_SEVERITY[DECISIONS.BLOCK];
  return sa >= sb ? a : b;
}

export function extractUpstreamState(rawUpstream) {
  if (rawUpstream === undefined || rawUpstream === null) {
    return Object.freeze({
      present: false,
      valid: true,
      decision: DECISIONS.PASS,
      reasons: Object.freeze([]),
      verifiedText: null,
      abstractText: null,
    });
  }
  if (!isPlainObject(rawUpstream) || hasUnsafePropertyDescriptor(rawUpstream)) {
    return Object.freeze({
      present: true,
      valid: false,
      decision: DECISIONS.BLOCK,
      reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      verifiedText: null,
      abstractText: null,
    });
  }
  // Reject forged or unverified upstream objects not produced by this module.
  if (!VERIFIED_RESULTS.has(rawUpstream)) {
    return Object.freeze({
      present: true,
      valid: false,
      decision: DECISIONS.BLOCK,
      reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      verifiedText: null,
      abstractText: null,
    });
  }
  if (!VALID_DECISIONS.has(rawUpstream.decision)) {
    return Object.freeze({
      present: true,
      valid: false,
      decision: DECISIONS.BLOCK,
      reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      verifiedText: null,
      abstractText: null,
    });
  }
  // Reject label vs diagnostic/factBoundary mismatch.
  if (
    rawUpstream.diagnostic &&
    rawUpstream.diagnostic.decision !== rawUpstream.decision
  ) {
    return Object.freeze({
      present: true,
      valid: false,
      decision: DECISIONS.BLOCK,
      reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      verifiedText: null,
      abstractText: null,
    });
  }
  const reasons = Array.isArray(rawUpstream.diagnostic?.reasons)
    ? rawUpstream.diagnostic.reasons.filter((r) => typeof r === 'string').slice(0, 16)
    : Array.isArray(rawUpstream.reasons)
      ? rawUpstream.reasons.filter((r) => typeof r === 'string').slice(0, 16)
      : [];

  return Object.freeze({
    present: true,
    valid: true,
    decision: rawUpstream.decision,
    reasons: Object.freeze(reasons),
    verifiedText: typeof rawUpstream.text === 'string' ? rawUpstream.text : null,
    abstractText:
      rawUpstream.decision === DECISIONS.ABSTRACT && typeof rawUpstream.text === 'string'
        ? rawUpstream.text
        : null,
  });
}

export function isUnapprovedReplayAfterRedact(upstream, candidateText) {
  if (!upstream.present || upstream.decision !== DECISIONS.REDACT) {
    return false;
  }
  return candidateText !== upstream.verifiedText;
}

export function buildExplanation({
  decision,
  channel = null,
  sourceDomainKind = null,
  targetDomainKind = null,
  reasons = [],
  degraded = false,
}) {
  // Strictly enum/kind-based explanation: zero raw text and zero identifiable IDs.
  const parts = [
    `decision=${decision ?? DECISIONS.BLOCK}`,
    `channel=${channel ?? 'unknown'}`,
    `source=${sourceDomainKind ?? 'unknown'}`,
    `target=${targetDomainKind ?? 'unknown'}`,
    `reasons=${reasons.length > 0 ? reasons.join(',') : REASON_CODES.CLEAN}`,
  ];
  if (degraded) {
    parts.push('degraded=true');
  }
  return parts.join('; ');
}

export function toShadowResult(result) {
  return Object.freeze({
    shadowMode: true,
    observedDecision: result.decision,
    enforcedDecision: DECISIONS.PASS,
    output: null,
    text: null,
    factBoundary: result.factBoundary,
    explanation: result.explanation ?? buildExplanation(result.diagnostic ?? {}),
    provenance: result.provenance,
    diagnostic: result.diagnostic,
  });
}
