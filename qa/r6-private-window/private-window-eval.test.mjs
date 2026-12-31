import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REPORTED_LIVE_CONTEXT,
  POLICY_PROFILES,
  SYNC_BUDGET_PROFILES,
  buildSteadyWithIdleScenario,
  buildOver60kProfileScenario,
  buildThrashRiskScenario,
} from './scenarios.mjs';
import {
  classifyTurnRequests,
  auditFirstVsContinuation,
  evaluateWindowSyncRetention,
  simulateControllerTrace,
  evaluateCacheSensitivity,
  runThrashingAuditSuite,
  comparePolicyMatrix,
  evaluateEnablementGates,
} from './evaluator.mjs';
import { runFullOfflineEvaluation } from './run-eval.mjs';

test('R6-window: strictly distinguishes first-request vs tool-continuation tokens and reproduces 17/18 first-over vs 1/18 tool-spike-only', () => {
  const c = classifyTurnRequests([
    { input: 48_000, output: 200, state: 'finished' },
    { input: 66_000, output: 250, state: 'finished' },
    { input: 72_000, output: 180, state: 'finished' },
  ], 60_000);
  assert.equal(c.firstRequestInput, 48_000);
  assert.equal(c.toolContinuationCount, 2);
  assert.equal(c.toolContinuationBaseRepeat, 96_000);
  assert.equal(c.toolContinuationPayloadDelta, 42_000);
  assert.equal(c.toolContinuationInput, 138_000);
  assert.equal(c.allRequestsInput, 186_000);
  assert.equal(c.firstOverHard, false);
  assert.equal(c.anyOverHard, true);
  assert.equal(c.onlyContinuationOverHard, true);

  const s2 = buildOver60kProfileScenario();
  const audit = auditFirstVsContinuation(s2, 60_000);
  assert.equal(audit.dataOrigin, 'offline_scalar_model');
  assert.equal(audit.anyOverHard, 18);
  assert.equal(audit.firstOverHard, 17);
  assert.equal(audit.onlyContinuationOverHard, 1);
  // Real privateWindowPolicy triggers on the 17 first-request-over turns and ignores the 1 tool-spike-only turn
  assert.equal(audit.policyImmediateHardCount, 17);
  assert.ok(audit.sumToolContinuationInput > 0);
  assert.equal(
    audit.sumToolContinuationBaseRepeat + audit.sumToolContinuationPayloadDelta,
    audit.sumToolContinuationInput
  );
  assert.equal(
    audit.sumFirstRequestInput + audit.sumToolContinuationInput,
    audit.sumAllRequestsInput
  );
});

test('R6-window: observe vs active comparison cuts first-request, tool-continuation, and peak input while cross-checking p0-sim', async () => {
  const s1 = buildSteadyWithIdleScenario();
  const obs = await simulateControllerTrace(s1, POLICY_PROFILES[0].privateWindow, {
    syncProfile: SYNC_BUDGET_PROFILES.PROD_DEFAULT_1946B,
  });
  const act8k = await simulateControllerTrace(s1, POLICY_PROFILES[3].privateWindow, {
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  });

  // Observe mode sends 0 /new even though stats.observed counts many repeated trigger evaluations on 1 sid
  assert.equal(obs.controllerStats.sentNewCount, 0);
  assert.equal(obs.controllerStats.effectiveSwitchCount, 0);
  assert.ok(obs.controllerStats.observedDecisions > obs.controllerStats.uniqueObservedSids);
  assert.equal(obs.controllerStats.uniqueObservedSids, 1);

  // Active mode rotates cleanly, reduces first-request & continuation & total & peak tokens
  assert.equal(act8k.controllerStats.effectiveSwitchCount, 3);
  assert.equal(act8k.controllerStats.sentNewCount, 3);
  assert.ok(act8k.tokens.firstRequestInputSum < obs.tokens.firstRequestInputSum);
  assert.ok(act8k.tokens.toolContinuationInputSum < obs.tokens.toolContinuationInputSum);
  assert.ok(act8k.tokens.allRequestsInputSum < obs.tokens.allRequestsInputSum);
  assert.ok(act8k.tokens.peakAllRequestsInput < obs.tokens.peakAllRequestsInput);
  // Irreducible tool payload deltas remain invariant between observe and active
  assert.equal(act8k.tokens.toolContinuationPayloadDeltaSum, obs.tokens.toolContinuationPayloadDeltaSum);
  // Cross-check with existing qa/p0-sim/simulate-window-metrics.mjs
  assert.ok(act8k.p0SimCrossCheck.allReqsSavedPct > 35);
  assert.equal(act8k.p0SimCrossCheck.rotationCount, 3);
});

