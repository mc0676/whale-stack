import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeSnapshot,
  percentile,
} from '../analytics.mjs';
import {
  toBeijingDay,
  formatMicroCny,
  formatDurationMs,
  formatRatio,
  computeDuration,
} from '../time.mjs';
import { DEMO_SNAPSHOT, EMPTY_SNAPSHOT, ANOMALY_SNAPSHOT } from '../fixtures.mjs';

test('Beijing Time (UTC+8) natural day boundary is deterministic', () => {
  const beforeMidnight = Date.parse('2026-12-26T15:59:59.999Z'); // 23:59:59.999 UTC+8
  const atMidnight = Date.parse('2026-12-26T16:00:00.000Z'); // 00:00:00.000 UTC+8
  assert.equal(toBeijingDay(beforeMidnight), '2026-12-26');
  assert.equal(toBeijingDay(atMidnight), '2026-12-27');
  assert.equal(toBeijingDay(null), null);
  assert.equal(toBeijingDay(NaN), null);
});

test('formatMicroCny distinguishes null (unknown) from 0 (known zero) and tiny non-zero', () => {
  assert.equal(formatMicroCny(null), '未知');
  assert.equal(formatMicroCny(undefined), '未知');
  assert.equal(formatMicroCny(0), '¥0.0000');
  assert.equal(formatMicroCny(50), '¥0.000050');
  assert.equal(formatMicroCny(4200), '¥0.0042');
  assert.equal(formatMicroCny(1_250_000), '¥1.2500');
});

test('computeDuration flags missing and negative durations cleanly', () => {
  assert.deepEqual(computeDuration(1000, 2500), {
    ms: 1500,
    missingStart: false,
    missingEnd: false,
    negative: false,
  });
  const missingEnd = computeDuration(1000, null);
  assert.equal(missingEnd.ms, null);
  assert.equal(missingEnd.missingEnd, true);
  assert.equal(missingEnd.negative, false);

  const neg = computeDuration(2000, 1500);
  assert.equal(neg.ms, null);
  assert.equal(neg.negative, true);
  assert.equal(neg.rawDiff, -500);
  assert.equal(formatDurationMs(null), '未知');
  assert.equal(formatRatio(null), '未知');
});

test('snapshot version validation rejects invalid snapshots without demo fallback', () => {
  for (const bad of [null, undefined, {}, { version: 2 }, { version: '1' }, []]) {
    const res = analyzeSnapshot(bad);
    assert.equal(res.versionValid, false);
    assert.equal(typeof res.versionError, 'string');
    assert.equal(res.health.turns.length, 0);
    assert.equal(res.cost.requests.length, 0);
    assert.equal(res.tools.provided, false);
    assert.equal(res.tools.totals.calls, null);
  }
});

test('coverage merges overlapping intervals and reports exact gaps and negative intervals', () => {
  const from = 0;
  const to = 100_000;
  const res = analyzeSnapshot({
    version: 1,
    from,
    to,
    coverage: [
      { from: 0, to: 30_000 },
      { from: 20_000, to: 50_000 }, // overlapping
      { from: 70_000, to: 90_000 },
      { from: 85_000, to: 60_000 }, // invalid negative
    ],
    services: [],
    turns: [],
    tools: [],
  });
  assert.equal(res.coverage.coverageKnown, true);
  assert.equal(res.coverage.coveredMs, 70_000);
  assert.equal(res.coverage.gapMs, 30_000);
  assert.equal(res.coverage.coverageRatio, 0.7);
  assert.equal(res.coverage.gaps.length, 2);
  assert.deepEqual(
    res.coverage.gaps.map((g) => [g.from, g.to]),
    [[50_000, 70_000], [90_000, 100_000]],
  );
  assert.equal(res.coverage.invalidIntervals.length, 1);
});

