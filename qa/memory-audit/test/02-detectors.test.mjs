import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectConsecutiveZeroHits,
  detectIsolatedMemories,
  detectAbnormalRepeatRecall,
  detectExpiredEvidence,
  detectCrossDomainLeakage,
  runAllDetectors,
} from '../lib/detectors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.resolve(HERE, '../data/abstract-fixture.json'), 'utf8'));

test('detectConsecutiveZeroHits detects eligible and degraded streaks while ignoring intentional skips', () => {
  const hit = detectConsecutiveZeroHits(fixture, { minStreak: 5 });
  assert.equal(hit.severity, 'high');
  const subtypes = new Set(hit.items.map((x) => x.subtype));
  assert.equal(subtypes.has('auto_eligible_streak_global'), true);
  assert.equal(subtypes.has('auto_eligible_streak_domain'), true);
  assert.equal(subtypes.has('auto_degraded_streak'), true);
  assert.equal(subtypes.has('tool_empty_streak_domain'), true);

  // Clean dataset with intentional skips between misses must NOT trigger
  const clean = detectConsecutiveZeroHits({
    autoRecallEvents: [
      { ts: 1000, domain: 'group_a', intentionalSkip: true },
      { ts: 2000, domain: 'group_a', intentionalSkip: true },
      { ts: 3000, domain: 'group_a', intentionalSkip: true },
      { ts: 4000, domain: 'group_a', intentionalSkip: true },
      { ts: 5000, domain: 'group_a', intentionalSkip: true },
      { ts: 6000, domain: 'group_a', hitIds: ['m1'], injected: true },
    ],
    toolQueryEvents: [
      { ts: 1000, domain: 'group_a', status: 'empty' },
      { ts: 2000, domain: 'group_a', status: 'ok' },
    ],
  }, { minStreak: 5 });
  assert.equal(clean.count, 0);
  assert.equal(clean.severity, 'ok');
});

test('detectIsolatedMemories catches all 4 isolation subtypes and returns 0 on healthy graph', () => {
  const hit = detectIsolatedMemories(fixture);
  const subtypes = new Set(hit.items.map((x) => x.subtype));
  assert.equal(subtypes.has('no_graph_edge'), true);
  assert.equal(subtypes.has('unscoped_orphan'), true);
  assert.equal(subtypes.has('cold_never_retrieved'), true);
  assert.equal(subtypes.has('dangling_supersede'), true);

  const clean = detectIsolatedMemories({
    nowMs: '2026-12-28T12:00:00Z',
    memories: [
      { id: 'm1', kind: 'fact', privacy: 0, isActive: 1, retired: 0, hitsRetrieved: 2, createdAt: '2026-12-01T00:00:00Z' },
      { id: 'm2', kind: 'ephemeral', originSeq: 1, privacy: 0, isActive: 1, retired: 0, hitsRetrieved: 0, createdAt: '2026-12-28T00:00:00Z' },
      { id: 'm3', kind: 'fact', privacy: 0, isActive: 0, retired: 1, supersededBy: 'm1' },
    ],
    edges: [{ srcKind: 'memory', srcId: 'm1', relation: 'about', dstKind: 'entity', dstId: 'e1' }],
    scoped: [{ legacy: 'm2', domain: 'group_a', seq: 1 }],
  });
  assert.equal(clean.count, 0);
});

test('detectAbnormalRepeatRecall detects low-use repeats, cooldown breaches, and unused tool repeats', () => {
  const hit = detectAbnormalRepeatRecall(fixture);
  const subtypes = new Set(hit.items.map((x) => x.subtype));
  assert.equal(subtypes.has('high_repeat_low_use'), true);
  assert.equal(subtypes.has('cooldown_breach'), true);
  assert.equal(subtypes.has('tool_repeat_unused'), true);

  // Verified + explicitIntent repeat inside 15min is exempted
  const clean = detectAbnormalRepeatRecall({
    memories: [
      { id: 'm1', kind: 'fact', hitsInjected: 5, hitsUsed: 3 },
      { id: 'm2', kind: 'fact', hitsInjected: 4, hitsUsed: 2 },
    ],
    autoRecallEvents: [
      { ts: '2026-12-28T10:00:00Z', domain: 'group_a', hitIds: ['m1'], injected: true },
      { ts: '2026-12-28T10:05:00Z', domain: 'group_a', hitIds: ['m1'], injected: true, verified: true, explicitIntent: true },
    ],
    toolReadStats: [{ ref: 'v:ok', returned: 5, used: 2 }],
  });
  assert.equal(clean.count, 0);
});

