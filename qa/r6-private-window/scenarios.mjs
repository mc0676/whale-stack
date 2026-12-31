/**
 * Offline anonymous scalar scenarios for R6 private-window evaluation.
 *
 * Strict constraints:
 * - Anonymous numeric scalars & fixed-size ASCII markers only.
 * - ZERO fabricated chat dialogues, ZERO native QQ events, ZERO real IDs.
 * - Every scenario is tagged as `offline_scalar_model` (never live measurement).
 */

export const ANON_OWNER_QQ = '111222333';
export const ANON_BOT_QQ = '999888777';
export const ANON_CHAT_ID = `private:${ANON_OWNER_QQ}`;

export const REPORTED_LIVE_CONTEXT = Object.freeze({
  dataOrigin: 'reported_live_observation',
  prodMode: 'observe',
  over60kPrivateTurns: 18,
  firstRequestAlreadyOver60k: 17,
  toolContinuationOnlyOver60k: 1,
  postHumanSwitchInputTokensApprox: 11_000,
  humanSwitchAnswerSamples: 2,
  humanSwitchInputContainedAnswer: 2,
  humanSwitchBothItemsCorrect: 1,
  humanSwitchOffTargetDespiteAnswerInInput: 1,
});

export const SYNC_BUDGET_PROFILES = Object.freeze({
  PROD_DEFAULT_1946B: { name: 'PROD_DEFAULT_1946B', windowSyncEnabled: false, maxBudgetBytes: 2000, capBytes: 1946 },
  EXPERIMENT_4K: { name: 'EXPERIMENT_4K', windowSyncEnabled: true, maxBudgetBytes: 4096, capBytes: 4042 },
  EXPERIMENT_8K: { name: 'EXPERIMENT_8K', windowSyncEnabled: true, maxBudgetBytes: 8192, capBytes: 8138 },
});

