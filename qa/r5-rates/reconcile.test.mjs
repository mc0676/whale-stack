import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  dayKeyInOffset,
  convertCurrency,
  roundAmount,
  resolveTariff,
  reconcileRecord,
  detectInputInclusion,
  classifyDuplicatesAndRetries,
  evaluateQuotaSnapshots,
  reconcileBatch,
} from './reconcile.mjs';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

const baseTariff = {
  channel: 'ch-alpha',
  model: 'model-a',
  currency: 'USD',
  inputRate: 2.0,
  cacheReadRate: 0.1,
  cacheWriteRate: 2.5,
  outputRate: 10.0,
  inputMode: 'inclusive',
  reasoningMode: 'included_in_output',
  modelMultiplier: 1.0,
  groupMultiplier: 1.0,
  channelMultiplier: 1.0,
  discount: 1.0,
};

const baseConfig = {
  currency: 'USD',
  timezoneOffsetMinutes: 480,
  tariffs: [baseTariff],
};

test('cache full hit, zero hit, and mixed hit in inclusive mode without double counting', () => {
  const full = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 100000, cacheRead: 100000, output: 1000, actualCost: 0.02,
  }, baseConfig);
  assert.equal(full.cacheStatus, 'full_hit');
  assert.equal(full.tokens.uncachedInput, 0);
  near(full.expectedCost, 0.02); // 100k*0.1/1e6 + 1k*10/1e6 = 0.01 + 0.01
  near(full.diff, 0);

  const zero = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 100000, cacheRead: 0, output: 1000, actualCost: 0.21,
  }, baseConfig);
  assert.equal(zero.cacheStatus, 'zero_hit');
  assert.equal(zero.tokens.uncachedInput, 100000);
  near(zero.expectedCost, 0.21);
  near(zero.diff, 0);

  const mixed = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 100000, cacheRead: 80000, output: 1000, actualCost: 0.058,
  }, baseConfig);
  assert.equal(mixed.cacheStatus, 'mixed');
  assert.equal(mixed.tokens.uncachedInput, 20000);
  near(mixed.expectedCost, 0.058); // 20k*2 + 80k*0.1 + 1k*10 = 40k+8k+10k = 58k / 1e6
  near(mixed.diff, 0);
});

test('exclusive vs inclusive input mode and detectInputInclusion', () => {
  const exclCfg = { ...baseConfig, tariffs: [{ ...baseTariff, inputMode: 'exclusive' }] };
  const rec = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 20000, cacheRead: 80000, output: 1000, actualCost: 0.058,
  }, exclCfg);
  assert.equal(rec.tokens.totalInput, 100000);
  assert.equal(rec.tokens.uncachedInput, 20000);
  near(rec.expectedCost, 0.058);
  near(rec.diff, 0);

  const inclRecords = [
    { channel: 'ch-alpha', model: 'model-a', input: 100000, cacheRead: 80000, output: 1000, actualCost: 0.058 },
  ];
  assert.equal(detectInputInclusion(inclRecords, baseConfig).verdict, 'inclusive');

  const exclRecords = [
    { channel: 'ch-alpha', model: 'model-a', input: 20000, cacheRead: 80000, output: 1000, actualCost: 0.058 },
  ];
  assert.equal(detectInputInclusion(exclRecords, exclCfg).verdict, 'exclusive');
});

test('unknown cache returns [min, max] bounds without guessing hit rate', () => {
  const rec = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 100000, cacheRead: null, output: 1000, actualCost: 0.1,
  }, baseConfig);
  assert.equal(rec.cacheStatus, 'unknown');
  assert.ok(rec.uncertainty.includes('cache_read_unknown'));
  assert.equal(typeof rec.expectedCost, 'object');
  near(rec.expectedCost.min, 0.02);
  near(rec.expectedCost.max, 0.21);
  assert.equal(rec.diff, null);
  assert.equal(rec.effectiveMultiplier, null);
});

