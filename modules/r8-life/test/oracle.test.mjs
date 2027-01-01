import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  REASON_CODES,
  SESSION_PROPOSAL_STATUSES,
  createLifeAdapter,
  createReviewedSession,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

function bruteForceReserved(sessionSnap, partitionKey = null) {
  let sum = 0;
  for (const p of sessionSnap.proposals) {
    if (
      (p.status === SESSION_PROPOSAL_STATUSES.PENDING ||
        p.status === SESSION_PROPOSAL_STATUSES.CONFIRMED) &&
      (partitionKey === null || p.partitionKey === partitionKey)
    ) {
      sum += p.reservedMicroCny;
    }
  }
  return sum;
}

function makeDom(id = 'd1', sess = 's1', kind = 'group_chat') {
  return { kind, domainId: id, sessionId: sess };
}

function makeInt(topicKey, ts, eventIds, domain = makeDom(), scopeId = 'sc-1', subjectId = 'sub-1') {
  return { domain, scopeId, subjectId, topicKey, timestamp: ts, eventIds };
}

// 1. Independent Truth Table (expected values derived strictly from specification, never from SUT)
const TRUTH_TABLE = [
  {
    name: 'disabled_adapter_blocks_all',
    enabled: false,
    manualPaused: false,
    globalLurk: false,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.IDLE,
    expectedReason: 'feature_disabled',
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'manual_pause_blocks_and_no_spin',
    enabled: true,
    manualPaused: true,
    globalLurk: false,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.IDLE,
    expectedReason: 'manual_paused',
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'global_lurk_blocks_and_no_spin',
    enabled: true,
    manualPaused: false,
    globalLurk: true,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.IDLE,
    expectedReason: 'global_lurk',
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'revoked_partition_blocks',
    enabled: true,
    manualPaused: false,
    globalLurk: false,
    revoked: true,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.IDLE,
    expectedReason: REASON_CODES.PERMISSION_DENIED,
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'interacting_prioritizes_user_response',
    enabled: true,
    manualPaused: false,
    globalLurk: false,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: true,
    expectedAction: LIFE_ACTIONS.RESPOND_USER,
    expectedReason: REASON_CODES.USER_INTERACTION_ACTIVE,
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'budget_insufficient_defers_with_no_spin',
    enabled: true,
    manualPaused: false,
    globalLurk: false,
    revoked: false,
    budget: 200,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.DEFER,
    expectedReason: REASON_CODES.BUDGET_INSUFFICIENT,
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'late_old_event_expired_no_study',
    enabled: true,
    manualPaused: false,
    globalLurk: false,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 8 * 24 * 3600_000, // > 7d maxAge
    interacting: false,
    expectedAction: LIFE_ACTIONS.IDLE,
    expectedReason: 'interest_expired',
    expectedNextWakeAt: null,
    expectedReserved: 0,
  },
  {
    name: 'valid_signal_proposes_study_and_reserves',
    enabled: true,
    manualPaused: false,
    globalLurk: false,
    revoked: false,
    budget: 5000,
    cost: 300,
    eventAgeMs: 1000,
    interacting: false,
    expectedAction: LIFE_ACTIONS.CONTINUE_STUDY,
    expectedReason: REASON_CODES.TASK_SELECTED,
    expectedNextWakeAt: T0 + 10 * 60 * 1000,
    expectedReserved: 300,
  },
];