test('health classification separates silence from faults, flags >60s/>120s, unfinished, cancelled, and pending audit', () => {
  const t0 = 1_700_000_000_000;
  const res = analyzeSnapshot({
    version: 1,
    from: t0,
    to: t0 + 500_000,
    coverage: [{ from: t0, to: t0 + 500_000 }],
    services: [
      { name: 'svc-a', state: 'ok', checkedAt: t0 + 1000 },
      { name: 'svc-b', state: 'unknown_x', checkedAt: null },
    ],
    turns: [
      { id: 't1', channel: 'c1', at: t0, endedAt: t0 + 3000, status: '已回复', replyCount: 1, requests: [] },
      { id: 't2', channel: 'c1', at: t0, endedAt: t0 + 70_000, status: 'replied', replyCount: 1, requests: [] }, // >60s
      { id: 't3', channel: 'c1', at: t0, endedAt: t0 + 130_000, status: 'replied', replyCount: 1, requests: [] }, // >120s
      { id: 't4', channel: 'c1', at: t0, endedAt: null, status: 'running', replyCount: 0, requests: [] }, // unfinished
      { id: 't5', channel: 'c1', at: t0, endedAt: t0 + 2000, status: '已取消', replyCount: 0, requests: [] }, // cancelled
      { id: 't6', channel: 'c1', at: t0, endedAt: t0 + 2000, status: '已被后续消息接替', replyCount: 0, requests: [] }, // cancelled
      { id: 't7', channel: 'c1', at: t0, endedAt: t0 + 1000, status: '主动沉默', replyCount: 0, requests: [] }, // NOT fault
      { id: 't8', channel: 'c1', at: t0, endedAt: t0 + 60_000, status: '等待超时', replyCount: 0, requests: [] }, // NOT fault
      { id: 't9', channel: 'c1', at: t0, endedAt: t0 + 5000, status: '请求失败', replyCount: 0, requests: [{ id: 'rf1', state: 'failed' }] }, // FAULT
      { id: 't10', channel: 'c1', at: t0, endedAt: t0 + 4000, status: '结束 · 未关联出站', replyCount: 0, requests: [] }, // pending_audit
      { id: 't11', channel: 'c1', at: t0, endedAt: t0 + 4000, status: '已回复', replyCount: 0, requests: [] }, // pending_audit (no replyCount & no failed req)
      { id: 't12', channel: 'c1', at: t0 + 5000, endedAt: t0 + 2000, status: '已回复', replyCount: 1, requests: [] }, // negative duration
    ],
    tools: [
      { id: 'tl1', turnId: 't-missing', name: 'tool_a', state: 'ok', startedAt: t0, finishedAt: t0 + 100, retryOf: null },
    ],
  });

  const h = res.health;
  assert.equal(h.counts.replied, 4); // t1, t2, t3, t12
  assert.equal(h.counts.unfinished, 1); // t4
  assert.equal(h.counts.cancelled, 2); // t5, t6
  assert.equal(h.counts.active_silence, 1); // t7
  assert.equal(h.counts.timeout_silence, 1); // t8
  assert.equal(h.counts.abnormal_no_reply, 1); // t9 ONLY
  assert.equal(h.counts.pending_audit, 2); // t10, t11

  // Silence must NOT be counted as fault
  assert.equal(h.faultCount, 1);
  assert.equal(h.silenceCount, 2);
  assert.equal(h.faultDenominator, 10); // 12 total - 2 pending_audit

  assert.equal(h.over60sCount, 2); // t2, t3 (t12 negative excluded, t4 unfinished excluded)
  assert.equal(h.between60And120sCount, 1); // t2
  assert.equal(h.over120sCount, 1); // t3
  assert.equal(h.missingEndedAtCount, 1); // t4
  assert.equal(h.negativeDurationCount, 1); // t12
  assert.equal(res.tools.orphanCalls.length, 1);
});