test('excess cache (cacheRead > input) flags confirmed anomaly and avoids negative uncached input', () => {
  const rec = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 5000, cacheRead: 6000, output: 100, actualCost: 0.01,
  }, baseConfig);
  assert.equal(rec.cacheStatus, 'excess');
  assert.ok(rec.flags.includes('excess_cache'));
  assert.equal(rec.tokens.uncachedInput, null);
  assert.equal(rec.expectedCost, null);
});

test('cache write and reasoning tokens (included vs separate)', () => {
  const withWrite = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 2000, cacheWrite: 3000,
    output: 500, reasoning: 400,
    inputIncludesCacheWrite: true,
    reasoningMode: 'separate_output',
  }, baseConfig);
  // uncached = 10000 - 2000 - 3000 = 5000
  assert.equal(withWrite.tokens.uncachedInput, 5000);
  // (5000*2 + 2000*0.1 + 3000*2.5 + 500*10 + 400*10) / 1e6 = (10000+200+7500+5000+4000)/1e6 = 0.0267
  near(withWrite.expectedCost, 0.0267);

  const includedReasoning = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 0, output: 900, reasoning: 400,
    reasoningMode: 'included_in_output',
  }, baseConfig);
  // (10000*2 + 900*10) / 1e6 = 0.029
  near(includedReasoning.expectedCost, 0.029);
});

test('duplicates, suspected duplicates, retries, and tool follow-up sequences', () => {
  const records = [
    { requestId: 'dup-1', channel: 'ch-alpha', model: 'model-a', input: 1000, cacheRead: 0, output: 50, actualCost: 0.01, requestedAt: '2026-01-15T10:00:00Z' },
    { requestId: 'dup-1', channel: 'ch-alpha', model: 'model-a', input: 1000, cacheRead: 0, output: 50, actualCost: 0.01, requestedAt: '2026-01-15T10:00:01Z' },
    { channel: 'ch-alpha', model: 'model-a', input: 2000, cacheRead: 0, output: 80, actualCost: 0.02, requestedAt: '2026-01-15T10:01:00Z' },
    { channel: 'ch-alpha', model: 'model-a', input: 2000, cacheRead: 0, output: 80, actualCost: 0.02, requestedAt: '2026-01-15T10:01:01Z' },
    { turnId: 't-retry', status: 'failed', channel: 'ch-alpha', model: 'model-a', input: 3000, cacheRead: 0, output: 0, actualCost: 0, requestedAt: '2026-01-15T10:02:00Z' },
    { turnId: 't-retry', status: 'ok', channel: 'ch-alpha', model: 'model-a', input: 3000, cacheRead: 0, output: 120, actualCost: 0.03, requestedAt: '2026-01-15T10:02:04Z' },
    { requestId: 'f-1', channel: 'ch-alpha', model: 'model-a', input: 4000, cacheRead: 0, output: 100, actualCost: 0.04, requestedAt: '2026-01-15T10:05:00Z' },
    { requestId: 'f-2', channel: 'ch-alpha', model: 'model-a', input: 5200, cacheRead: 0, output: 150, actualCost: 0.05, requestedAt: '2026-01-15T10:05:05Z' },
    { requestId: 'f-3', channel: 'ch-alpha', model: 'model-a', input: 6800, cacheRead: 0, output: 90, actualCost: 0.06, requestedAt: '2026-01-15T10:05:11Z' },
  ];
  const rep = classifyDuplicatesAndRetries(records);
  assert.equal(rep.duplicateRequestIds.length, 1);
  assert.equal(rep.duplicateRequestIds[0].requestId, 'dup-1');
  assert.equal(rep.suspectedDuplicates.length, 1);
  assert.equal(rep.retryAttempts.length, 1);
  assert.equal(rep.retryAttempts[0].turnId, 't-retry');
  assert.equal(rep.toolFollowupSequences.length, 1);
  assert.equal(rep.toolFollowupSequences[0].count, 3);
  // Tool follow-up entries must not be flagged as duplicate_request_id
  assert.ok(!rep.tagsByIndex[6].includes('duplicate_request_id'));
  assert.ok(rep.tagsByIndex[6].includes('tool_followup_sequence'));
});

