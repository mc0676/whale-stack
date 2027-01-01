import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISTEMIC_STATUS,
  SUGGESTION_TYPES,
  analyzeMemoryDeepening,
  runImpressionForgettingCycle,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

test('blocks emotion intensity, self-restatement, recall, speculation, and multi-source relay from creating facts', () => {
  const res = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      // High emotion intensity outbursts -> must NOT become fact
      {
        sourceDomain: 'dom_a',
        eventId: 'e_emo_1',
        timestamp: T0 - 3000,
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        impressionTrait: 'mood:angry',
        value: true,
        emotionIntensity: 0.98,
        isEmotionalExpression: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_emo_2',
        timestamp: T0 - 2000,
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        impressionTrait: 'mood:angry',
        value: true,
        emotionIntensity: 0.95,
        isEmotionalExpression: true,
      },
      // Self-restatement -> must NOT reinforce
      {
        sourceDomain: 'dom_a',
        eventId: 'e_primary_1',
        timestamp: T0 - 3000,
        permissionScope: 'scope:public',
        subjectId: 'entity:p2',
        impressionTrait: 'style:direct',
        value: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_self_restate',
        timestamp: T0 - 2000,
        permissionScope: 'scope:public',
        originType: 'self_restatement',
        subjectId: 'entity:p2',
        impressionTrait: 'style:direct',
        value: true,
      },
      // Multi-source relay of the SAME underlying event -> must count as 1, stay speculation
      {
        sourceDomain: 'dom_a',
        eventId: 'e_relay_src1',
        relayOfEventId: 'orig_evt_99',
        timestamp: T0 - 3000,
        permissionScope: 'scope:public',
        subjectId: 'entity:p3',
        impressionTrait: 'role:lead',
        value: true,
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_relay_src2',
        relayOfEventId: 'orig_evt_99',
        timestamp: T0 - 2000,
        permissionScope: 'scope:public',
        subjectId: 'entity:p3',
        impressionTrait: 'role:lead',
        value: true,
      },
    ],
  });

  const p1 = res.suggestions.find((s) => s.subjectId === 'entity:p1');
  assert.ok(p1);
  assert.equal(p1.type, SUGGESTION_TYPES.PERSON_IMPRESSION);
  assert.equal(p1.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.ok(p1.provenance);
  assert.equal(typeof p1.uncertainty, 'number');
  assert.ok(p1.uncertainty > 0.5);

  const p2 = res.suggestions.find((s) => s.subjectId === 'entity:p2');
  assert.ok(p2);
  assert.equal(p2.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);

  const p3 = res.suggestions.find((s) => s.subjectId === 'entity:p3');
  assert.ok(p3);
  assert.equal(p3.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.equal(p3.independentEvidenceCount, 1);
});

test('protects importantExperience and explicitRemember from low-frequency forgetting; short-term only lowers priority', () => {
  const res = analyzeMemoryDeepening({
    asOf: T0 + 45 * DAY_MS,
    memories: [
      {
        memoryId: 'm_important',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        topicKey: 'exp:milestone',
        value: 'graduated_2025',
        importantExperience: true,
        createdAt: T0,
        lastVerifiedAt: T0,
      },
      {
        memoryId: 'm_short_term',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        subjectId: 'entity:p1',
        topicKey: 'temp:lunch',
        value: 'noodles',
        createdAt: T0,
        lastVerifiedAt: T0,
      },
    ],
    evidence: [],
  });

  assert.ok(
    res.diagnostics.protectedFromDecay.some((d) => d.memoryId === 'm_important'),
    'importantExperience must be protected from decay',
  );
  const decay = res.suggestions.find((s) => s.memoryId === 'm_short_term');
  assert.ok(decay);
  assert.equal(decay.type, SUGGESTION_TYPES.DECAY);
  assert.equal(decay.recommendedEffect, 'lower_priority');
  assert.equal(decay.mutatesFormalMemory, false);
});

test('30-day closed-loop simulation: high/low activity, mind change, replacement, same-name cross-domain, batch retraction, restart, and policy comparison', () => {
  const sim = runImpressionForgettingCycle({
    startTs: T0,
    days: 30,
    byteBudget: 2048,
  });

  assert.equal(sim.metrics.falseReinforcementCount, 0);
  assert.equal(sim.metrics.falseForgettingCount, 0);
  assert.equal(sim.metrics.crossDomainLeaks, 0);
  assert.equal(sim.metrics.evidenceCompleteness, 1);
  assert.ok(sim.metrics.queryBytes <= 2048);
  assert.ok(sim.metrics.elapsedMs < 1000);

  // Policy comparison: withPolicy blocks false reinforcement compared to naive baseline
  assert.ok(sim.policyComparison.withPolicy.falseReinforcementCount === 0);
  assert.ok(
    sim.policyComparison.withoutPolicy.falseReinforcementCount >
      sim.policyComparison.withPolicy.falseReinforcementCount,
  );

  // Incremental + restart matches full batch for non-retracted active interests
  assert.deepEqual(sim.incrementalInterests, sim.fullBatchInterests);
});

test('counterexample: emotional outburst cannot silently supersede a verified fact impression', () => {
  const res = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_imp_calm',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:public',
        category: 'impression',
        subjectId: 'entity:p1',
        topicKey: 'temperament:calm',
        value: true,
        epistemicStatus: EPISTEMIC_STATUS.FACT,
        createdAt: T0 - 5 * DAY_MS,
        lastVerifiedAt: T0 - 5 * DAY_MS,
        evidenceEventIds: ['e1', 'e2'],
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_angry_burst',
        timestamp: T0 - 1000,
        permissionScope: 'scope:public',
        category: 'impression',
        subjectId: 'entity:p1',
        impressionTrait: 'temperament:calm',
        value: false,
        emotionIntensity: 0.99,
        isEmotionalExpression: true,
      },
    ],
  });

  assert.equal(res.suggestions.length, 1);
  const corr = res.suggestions[0];
  assert.equal(corr.type, SUGGESTION_TYPES.CORRECTION);
  assert.equal(corr.epistemicStatus, EPISTEMIC_STATUS.SPECULATION);
  assert.equal(corr.requiresReview, true);
  assert.equal(corr.action, 'protected_memory_conflict');
});
