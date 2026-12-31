#!/usr/bin/env node
/**
 * Reproducible offline evaluation runner for R6 private-window assessment.
 * Zero network, zero real data, zero fabricated chats.
 */
import { pathToFileURL } from 'node:url';
import {
  REPORTED_LIVE_CONTEXT,
  POLICY_PROFILES,
  buildSteadyWithIdleScenario,
  buildOver60kProfileScenario,
  buildThrashRiskScenario,
} from './scenarios.mjs';
import {
  auditFirstVsContinuation,
  comparePolicyMatrix,
  evaluateCacheSensitivity,
  runThrashingAuditSuite,
  evaluateEnablementGates,
} from './evaluator.mjs';

export async function runFullOfflineEvaluation() {
  const s1 = buildSteadyWithIdleScenario();
  const s2 = buildOver60kProfileScenario();
  const s3 = buildThrashRiskScenario();

  const firstVsContS1 = auditFirstVsContinuation(s1, 60_000);
  const firstVsContS2 = auditFirstVsContinuation(s2, 60_000);

  const matrixS1 = await comparePolicyMatrix(s1, POLICY_PROFILES);
  const matrixS2 = await comparePolicyMatrix(s2, POLICY_PROFILES);
  const matrixS3 = await comparePolicyMatrix(s3, [
    POLICY_PROFILES[0],
    POLICY_PROFILES[3],
    POLICY_PROFILES[6],
  ]);

  const obsS1 = matrixS1.runs.find((r) => r.id === 'observe_baseline_1946B').result;
  const act8kS1 = matrixS1.runs.find((r) => r.id === 'active_default_8K').result;
  const cacheS1 = evaluateCacheSensitivity(obsS1, act8kS1, { assumedHitRatio: 0.67 });

  const obsS2 = matrixS2.runs.find((r) => r.id === 'observe_baseline_1946B').result;
  const act8kS2 = matrixS2.runs.find((r) => r.id === 'active_default_8K').result;
  const cacheS2 = evaluateCacheSensitivity(obsS2, act8kS2, { assumedHitRatio: 0.67 });

  const thrashAudit = await runThrashingAuditSuite();
  const currentProdGates = evaluateEnablementGates({
    postSwitchBaseTokens: REPORTED_LIVE_CONTEXT.postHumanSwitchInputTokensApprox,
    syncBudgetTokensEst: 3_700,
    mediumTokens: 25_000,
    hardTokens: 60_000,
    windowSyncEnabled: false,
    maxRotationsPerHour: Math.max(act8kS1.thrash.maxRotationsPerHour, act8kS2.thrash.maxRotationsPerHour),
    duplicateSidRotations: act8kS1.thrash.duplicateSidRotationCount + act8kS2.thrash.duplicateSidRotationCount,
    liveHumanAnswerSampleCount: REPORTED_LIVE_CONTEXT.humanSwitchAnswerSamples,
    liveHumanAnswerPassCount: REPORTED_LIVE_CONTEXT.humanSwitchBothItemsCorrect,
    liveSyntheticNewVerified: false,
    idle24hRetriggerGuarded: false,
  });

  return {
    notice: 'OFFLINE_SCALAR_SIMULATION_ONLY: reportedLiveContext is live observation; all simulation numbers are offline scalar estimates, NOT live measured results.',
    reportedLiveContext: REPORTED_LIVE_CONTEXT,
    firstVsContinuation: { steady: firstVsContS1, over60kProfile: firstVsContS2 },
    policyMatrices: {
      steady: matrixS1.rows,
      over60kProfile: matrixS2.rows,
      thrashStress: matrixS3.rows,
    },
    cacheSensitivity: { steady: cacheS1, over60kProfile: cacheS2 },
    thrashAudit,
    enablementGates: currentProdGates,
  };
}

const isMain = (() => {
  if (!process.argv[1] || process.argv[1] === '-') return true;
  try { return import.meta.url === pathToFileURL(process.argv[1]).href; } catch { return false; }
})();

if (isMain) {
  const report = await runFullOfflineEvaluation();
  console.log(JSON.stringify(report, null, 2));
}