test('cross-day timezone alignment and settlement delay', () => {
  assert.equal(dayKeyInOffset('2026-01-15T16:30:00Z', 0), '2026-01-15');
  assert.equal(dayKeyInOffset('2026-01-15T16:30:00Z', 480), '2026-01-16');

  const shifted = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 1000, cacheRead: 0, output: 0,
    requestedAt: '2026-01-15T23:59:50+08:00',
    billedAt: '2026-01-16T00:00:05+08:00',
    actualCost: 0.002,
  }, baseConfig);
  assert.equal(shifted.requestedDay, '2026-01-15');
  assert.equal(shifted.billedDay, '2026-01-16');
  assert.equal(shifted.day, '2026-01-16');
  assert.equal(shifted.crossDayShift, true);
  assert.ok(shifted.flags.includes('cross_day_shift'));
});

test('zero cost, zero tokens, and safe zero denominator for effectiveMultiplier', () => {
  const zero = reconcileRecord({
    channel: 'ch-alpha', model: 'model-a', input: 0, cacheRead: 0, output: 0, actualCost: 0,
  }, baseConfig);
  assert.equal(zero.listBaseline, 0);
  assert.equal(zero.expectedCost, 0);
  assert.equal(zero.diff, 0);
  assert.equal(zero.effectiveMultiplier, null);
  assert.equal(Number.isNaN(zero.effectiveMultiplier), false);
});

test('rounding modes (half_up vs half_even), quota quantum, minCharge, refunds, grants, shared client', () => {
  assert.equal(roundAmount(3010.5, { mode: 'half_up', quantum: 1 }), 3011);
  assert.equal(roundAmount(3010.5, { mode: 'half_even', quantum: 1 }), 3010);
  assert.equal(roundAmount(3011.5, { mode: 'half_even', quantum: 1 }), 3012);
  assert.equal(roundAmount(0.001, { mode: 'half_up', quantum: 0.0001, minCharge: 0.01 }), 0.01);

  const batch = reconcileBatch({
    currency: 'CNY',
    primaryClient: 'main',
    fx: { usdToCny: 7.0, quotaPerUsd: 500000 },
    rounding: { mode: 'half_up', quantum: 1, stage: 'quota', postQuantum: 1e-6 },
    tariffs: [{ ...baseTariff, groupMultiplier: 0.5, discount: 0.8 }],
    records: [
      { id: 'c1', kind: 'charge', clientTag: 'main', channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 0, output: 500, actualCost: 0.07 },
      { id: 'c2', kind: 'charge', clientTag: 'other', channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 0, output: 500, actualCost: 0.07 },
      { id: 'r1', kind: 'refund', clientTag: 'main', channel: 'ch-alpha', model: 'model-a', actualCost: 0.02 },
      { id: 'g1', kind: 'grant', clientTag: 'main', channel: 'ch-alpha', model: 'model-a', actualCost: 0.01 },
    ],
  });
  // raw USD = (10000*2 + 500*10)/1e6 = 0.025; * 0.5 * 0.8 = 0.01 USD = 0.07 CNY
  near(batch.summary.actualChargeTotal, 0.14);
  near(batch.summary.refundTotal, 0.02);
  near(batch.summary.grantTotal, 0.01);
  near(batch.summary.netActualTotal, 0.11);
  near(batch.summary.sharedClientChargeTotal, 0.07);
  near(batch.summary.diffTotal, 0);
  near(batch.summary.explainedRatio, 1);
});

test('currency conversion USD / CNY / micro_cny / quota and missing FX', () => {
  const fx = { usdToCny: 7.0, quotaPerUsd: 500000 };
  near(convertCurrency(2, 'USD', 'CNY', fx), 14);
  near(convertCurrency(1, 'CNY', 'micro_cny', fx), 1e6);
  near(convertCurrency(500000, 'quota', 'USD', fx), 1);
  near(convertCurrency(500000, 'quota', 'CNY', fx), 7);
  assert.equal(convertCurrency(1, 'USD', 'CNY', {}), null);
  assert.equal(convertCurrency(100, 'quota', 'CNY', {}), null);
});