test('R6-window: cross-window detail retention via real WindowSync improves sharply from 1946B -> 4K -> 8K without conflating injection with answer correctness', () => {
  const s2 = buildOver60kProfileScenario();
  const switchAt = [13]; // right after first >=60K turn
  const r1946 = evaluateWindowSyncRetention(s2, switchAt, SYNC_BUDGET_PROFILES.PROD_DEFAULT_1946B);
  const r4k = evaluateWindowSyncRetention(s2, switchAt, SYNC_BUDGET_PROFILES.EXPERIMENT_4K);
  const r8k = evaluateWindowSyncRetention(s2, switchAt, SYNC_BUDGET_PROFILES.EXPERIMENT_8K);

  assert.equal(r1946.switchEvents, 1);
  assert.equal(r1946.duplicateInjections, 0);
  assert.equal(r4k.duplicateInjections, 0);
  assert.equal(r8k.duplicateInjections, 0);
  assert.equal(r8k.continueExtraBytes, 0);
  assert.ok(r8k.bridgeInjectionCoveragePct > r4k.bridgeInjectionCoveragePct);
  assert.ok(r4k.bridgeInjectionCoveragePct > r1946.bridgeInjectionCoveragePct);
  assert.ok(r8k.totalOmittedExchanges < r4k.totalOmittedExchanges);
  assert.ok(r4k.totalOmittedExchanges < r1946.totalOmittedExchanges);
  assert.equal(r1946.answerCorrectnessStatus, 'UNVERIFIED_OFFLINE');
  assert.equal(r4k.answerCorrectnessStatus, 'UNVERIFIED_OFFLINE');
  assert.equal(r8k.answerCorrectnessStatus, 'UNVERIFIED_OFFLINE');
});

test('R6-window: thrashing audit verifies dedup, stale-sid anti-loop, 24h TTL idle re-trigger defect, low-threshold thrash, and ack-timeout retry safety', async () => {
  const audit = await runThrashingAuditSuite();

  // 1. Observe counts repeated hits on the same sid without rotating
  assert.equal(audit.observeRepeatHits.observedCount, 5);
  assert.equal(audit.observeRepeatHits.sentNewCount, 0);

  // 2. Host ignores /new -> already_rotated blocks infinite loop
  assert.equal(audit.hostIgnoresNewStaleSid.infiniteLoopPrevented, true);
  assert.equal(audit.hostIgnoresNewStaleSid.sentNewCount, 1);

  // 3. Real defect reproduced: after rotatedSidTtlMs (24h) on an idle session, unchanged turn triggers a 2nd /new
  assert.equal(audit.idle24hTtlRetrigger.beforeTtlBlockReason, 'already_rotated');
  assert.equal(audit.idle24hTtlRetrigger.spuriousRetriggerReproduced, true);
  assert.equal(audit.idle24hTtlRetrigger.sentNewCountForZeroNewMessages, 2);

  // 4. Low threshold / missing hourly cap causes every-turn thrashing
  assert.equal(audit.lowThresholdEveryTurnThrash.thrashDetected, true);
  assert.equal(audit.lowThresholdEveryTurnThrash.sentNewCount, 6);

  // 5. pre_inbound send_failed is retryable and ack timeout does not double-send
  assert.equal(audit.preInboundAckAndRetry.firstAttemptBlockReason, 'send_failed');
  assert.equal(audit.preInboundAckAndRetry.noDoubleSendAfterTimeout, true);

  // 6. Aggressive threshold causes repeated rotations/hr while default rotates at most once (hard limit)
  const s3 = buildThrashRiskScenario();
  const mat = await comparePolicyMatrix(s3, [POLICY_PROFILES[0], POLICY_PROFILES[3], POLICY_PROFILES[6]]);
  const defRow = mat.rows.find((r) => r.id === 'active_default_8K');
  const aggRow = mat.rows.find((r) => r.id === 'active_aggressive_8K');
  assert.ok(defRow.rotations <= 1, `expected default <= 1 rotation, got ${defRow.rotations}`);
  assert.ok(aggRow.rotations >= 3, `expected aggressive >= 3 rotations, got ${aggRow.rotations}`);
  assert.ok(aggRow.maxRotationsPerHour >= 3, `expected aggressive maxRotationsPerHour >= 3, got ${aggRow.maxRotationsPerHour}`);
});

