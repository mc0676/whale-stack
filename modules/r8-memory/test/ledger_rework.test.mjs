import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewedLedger } from '../index.mjs';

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
      value: 'raw_chat_astronomy',
      ...overrides,
    },
  };
}

test('repro: 505 retractions after retracting e1 must not allow replay resurrection within 1s, while fresh evidence works', () => {
  const ledger = createReviewedLedger();
  const base = {
    domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_1',
    subjectId: 'subj_1',
  };

  // 1. Ingest two same-value observations
  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 900, ...base }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 800, ...base }),
    ],
    T0 - 700,
  );
  assert.equal(ledger.getInterests(T0 - 700).length, 1);

  // 2. Retract first one
  ledger.retract({ eventId: 'e1', timestamp: T0 - 600, ...base }, T0 - 600);
  assert.equal(ledger.getInterests(T0 - 600).length, 0);

  // 3. Retract 505 other events (evicts e1's tombstone from 500-cap)
  const bulkRetractions = [];
  for (let i = 0; i < 505; i++) {
    bulkRetractions.push({
      eventId: `other_${i}`,
      timestamp: T0 - 550 + Math.floor(i / 2),
      ...base,
    });
  }
  ledger.retract(bulkRetractions, T0 - 100);

  // 4. Within 1 second (at T0), replay original two events -> MUST NOT resurrect
  const replay = ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 900, ...base }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 800, ...base }),
    ],
    T0,
  );
  assert.equal(replay.interests.length, 0);
  assert.ok(replay.diagnostics.cutoffRejected.length >= 1);

  // 5. Legitimate newer evidence (after cutoff) still consolidates normally
  const fresh = ledger.ingest(
    [
      makeRow('pass', { eventId: 'e_fresh_1', timestamp: T0 + 10, ...base }),
      makeRow('pass', { eventId: 'e_fresh_2', timestamp: T0 + 20, ...base }),
    ],
    T0 + 50,
  );
  assert.equal(fresh.interests.length, 1);
  assert.equal(fresh.interests[0].eventIds.includes('e1'), false);
  assert.deepEqual(fresh.interests[0].eventIds, ['e2', 'e_fresh_1', 'e_fresh_2']);
});

test('low-capacity extreme (1/1/2/1): prevents resurrection across topic and partition eviction', () => {
  const ledger = createReviewedLedger({
    limits: {
      maxPartitions: 1,
      maxTopicsPerPartition: 1,
      maxEventsPerTopic: 2,
      maxTombstonesPerPartition: 1,
    },
  });

  // Consolidate in partition A
  ledger.ingest(
    [
      makeRow('pass', { eventId: 'a1', timestamp: T0 - 500, subjectId: 'subj_a' }),
      makeRow('pass', { eventId: 'a2', timestamp: T0 - 400, subjectId: 'subj_a' }),
    ],
    T0 - 300,
  );
  ledger.retract(
    {
      eventId: 'a1',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_a',
      timestamp: T0 - 250,
    },
    T0 - 250,
  );

  // Evict partition A by ingesting partition B
  ledger.ingest(
    [makeRow('pass', { eventId: 'b1', timestamp: T0 - 200, subjectId: 'subj_b' })],
    T0 - 150,
  );
  assert.equal(ledger.snapshot().partitions.length, 1);

  // Replay old a1/a2 -> blocked by globalCutoffTs
  const replay = ledger.ingest(
    [
      makeRow('pass', { eventId: 'a1', timestamp: T0 - 500, subjectId: 'subj_a' }),
      makeRow('pass', { eventId: 'a2', timestamp: T0 - 400, subjectId: 'subj_a' }),
    ],
    T0,
  );
  assert.equal(replay.interests.length, 0);
  assert.equal(replay.diagnostics.cutoffRejected.length, 2);

  // Legitimate newer events for subj_a still work
  const fresh = ledger.ingest(
    [
      makeRow('pass', { eventId: 'a_new_1', timestamp: T0 + 10, subjectId: 'subj_a' }),
      makeRow('pass', { eventId: 'a_new_2', timestamp: T0 + 20, subjectId: 'subj_a' }),
    ],
    T0 + 50,
  );
  assert.equal(fresh.interests.length, 1);
});