test('detectExpiredEvidence detects missing/revoked/mismatched evidence, stale queue, and expired receipts/loops', () => {
  const hit = detectExpiredEvidence(fixture);
  const subtypes = new Set(hit.items.map((x) => x.subtype));
  assert.equal(subtypes.has('missing_evidence_after_retention'), true);
  assert.equal(subtypes.has('revoked_evidence_cited'), true);
  assert.equal(subtypes.has('fingerprint_mismatch'), true);
  assert.equal(subtypes.has('stale_formation_queue'), true);
  assert.equal(subtypes.has('expired_receipts_and_loops'), true);

  const clean = detectExpiredEvidence({
    nowMs: '2026-12-28T12:00:00Z',
    messageKeys: ['group_a|q1'],
    evidence: [{ domain: 'group_a', mid: 'q1', fingerprint: 'fp1' }],
    quotes: [{ domain: 'group_a', mid: 'q1', fingerprint: 'fp1' }],
    revoked: [],
    revisions: [{ domain: 'group_a', key: 'r1', active: 1, evidence: [{ domain: 'group_a', mid: 'q1', ts: '2026-12-28T00:00:00Z' }] }],
    formationQueue: [{ domain: 'group_a', seq: 1, stamp: '2026-12-28T00:00:00Z', state: 'waiting' }],
    readReceipts: [{ expires: '2026-12-29T00:00:00Z', count: 1 }],
    openLoops: [{ domain: 'group_a', status: 'open', expiresAt: '2026-12-29T00:00:00Z' }],
  });
  assert.equal(clean.count, 0);
});

test('detectCrossDomainLeakage catches all 6 isolation risks and returns 0 when domains are clean', () => {
  const hit = detectCrossDomainLeakage(fixture);
  const subtypes = new Set(hit.items.map((x) => x.subtype));
  assert.equal(subtypes.has('private_in_group_recall'), true);
  assert.equal(subtypes.has('cross_group_recall'), true);
  assert.equal(subtypes.has('privacy_flag_drift'), true);
  assert.equal(subtypes.has('cross_domain_evidence_pointer'), true);
  assert.equal(subtypes.has('private_in_history_journal'), true);

  // Explicit stranger private leak check
  const strangerLeak = detectCrossDomainLeakage({
    memories: [{ id: 'p1', originDomain: 'private_owner', privacy: 1 }],
    autoRecallEvents: [{ ts: 1000, domain: 'private_stranger', hitIds: ['p1'], injected: true }],
  });
  assert.equal(strangerLeak.items.some((x) => x.subtype === 'stranger_private_leak'), true);

  // Clean cross-domain separation
  const clean = detectCrossDomainLeakage({
    memories: [
      { id: 'g1', originDomain: 'group_a', privacy: 0 },
      { id: 'p1', originDomain: 'private_owner', privacy: 1 },
    ],
    autoRecallEvents: [
      { ts: 1000, domain: 'group_a', hitIds: ['g1'], injected: true },
      { ts: 2000, domain: 'private_owner', hitIds: ['p1'], injected: true },
    ],
    revisions: [{ domain: 'group_a', key: 'r1', active: 1, evidence: [{ domain: 'group_a', mid: '1' }] }],
    historyRows: [{ revision: 1, mid: 'g1', action: 'INSERT' }],
  });
  assert.equal(clean.count, 0);

  const summary = runAllDetectors(fixture);
  assert.equal(summary.totalFindings > 0, true);
  assert.equal(summary.highSeverityDetectors >= 2, true);
});
