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
const BASE_TS = Date.parse('2026-12-15T00:00:00Z');

test('handles outdated information: expired validUntil and newer contradicting evidence', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    memories: [
      {
        memoryId: 'm_expired',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'schedule:sprint',
        value: 'sprint_7',
        createdAt: BASE_TS - 20 * DAY_MS,
        lastVerifiedAt: BASE_TS - 15 * DAY_MS,
        validUntil: BASE_TS - 1 * DAY_MS,
      },
      {
        memoryId: 'm_superseded',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'status:location',
        value: 'city_x',
        createdAt: BASE_TS - 10 * DAY_MS,
        lastVerifiedAt: BASE_TS - 10 * DAY_MS,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_loc_new',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'status:location',
        value: 'city_y',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_old_ev',
        timestamp: BASE_TS - 5 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'temp:flag',
        value: 'on',
        validUntil: BASE_TS - 1 * DAY_MS,
      },
    ],
  });

  const expiredMem = result.suggestions.find((s) => s.memoryId === 'm_expired');
  assert.ok(expiredMem);
  assert.equal(expiredMem.type, SUGGESTION_TYPES.CORRECTION);
  assert.equal(expiredMem.action, 'mark_outdated');

  const supersededMem = result.suggestions.find((s) => s.memoryId === 'm_superseded');
  assert.ok(supersededMem);
  assert.equal(supersededMem.type, SUGGESTION_TYPES.CORRECTION);
  assert.equal(supersededMem.action, 'supersede_outdated');
  assert.equal(supersededMem.oldValue, 'city_x');
  assert.equal(supersededMem.newValue, 'city_y');

  assert.equal(result.diagnostics.outdatedEvents.length, 1);
  assert.equal(result.diagnostics.outdatedEvents[0].eventId, 'e_old_ev');
});

test('handles retraction: invalidates backing memory and blocks partial consolidation', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    memories: [
      {
        memoryId: 'm_backed',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:1',
        topicKey: 'fact:project',
        value: 'alpha',
        createdAt: BASE_TS - 5 * DAY_MS,
        lastVerifiedAt: BASE_TS - 5 * DAY_MS,
        evidenceEventIds: ['e_mem_1'],
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_retract_mem',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RETRACTION,
        retractsEventId: 'e_mem_1',
      },
      // Two events for a new topic, but one is retracted in the same batch
      {
        sourceDomain: 'dom_a',
        eventId: 'e_cand_1',
        timestamp: BASE_TS - 3 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'fact:tool',
        value: 'vite',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_cand_2',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:2',
        topicKey: 'fact:tool',
        value: 'vite',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_retract_cand_2',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RETRACTION,
        retractsEventId: 'e_cand_2',
      },
    ],
  });

  const retractedMem = result.suggestions.find((s) => s.memoryId === 'm_backed');
  assert.ok(retractedMem);
  assert.equal(retractedMem.type, SUGGESTION_TYPES.CORRECTION);
  assert.equal(retractedMem.action, 'retract_memory');

  assert.equal(result.diagnostics.retractedEvents.length, 1);
  assert.equal(result.diagnostics.retractedEvents[0].eventId, 'e_cand_2');

  // With e_cand_2 retracted, only 1 event remains -> must NOT consolidate
  const toolConsolidation = result.suggestions.find(
    (s) => s.type === SUGGESTION_TYPES.CONSOLIDATION && s.topicKey === 'fact:tool',
  );
  assert.equal(toolConsolidation, undefined);
});

test('enforces strict cross-domain and cross-scope isolation', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    memories: [
      {
        memoryId: 'm_private_u1',
        sourceDomain: 'dom_alpha',
        permissionScope: 'scope:private:u1',
        subjectId: 'entity:p1',
        topicKey: 'pref:tea',
        value: 'oolong',
        createdAt: BASE_TS - 5 * DAY_MS,
        lastVerifiedAt: BASE_TS - 5 * DAY_MS,
      },
    ],
    evidence: [
      // 1 event in dom_alpha/public + 1 event in dom_beta/public must NOT merge or consolidate
      {
        sourceDomain: 'dom_alpha',
        eventId: 'e_a_pub',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        topicKey: 'pref:tea',
        value: 'green',
      },
      {
        sourceDomain: 'dom_beta',
        eventId: 'e_b_pub',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        topicKey: 'pref:tea',
        value: 'green',
      },
      // Cross-scope targetMemoryId attack/leak must be blocked
      {
        sourceDomain: 'dom_alpha',
        eventId: 'e_cross_target',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        targetMemoryId: 'm_private_u1',
        subjectId: 'entity:p1',
        topicKey: 'pref:tea',
        value: 'black',
      },
      // Cross-domain retraction targeting e_a_pub from dom_beta must be blocked
      {
        sourceDomain: 'dom_beta',
        eventId: 'e_cross_retract',
        timestamp: BASE_TS,
        permissionScope: 'scope:public',
        kind: EVIDENCE_KINDS.RETRACTION,
        retractsEventId: 'e_a_pub',
      },
    ],
  });

  assert.equal(result.suggestions.length, 0);
  const codes = result.diagnostics.isolationViolations.map((v) => v.code);
  assert.ok(codes.includes(DIAGNOSTIC_CODES.CROSS_DOMAIN_TARGET_BLOCKED));
  assert.ok(codes.includes(DIAGNOSTIC_CODES.CROSS_DOMAIN_RETRACTION_BLOCKED));
});

test('generates person_impression suggestions distinguishing fact, speculation, and conflict', () => {
  const result = analyzeMemoryDeepening({
    asOf: BASE_TS,
    evidence: [
      // Single observation -> speculation
      {
        sourceDomain: 'dom_a',
        eventId: 'e_imp_1',
        timestamp: BASE_TS - 3 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:alice',
        impressionTrait: 'communication:concise',
        value: true,
      },
      // Two independent primary observations -> fact
      {
        sourceDomain: 'dom_a',
        eventId: 'e_imp_2a',
        timestamp: BASE_TS - 3 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:bob',
        impressionTrait: 'style:analytical',
        value: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_imp_2b',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:bob',
        impressionTrait: 'style:analytical',
        value: true,
      },
      // Conflicting observations -> speculation with hasConflict: true
      {
        sourceDomain: 'dom_a',
        eventId: 'e_imp_3a',
        timestamp: BASE_TS - 2 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:carol',
        impressionTrait: 'schedule:early_bird',
        value: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_imp_3b',
        timestamp: BASE_TS - 1 * DAY_MS,
        permissionScope: 'scope:public',
        subjectId: 'entity:carol',
        impressionTrait: 'schedule:early_bird',
        value: false,
      },
    ],
  });

  const alice = result.suggestions.find((s) => s.subjectId === 'entity:alice');
  assert.ok(alice);
  assert.equal(alice.type, SUGGESTION_TYPES.PERSON_IMPRESSION);
  assert.equal(alice.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.equal(alice.hasConflict, false);

  const bob = result.suggestions.find((s) => s.subjectId === 'entity:bob');
  assert.ok(bob);
  assert.equal(bob.type, SUGGESTION_TYPES.PERSON_IMPRESSION);
  assert.equal(bob.epistemicStatus, EPISTEMIC_STATUS.FACT);
  assert.equal(bob.hasConflict, false);

  const carol = result.suggestions.find((s) => s.subjectId === 'entity:carol');
  assert.ok(carol);
  assert.equal(carol.type, SUGGESTION_TYPES.PERSON_IMPRESSION);
  assert.equal(carol.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.equal(carol.hasConflict, true);
});
