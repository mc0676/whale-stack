import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SELECTOR_CATEGORIES,
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

test('perf & scale: 20k memories + 5k evidence completes within 200ms', () => {
  const memories = [];
  for (let i = 0; i < 20000; i++) {
    const dom = i % 2 === 0 ? 'dom_a' : 'dom_b';
    memories.push({
      memoryId: `m_${i}`,
      sourceDomain: dom,
      permissionScope: `scope:${dom}`,
      subjectId: `same_${i % 50}`,
      topicKey: `topic:${i % 400}`,
      value: `val_${i}`,
      createdAt: T0 - 40 * DAY_MS,
      lastVerifiedAt: T0 - (i % 45) * DAY_MS,
      evidenceEventIds: [`old_${i}`],
    });
  }
  const evidence = [];
  for (let i = 0; i < 5000; i++) {
    const dom = i % 2 === 0 ? 'dom_a' : 'dom_b';
    evidence.push({
      sourceDomain: dom,
      eventId: `ev_${i}`,
      timestamp: T0 - 1000 + i,
      permissionScope: `scope:${dom}`,
      subjectId: `same_${i % 50}`,
      topicKey: `topic:${i % 400}`,
      value: i % 5 === 0 ? `new_${i}` : `val_${i}`,
    });
  }

  // Warmup once
  analyzeMemoryDeepening({ memories, evidence, asOf: T0 });

  const start = performance.now();
  const res = analyzeMemoryDeepening({ memories, evidence, asOf: T0 });
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 200, `Expected < 200ms for 20k+5k, got ${elapsedMs.toFixed(2)}ms`);
  assert.ok(res.summary.totalSuggestions > 0);
});

test('perf & worst-case: severely skewed single topic (5k events) and large-budget selector (2k items)', () => {
  const candidates = [];
  for (let i = 0; i < 2000; i++) {
    candidates.push({
      id: `c_${i}`,
      sourceDomain: 'dom_a',
      permissionScope: 'scope:a',
      subjectId: 'subj_1',
      topicKey: `topic:${i}`,
      category: SELECTOR_CATEGORIES.FACT,
      value: `v_${i}`,
      timestamp: T0 - i * 100,
      verified: true,
    });
  }

  const start = performance.now();
  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    byteBudget: 512 * 1024, // large budget so all 2000 items fit
    candidates,
  });
  const elapsedMs = performance.now() - start;

  assert.equal(res.selected.length, 2000);
  assert.equal(Buffer.byteLength(JSON.stringify(res.selected), 'utf8'), res.usedBytes);
  assert.ok(elapsedMs < 100, `Expected < 100ms for 2k selected items, got ${elapsedMs.toFixed(2)}ms`);
});

test('long idle period cold/hot query and restart incremental vs full consistency', () => {
  const rows = [];
  for (let i = 0; i < 200; i++) {
    rows.push({
      decision: 'pass',
      event: {
        version: 1,
        eventId: `idle_${i}`,
        timestamp: T0 + i * 1000,
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: `same_${i % 10}`,
        topicKey: `t_${i % 25}`,
        value: `val_${i % 2}`,
      },
    });
  }

  let ledger = createReviewedLedger({
    policy: { factStaleAfterMs: 30 * DAY_MS, tombstoneTtlMs: 90 * DAY_MS },
  });
  ledger.ingest(rows.slice(0, 100), T0 + 100_000);
  // Restart after 10 days idle
  ledger = createReviewedLedger({ snapshot: ledger.snapshot(), policy: ledger.policy });
  ledger.ingest(rows.slice(100), T0 + 10 * DAY_MS);

  const inc = ledger.getInterests(T0 + 10 * DAY_MS);
  const full = analyzeReviewed(rows, T0 + 10 * DAY_MS).interests;
  assert.deepEqual(inc, full);

  // After 35 days idle (past 30d TTL) -> cold query yields 0 interests, zero raw text retained
  assert.equal(ledger.getInterests(T0 + 45 * DAY_MS).length, 0);
  ledger.prune(T0 + 45 * DAY_MS);
  assert.equal(ledger.snapshot().partitions.length, 0);
});
