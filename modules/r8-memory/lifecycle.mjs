/**
 * Pure offline 30-day closed-loop harness for person impressions & natural forgetting.
 * Reuses existing module entrypoints (`analyzeMemoryDeepening`, `analyzeReviewed`,
 * `createReviewedLedger`, `selectMemorySuggestions`) without duplicating engine logic.
 */

import { EPISTEMIC_STATUS, ORIGIN_TYPES, SUGGESTION_TYPES } from './constants.mjs';
import { analyzeMemoryDeepening } from './engine.mjs';
import { createReviewedLedger } from './ledger.mjs';
import { analyzeReviewed } from './reviewed.mjs';
import { SELECTOR_CATEGORIES, selectMemorySuggestions, toTrustedScope } from './selector.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Run a deterministic 30-day offline closed-loop simulation covering:
 *  - High-activity and low-activity subjects
 *  - Mind changes (corrections) and replacements
 *  - Same-name subjects across isolated domains
 *  - Emotion/recall/self-restatement/multi-source-relay non-fact filtering
 *  - Explicit-remember & important-experience protection vs short-term priority-down
 *  - Batch retraction and ledger snapshot/restore restart
 *  - Policy comparison (withPolicy vs naive withoutPolicy) and incremental vs full-batch parity
 */
export function runImpressionForgettingCycle(options = {}) {
  const {
    startTs = Date.parse('2026-11-01T00:00:00Z'),
    days = 30,
    byteBudget = 2048,
  } = options || {};

  const tStart = performance.now();
  const endTs = startTs + days * DAY_MS;

  const domainA = { kind: 'group_chat', domainId: 'dom_A', sessionId: 'sess_A' };
  const domainB = { kind: 'private_chat', domainId: 'dom_B', sessionId: 'sess_B' };

  // 1. Build 30-day abstract evidence & memory fixture
  const initialMemories = [
    {
      memoryId: 'mem_important_exp',
      sourceDomain: 'dom_A',
      permissionScope: 'scope:A',
      subjectId: 'entity:low',
      topicKey: 'exp:milestone',
      value: 'major_award',
      importantExperience: true,
      createdAt: startTs,
      lastVerifiedAt: startTs,
    },
    {
      memoryId: 'mem_explicit_rem',
      sourceDomain: 'dom_A',
      permissionScope: 'scope:A',
      subjectId: 'entity:low',
      topicKey: 'pref:allergy',
      value: 'sesame',
      explicitRemember: true,
      createdAt: startTs,
      lastVerifiedAt: startTs,
    },
    {
      memoryId: 'mem_short_term',
      sourceDomain: 'dom_A',
      permissionScope: 'scope:A',
      subjectId: 'entity:low',
      topicKey: 'temp:weather_note',
      value: 'rainy_tuesday',
      createdAt: startTs,
      lastVerifiedAt: startTs,
    },
  ];

  const impressionEvidence = [
    // High-activity subject: genuine independent observations + mind change
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_high_1',
      timestamp: startTs + 1 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:high',
      impressionTrait: 'style:verbose',
      value: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_high_2',
      timestamp: startTs + 2 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:high',
      impressionTrait: 'style:verbose',
      value: true,
    },
    // Mind change / replacement on day 15
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_high_3',
      timestamp: startTs + 15 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:high',
      impressionTrait: 'style:concise',
      value: true,
      supersedesEventId: 'imp_high_1',
    },
    // Low-activity subject: noise only (emotion, self-restatement, relay) -> MUST NOT become fact
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_emo_1',
      timestamp: startTs + 3 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:noise',
      impressionTrait: 'trait:impatient',
      value: true,
      emotionIntensity: 0.96,
      isEmotionalExpression: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_emo_2',
      timestamp: startTs + 4 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:noise',
      impressionTrait: 'trait:impatient',
      value: true,
      emotionIntensity: 0.92,
      isEmotionalExpression: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_restate_1',
      timestamp: startTs + 5 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:noise',
      impressionTrait: 'trait:focused',
      value: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_restate_2',
      timestamp: startTs + 6 * DAY_MS,
      permissionScope: 'scope:A',
      originType: ORIGIN_TYPES.SELF_RESTATEMENT,
      subjectId: 'entity:noise',
      impressionTrait: 'trait:focused',
      value: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_relay_1',
      relayOfEventId: 'orig_relay_event',
      timestamp: startTs + 7 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:noise',
      impressionTrait: 'trait:helpful',
      value: true,
    },
    {
      sourceDomain: 'dom_A',
      eventId: 'imp_noise_relay_2',
      relayOfEventId: 'orig_relay_event',
      timestamp: startTs + 8 * DAY_MS,
      permissionScope: 'scope:A',
      subjectId: 'entity:noise',
      impressionTrait: 'trait:helpful',
      value: true,
    },
  ];

  // 2. Run engine with policy
  const engineRes = analyzeMemoryDeepening({
    asOf: endTs,
    memories: initialMemories,
    evidence: impressionEvidence,
  });

  const falseReinforcementWithPolicy = engineRes.suggestions.filter(
    (s) =>
      s.subjectId === 'entity:noise' &&
      s.type === SUGGESTION_TYPES.PERSON_IMPRESSION &&
      s.epistemicStatus === EPISTEMIC_STATUS.FACT,
  ).length;

  // Naive baseline (without policy: strips emotion/self-restatement/relay guards)
  const naiveEvidence = impressionEvidence.map((ev) => ({
    ...ev,
    originType: ORIGIN_TYPES.PRIMARY,
    isEmotionalExpression: false,
    emotionIntensity: 0,
    relayOfEventId: undefined,
  }));
  const naiveRes = analyzeMemoryDeepening({
    asOf: endTs,
    memories: initialMemories,
    evidence: naiveEvidence,
  });
  const falseReinforcementWithoutPolicy = naiveRes.suggestions.filter(
    (s) =>
      s.subjectId === 'entity:noise' &&
      s.type === SUGGESTION_TYPES.PERSON_IMPRESSION &&
      s.epistemicStatus === EPISTEMIC_STATUS.FACT,
  ).length;

  const falseForgettingCount = engineRes.suggestions.filter(
    (s) =>
      s.type === SUGGESTION_TYPES.DECAY &&
      (s.memoryId === 'mem_important_exp' || s.memoryId === 'mem_explicit_rem'),
  ).length;

  const impressionSuggestions = engineRes.suggestions.filter(
    (s) => s.type === SUGGESTION_TYPES.PERSON_IMPRESSION,
  );
  const completeImpressions = impressionSuggestions.filter(
    (s) =>
      s.provenance &&
      Array.isArray(s.provenance.eventIds) &&
      s.provenance.eventIds.length > 0 &&
      typeof s.uncertainty === 'number' &&
      'validUntil' in s,
  ).length;
  const evidenceCompleteness =
    impressionSuggestions.length === 0
      ? 1
      : completeImpressions / impressionSuggestions.length;

  // 3. Reviewed stream: incremental + batch retraction + restart vs full-batch parity
  const reviewedRows = [
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'rev_a_1',
        timestamp: startTs + 10 * DAY_MS,
        domain: domainA,
        scopeId: 'scope_A',
        subjectId: 'same_name',
        topicKey: 'pref:tea',
        value: 'oolong',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'rev_a_2',
        timestamp: startTs + 12 * DAY_MS,
        domain: domainA,
        scopeId: 'scope_A',
        subjectId: 'same_name',
        topicKey: 'pref:tea',
        value: 'oolong',
      },
    },
    // Same-name subject in domain B (must stay completely isolated)
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'rev_b_1',
        timestamp: startTs + 14 * DAY_MS,
        domain: domainB,
        scopeId: 'scope_B',
        subjectId: 'same_name',
        topicKey: 'pref:tea',
        value: 'jasmine',
      },
    },
    // Batch-retractable pair
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'rev_ret_1',
        timestamp: startTs + 16 * DAY_MS,
        domain: domainA,
        scopeId: 'scope_A',
        subjectId: 'same_name',
        topicKey: 'pref:temp',
        value: 'temp_val',
      },
    },
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'rev_ret_2',
        timestamp: startTs + 17 * DAY_MS,
        domain: domainA,
        scopeId: 'scope_A',
        subjectId: 'same_name',
        topicKey: 'pref:temp',
        value: 'temp_val',
      },
    },
  ];

  // Incremental ledger + restart + batch retraction
  let ledger = createReviewedLedger();
  ledger.ingest(reviewedRows.slice(0, 3), startTs + 15 * DAY_MS);
  ledger = createReviewedLedger({ snapshot: ledger.snapshot() }); // simulate restart
  ledger.ingest(reviewedRows.slice(3), startTs + 18 * DAY_MS);
  ledger.retract(
    [
      { eventId: 'rev_ret_1', domain: domainA, scopeId: 'scope_A', subjectId: 'same_name', timestamp: startTs + 19 * DAY_MS },
      { eventId: 'rev_ret_2', domain: domainA, scopeId: 'scope_A', subjectId: 'same_name', timestamp: startTs + 19 * DAY_MS },
    ],
    endTs,
  );
  const incrementalInterests = ledger.getInterests(endTs);

  // Full-batch analyzeReviewed on non-retracted rows
  const fullBatchInterests = analyzeReviewed(reviewedRows.slice(0, 3), endTs).interests;

  // 4. Query selection under byteBudget for domainA
  const selection = selectMemorySuggestions({
    asOf: endTs,
    trustedScope: toTrustedScope({ domain: domainA, scopeId: 'scope_A', subjectId: 'same_name' }),
    query: { topicKeys: ['pref:tea'] },
    byteBudget,
    candidates: reviewedRows.map((r) => ({
      id: r.event.eventId,
      domain: r.event.domain,
      scopeId: r.event.scopeId,
      subjectId: r.event.subjectId,
      topicKey: r.event.topicKey,
      category: SELECTOR_CATEGORIES.FACT,
      value: r.event.value,
      timestamp: r.event.timestamp,
      verified: true,
      retracted: r.event.eventId.startsWith('rev_ret_'),
    })),
  });

  const elapsedMs = Number((performance.now() - tStart).toFixed(2));

  return {
    incrementalInterests,
    fullBatchInterests,
    policyComparison: {
      withPolicy: { falseReinforcementCount: falseReinforcementWithPolicy },
      withoutPolicy: { falseReinforcementCount: falseReinforcementWithoutPolicy },
    },
    metrics: {
      evidenceCompleteness,
      falseReinforcementCount: falseReinforcementWithPolicy,
      falseForgettingCount,
      crossDomainLeaks: selection.stats.crossDomainLeaked,
      queryBytes: selection.usedBytes,
      elapsedMs,
    },
  };
}
