import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTIC_CODES,
  EPISTEMIC_STATUS,
  EVIDENCE_KINDS,
  ORIGIN_TYPES,
  SUGGESTION_TYPES,
  analyzeMemoryDeepening,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = Date.parse('2026-12-01T00:00:00Z');

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const val of Object.values(obj)) {
      deepFreeze(val);
    }
  }
  return obj;
}

test('rejects evidence missing required abstract provenance fields', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    evidence: [
      { eventId: 'e1', timestamp: BASE_TS, permissionScope: 'scope:a' }, // missing sourceDomain
      { sourceDomain: 'dom_a', timestamp: BASE_TS, permissionScope: 'scope:a' }, // missing eventId
      { sourceDomain: 'dom_a', eventId: 'e3', permissionScope: 'scope:a' }, // missing timestamp
      { sourceDomain: 'dom_a', eventId: 'e4', timestamp: BASE_TS }, // missing permissionScope
    ],
  });

  assert.equal(result.suggestions.length, 0);
  assert.equal(result.diagnostics.rejectedEvidence.length, 4);
  for (const item of result.diagnostics.rejectedEvidence) {
    assert.equal(item.code, DIAGNOSTIC_CODES.INVALID_PROVENANCE);
  }
});

test('never mutates frozen input memories or evidence and always marks advisoryOnly', () => {
  const memories = deepFreeze([
    {
      memoryId: 'm1',
      sourceDomain: 'dom_a',
      permissionScope: 'scope:public',
      subjectId: 'entity:1',
      topicKey: 'pref:drink',
      value: 'tea',
      createdAt: BASE_TS - 40 * DAY_MS,
      lastVerifiedAt: BASE_TS - 40 * DAY_MS,
      weight: 0.9,
      evidenceEventIds: ['e_old'],
    },
  ]);
  const evidence = deepFreeze([
    {
      sourceDomain: 'dom_a',
      eventId: 'e_new_1',
      timestamp: BASE_TS - 2 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:2',
      topicKey: 'pref:color',
      value: 'blue',
    },
    {
      sourceDomain: 'dom_a',
      eventId: 'e_new_2',
      timestamp: BASE_TS - 1 * DAY_MS,
      permissionScope: 'scope:public',
      subjectId: 'entity:2',
      topicKey: 'pref:color',
      value: 'blue',
    },
  ]);

  const result = analyzeMemoryDeepening({ memories, evidence, asOf: BASE_TS });
  assert.equal(result.summary.advisoryOnly, true);
  assert.equal(result.summary.mutatesFormalMemory, false);
  assert.equal(memories[0].weight, 0.9);
  assert.ok(result.suggestions.length >= 2);
  for (const s of result.suggestions) {
    assert.equal(s.advisoryOnly, true);
    assert.equal(s.mutatesFormalMemory, false);
  }
});

test('excludes recall and reinjection from independent evidence and decay reset', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    memories: [
      {
        memoryId: 'm_stale',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'topic:habit',
        value: 'morning_run',
        createdAt: BASE_TS - 45 * DAY_MS,
        lastVerifiedAt: BASE_TS - 45 * DAY_MS,
      },
    ],
    evidence: [
      // Recall & reinjection targeting the stale memory's topic must NOT reset decay
      {
        sourceDomain: 'dom_a',
        eventId: 'e_recall_1',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RECALL,
        subjectId: 'entity:1',
        topicKey: 'topic:habit',
        value: 'morning_run',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_reinj_1',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        originType: ORIGIN_TYPES.REINJECTION,
        isReinjection: true,
        subjectId: 'entity:1',
        topicKey: 'topic:habit',
        value: 'morning_run',
      },
      // Only 1 primary + 1 memory_echo on a new topic must NOT consolidate
      {
        sourceDomain: 'dom_a',
        eventId: 'e_primary_only',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'topic:skill',
        value: 'rust',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_echo_only',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        originType: ORIGIN_TYPES.MEMORY_ECHO,
        subjectId: 'entity:2',
        topicKey: 'topic:skill',
        value: 'rust',
      },
    ],
  });

  assert.equal(result.diagnostics.ignoredNonIndependent.length, 3);
  const decay = result.suggestions.find((s) => s.type === SUGGESTION_TYPES.DECAY);
  assert.ok(decay, 'stale memory should still get decay suggestion despite recall/reinjection');
  assert.equal(decay.memoryId, 'm_stale');
  assert.equal(decay.recallOnlyIgnored, 2);

  const consolidatedSkill = result.suggestions.find(
    (s) => s.type === SUGGESTION_TYPES.CONSOLIDATION && s.topicKey === 'topic:skill',
  );
  assert.equal(consolidatedSkill, undefined);
});