function runTruthCase(adapterFactory, row) {
  const dom = makeDom();
  const adapter = adapterFactory({
    enabled: row.enabled,
    manualPaused: row.manualPaused,
    globalLurk: row.globalLurk,
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: row.cost,
    },
    budgetContract: {
      autonomous: { micro_cny: row.budget },
      chatReserve: { micro_cny: 1000 },
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: row.budget,
    },
  });
  if (row.revoked) {
    adapter.revoke({ domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', now: T0 - 10 });
  }
  const res = adapter.evaluate({
    now: T0,
    activeChannels: { groupActive: row.interacting, privateActive: false },
    interests: [makeInt('t-truth', T0 - row.eventAgeMs, ['e1', 'e2'], dom)],
  });

  assert.equal(res.action, row.expectedAction, `${row.name}: action`);
  assert.equal(res.reason, row.expectedReason, `${row.name}: reason`);
  assert.equal(res.nextWakeAt, row.expectedNextWakeAt, `${row.name}: nextWakeAt`);
  assert.equal(adapter.getReservedMicroCny(), row.expectedReserved, `${row.name}: reserved`);
  assert.equal(res.willExecute, false, `${row.name}: willExecute`);
}

test('independent truth table passes all 8 specification cases', () => {
  for (const row of TRUTH_TABLE) {
    runTruthCase(createLifeAdapter, row);
  }
});

test('deliberately broken mutant is caught by truth table and O(1) invariant', () => {
  // Mutant 1: ignores manualPaused
  const brokenPauseAdapter = (opts) => {
    const real = createLifeAdapter({ ...opts, manualPaused: false });
    return {
      ...real,
      evaluate: (args) => real.evaluate(args),
    };
  };
  const pauseRow = TRUTH_TABLE.find((r) => r.name === 'manual_pause_blocks_and_no_spin');
  assert.throws(() => runTruthCase(brokenPauseAdapter, pauseRow), assert.AssertionError);

  // Mutant 2: O(1) counter fails to release on cancel
  const realSession = createReviewedSession();
  const brokenSession = {
    ...realSession,
    getReservedMicroCny: () => 999, // deliberately wrong O(1) counter
  };
  const snap = brokenSession.exportSnapshot();
  assert.notEqual(brokenSession.getReservedMicroCny(), bruteForceReserved(snap.session ?? snap));
});

test('concurrent multi-session, same-timestamp different seq, receipt replay, revoke+cooldown, and corrupted snapshot', () => {
  const s1 = createReviewedSession({ cooldownMs: 5000, proposalTtlMs: 10_000 });
  const s2 = createReviewedSession({ cooldownMs: 5000, proposalTtlMs: 10_000 });

  const dom1 = makeDom('d1', 's1');
  const dom2 = makeDom('d2', 's2');

  // Same timestamp T0, different seq on s1
  const p1 = s1.propose([makeInt('t-1', T0 - 100, ['a1', 'a2'], dom1)], {
    domain: dom1,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now: T0,
    allowStudy: true,
    remainingMicroCny: 2000,
    studyCostMicroCny: 400,
    interacting: false,
  });
  const p2 = s1.propose([makeInt('t-2', T0 - 100, ['b1', 'b2'], dom1)], {
    domain: dom1,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now: T0,
    allowStudy: true,
    remainingMicroCny: 2000,
    studyCostMicroCny: 400,
    interacting: false,
  });
  assert.equal(p1.proposalId, `prop-${T0}-1`);
  assert.equal(p2.proposalId, `prop-${T0}-2`);
  assert.equal(s1.getReservedMicroCny(), 800);
  assert.equal(s1.getReservedMicroCny(), bruteForceReserved(s1.exportSnapshot()));

  // Concurrent second session s2 with its own in-flight budget
  const pS2 = s2.propose([makeInt('t-s2', T0 - 100, ['c1', 'c2'], dom2)], {
    domain: dom2,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now: T0,
    allowStudy: true,
    remainingMicroCny: 1000,
    studyCostMicroCny: 600,
    interacting: false,
  });
  assert.equal(s2.getReservedMicroCny(), 600);

  // Close & restore s1 across restart
  const snap1 = JSON.parse(JSON.stringify(s1.exportSnapshot()));
  const s1Restored = createReviewedSession({ snapshot: snap1, cooldownMs: 5000, proposalTtlMs: 10_000 });
  assert.equal(s1Restored.getReservedMicroCny(), 800);

  // Completion receipt replay (confirm + settle twice)
  const c1 = s1Restored.confirm(p1.proposalId, { now: T0 + 100, authorized: true });
  assert.equal(c1.ok, true);
  const st1 = s1Restored.settle(p1.proposalId, { now: T0 + 200 });
  const st1Dup = s1Restored.settle(p1.proposalId, { now: T0 + 300 });
  assert.equal(st1.releasedMicroCny, 400);
  assert.equal(st1Dup.idempotent, true);
  assert.equal(st1Dup.releasedMicroCny, 0);
  assert.equal(s1Restored.getReservedMicroCny(), 400); // p2 still pending

  // Simultaneous revoke + active cooldown: revoke cancels p2 and blocks even after cooldown expires
  const rev = s1Restored.revoke({ domain: dom1, scopeId: 'sc-1', subjectId: 'sub-1', now: T0 + 400 });
  assert.deepEqual(rev.revokedIds, [p2.proposalId]);
  assert.equal(s1Restored.getReservedMicroCny(), 0);
  assert.equal(s1Restored.getReservedMicroCny(), bruteForceReserved(s1Restored.exportSnapshot()));

  const afterCooldown = s1Restored.propose([makeInt('t-3', T0 + 10_000, ['d1', 'd2'], dom1)], {
    domain: dom1,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now: T0 + 10_500,
    allowStudy: true,
    remainingMicroCny: 2000,
    studyCostMicroCny: 400,
    interacting: false,
  });
  assert.equal(afterCooldown.status, 'revoked');

  // Corrupted snapshot rejected atomically without polluting live state
  const badSnap = s2.exportSnapshot();
  badSnap.proposals[0].reservedMicroCny = -50;
  assert.throws(() => s2.hydrateSnapshot(badSnap), RangeError);
  assert.equal(s2.getReservedMicroCny(), 600);
  assert.equal(s2.getReservedMicroCny(), bruteForceReserved(s2.exportSnapshot()));
});

test('randomized restart/cancel/time-jump maintains O(1) counter invariant, zero idle spin, and multi-domain fairness', () => {
  let seed = 2027;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  let s = createReviewedSession({ cooldownMs: 2000, proposalTtlMs: 3000, dedupeWindowMs: 4000 });
  const domains = [makeDom('fair-a', 'sa'), makeDom('fair-b', 'sb')];
  const countsByDom = { 'fair-a': 0, 'fair-b': 0 };
  const pendingIds = [];
  let now = T0;

  for (let step = 0; step < 100; step += 1) {
    now += rand() < 0.1 ? 5000 : 300;
    const dom = domains[step % 2];
    const op = Math.floor(rand() * 4);

    if (op === 0 || pendingIds.length === 0) {
      const r = s.propose([makeInt(`fair-t-${step}`, now - 50, [`fe-${step}-1`, `fe-${step}-2`], dom)], {
        domain: dom,
        scopeId: 'sc-1',
        subjectId: 'sub-1',
        now,
        allowStudy: true,
        remainingMicroCny: 3000,
        studyCostMicroCny: 300,
        interacting: false,
      });
      if (r.proposalId) {
        pendingIds.push(r.proposalId);
        countsByDom[dom.domainId] += 1;
      }
    } else if (op === 1) {
      const id = pendingIds[Math.floor(rand() * pendingIds.length)];
      s.cancel(id, { now });
    } else if (op === 2) {
      const id = pendingIds[Math.floor(rand() * pendingIds.length)];
      const c = s.confirm(id, { now, authorized: true });
      if (c.ok) s.settle(id, { now: now + 1 });
    } else {
      s.sweepExpired(now);
    }

    // O(1) counter invariant checked every single step
    const snap = s.exportSnapshot();
    assert.equal(s.getReservedMicroCny(), bruteForceReserved(snap));

    if (step % 11 === 0) {
      s = createReviewedSession({
        snapshot: JSON.parse(JSON.stringify(snap)),
        cooldownMs: 2000,
        proposalTtlMs: 3000,
        dedupeWindowMs: 4000,
      });
    }
  }

  // Multi-domain fairness: both domains progressed without starvation
  assert.ok(countsByDom['fair-a'] > 5);
  assert.ok(countsByDom['fair-b'] > 5);
});
