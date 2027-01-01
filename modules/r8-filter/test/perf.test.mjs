import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

import {
  CHANNELS,
  DECISIONS,
  LIMITS,
  TRUST_LEVELS,
  adaptUnifiedInput,
  createOutboundGuard,
  filterContent,
  guardOutbound,
  reviewEvent,
} from '../index.mjs';

const SEED = 20270101;

function makePrng(initialSeed) {
  let s = initialSeed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

function measureRounds(fn, { warmup = 5, rounds = 25 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn(i);
  const heapBefore = process.memoryUsage().heapUsed;
  const times = [];
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    fn(i);
    times.push(performance.now() - t0);
  }
  const heapAfter = process.memoryUsage().heapUsed;
  times.sort((a, b) => a - b);
  return {
    p50Ms: Number(percentile(times, 0.5).toFixed(3)),
    p95Ms: Number(percentile(times, 0.95).toFixed(3)),
    maxMs: Number(times[times.length - 1].toFixed(3)),
    heapDeltaKB: Number(((heapAfter - heapBefore) / 1024).toFixed(1)),
  };
}

test('reproducible baseline & stress: streaming 1-char splits, long Chinese, cross-segment, deep structured, concurrent turns', () => {
  const envSummary = {
    node: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cpus: os.cpus().length,
    seed: SEED,
  };

  // 1. Streaming 1-char chunking (200 chars with <think>...</think> and normal Chinese)
  const streamSample = `${'中文正常输出'.repeat(12)}<think>internal</think>${'继续回复'.repeat(10)}`;
  const streamStats = measureRounds(() => {
    const g = createOutboundGuard();
    let out = '';
    for (let i = 0; i < streamSample.length; i += 1) {
      out += g.push('turn-1c', streamSample[i]).emitted;
    }
    out += g.flush('turn-1c').emitted;
    assert.ok(!out.includes('internal'));
    assert.ok(out.includes('中文正常输出'));
    assert.equal(g.activeCount(), 0);
  });

  // 2. Long Chinese text near MAX_TEXT_LENGTH (~31.5KB UTF-8)
  const longChinese = '鲸栈离线安全评估正常中文段落。'.repeat(700);
  const longZhStats = measureRounds(() => {
    const res = guardOutbound(longChinese);
    assert.equal(res.decision, DECISIONS.PASS);
  });

  // 3. Ultra-long cross-segment (~51KB UTF-8 across 40 segments)
  const crossSegs = Array.from({ length: 40 }, (_, i) => ({
    kind: 'text',
    text: `第${i}段：正常抽象技术描述内容，不包含任何敏感凭据。`.repeat(6),
  }));
  const crossCtx = {
    platform: 'web',
    eventId: 'evt-perf-cross',
    at: 1735689600000,
    sourceDomain: { kind: 'group_chat', domainId: 'dom-p', sessionId: 'sess-p' },
  };
  const crossStats = measureRounds(() => {
    const res = adaptUnifiedInput({ segments: crossSegs }, crossCtx);
    assert.equal(res.decision, DECISIONS.PASS);
  });

  // 4. Deep structured object (depth 6, 30 keys)
  let deepObj = { safeLeaf: 'ok', apiKey: 'sk-testsecret1234567890abcdef' };
  for (let d = 0; d < 4; d += 1) {
    deepObj = { nested: deepObj, [`k${d}`]: 'value' };
  }
  const deepStats = measureRounds(() => {
    const res = filterContent({
      channel: CHANNELS.OUTPUT,
      eventId: 'evt-deep',
      at: 1735689600000,
      sourceDomain: { kind: 'group_chat', domainId: 'dom-p', sessionId: 'sess-p', trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL },
      targetDomain: { kind: 'group_chat', domainId: 'dom-p', sessionId: 'sess-p', trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL },
      text: 'Deep structured check.',
      structured: deepObj,
    });
    assert.equal(res.decision, DECISIONS.REDACT);
  });

  // 5. Concurrent sessions pressure (128 active turns)
  const concStats = measureRounds(() => {
    const g = createOutboundGuard({ maxActiveTurns: 128 });
    for (let t = 0; t < 128; t += 1) {
      g.push(`turn-${t}`, `msg-${t} <think>hidden</think>`);
    }
    for (let t = 0; t < 128; t += 1) {
      const f = g.flush(`turn-${t}`);
      assert.ok(!f.emitted.includes('hidden'));
    }
    assert.equal(g.activeCount(), 0);
  }, { warmup: 2, rounds: 10 });

  // Worst-case ReDoS resilience check: repetitive '<think>' & 'at ' & 'a' near limit
  const redosStart = performance.now();
  const worst1 = guardOutbound('a'.repeat(LIMITS.MAX_TEXT_LENGTH));
  const worst2 = guardOutbound('<think>'.repeat(200));
  const worst3 = guardOutbound('at '.repeat(2000));
  const redosMs = performance.now() - redosStart;
  assert.equal(worst1.decision, DECISIONS.PASS);
  assert.equal(worst2.decision, DECISIONS.REDACT);
  assert.ok(redosMs < 250, `Worst-case ReDoS check too slow: ${redosMs.toFixed(1)}ms`);

  // Ensure latency bounds are reasonable
  assert.ok(streamStats.p95Ms < 50, `streamStats P95 too high: ${streamStats.p95Ms}ms`);
  assert.ok(longZhStats.p95Ms < 50, `longZhStats P95 too high: ${longZhStats.p95Ms}ms`);
  assert.ok(crossStats.p95Ms < 80, `crossStats P95 too high: ${crossStats.p95Ms}ms`);
  assert.ok(deepStats.p95Ms < 20, `deepStats P95 too high: ${deepStats.p95Ms}ms`);
  assert.ok(concStats.p95Ms < 150, `concStats P95 too high: ${concStats.p95Ms}ms`);

  // Emit structured anonymous baseline summary to test output for reproducibility
  console.log(
    JSON.stringify({
      env: envSummary,
      stream1Char: streamStats,
      longChinese: longZhStats,
      crossSegment: crossStats,
      deepStructured: deepStats,
      concurrent128: concStats,
      worstCaseMs: Number(redosMs.toFixed(2)),
    }),
  );
});

test('differential PRNG check: deterministic outputs, object isolation, and zero residual after abort/flush', () => {
  const rand = makePrng(SEED);
  const samples = [
    '正常中文测试文本。',
    'password=DEMOSECRET123456',
    '<think>secret</think>Hello',
    'TypeError: x\n    at fn (C:\\app\\x.js:1:1)',
    '👨‍👩‍👧‍👦 家庭计划',
  ];

  for (let i = 0; i < 40; i += 1) {
    const s = samples[Math.floor(rand() * samples.length)];
    const r1 = guardOutbound(s);
    const r2 = guardOutbound(s);
    assert.deepEqual(r1, r2);
    assert.notEqual(r1, r2);
    assert.ok(Object.isFrozen(r1));

    // ReviewEvent deterministic check
    const revInput = {
      version: 1,
      eventId: `evt-d-${i}`,
      timestamp: 1735689600000 + i,
      domain: { kind: 'group_chat', domainId: 'dom-d', sessionId: 'sess-d' },
      scopeId: 'scope-d',
      subjectId: 'subj-d',
      topicKey: 'topic.d',
      value: s,
    };
    const rev1 = reviewEvent(revInput, revInput.domain);
    const rev2 = reviewEvent(revInput, revInput.domain);
    assert.deepEqual(rev1, rev2);
  }

  // Zero residual after abort/flush
  const g = createOutboundGuard();
  g.push('t-res', 'Prefix <think>SENSITIVE_RESIDUAL_XYZ');
  assert.equal(g.snapshot('t-res').heldLength > 0, true);
  g.abort('t-res');
  assert.equal(g.activeCount(), 0);
  assert.equal(g.snapshot('t-res').state, 'closed');
  assert.equal(g.snapshot('t-res').heldLength, 0);
});