test('deduplicates repeated eventIds and same-origin echoes idempotently', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e1',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'topic:lang',
        value: 'ts',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e1', // exact duplicate eventId
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'topic:lang',
        value: 'ts',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e2_echo',
        echoOfEventId: 'e1', // derived echo of e1, not independent
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'topic:lang',
        value: 'ts',
      },
    ],
  });

  assert.equal(result.diagnostics.duplicateEvents.length, 1);
  assert.equal(result.diagnostics.ignoredNonIndependent.length, 1);
  assert.equal(
    result.diagnostics.ignoredNonIndependent[0].code,
    DIAGNOSTIC_CODES.DUPLICATE_ORIGIN_ECHO,
  );
  assert.equal(result.suggestions.length, 0);
});

test('protects explicitRemember memories from decay and silent overwrite', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    memories: [
      {
        memoryId: 'm_pinned_1',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:u1',
        topicKey: 'pref:allergies',
        value: 'peanuts',
        explicitRemember: true,
        createdAt: BASE_TS - 120 * DAY_MS,
        lastVerifiedAt: BASE_TS - 120 * DAY_MS,
      },
      {
        memoryId: 'm_pinned_2',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:u1',
        topicKey: 'pref:timezone',
        value: 'UTC+8',
        explicitRemember: true,
        createdAt: BASE_TS - 10 * DAY_MS,
        lastVerifiedAt: BASE_TS - 10 * DAY_MS,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_tz_casual',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:u1',
        topicKey: 'pref:timezone',
        value: 'UTC+9',
        explicitRemember: false,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_remember_new',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:u1',
        topicKey: 'pref:editor',
        value: 'neovim',
        explicitRemember: true,
      },
    ],
  });

  // m_pinned_1 must NOT decay
  assert.equal(
    result.suggestions.find((s) => s.type === SUGGESTION_TYPES.DECAY),
    undefined,
  );
  assert.equal(result.diagnostics.protectedFromDecay.length, 1);
  assert.equal(result.diagnostics.protectedFromDecay[0].memoryId, 'm_pinned_1');

  // m_pinned_2 conflict requires review rather than silent supersede
  const conflict = result.suggestions.find(
    (s) => s.type === SUGGESTION_TYPES.CORRECTION && s.memoryId === 'm_pinned_2',
  );
  assert.ok(conflict);
  assert.equal(conflict.action, 'protected_memory_conflict');
  assert.equal(conflict.requiresReview, true);

  // e_remember_new creates protected fact candidate even with 1 event
  const created = result.suggestions.find(
    (s) => s.type === SUGGESTION_TYPES.CONSOLIDATION && s.topicKey === 'pref:editor',
  );
  assert.ok(created);
  assert.equal(created.protected, true);
  assert.equal(created.epistemicStatus, EPISTEMIC_STATUS.FACT);
});

test('distinguishes fact vs speculation based on independence and epistemicHint', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    evidence: [
      // Derived/speculative claims even with 2 events stay speculation
      {
        sourceDomain: 'dom_a',
        eventId: 'e_spec_1',
        timestamp: BASE_TS - 3 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'trait:mood',
        value: 'tired',
        epistemicHint: EPISTEMIC_STATUS.SPECULATION,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_spec_2',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'trait:mood',
        value: 'tired',
        originType: ORIGIN_TYPES.DERIVED,
      },
      // Two independent primary observations become fact
      {
        sourceDomain: 'dom_a',
        eventId: 'e_fact_1',
        timestamp: BASE_TS - 3 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'role:maintainer',
        value: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_fact_2',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'role:maintainer',
        value: true,
      },
    ],
  });

  const spec = result.suggestions.find((s) => s.topicKey === 'trait:mood');
  const fact = result.suggestions.find((s) => s.topicKey === 'role:maintainer');
  assert.ok(spec);
  assert.equal(spec.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.ok(fact);
  assert.equal(fact.epistemicStatus, EPISTEMIC_STATUS.FACT);
});