export const POLICY_PROFILES = Object.freeze([
  {
    id: 'observe_baseline_1946B',
    label: 'Observe (prod default 1946B)',
    privateWindow: { enabled: true, mode: 'observe', mediumTokens: 25_000, mediumIdleMs: 30 * 60_000, highTokens: 40_000, highIdleMs: 10 * 60_000, hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.PROD_DEFAULT_1946B,
  },
  {
    id: 'active_default_1946B',
    label: 'Active default (25K/30m, 40K/10m, 60K/post) + 1946B',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 25_000, mediumIdleMs: 30 * 60_000, highTokens: 40_000, highIdleMs: 10 * 60_000, hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.PROD_DEFAULT_1946B,
  },
  {
    id: 'active_default_4K',
    label: 'Active default (25K/30m, 40K/10m, 60K/post) + 4K',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 25_000, mediumIdleMs: 30 * 60_000, highTokens: 40_000, highIdleMs: 10 * 60_000, hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_4K,
  },
  {
    id: 'active_default_8K',
    label: 'Active default (25K/30m, 40K/10m, 60K/post) + 8K',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 25_000, mediumIdleMs: 30 * 60_000, highTokens: 40_000, highIdleMs: 10 * 60_000, hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  },
  {
    id: 'active_conservative_8K',
    label: 'Active conservative (30K/30m, 45K/15m, 60K/post) + 8K',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 30_000, mediumIdleMs: 30 * 60_000, highTokens: 45_000, highIdleMs: 15 * 60_000, hardTokens: 60_000, cooldownMs: 120_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  },
  {
    id: 'active_hard_only_8K',
    label: 'Active hard-only (60K/post) + 8K',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 60_000, mediumIdleMs: 30 * 60_000, highTokens: 60_000, highIdleMs: 10 * 60_000, hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  },
  {
    id: 'active_aggressive_8K',
    label: 'Active aggressive (18K/5m, 25K/2m, 35K/post) + 8K',
    privateWindow: { enabled: true, mode: 'active', mediumTokens: 18_000, mediumIdleMs: 5 * 60_000, highTokens: 25_000, highIdleMs: 2 * 60_000, hardTokens: 35_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    syncProfile: SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  },
]);

/**
 * Anonymous scalar sensitivity rate profiles (USD per 1M tokens).
 * NOT real billing rates; purely for cache-discount / break-even sensitivity via qa/cache-cost/cost.mjs.
 */
export const ANON_RATE_PROFILES = Object.freeze([
  { id: 'discount_5pct', label: 'cached=5% of input', rates: { input: 1.5, cached: 0.075, output: 7.5 } },
  { id: 'discount_10pct', label: 'cached=10% of input', rates: { input: 1.5, cached: 0.15, output: 7.5 } },
  { id: 'discount_25pct', label: 'cached=25% of input', rates: { input: 1.5, cached: 0.375, output: 7.5 } },
  { id: 'discount_50pct', label: 'cached=50% of input', rates: { input: 1.5, cached: 0.75, output: 7.5 } },
  { id: 'no_cache_discount', label: 'cached=100% of input', rates: { input: 1.5, cached: 1.5, output: 7.5 } },
]);

/**
 * S1: Steady growth + idle gaps + multi-request tool continuations (36 turns).
 * Calibrated around post-switch base ~11K tokens (anonymous scalar profile).
 */
export function buildSteadyWithIdleScenario() {
  const baseMs = Date.parse('2026-12-30T09:00:00+08:00');
  const turns = [];
  let tMs = baseMs;
  let firstInput = 11_000;

  // Gap pattern (minutes), per-turn base growth (tokens), continuation deltas (tokens), user/bot byte sizes
  const specs = [
    // Phase 1: ramp 11K -> 29K with 2 tool turns
    [0, 0, [], 180, 320],
    [2, 2_200, [], 220, 380],
    [3, 2_400, [3_200], 260, 440],
    [2, 2_600, [], 200, 360],
    [4, 2_500, [4_000, 6_500], 300, 500],
    [3, 2_400, [], 220, 400],
    [2, 2_600, [], 240, 420],
    [3, 2_800, [2_800], 260, 460],
    // 35 min idle at ~28.5K -> triggers medium (25K/30m)
    [35, 2_200, [], 200, 360],
    [2, 2_500, [], 220, 400],
    [3, 2_800, [3_500], 240, 420],
    [2, 2_900, [], 220, 380],
    [4, 3_000, [4_200, 7_000], 320, 520],
    [2, 2_700, [], 240, 440],
    // 12 min idle at ~44.6K (observe) -> triggers high (40K/10m) in observe trace, stays <25K if rotated earlier
    [12, 2_600, [], 200, 380],
    [2, 3_100, [3_800], 260, 480],
    [3, 3_200, [], 240, 440],
    [2, 3_400, [5_000], 280, 500],
    [3, 3_500, [], 260, 460],
    // Active burst pushing past 60K into 76K without long idle
    [2, 3_800, [4_500, 8_200], 320, 540],
    [2, 3_600, [], 260, 480],
    [3, 3_400, [3_600], 280, 520],
    [2, 3_500, [], 240, 440],
    [2, 3_200, [], 260, 460],
    [3, 3_600, [6_000], 300, 540],
    [2, 3_400, [], 260, 460],
    // 15 min idle after burst
    [15, 2_500, [], 220, 400],
    [3, 2_800, [3_400], 240, 420],
    [2, 2_600, [], 220, 380],
    [4, 2_900, [4_100, 6_800], 280, 480],
    [2, 2_700, [], 220, 400],
    [3, 2_600, [], 240, 420],
    [35, 2_400, [], 200, 380],
    [2, 2_500, [3_000], 240, 420],
    [3, 2_600, [], 220, 400],
    [2, 2_400, [], 200, 360],
  ];

  for (let i = 0; i < specs.length; i++) {
    const [gapMin, growth, contDeltas, userBytes, botBytes] = specs[i];
    if (i > 0) tMs += gapMin * 60_000;
    firstInput += growth;
    const durationMs = 6_000 + contDeltas.length * 4_000;
    const requests = [
      { input: firstInput, output: 320, state: 'finished' },
      ...contDeltas.map((d) => ({ input: firstInput + d, output: 240, state: 'finished' })),
    ];
    turns.push({
      index: i,
      atMs: tMs,
      endedAtMs: tMs + durationMs,
      gapMin,
      baseGrowth: growth,
      requests,
      userBytes,
      botBytes,
    });
    tMs += durationMs;
  }

  return {
    id: 'steady_growth_with_idle',
    dataOrigin: 'offline_scalar_model',
    baseInTokens: 11_000,
    turns,
  };
}

/**
 * S2: Models the reported 18 >60K turn profile (17 first-request >= 60K, 1 tool-continuation-only >= 60K),
 * preceded by 12 ramp-up turns starting at ~11K.
 * Pure anonymous scalars; NOT live log playback.
 */
export function buildOver60kProfileScenario() {
  const baseMs = Date.parse('2026-12-30T14:00:00+08:00');
  const turns = [];
  let tMs = baseMs;

  // 11 normal ramp turns (< 60K on all requests) + 1 turn where req[0]=48K and req[1]=66K (tool-spike-only >60K)
  const rampSpecs = [
    [0, 11_000, [], 220, 380],
    [2, 15_000, [], 240, 420],
    [3, 19_500, [3_500], 260, 440],
    [2, 24_000, [], 240, 400],
    [3, 28_500, [], 260, 460],
    [2, 33_000, [4_500], 280, 480],
    [3, 37_500, [], 240, 440],
    [2, 42_000, [], 260, 460],
    [3, 46_000, [], 240, 420],
    // Turn 9: ONLY tool continuation exceeds 60K (first=48K, cont=66K) -> 1 of 18 >60K turns!
    [2, 48_000, [18_000], 300, 520],
    [3, 52_500, [], 260, 460],
    [2, 56_800, [2_400], 260, 460],
  ];

  // 17 consecutive turns with first request already >= 60K (active burst, 2-3 min apart)
  const overSpecs = [];
  for (let k = 0; k < 17; k++) {
    const first = 60_500 + k * 1_600;
    const cont = k % 3 === 0 ? [4_200, 7_800] : (k % 3 === 1 ? [3_600] : []);
    overSpecs.push([2 + (k % 2), first, cont, 260 + (k % 4) * 30, 460 + (k % 3) * 40]);
  }

  const all = [...rampSpecs, ...overSpecs];
  let prevFirst = 11_000;
  for (let i = 0; i < all.length; i++) {
    const [gapMin, first, contDeltas, userBytes, botBytes] = all[i];
    if (i > 0) tMs += gapMin * 60_000;
    const growth = i === 0 ? 0 : Math.max(800, first - prevFirst);
    prevFirst = first;
    const durationMs = 5_000 + contDeltas.length * 4_000;
    const requests = [
      { input: first, output: 300, state: 'finished' },
      ...contDeltas.map((d) => ({ input: first + d, output: 240, state: 'finished' })),
    ];
    turns.push({
      index: i,
      atMs: tMs,
      endedAtMs: tMs + durationMs,
      gapMin,
      baseGrowth: growth,
      requests,
      userBytes,
      botBytes,
    });
    tMs += durationMs;
  }

  return {
    id: 'over60k_17_first_1_tool_spike',
    dataOrigin: 'offline_scalar_model',
    baseInTokens: 11_000,
    turns,
  };
}

/**
 * S3: Rapid short-gap burst (14 turns, 3 min apart, +4K/turn) to contrast
 * aggressive thresholds (25K/2m, 35K/post -> repeated thrashing) vs default (25K/30m, 40K/10m, 60K/post).
 */
export function buildThrashRiskScenario() {
  const baseMs = Date.parse('2026-12-30T20:00:00+08:00');
  const turns = [];
  let tMs = baseMs;
  for (let i = 0; i < 14; i++) {
    if (i > 0) tMs += 3 * 60_000;
    const first = 16_000 + i * 4_000;
    turns.push({
      index: i,
      atMs: tMs,
      endedAtMs: tMs + 5_000,
      gapMin: i === 0 ? 0 : 3,
      baseGrowth: 4_000,
      requests: [{ input: first, output: 250, state: 'finished' }],
      userBytes: 240,
      botBytes: 420,
    });
    tMs += 5_000;
  }
  return {
    id: 'low_threshold_thrash_stress',
    dataOrigin: 'offline_scalar_model',
    baseInTokens: 11_000,
    turns,
  };
}