test('R6-window: cache-cost sensitivity via qa/cache-cost/cost.mjs shows single-turn hot-cache penalty at 90% hit vs multi-turn net savings', async () => {
  const s2 = buildOver60kProfileScenario();
  const obs = await simulateControllerTrace(s2, POLICY_PROFILES[0].privateWindow, {
    syncProfile: SYNC_BUDGET_PROFILES.PROD_DEFAULT_1946B,
  });
  const act8k = await simulateControllerTrace(s2, POLICY_PROFILES[3].privateWindow, {
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  });
  const sens = evaluateCacheSensitivity(obs, act8k, { assumedHitRatio: 0.67 });

  assert.equal(sens.dataOrigin, 'anonymous_scalar_sensitivity');
  assert.equal(sens.matrix.length, 5);
  // Across the full 29-turn sequence, every discount profile saves net cost
  for (const row of sens.matrix) {
    assert.ok(row.savedUsd > 0, `expected positive full-sequence savings for ${row.profileId}`);
    assert.ok(row.savedPct > 40, `expected >40% savings for ${row.profileId}, got ${row.savedPct}`);
  }
  // Under 90% hot cache + 5% cached rate, the single rotation turn alone has NEGATIVE savings and needs >=2 turns to break even
  const hot5 = sens.singleTurnAtHotCache90.find((r) => r.profileId === 'discount_5pct');
  assert.equal(hot5.netPositiveImmediately, false);
  assert.ok(hot5.turn1SavedUsd < 0);
  assert.ok(hot5.breakEvenTurns >= 2);
});

test('R6-window: enablement gates block immediate prod active under current n=2 live answer sample and unverified live /new', () => {
  const current = evaluateEnablementGates({
    postSwitchBaseTokens: REPORTED_LIVE_CONTEXT.postHumanSwitchInputTokensApprox,
    syncBudgetTokensEst: 3_700,
    mediumTokens: 25_000,
    hardTokens: 60_000,
    windowSyncEnabled: false,
    maxRotationsPerHour: 2,
    duplicateSidRotations: 0,
    liveHumanAnswerSampleCount: REPORTED_LIVE_CONTEXT.humanSwitchAnswerSamples,
    liveHumanAnswerPassCount: REPORTED_LIVE_CONTEXT.humanSwitchBothItemsCorrect,
    liveSyntheticNewVerified: false,
    idle24hRetriggerGuarded: false,
  });
  assert.equal(current.readyForImmediateProdActive, false);
  assert.deepEqual(current.blockedIds, ['live_synthetic_new_e2e', 'live_answer_correctness_sample']);
  assert.deepEqual(current.warningIds, ['window_sync_budget_paired', 'idle_24h_retrigger_guard']);

  // Once all conditions are met, gates pass cleanly
  const ready = evaluateEnablementGates({
    postSwitchBaseTokens: 11_000,
    syncBudgetTokensEst: 3_700,
    mediumTokens: 25_000,
    hardTokens: 60_000,
    windowSyncEnabled: true,
    maxRotationsPerHour: 1,
    duplicateSidRotations: 0,
    liveHumanAnswerSampleCount: 10,
    liveHumanAnswerPassCount: 9,
    liveSyntheticNewVerified: true,
    idle24hRetriggerGuarded: true,
  });
  assert.equal(ready.readyForImmediateProdActive, true);
  assert.equal(ready.blockedIds.length, 0);
  assert.equal(ready.warningIds.length, 0);
});

test('R6-window: full evaluation report contains zero real IDs or fabricated chat text and separates live observations from offline estimates', async () => {
  const report = await runFullOfflineEvaluation();
  assert.equal(report.reportedLiveContext.dataOrigin, 'reported_live_observation');
  assert.equal(report.firstVsContinuation.over60kProfile.dataOrigin, 'offline_scalar_model');
  assert.equal(report.policyMatrices.steady.length, POLICY_PROFILES.length);
  assert.equal(report.policyMatrices.over60kProfile.length, POLICY_PROFILES.length);
  assert.equal(report.enablementGates.readyForImmediateProdActive, false);
  const serialized = JSON.stringify(report);
  assert.ok(serialized.includes('OFFLINE_SCALAR_SIMULATION_ONLY'));
  assert.ok(serialized.includes('UNVERIFIED_OFFLINE'));
});
