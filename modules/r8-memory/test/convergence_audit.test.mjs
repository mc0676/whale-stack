import test from 'node:test';
import assert from 'node:assert/strict';
import * as r8 from '../index.mjs';

const T0 = 1_760_000_000_000;

test('preserves exact public exports snapshot', () => {
  const actualExports = Object.keys(r8).sort();
  assert.deepEqual(actualExports, [
    'ADAPTER_ROLES',
    'DEFAULT_LEDGER_LIMITS',
    'DEFAULT_LEDGER_POLICY',
    'DEFAULT_POLICY',
    'DIAGNOSTIC_CODES',
    'EPISTEMIC_STATUS',
    'EVIDENCE_KINDS',
    'OMISSION_REASONS',
    'ORIGIN_TYPES',
    'REVIEWED_DOMAIN_KINDS',
    'SELECTOR_CATEGORIES',
    'SUGGESTION_TYPES',
    'adaptLegacyMemoryRecords',
    'analyzeMemoryDeepening',
    'analyzeReviewed',
    'compareBridgePolicies',
    'createReviewedLedger',
    'normalizePolicy',
    'parseTimestamp',
    'runImpressionForgettingCycle',
    'selectMemorySuggestions',
    'toTrustedScope',
    'validateEvidenceItem',
    'validateMemoryItem',
    'validateReviewedEvent',
  ]);
});

test('prevents legacy string sourceDomain from spoofing new-style domain triplet trustedScope', () => {
  const res = r8.selectMemorySuggestions({
    asOf: T0,
    trustedScope: {
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
    },
    byteBudget: 4096,
    candidates: [
      {
        id: 'spoofed_string_cand',
        sourceDomain: JSON.stringify(['group_chat', 'dom_1', 'sess_1']),
        permissionScope: 'scope_1',
        subjectId: 'u1',
        topicKey: 't:1',
        category: r8.SELECTOR_CATEGORIES.FACT,
        value: 'spoofed',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'legit_triplet_cand',
        domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_1',
        subjectId: 'u1',
        topicKey: 't:2',
        category: r8.SELECTOR_CATEGORIES.FACT,
        value: 'legit',
        timestamp: T0 - 500,
        verified: true,
      },
    ],
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'legit_triplet_cand');
  assert.equal(res.stats.crossDomainBlocked, 1);
  assert.equal(res.stats.crossDomainLeaked, 0);
});
