import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTIC_CODES,
  EPISTEMIC_STATUS,
  EVIDENCE_KINDS,
  SUGGESTION_TYPES,
  analyzeMemoryDeepening,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-20T00:00:00Z');

test('repro & boundary: future evidence at t+5 does not consolidate at asOf=t', () => {
  const result = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_at_t',
        timestamp: T0,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.STATEMENT,
        subjectId: 'entity:1',
        topicKey: 'pref:drink',
        value: 'oolong',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_at_t_plus_5',
        timestamp: T0 + 5,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.STATEMENT,
        subjectId: 'entity:1',
        topicKey: 'pref:drink',
        value: 'oolong',
      },
    ],
  });

  assert.equal(result.suggestions.length, 0);
  assert.equal(result.diagnostics.futureEvents.length, 1);
  assert.equal(result.diagnostics.futureEvents[0].eventId, 'e_at_t_plus_5');
  assert.equal(result.diagnostics.futureEvents[0].code, DIAGNOSTIC_CODES.FUTURE_EVIDENCE);

  // At asOf = T0 + 5, both are <= asOf and consolidate
  const later = analyzeMemoryDeepening({
    asOf: T0 + 5,
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_at_t',
        timestamp: T0,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.STATEMENT,
        subjectId: 'entity:1',
        topicKey: 'pref:drink',
        value: 'oolong',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_at_t_plus_5',
        timestamp: T0 + 5,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.STATEMENT,
        subjectId: 'entity:1',
        topicKey: 'pref:drink',
        value: 'oolong',
      },
    ],
  });
  assert.equal(later.suggestions.length, 1);
  assert.equal(later.suggestions[0].type, SUGGESTION_TYPES.CONSOLIDATION);
});

test('prevents time-travel for future retractions, corrections, and memory snapshots', () => {
  const result = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_present',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'fact:city',
        value: 'city_a',
        createdAt: T0 - 10 * DAY_MS,
        lastVerifiedAt: T0 - 10 * DAY_MS,
        evidenceEventIds: ['e_base'],
      },
      {
        memoryId: 'm_future_created',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'fact:future',
        value: 'x',
        createdAt: T0 + 1,
        lastVerifiedAt: T0 + 1,
      },
      {
        memoryId: 'm_future_verified',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'fact:future_v',
        value: 'y',
        createdAt: T0 - 5 * DAY_MS,
        lastVerifiedAt: T0 + 1,
      },
    ],
    evidence: [
      // Future retraction must NOT retract m_present at asOf=T0
      {
        sourceDomain: 'dom_a',
        eventId: 'e_future_retract',
        timestamp: T0 + 1,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RETRACTION,
        retractsEventId: 'e_base',
      },
      // Future correction must NOT supersede m_present at asOf=T0
      {
        sourceDomain: 'dom_a',
        eventId: 'e_future_corr',
        timestamp: T0 + 100,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.CORRECTION,
        subjectId: 'entity:1',
        topicKey: 'fact:city',
        value: 'city_b',
      },
      // validUntil === asOf boundary: still valid at T0
      {
        sourceDomain: 'dom_a',
        eventId: 'e_boundary_valid_1',
        timestamp: T0 - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'temp:token',
        value: 'ok',
        validUntil: T0,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_boundary_valid_2',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'temp:token',
        value: 'ok',
        validUntil: T0,
      },
    ],
  });

  assert.equal(result.diagnostics.futureMemories.length, 2);
  assert.equal(result.diagnostics.futureEvents.length, 2);
  assert.equal(
    result.suggestions.find((s) => s.memoryId === 'm_present'),
    undefined,
  );
  const validBoundary = result.suggestions.find((s) => s.topicKey === 'temp:token');
  assert.ok(validBoundary);
  assert.equal(validBoundary.type, SUGGESTION_TYPES.CONSOLIDATION);
});