test('cost deduplicates request IDs, splits UTC+8 days, never sums input+cached, and respects null vs 0', () => {
  const day1End = Date.parse('2026-12-26T15:59:00.000Z'); // 2026-12-26 23:59 UTC+8
  const day2Start = Date.parse('2026-12-26T16:01:00.000Z'); // 2026-12-27 00:01 UTC+8

  const res = analyzeSnapshot({
    version: 1,
    from: day1End - 60_000,
    to: day2Start + 60_000,
    coverage: [],
    services: [],
    turns: [
      {
        id: 't1',
        channel: 'ch-a',
        at: day1End,
        endedAt: day1End + 1000,
        status: '已回复',
        replyCount: 1,
        requests: [
          { id: 'r1', model: 'm1', state: 'finished', input: 1000, cached: 800, output: 100, microCny: 0, startedAt: day1End, finishedAt: day1End + 800 },
          { id: 'r1', model: 'm1', state: 'finished', input: 1000, cached: 800, output: 100, microCny: 0, startedAt: day1End, finishedAt: day1End + 800 }, // dup intra-turn
        ],
      },
      {
        id: 't2',
        channel: 'ch-b',
        at: day2Start,
        endedAt: day2Start + 1000,
        status: '已回复',
        replyCount: 1,
        requests: [
          { id: 'r1', model: 'm1', state: 'finished', input: 1000, cached: 800, output: 100, microCny: 0, startedAt: day1End, finishedAt: day1End + 800 }, // dup cross-turn
          { id: 'r2', model: 'm1', state: 'finished', input: 2000, cached: 1000, output: 200, microCny: null, startedAt: day2Start, finishedAt: day2Start + 900 }, // unpriced
          { id: 'r3', model: 'm2', state: 'finished', input: 500, cached: 700, output: 50, microCny: 500, startedAt: day2Start, finishedAt: day2Start - 100 }, // cached>input & negative dur
        ],
      },
    ],
    tools: [],
  });

  const c = res.cost;
  assert.equal(c.anomalies.duplicateRequestCount, 2);
  assert.equal(c.totals.requestCount, 3); // r1, r2, r3
  // input already includes cached: 1000 + 2000 + 500 = 3500 (NEVER 3500 + 2500!)
  assert.equal(c.totals.inputTokens, 3500);
  // r3 has cached > input so excluded from cache ratio: (800 + 1000) / (1000 + 2000) = 0.6
  assert.equal(c.totals.cachedTokens, 1800);
  assert.ok(Math.abs(c.totals.cacheRatio - 0.6) < 1e-9);
  assert.equal(c.totals.outputTokens, 350);
  assert.equal(c.totals.knownMicroCny, 500); // 0 + 500; null excluded without estimation
  assert.equal(c.totals.zeroPricedCount, 1);
  assert.equal(c.totals.unpricedCount, 1);
  assert.equal(c.totals.hasPartialPricing, true);
  assert.equal(c.anomalies.cachedExceedsInputCount, 1);
  assert.equal(c.anomalies.negativeDurationCount, 1);

  assert.deepEqual(c.days, ['2026-12-27', '2026-12-26']);
  const day26 = c.byDay.find((d) => d.key === '2026-12-26');
  assert.equal(day26.knownMicroCny, 0); // known zero, NOT null
  assert.equal(day26.unpricedCount, 0);

  // All-unpriced group yields knownMicroCny = null
  const allNull = analyzeSnapshot({
    version: 1,
    from: 0,
    to: 1000,
    turns: [{
      id: 'tx', channel: 'ch', at: 0, endedAt: 500, status: '已回复', replyCount: 1,
      requests: [{ id: 'rx', model: 'm', state: 'finished', input: 100, cached: 0, output: 10, microCny: null, startedAt: 0, finishedAt: 400 }],
    }],
  });
  assert.equal(allNull.cost.totals.knownMicroCny, null);
  assert.equal(allNull.cost.totals.unpricedCount, 1);
});