test('strict channel isolation: missing tariff never borrows another channel price', () => {
  const rec = reconcileRecord({
    channel: 'ch-beta', model: 'model-a', input: 10000, cacheRead: 0, output: 500, actualCost: 0.05,
  }, baseConfig);
  assert.equal(rec.listBaseline, null);
  assert.equal(rec.expectedCost, null);
  assert.equal(rec.diff, null);
  assert.ok(rec.uncertainty.includes('missing_tariff_for_channel_model'));
});

test('model aliases and tariff effective date windows', () => {
  const tariffs = [
    { ...baseTariff, effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: '2026-01-10T23:59:59Z', inputRate: 1.0 },
    { ...baseTariff, effectiveFrom: '2026-01-11T00:00:00Z', effectiveTo: '2026-01-31T23:59:59Z', inputRate: 3.0 },
  ];
  const t1 = resolveTariff({ channel: 'ch-alpha', model: 'model-a-alias', requestedAt: '2026-01-05T00:00:00Z' }, tariffs, { 'model-a-alias': 'model-a' });
  const t2 = resolveTariff({ channel: 'ch-alpha', model: 'model-a-alias', requestedAt: '2026-01-15T00:00:00Z' }, tariffs, { 'model-a-alias': 'model-a' });
  const t3 = resolveTariff({ channel: 'ch-alpha', model: 'model-a-alias', requestedAt: '2026-02-01T00:00:00Z' }, tariffs, { 'model-a-alias': 'model-a' });
  assert.equal(t1.inputRate, 1.0);
  assert.equal(t2.inputRate, 3.0);
  assert.equal(t3, null);
});

test('quota snapshots and balance diffs cannot infer unique unit price', () => {
  const evals = evaluateQuotaSnapshots([
    { label: '5h', windowType: '5h', usedPercent: 50 },
    { label: 'wallet', windowType: 'balance_diff', balanceBefore: 10, balanceAfter: 9.5, currency: 'CNY' },
  ]);
  assert.equal(evals[0].unitPriceInferable, false);
  assert.equal(evals[1].unitPriceInferable, false);
  near(evals[1].balanceDiff, 0.5);
});

test('multiplier jump detection and cache-miss cost-spike attribution', () => {
  const batch = reconcileBatch({
    currency: 'USD',
    tariffs: [
      { ...baseTariff, channel: 'ch-alpha', groupMultiplier: 1.0 },
      { ...baseTariff, channel: 'ch-beta', groupMultiplier: 0.25 },
    ],
    records: [
      { channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 0, output: 100, actualCost: 0.021 },
      { channel: 'ch-alpha', model: 'model-a', input: 10000, cacheRead: 8000, output: 100, actualCost: 0.0058 },
      { channel: 'ch-beta', model: 'model-a', input: 10000, cacheRead: 0, output: 100, actualCost: 0.00525 },
    ],
  });
  const jump = batch.summary.confirmedAnomalies.find((a) => a.type === 'multiplier_jump');
  assert.ok(jump);
  near(jump.ratio, 4.0);
  const miss = batch.summary.possibleCauses.find((c) => c.type === 'intermittent_cache_miss_spike');
  assert.ok(miss);
  assert.equal(miss.zeroHitCount, 2);
  assert.equal(miss.cachedCount, 1);
});

test('offline CLI runs cleanly on synthetic fixtures in json and markdown formats', () => {
  const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const jsonOut = execFileSync(process.execPath, [cliPath, '--fixture', '--format', 'json'], { encoding: 'utf8' });
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.summary.totalRecords, 7);
  assert.ok(parsed.summary.confirmedAnomalies.some((a) => a.type === 'duplicate_request_id'));
  assert.ok(parsed.summary.confirmedAnomalies.some((a) => a.type === 'multiplier_jump'));

  const mdOut = execFileSync(process.execPath, [cliPath, '--fixture', '--format', 'markdown'], { encoding: 'utf8' });
  assert.match(mdOut, /离线倍率与计费对账报告/);
  assert.match(mdOut, /duplicate_request_id/);
  assert.match(mdOut, /multiplier_jump/);
});
