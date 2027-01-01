import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeReviewed, createReviewedLedger } from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

function makeRow(decision, overrides = {}) {
  return {
    decision,
    event: {
      version: 1,
      eventId: 'ev_1',
      timestamp: T0 - 1000,
      domain: {
        kind: 'group_chat',
        domainId: 'dom_1',
        sessionId: 'sess_1',
      },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      topicKey: 'topic:hobby',
      value: 'sensitive_raw_chat_astronomy',
      ...overrides,
    },
  };
}

test('incremental out-of-order and idempotent ingestion matches full analyzeReviewed', () => {
  const rows = [
    makeRow('pass', { eventId: 'e1', timestamp: T0 - 5000, topicKey: 't:a', value: 'v1' }),
    makeRow('pass', { eventId: 'e2', timestamp: T0 - 2000, topicKey: 't:a', value: 'v1' }),
    makeRow('pass', {
      eventId: 'e3',
      timestamp: T0 - 3000,
      topicKey: 't:b',
      value: 'v2',
      subjectId: 'subj_2',
    }),
    makeRow('pass', {
      eventId: 'e4',
      timestamp: T0 - 1000,
      topicKey: 't:b',
      value: 'v2',
      subjectId: 'subj_2',
    }),
    makeRow('drop', { eventId: 'e_drop', topicKey: 't:a', value: 'v1' }),
  ];

  const full = analyzeReviewed(rows, T0);

  const ledger = createReviewedLedger();
  // Feed in reversed batches with duplicates
  ledger.ingest([rows[4], rows[3], rows[1]], T0);
  ledger.ingest([rows[2], rows[0], rows[1], rows[3]], T0);

  assert.deepEqual(ledger.getInterests(T0), full.interests);

  // Idempotent re-ingestion of exact same rows
  const resRepeat = ledger.ingest(rows, T0);
  assert.deepEqual(resRepeat.interests, full.interests);
});

test('retraction removes interest and tombstone blocks replay resurrection', () => {
  const ledger = createReviewedLedger();
  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 3000 }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 2000 }),
    ],
    T0,
  );
  assert.equal(ledger.getInterests(T0).length, 1);

  // Cross-partition retraction must NOT affect dom_1/sess_1/scope_1/subj_1
  ledger.retract(
    {
      eventId: 'e1',
      domain: { kind: 'private_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 1000,
    },
    T0,
  );
  assert.equal(ledger.getInterests(T0).length, 1);

  // Same-partition retraction invalidates e1 -> remaining e2 (< 2) no longer exported
  const retractRes = ledger.retract(
    {
      eventId: 'e1',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 1000,
    },
    T0,
  );
  assert.equal(retractRes.diagnostics.retractedCount, 1);
  assert.equal(retractRes.interests.length, 0);

  // Replay attempt of e1 must be blocked by tombstone
  const replayRes = ledger.ingest(
    [makeRow('pass', { eventId: 'e1', timestamp: T0 - 3000 })],
    T0,
  );
  assert.equal(replayRes.interests.length, 0);
  assert.equal(replayRes.diagnostics.retractedReplayBlocked.length, 1);
  assert.equal(replayRes.diagnostics.retractedReplayBlocked[0].eventId, 'e1');
});

test('handles conflicts conservatively and withholds conflicted facts from interests', () => {
  const ledger = createReviewedLedger();
  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 3000, value: 'val_alpha' }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 2000, value: 'val_alpha' }),
    ],
    T0,
  );
  assert.equal(ledger.getInterests(T0).length, 1);

  // Contradicting observation arrives -> conservative withholding
  const conflictRes = ledger.ingest(
    [makeRow('pass', { eventId: 'e3', timestamp: T0 - 1000, value: 'val_beta' })],
    T0,
  );
  assert.equal(conflictRes.interests.length, 0);
  assert.equal(conflictRes.diagnostics.conflictedTopics.length, 1);

  // Retracting the contradicting event restores consistent fact
  const afterRetract = ledger.retract(
    {
      eventId: 'e3',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 500,
    },
    T0,
  );
  assert.equal(afterRetract.interests.length, 1);
  assert.deepEqual(afterRetract.interests[0].eventIds, ['e1', 'e2']);
});