test('atomic snapshot restore rejects corruption without mutating state and preserves cutoffs on restart', () => {
  const ledger = createReviewedLedger({
    limits: { maxPartitions: 5, maxTopicsPerPartition: 5, maxEventsPerTopic: 5, maxTombstonesPerPartition: 1 },
  });

  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 500 }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 400 }),
    ],
    T0 - 300,
  );
  ledger.retract(
    {
      eventId: 'e1',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 250,
    },
    T0 - 250,
  );
  // Evict e1's tombstone
  ledger.retract(
    {
      eventId: 'e_other',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 - 200,
    },
    T0 - 200,
  );

  const snap = ledger.snapshot();

  // Corrupted snapshots must throw and leave existing ledger untouched
  assert.throws(() => ledger.restore({ version: 1, globalCutoffTs: -1, partitions: [] }));
  assert.throws(() => ledger.restore({ version: 1, lastObservedAsOf: 1.5, partitions: [] }));
  assert.throws(() =>
    ledger.restore({
      version: 1,
      partitions: [{ ...snap.partitions[0], cutoffTs: -10 }],
    }),
  );
  assert.throws(() =>
    ledger.restore({
      version: 1,
      partitions: [snap.partitions[0], snap.partitions[0]], // duplicate partition
    }),
  );

  // Restart with valid snapshot still blocks replay of e1
  const restarted = createReviewedLedger({ snapshot: snap, limits: snap.limits });
  const replay = restarted.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 - 500 }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 - 400 }),
    ],
    T0,
  );
  assert.equal(replay.interests.length, 0);
  assert.ok(replay.diagnostics.cutoffRejected.length >= 1);
});

test('handles expiration and clock rollback without un-expiring old facts', () => {
  const ledger = createReviewedLedger({
    policy: { factStaleAfterMs: 10 * DAY_MS, tombstoneTtlMs: 20 * DAY_MS },
  });

  ledger.ingest(
    [
      makeRow('pass', { eventId: 'e1', timestamp: T0 }),
      makeRow('pass', { eventId: 'e2', timestamp: T0 + 1000 }),
    ],
    T0 + 2000,
  );
  assert.equal(ledger.getInterests(T0 + 2000).length, 1);

  // Advance to T0 + 15 days -> pruned
  ledger.prune(T0 + 15 * DAY_MS);
  assert.equal(ledger.getInterests(T0 + 15 * DAY_MS).length, 0);

  // Clock rollback to T0 + 5 days -> flagged, expired facts do NOT return
  const rollbackRes = ledger.ingest([], T0 + 5 * DAY_MS);
  assert.equal(rollbackRes.diagnostics.clockRollback, true);
  assert.equal(rollbackRes.interests.length, 0);
});

test('property test: randomized ingest/retract/prune/restore never resurrects retracted events and stays bounded', () => {
  // Deterministic LCG PRNG
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const limits = {
    maxPartitions: 3,
    maxTopicsPerPartition: 3,
    maxEventsPerTopic: 4,
    maxTombstonesPerPartition: 3,
  };
  let ledger = createReviewedLedger({ limits });

  const retractedIdsByPartition = new Map();
  let now = T0;

  for (let step = 0; step < 120; step++) {
    now += Math.floor(nextRand() * 100) + 1;
    const subj = `subj_${Math.floor(nextRand() * 5)}`;
    const topic = `topic_${Math.floor(nextRand() * 4)}`;
    const evId = `ev_${Math.floor(nextRand() * 25)}`;
    const val = `secret_val_${Math.floor(nextRand() * 2)}`;
    const pk = `${subj}|${topic}`;

    const op = nextRand();
    if (op < 0.65) {
      ledger.ingest(
        [makeRow('pass', { eventId: evId, timestamp: now - Math.floor(nextRand() * 50), subjectId: subj, topicKey: topic, value: val })],
        now,
      );
    } else if (op < 0.9) {
      ledger.retract(
        {
          eventId: evId,
          domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
          scopeId: 'scope_1',
          subjectId: subj,
          timestamp: now,
        },
        now,
      );
      if (!retractedIdsByPartition.has(subj)) {
        retractedIdsByPartition.set(subj, new Set());
      }
      retractedIdsByPartition.get(subj).add(evId);
    } else {
      const snap = ledger.snapshot();
      ledger = createReviewedLedger({ snapshot: snap, limits });
    }

    // Invariant 1: bounded snapshot
    const snap = ledger.snapshot();
    assert.ok(snap.partitions.length <= limits.maxPartitions);
    for (const p of snap.partitions) {
      assert.ok(p.topics.length <= limits.maxTopicsPerPartition);
      assert.ok(p.tombstones.length <= limits.maxTombstonesPerPartition);
      for (const t of p.topics) {
        assert.ok(t.events.length <= limits.maxEventsPerTopic);
      }
    }

    // Invariant 2: zero raw value text in snapshot
    assert.equal(JSON.stringify(snap).includes('secret_val_'), false);

    // Invariant 3: no retracted eventId ever appears in active interests for its subject
    const interests = ledger.getInterests(now);
    for (const item of interests) {
      const retractedSet = retractedIdsByPartition.get(item.subjectId);
      if (retractedSet) {
        for (const eid of item.eventIds) {
          assert.equal(
            retractedSet.has(eid),
            false,
            `Resurrected retracted event ${eid} for ${item.subjectId} at step ${step}`,
          );
        }
      }
    }
  }
});