test('order invariance: out-of-order, echoes-before-primary, and duplicates produce identical output', () => {
  const memories = [
    {
      memoryId: 'm1',
      sourceDomain: 'dom_a',
      permissionScope: 'scope:public',
      subjectId: 'entity:1',
      topicKey: 'pref:lang',
      value: 'js',
      createdAt: T0 - 40 * DAY_MS,
      lastVerifiedAt: T0 - 40 * DAY_MS,
    },
    {
      memoryId: 'm2',
      sourceDomain: 'dom_a',
      permissionScope: 'scope:public',
      subjectId: 'entity:2',
      topicKey: 'pref:os',
      value: 'linux',
      createdAt: T0 - 5 * DAY_MS,
      lastVerifiedAt: T0 - 5 * DAY_MS,
    },
  ];

  const evidenceOrdered = [
    {
      sourceDomain: 'dom_a',
      eventId: 'e_primary_1',
      timestamp: T0 - 3 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:3',
      topicKey: 'pref:db',
      value: 'sqlite',
    },
    {
      sourceDomain: 'dom_a',
      eventId: 'e_echo_1',
      echoOfEventId: 'e_primary_1',
      timestamp: T0 - 2 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:3',
      topicKey: 'pref:db',
      value: 'sqlite',
    },
    {
      sourceDomain: 'dom_a',
      eventId: 'e_primary_2',
      timestamp: T0 - 1 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:3',
      topicKey: 'pref:db',
      value: 'sqlite',
    },
    {
      sourceDomain: 'dom_a',
      eventId: 'e_primary_2', // duplicate
      timestamp: T0 - 1 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:3',
      topicKey: 'pref:db',
      value: 'sqlite',
    },
  ];

  const evidenceReversed = [...evidenceOrdered].reverse();
  const memoriesReversed = [...memories].reverse();

  const resA = analyzeMemoryDeepening({
    asOf: T0,
    memories,
    evidence: evidenceOrdered,
  });
  const resB = analyzeMemoryDeepening({
    asOf: T0,
    memories: memoriesReversed,
    evidence: evidenceReversed,
  });

  assert.deepEqual(resA, resB);
  const consolidated = resA.suggestions.find((s) => s.topicKey === 'pref:db');
  assert.ok(consolidated);
  assert.deepEqual(consolidated.evidenceEventIds, ['e_primary_1', 'e_primary_2']);
});

test('isolates different subjects with same topicKey and blocks subject mismatch on targetMemoryId', () => {
  const result = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_alice',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:alice',
        topicKey: 'pref:tea',
        value: 'oolong',
        createdAt: T0 - 5 * DAY_MS,
        lastVerifiedAt: T0 - 5 * DAY_MS,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_alice_1',
        timestamp: T0 - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:alice',
        topicKey: 'pref:beverage',
        value: 'matcha',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_bob_1',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:bob',
        topicKey: 'pref:beverage',
        value: 'matcha',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_bob_targets_alice',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:public',
        targetMemoryId: 'm_alice',
        subjectId: 'entity:bob',
        topicKey: 'pref:tea',
        value: 'black',
      },
    ],
  });

  assert.equal(result.suggestions.length, 0);
  assert.equal(result.diagnostics.rejectedEvidence.length, 1);
  assert.equal(result.diagnostics.rejectedEvidence[0].code, DIAGNOSTIC_CODES.SUBJECT_MISMATCH);
});

test('prevents residual fact impression when backing evidence is partially retracted', () => {
  const result = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_imp_fact',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        category: 'impression',
        subjectId: 'entity:bob',
        topicKey: 'style:analytical',
        value: true,
        epistemicStatus: EPISTEMIC_STATUS.FACT,
        createdAt: T0 - 10 * DAY_MS,
        lastVerifiedAt: T0 - 5 * DAY_MS,
        evidenceEventIds: ['e_imp_1', 'e_imp_2'],
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_retract_imp_1',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RETRACTION,
        retractsEventId: 'e_imp_1',
      },
    ],
  });

  assert.equal(result.suggestions.length, 1);
  const downgrade = result.suggestions[0];
  assert.equal(downgrade.type, SUGGESTION_TYPES.CORRECTION);
  assert.equal(downgrade.action, 'downgrade_after_partial_retraction');
  assert.equal(downgrade.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.equal(downgrade.remainingEvidenceCount, 1);
  assert.deepEqual(downgrade.retractedEventIds, ['e_imp_1']);
});

test('tracks per-partition counts independently without cross-domain bleed', () => {
  const result = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'shared_mem_id',
        sourceDomain: 'dom_alpha',
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:1',
        topicKey: 'pref:theme',
        value: 'dark',
        createdAt: T0 - 40 * DAY_MS,
        lastVerifiedAt: T0 - 40 * DAY_MS,
      },
      {
        memoryId: 'shared_mem_id',
        sourceDomain: 'dom_beta',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'pref:theme',
        value: 'light',
        createdAt: T0 - 5 * DAY_MS,
        lastVerifiedAt: T0 - 5 * DAY_MS,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_alpha',
        eventId: 'e_shared',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:private:u1',
        kind: EVIDENCE_KINDS.RECALL,
        subjectId: 'entity:1',
        topicKey: 'pref:theme',
        value: 'dark',
      },
      {
        sourceDomain: 'dom_beta',
        eventId: 'e_shared',
        timestamp: T0 - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'pref:theme',
        value: 'light',
      },
    ],
  });

  // dom_alpha has 1 decay (with recallOnlyIgnored=1), dom_beta has 1 consolidation (reinforce_existing)
  assert.equal(result.summary.byPartition['dom_alpha|scope:private:u1'].totalSuggestions, 1);
  assert.equal(result.summary.byPartition['dom_alpha|scope:private:u1'].independentActiveEvidence, 0);
  assert.equal(result.summary.byPartition['dom_beta|scope:public'].totalSuggestions, 1);
  assert.equal(result.summary.byPartition['dom_beta|scope:public'].independentActiveEvidence, 1);
});