test('tools analysis computes retries, failures, P50/P95, slow calls, strips args, and never infers from directory count', () => {
  // Missing tools with decoy toolCount field must remain unknown
  const noTools = analyzeSnapshot(ANOMALY_SNAPSHOT);
  assert.equal(noTools.tools.provided, false);
  assert.equal(noTools.tools.totals.calls, null);

  const t0 = 10_000;
  const res = analyzeSnapshot({
    version: 1,
    from: t0,
    to: t0 + 100_000,
    turns: [
      { id: 't1', channel: 'c1', at: t0, endedAt: t0 + 10_000, status: '已回复', replyCount: 1, requests: [] },
    ],
    tools: [
      { id: 'c1', turnId: 't1', name: 'tool_x', state: 'ok', startedAt: t0, finishedAt: t0 + 100, retryOf: null, args: { secret: 'DO_NOT_KEEP' } },
      { id: 'c2', turnId: 't1', name: 'tool_x', state: 'error', startedAt: t0, finishedAt: t0 + 200, retryOf: null, params: 'SECRET_PARAM' },
      { id: 'c3', turnId: 't1', name: 'tool_x', state: 'ok', startedAt: t0, finishedAt: t0 + 5500, retryOf: 'c2', result: 'SECRET_RESULT' },
      { id: 'c4', turnId: 't1', name: 'tool_x', state: 'ok', startedAt: t0, finishedAt: t0 - 50, retryOf: null }, // negative dur excluded from percentiles
      { id: 'c5', turnId: 't1', name: 'tool_x', state: 'running', startedAt: t0, finishedAt: null, retryOf: null }, // missing end excluded
      { id: 'c5', turnId: 't1', name: 'tool_x', state: 'running', startedAt: t0, finishedAt: null, retryOf: null }, // dup id
    ],
  }, { slowThresholdMs: 5000 });

  const tl = res.tools;
  assert.equal(tl.provided, true);
  assert.equal(tl.totals.calls, 5);
  assert.equal(tl.totals.duplicateToolCount, 1);
  assert.equal(tl.totals.failures, 1);
  assert.equal(tl.totals.retries, 1);
  assert.equal(tl.totals.slowCalls, 1);
  assert.equal(tl.totals.negativeDurationCount, 1);
  assert.equal(tl.totals.missingFinishedAtCount, 1);
  // valid durations sorted: [100, 200, 5500]
  assert.equal(tl.totals.p50Ms, 200);
  assert.equal(tl.totals.p95Ms, 5500);
  assert.equal(percentile([], 50), null);

  // Strict privacy whitelist: no secret keys on normalized call objects
  const serialized = JSON.stringify(tl);
  assert.equal(serialized.includes('DO_NOT_KEEP'), false);
  assert.equal(serialized.includes('SECRET_PARAM'), false);
  assert.equal(serialized.includes('SECRET_RESULT'), false);
});

test('empty snapshot and demo snapshot analyze cleanly', () => {
  const empty = analyzeSnapshot(EMPTY_SNAPSHOT);
  assert.equal(empty.versionValid, true);
  assert.equal(empty.health.totalTurns, 0);
  assert.equal(empty.cost.totals.requestCount, 0);
  assert.equal(empty.cost.totals.knownMicroCny, null);
  assert.equal(empty.tools.provided, true);
  assert.equal(empty.tools.totals.calls, 0);

  const demo = analyzeSnapshot(DEMO_SNAPSHOT);
  assert.equal(demo.versionValid, true);
  assert.equal(demo.coverage.gaps.length, 2);
  assert.equal(demo.cost.anomalies.duplicateRequestCount, 1);
  assert.ok(demo.cost.days.includes('2026-12-26'));
  assert.ok(demo.cost.days.includes('2026-12-27'));
  assert.equal(demo.health.faultCount, 1);
  assert.equal(demo.health.counts.active_silence, 1);
  assert.equal(demo.health.counts.timeout_silence, 1);
  assert.equal(demo.tools.orphanCalls.length, 1);
});
