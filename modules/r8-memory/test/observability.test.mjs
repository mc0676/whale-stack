import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';
import {
  evaluateObservabilitySnapshot,
  runDefaultObservabilityCheck,
} from '../bench/observability_check.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

test('explicit 1-year-old short_term evidence never endorses current action across analyzeReviewed, ledger, and selector', () => {
  const rows = [
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'st_1yr',
        timestamp: T0 - 365 * DAY_MS,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'short_term_expired:action',
        value: 'buy_milk',
        ttlClass: 'short_term',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'st_now',
        timestamp: T0,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'u1',
        topicKey: 'short_term_expired:action',
        value: 'buy_milk',
        ttlClass: 'short_term',
      },
    },
  ];

  assert.equal(analyzeReviewed(rows, T0).interests.length, 0);

  const ledger = createReviewedLedger();
  ledger.ingest(rows, T0);
  assert.equal(ledger.getInterests(T0).length, 0);

  // Selector must also reject 1-year-old short_term candidate
  const sel = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'old_st_todo',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 'todo:old',
        category: SELECTOR_CATEGORIES.OPEN_TODO,
        value: 'stale_action',
        timestamp: T0 - 365 * DAY_MS,
        ttlClass: 'short_term',
        verified: true,
      },
    ],
  });
  assert.equal(sel.selected.length, 0);
  assert.ok(sel.omitted.some((o) => o.id === 'old_st_todo' && o.reason === OMISSION_REASONS.OUTDATED));
});

test('observability check output is <= 4KB, simulatedOnly=true, and distinguishes unknown from 0 on insufficient data', () => {
  const insufficient = evaluateObservabilitySnapshot({ sampleCount: 0 });
  assert.equal(insufficient.status, 'insufficient_data');
  assert.equal(insufficient.simulatedOnly, true);
  assert.equal(insufficient.realUsage, false);
  assert.equal(insufficient.metrics.overConsolidation, 'unknown');
  assert.equal(insufficient.metrics.crossDomainLeaks, 'unknown');

  const report = runDefaultObservabilityCheck();
  assert.equal(report.status, 'pass');
  assert.equal(report.simulatedOnly, true);
  assert.equal(report.realUsage, false);
  assert.ok(Buffer.byteLength(JSON.stringify(report), 'utf8') <= 4096);
});

test('fault injection: observability check detects every failure class', () => {
  const cases = [
    {
      name: 'short_term_over_consolidation',
      input: {
        sampleCount: 1,
        reviewedResult: { interests: [{ topicKey: 'short_term_expired:x' }] },
      },
      expectedAnomaly: 'short_term_over_consolidation',
    },
    {
      name: 'missing_evidence_provenance',
      input: {
        sampleCount: 1,
        engineResult: { diagnostics: { rejectedEvidence: [{ reason: 'invalid' }] }, suggestions: [] },
      },
      expectedAnomaly: 'missing_evidence_provenance',
    },
    {
      name: 'high_new_window_omission',
      input: {
        sampleCount: 1,
        selectorResult: {
          usedBytes: 100,
          stats: { coverageRate: 0.2, crossDomainLeaked: 0, omissionReasons: {} },
        },
      },
      expectedAnomaly: 'high_new_window_omission',
    },
    {
      name: 'cross_domain_leak_detected',
      input: {
        sampleCount: 1,
        selectorResult: {
          usedBytes: 100,
          stats: { coverageRate: 1, crossDomainLeaked: 1, omissionReasons: {} },
        },
      },
      expectedAnomaly: 'cross_domain_leak_detected',
    },
    {
      name: 'retracted_fact_resurrection',
      input: {
        sampleCount: 1,
        ledgerResult: { resurrectedCount: 1 },
      },
      expectedAnomaly: 'retracted_fact_resurrection',
    },
  ];

  for (const c of cases) {
    const res = evaluateObservabilitySnapshot(c.input);
    assert.equal(res.status, 'fail', `Fault ${c.name} should fail`);
    assert.ok(
      res.anomalies.includes(c.expectedAnomaly),
      `Fault ${c.name} should include ${c.expectedAnomaly}`,
    );
  }
});
