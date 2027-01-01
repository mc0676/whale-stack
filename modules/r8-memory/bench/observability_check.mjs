/**
 * Offline observability & quality-check runner for modules/r8-memory.
 * Uses ONLY existing public APIs (no new production exports, no server, no real DB).
 * Emits a sanitized summary strictly <= 4096 UTF-8 bytes, distinguishing `unknown` from `0`.
 *
 * Run with: node modules/r8-memory/bench/observability_check.mjs
 */

import {
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Evaluate sanitized observability metrics from module outputs.
 * Distinguishes `unknown` (null) when sample is insufficient from numeric `0`.
 */
export function evaluateObservabilitySnapshot(inputs = {}) {
  const t0 = performance.now();
  const {
    engineResult = null,
    reviewedResult = null,
    ledgerResult = null,
    selectorResult = null,
    sampleCount = 0,
  } = inputs;

  if (sampleCount <= 0 || (!engineResult && !reviewedResult && !ledgerResult && !selectorResult)) {
    return {
      status: 'insufficient_data',
      simulatedOnly: true,
      realUsage: false,
      metrics: {
        overConsolidation: 'unknown',
        evidenceMissing: 'unknown',
        criticalDetailOmissionRate: 'unknown',
        crossDomainLeaks: 'unknown',
        retractionIntegrityFailures: 'unknown',
        conflictCount: 'unknown',
        selectorUsedBytes: 'unknown',
      },
      anomalies: ['insufficient_sample_data'],
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const anomalies = [];

  const overConsolidation = reviewedResult
    ? reviewedResult.interests.filter((i) => i.topicKey.startsWith('short_term_expired:')).length
    : 'unknown';
  if (typeof overConsolidation === 'number' && overConsolidation > 0) {
    anomalies.push('short_term_over_consolidation');
  }

  const evidenceMissing = engineResult
    ? engineResult.diagnostics.rejectedEvidence.length
    : 'unknown';
  if (typeof evidenceMissing === 'number' && evidenceMissing > 0) {
    anomalies.push('missing_evidence_provenance');
  }

  const criticalDetailOmissionRate = selectorResult
    ? Number((1 - selectorResult.stats.coverageRate).toFixed(4))
    : 'unknown';
  if (typeof criticalDetailOmissionRate === 'number' && criticalDetailOmissionRate > 0.5) {
    anomalies.push('high_new_window_omission');
  }

  const crossDomainLeaks = selectorResult
    ? selectorResult.stats.crossDomainLeaked
    : 'unknown';
  if (typeof crossDomainLeaks === 'number' && crossDomainLeaks > 0) {
    anomalies.push('cross_domain_leak_detected');
  }

  const retractionIntegrityFailures = ledgerResult
    ? ledgerResult.resurrectedCount ?? 0
    : 'unknown';
  if (typeof retractionIntegrityFailures === 'number' && retractionIntegrityFailures > 0) {
    anomalies.push('retracted_fact_resurrection');
  }

  const conflictCount =
    (engineResult
      ? engineResult.suggestions.filter((s) => s.type === 'correction').length
      : 0) +
    (selectorResult ? selectorResult.stats.omissionReasons?.conflict_withheld || 0 : 0);

  const selectorUsedBytes = selectorResult ? selectorResult.usedBytes : 'unknown';

  const status = anomalies.length === 0 ? 'pass' : 'fail';
  const elapsedMs = Number((performance.now() - t0).toFixed(2));

  const report = {
    status,
    simulatedOnly: true,
    realUsage: false,
    sampleCount,
    metrics: {
      overConsolidation,
      evidenceMissing,
      criticalDetailOmissionRate,
      crossDomainLeaks,
      retractionIntegrityFailures,
      conflictCount,
      selectorUsedBytes,
    },
    anomalies,
    elapsedMs,
  };

  return report;
}

export function runDefaultObservabilityCheck() {
  const T0 = 1_760_000_000_000;

  const engineResult = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'obs_m1',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 't:1',
        value: 'v1',
        createdAt: T0 - 40 * DAY_MS,
        lastVerifiedAt: T0 - 40 * DAY_MS,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'obs_e1',
        timestamp: T0 - 1000,
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 't:2',
        value: 'v2',
      },
    ],
  });

  const reviewedRows = [
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'obs_lt_1',
        timestamp: T0 - 365 * DAY_MS,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'fact:lt',
        value: 'long_term_ok',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'obs_lt_2',
        timestamp: T0,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'fact:lt',
        value: 'long_term_ok',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'obs_st_old',
        timestamp: T0 - 365 * DAY_MS,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'short_term_expired:action',
        value: 'old_action',
        ttlClass: 'short_term',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'obs_st_new',
        timestamp: T0,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'short_term_expired:action',
        value: 'old_action',
        ttlClass: 'short_term',
      },
    },
  ];

  const reviewedResult = analyzeReviewed(reviewedRows, T0);

  // Tombstone expiry + restart + replay check
  let ledger = createReviewedLedger({
    policy: { tombstoneTtlMs: 10 * DAY_MS },
  });
  ledger.ingest(reviewedRows, T0 - 20 * DAY_MS);
  ledger.retract(
    {
      eventId: 'obs_lt_1',
      domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
      scopeId: 'sc1',
      subjectId: 'u1',
      timestamp: T0 - 15 * DAY_MS,
    },
    T0 - 15 * DAY_MS,
  );
  ledger.prune(T0); // expires tombstone at 15d > 10d
  ledger = createReviewedLedger({ snapshot: ledger.snapshot(), policy: ledger.policy });
  const replay = ledger.ingest([reviewedRows[0]], T0);
  const resurrectedCount = replay.interests.some((i) => i.topicKey === 'fact:lt') ? 1 : 0;

  const selectorResult = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    byteBudget: 2048,
    candidates: [
      {
        id: 'sel_ok',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 't:ok',
        category: 'fact',
        value: 'ok',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'sel_other',
        sourceDomain: 'dom_b',
        permissionScope: 'scope:b',
        subjectId: 'u1',
        topicKey: 't:other',
        category: 'fact',
        value: 'secret',
        timestamp: T0 - 1000,
        verified: true,
      },
    ],
  });

  return evaluateObservabilitySnapshot({
    sampleCount: reviewedRows.length + 3,
    engineResult,
    reviewedResult,
    ledgerResult: { resurrectedCount },
    selectorResult,
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const report = runDefaultObservabilityCheck();
  const json = JSON.stringify(report);
  if (Buffer.byteLength(json, 'utf8') > 4096) {
    throw new Error(`Observability summary exceeded 4KB: ${Buffer.byteLength(json, 'utf8')} bytes`);
  }
  console.log(json);
}