test('snapshot stores zero raw chat text, restores tombstones/interests, and enforces bounds', () => {
  const ledger = createReviewedLedger({
    limits: {
      maxPartitions: 2,
      maxTopicsPerPartition: 2,
      maxEventsPerTopic: 3,
      maxTombstonesPerPartition: 2,
    },
  });

  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 4000, value: 'secret_chat_text_1' }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 3000, value: 'secret_chat_text_1' }),
      makeRow('pass', { eventId: 'e3', timestamp: T0 - 2000, topicKey: 't:2', value: 'secret_2' }),
      makeRow('drop', { eventId: 'e_dropped', value: 'secret_dropped_text' }),
    ],
    T0,
  );
  ledger.retract(
    {
      eventId: 'e3',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 1000,
    },
    T0,
  );

  const snap = ledger.snapshot();
  const snapJson = JSON.stringify(snap);
  assert.equal(snapJson.includes('secret_chat_text_1'), false);
  assert.equal(snapJson.includes('secret_2'), false);
  assert.equal(snapJson.includes('secret_dropped_text'), false);

  // Restore into a fresh ledger with same bounds
  const restored = createReviewedLedger({ snapshot: snap, limits: snap.limits });
  assert.deepEqual(restored.getInterests(T0), ledger.getInterests(T0));

  // Tombstone for e3 must still block replay after restore
  const replay = restored.ingest(
    [makeRow('pass', { eventId: 'e3', timestamp: T0 - 2000, topicKey: 't:2', value: 'secret_2' })],
    T0,
  );
  assert.equal(replay.diagnostics.retractedReplayBlocked.length, 1);

  // Malformed snapshot must fail-closed
  assert.throws(() => createReviewedLedger({ snapshot: { version: 99, partitions: [] } }));
  assert.throws(() =>
    createReviewedLedger({
      snapshot: {
        version: 1,
        partitions: [
          {
            domain: { kind: 'group_chat', domainId: 'd', sessionId: 's' },
            scopeId: 'sc',
            subjectId: 'su',
            topics: [
              {
                topicKey: 't',
                events: [{ eventId: 'e', timestamp: T0, valueHash: 'not_a_sha256' }],
              },
            ],
          },
        ],
      },
    }),
  );

  // Exceeding maxPartitions (2) evicts oldest partition deterministically
  restored.ingest(
    [
      makeRow('pass', { eventId: 'p2', timestamp: T0 - 500, subjectId: 'subj_2' }),
      makeRow('pass', { eventId: 'p3', timestamp: T0 - 100, subjectId: 'subj_3' }),
    ],
    T0,
  );
  assert.ok(restored.snapshot().partitions.length <= 2);
});

test('explicit forgetting & expiration policy prunes stale facts and expired tombstones', () => {
  const ledger = createReviewedLedger({
    policy: {
      factStaleAfterMs: 10 * DAY_MS,
      tombstoneTtlMs: 20 * DAY_MS,
    },
  });

  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 15 * DAY_MS }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 12 * DAY_MS }),
    ],
    T0 - 11 * DAY_MS,
  );
  assert.equal(ledger.getInterests(T0 - 11 * DAY_MS).length, 1);

  // At T0, both e1 (15d) and e2 (12d) are >= 10d stale -> pruned
  const pruneRes = ledger.prune(T0);
  assert.equal(pruneRes.expiredEvents, 2);
  assert.equal(ledger.getInterests(T0).length, 0);
});

test('isolates same-name subjects across domains and scopes', () => {
  const ledger = createReviewedLedger();
  ledger.ingest(
    [
      makeRow('pass', {
        eventId: 'e_g_s1',
        domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_1',
        subjectId: 'same_subject',
      }),
      makeRow('pass', {
        eventId: 'e_p_s1',
        domain: { kind: 'private_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_1',
        subjectId: 'same_subject',
      }),
      makeRow('pass', {
        eventId: 'e_g_s2',
        domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_2',
        subjectId: 'same_subject',
      }),
    ],
    T0,
  );

  assert.equal(ledger.getInterests(T0).length, 0);
});

test('high-load incremental ingestion: 10,000 rows within 1000ms', () => {
  const ledger = createReviewedLedger({
    limits: {
      maxPartitions: 2000,
      maxTopicsPerPartition: 500,
      maxEventsPerTopic: 50,
      maxTombstonesPerPartition: 500,
    },
  });

  const rows = [];
  for (let i = 0; i < 10000; i++) {
    const g = Math.floor(i / 2);
    rows.push(
      makeRow(i % 8 === 0 ? 'drop' : 'pass', {
        eventId: `hl_${i}`,
        timestamp: T0 - (10000 - i),
        domain: {
          kind: g % 2 === 0 ? 'group_chat' : 'private_chat',
          domainId: `dom_${g % 10}`,
          sessionId: `sess_${g % 40}`,
        },
        scopeId: `scope_${g % 4}`,
        subjectId: `subj_${g % 100}`,
        topicKey: `topic_${g % 300}`,
        value: `val_${g % 5}`,
      }),
    );
  }

  const start = performance.now();
  const res = ledger.ingest(rows, T0);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 1000, `Expected < 1000ms, got ${elapsedMs.toFixed(2)}ms`);
  assert.ok(res.interests.length > 0);
});
