/**
 * Reproducible offline performance & convergence benchmark for modules/r8-memory.
 * Isolated from production entrypoints.
 * Run with: node modules/r8-memory/bench/benchmark.mjs
 */

import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  SELECTOR_CATEGORIES,
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const SEED = 0x20270101;
const T0 = 1_760_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(2));
}

function measure(name, warmupRuns, runs, fn) {
  for (let i = 0; i < warmupRuns; i++) fn();
  const times = [];
  let lastResult;
  const memBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    lastResult = fn();
    times.push(performance.now() - t0);
  }
  const memAfter = process.memoryUsage().heapUsed;
  times.sort((a, b) => a - b);
  const digest = createHash('sha256')
    .update(JSON.stringify(lastResult))
    .digest('hex')
    .slice(0, 12);

  return {
    name,
    runs,
    p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    heapDeltaKB: Math.round((memAfter - memBefore) / 1024),
    digest,
  };
}

function buildMemoriesAndEvidence(memCount, evCount, skewed = false) {
  const rand = makePrng(SEED + memCount + (skewed ? 99 : 0));
  const memories = new Array(memCount);
  for (let i = 0; i < memCount; i++) {
    const dom = i % 2 === 0 ? 'dom_a' : 'dom_b';
    const subj = `same_name_${i % 50}`;
    const topic = skewed ? 'topic:hot_single' : `topic:${i % 400}`;
    memories[i] = {
      memoryId: `m_${i}`,
      sourceDomain: dom,
      permissionScope: `scope:${dom}`,
      subjectId: subj,
      topicKey: topic,
      value: `记忆内容_${i}_中文长句测试`,
      createdAt: T0 - 40 * DAY_MS,
      lastVerifiedAt: T0 - (i % 45) * DAY_MS,
      evidenceEventIds: [`ev_old_${i}`],
    };
  }

  const evidence = new Array(evCount);
  for (let i = 0; i < evCount; i++) {
    const dom = i % 2 === 0 ? 'dom_a' : 'dom_b';
    const subj = `same_name_${i % 50}`;
    const topic = skewed ? 'topic:hot_single' : `topic:${i % 400}`;
    const isStormRetract = i % 7 === 0;
    evidence[i] = isStormRetract
      ? {
          sourceDomain: dom,
          eventId: `ev_${i}`,
          timestamp: T0 - 1000 + i,
          permissionScope: `scope:${dom}`,
          kind: 'retraction',
          retractsEventId: `ev_old_${Math.floor(rand() * memCount)}`,
        }
      : {
          sourceDomain: dom,
          eventId: `ev_${i}`,
          timestamp: T0 - 1000 + i,
          permissionScope: `scope:${dom}`,
          subjectId: subj,
          topicKey: topic,
          value: i % 5 === 0 ? `纠错新值_${i}` : `记忆内容_${i % memCount}_中文长句测试`,
        };
  }
  return { memories, evidence };
}

function buildSelectorCandidates(count) {
  const candidates = new Array(count);
  const longQuote = '这是一段用于测试长中文引用与UTF-8字节计算的完整句子，包含标点与多字节字符。';
  for (let i = 0; i < count; i++) {
    candidates[i] = {
      id: `sel_${i}`,
      sourceDomain: 'dom_a',
      permissionScope: 'scope:dom_a',
      subjectId: `same_name_${i % 20}`,
      topicKey: `topic:${i % 200}`,
      category: i % 10 === 0 ? SELECTOR_CATEGORIES.EXPLICIT_REMEMBER : SELECTOR_CATEGORIES.FACT,
      value: `中文细节_${i}_长文本补充说明`,
      timestamp: T0 - i * 1000,
      verified: true,
      quote: i % 3 === 0 ? { eventId: `q_${i}`, text: longQuote } : undefined,
    };
  }
  return candidates;
}

const envInfo = {
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  cpuCount: os.cpus().length,
  seed: `0x${SEED.toString(16)}`,
};

console.log('ENV:', JSON.stringify(envInfo));

const ds5k = buildMemoriesAndEvidence(5000, 5000, false);
const ds20k = buildMemoriesAndEvidence(20000, 5000, false);
const dsSkew = buildMemoriesAndEvidence(1000, 5000, true);
const sel5k = buildSelectorCandidates(5000);

const results = [
  measure('engine_5k_mem_5k_ev', 1, 5, () =>
    analyzeMemoryDeepening({ ...ds5k, asOf: T0 }).summary,
  ),
  measure('engine_20k_mem_5k_ev', 1, 3, () =>
    analyzeMemoryDeepening({ ...ds20k, asOf: T0 }).summary,
  ),
  measure('engine_skewed_single_topic_5k_ev', 1, 5, () =>
    analyzeMemoryDeepening({ ...dsSkew, asOf: T0 }).summary,
  ),
  measure('selector_5k_cjk_quotes_8k_budget', 1, 5, () =>
    selectMemorySuggestions({
      asOf: T0,
      trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:dom_a' },
      query: { topicKeys: ['topic:0', 'topic:1'] },
      byteBudget: 8192,
      candidates: sel5k,
    }).stats,
  ),
  measure('ledger_restart_vs_full_consistency_2k', 1, 5, () => {
    const rows = [];
    for (let i = 0; i < 2000; i++) {
      rows.push({
        decision: 'pass',
        event: {
          version: 1,
          eventId: `lr_${i}`,
          timestamp: T0 - 30 * DAY_MS + i * 1000,
          domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
          scopeId: 'sc1',
          subjectId: `same_${i % 20}`,
          topicKey: `t_${i % 200}`,
          value: `v_${i % 3}`,
        },
      });
    }
    let ledger = createReviewedLedger({ limits: { maxPartitions: 100, maxTopicsPerPartition: 500, maxEventsPerTopic: 50, maxTombstonesPerPartition: 500 } });
    ledger.ingest(rows.slice(0, 1000), T0 - 10 * DAY_MS);
    ledger = createReviewedLedger({ snapshot: ledger.snapshot(), limits: ledger.limits });
    ledger.ingest(rows.slice(1000), T0);
    const inc = ledger.getInterests(T0);
    const full = analyzeReviewed(rows, T0).interests;
    return { incLen: inc.length, fullLen: full.length, match: JSON.stringify(inc) === JSON.stringify(full) };
  }),
];

for (const r of results) {
  console.log(JSON.stringify(r));
}
