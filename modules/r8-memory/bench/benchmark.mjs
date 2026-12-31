/**
 * Offline high-load performance benchmark for modules/r8-memory.
 * Run with: node modules/r8-memory/bench/benchmark.mjs
 */

import { analyzeReviewed } from '../index.mjs';

const T0 = 1_760_000_000_000;

function buildRows(count) {
  const rows = new Array(count);
  for (let i = 0; i < count; i++) {
    const bucket = Math.floor(i / 3);
    rows[i] = {
      decision: i % 10 === 0 ? 'drop' : 'pass',
      event: {
        version: 1,
        eventId: `bench_ev_${i}`,
        timestamp: T0 - (count - i),
        domain: {
          kind: bucket % 2 === 0 ? 'group_chat' : 'private_chat',
          domainId: `dom_${bucket % 8}`,
          sessionId: `sess_${bucket % 40}`,
        },
        scopeId: `scope_${bucket % 4}`,
        subjectId: `subj_${bucket % 120}`,
        topicKey: `topic_${bucket % 500}`,
        value: `val_${bucket % 5}`,
      },
    };
  }
  return rows;
}

for (const size of [5000, 10000, 30000]) {
  const rows = buildRows(size);
  const tStart = performance.now();
  const res = analyzeReviewed(rows, T0);
  const elapsedMs = performance.now() - tStart;
  const throughput = Math.round((size / elapsedMs) * 1000);
  console.log(
    JSON.stringify({
      rows: size,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      rowsPerSec: throughput,
      partitions: res.summary.partitionsAnalyzed,
      suggestions: res.summary.totalSuggestions,
      interests: res.interests.length,
    }),
  );
}
