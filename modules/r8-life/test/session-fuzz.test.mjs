import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_PROPOSAL_STATUSES,
  createReviewedSession,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 0, 0, 0);

function makeDomain(id = 'd1') {
  return { kind: 'group_chat', domainId: id, sessionId: `s-${id}` };
}

function makeInterest(topicKey, ts, eventIds, domain = makeDomain()) {
  return { domain, scopeId: 'sc-1', subjectId: 'sub-1', topicKey, timestamp: ts, eventIds };
}

function makeCtx(now, domain = makeDomain(), overrides = {}) {
  return {
    domain,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now,
    allowStudy: true,
    remainingMicroCny: 10_000,
    studyCostMicroCny: 500,
    interacting: false,
    ...overrides,
  };
}

test('rejects tampered snapshots atomically without polluting live state', () => {
  const s = createReviewedSession();
  const p1 = s.propose([makeInterest('t-live', T0, ['e1', 'e2'])], makeCtx(T0 + 100));
  assert.equal(p1.status, 'proposed');
  assert.equal(s.getReservedMicroCny(), 500);

  // 1. Negative reservedMicroCny
  const badNeg = s.exportSnapshot();
  badNeg.proposals[0].reservedMicroCny = -100;
  assert.throws(() => s.hydrateSnapshot(badNeg), RangeError);
  assert.equal(s.getReservedMicroCny(), 500); // Live state preserved!

  // 2. Tampered domain.kind mismatching partitionKey
  const badDomain = s.exportSnapshot();
  badDomain.proposals[0].domain.kind = 'private_chat';
  assert.throws(() => s.hydrateSnapshot(badDomain), TypeError);
  assert.equal(s.getProposal(p1.proposalId).domain.kind, 'group_chat');

  // 3. Duplicate proposalId
  const badDup = s.exportSnapshot();
  badDup.proposals.push(JSON.parse(JSON.stringify(badDup.proposals[0])));
  assert.throws(() => s.hydrateSnapshot(badDup), TypeError);

  // 4. Regressed seq
  const badSeq = s.exportSnapshot();
  badSeq.seq = 0;
  assert.throws(() => s.hydrateSnapshot(badSeq), TypeError);

  // 5. inFlightTopics mismatch
  const badIndex = s.exportSnapshot();
  badIndex.inFlightTopics = [['fake-lock', 'fake-prop']];
  assert.throws(() => s.hydrateSnapshot(badIndex), TypeError);

  // Live state still intact and confirmable
  const confirmed = s.confirm(p1.proposalId, { now: T0 + 200, authorized: true });
  assert.equal(confirmed.ok, true);
});

test('enforces memory bounds and prevents double-charge after proposal expiry', () => {
  const s = createReviewedSession({
    maxProposals: 3,
    maxCooldowns: 3,
    maxDedupe: 3,
    proposalTtlMs: 1000,
    cooldownMs: 500,
    dedupeWindowMs: 500,
  });

  // Expired confirm never double-charges or re-reserves
  const pExp = s.propose([makeInterest('t-exp', T0, ['x1', 'x2'])], makeCtx(T0 + 10));
  const c1 = s.confirm(pExp.proposalId, { now: T0 + 2000, authorized: true });
  assert.equal(c1.ok, false);
  assert.equal(c1.status, SESSION_PROPOSAL_STATUSES.TIMED_OUT);
  assert.equal(c1.releasedMicroCny, 500);
  const c2 = s.confirm(pExp.proposalId, { now: T0 + 2100, authorized: true });
  assert.equal(c2.ok, false);
  assert.equal(c2.releasedMicroCny, 0);
  assert.equal(s.getReservedMicroCny(), 0);

  // Create 5 proposals that settle, verify maxProposals=3 bounds terminal records
  let now = T0 + 3000;
  for (let i = 0; i < 5; i += 1) {
    now += 1000;
    const p = s.propose([makeInterest(`t-${i}`, now - 10, [`a-${i}`, `b-${i}`])], makeCtx(now));
    assert.equal(p.status, 'proposed');
    s.confirm(p.proposalId, { now: now + 100, authorized: true });
    s.settle(p.proposalId, { now: now + 200 });
  }
  const stats = s.getStats();
  assert.ok(stats.proposals <= 3);
  assert.ok(stats.cooldowns <= 3);
  assert.ok(stats.dedupe <= 3);
  assert.equal(s.getReservedMicroCny(), 0);
});

test('randomized offline state machine matches restart snapshot replay identically', () => {
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const live = createReviewedSession({
    interestMaxAgeMs: 20_000,
    cooldownMs: 3000,
    proposalTtlMs: 4000,
    dedupeWindowMs: 5000,
  });
  let restarted = createReviewedSession({
    interestMaxAgeMs: 20_000,
    cooldownMs: 3000,
    proposalTtlMs: 4000,
    dedupeWindowMs: 5000,
  });

  const knownIds = [];
  let now = T0;

  for (let step = 0; step < 80; step += 1) {
    now += Math.floor(rand() * 1500) + 1;
    const op = Math.floor(rand() * 6);
    const topic = `topic-${Math.floor(rand() * 4)}`;
    const dom = makeDomain(`d${Math.floor(rand() * 2)}`);

    if (op === 0 || knownIds.length === 0) {
      const interest = makeInterest(
        topic,
        now - Math.floor(rand() * 25_000),
        [`e-${step}-a`, `e-${step}-b`],
        dom
      );
      const ctx = makeCtx(now, dom, {
        remainingMicroCny: 2000,
        studyCostMicroCny: 500,
        interacting: rand() < 0.1,
      });
      const rLive = live.propose([interest], ctx);
      const rRes = restarted.propose([interest], ctx);
      assert.equal(rLive.action, rRes.action);
      assert.equal(rLive.status, rRes.status);
      assert.equal(rLive.willExecute, false);
      if (rLive.proposalId) knownIds.push(rLive.proposalId);
    } else if (op === 1) {
      const id = knownIds[Math.floor(rand() * knownIds.length)];
      const auth = rand() > 0.2;
      const rLive = live.confirm(id, { now, authorized: auth });
      const rRes = restarted.confirm(id, { now, authorized: auth });
      assert.equal(rLive.ok, rRes.ok);
      assert.equal(rLive.status, rRes.status);
      assert.equal(rLive.willExecute, false);
    } else if (op === 2) {
      const id = knownIds[Math.floor(rand() * knownIds.length)];
      const rLive = live.settle(id, { now });
      const rRes = restarted.settle(id, { now });
      assert.equal(rLive.ok, rRes.ok);
      assert.equal(rLive.releasedMicroCny, rRes.releasedMicroCny);
    } else if (op === 3) {
      const id = knownIds[Math.floor(rand() * knownIds.length)];
      const rLive = live.fail(id, { now });
      const rRes = restarted.fail(id, { now });
      assert.equal(rLive.ok, rRes.ok);
      assert.equal(rLive.releasedMicroCny, rRes.releasedMicroCny);
    } else if (op === 4) {
      const id = knownIds[Math.floor(rand() * knownIds.length)];
      const rLive = live.cancel(id, { now });
      const rRes = restarted.cancel(id, { now });
      assert.equal(rLive.ok, rRes.ok);
    } else {
      const rLive = live.sweepExpired(now);
      const rRes = restarted.sweepExpired(now);
      assert.equal(rLive.releasedMicroCny, rRes.releasedMicroCny);
    }

    assert.ok(live.getReservedMicroCny() >= 0);
    assert.equal(live.getReservedMicroCny(), restarted.getReservedMicroCny());

    // Periodically restart `restarted` from JSON snapshot
    if (step % 7 === 0) {
      const snap = JSON.parse(JSON.stringify(restarted.exportSnapshot()));
      restarted = createReviewedSession({
        snapshot: snap,
        interestMaxAgeMs: 20_000,
        cooldownMs: 3000,
        proposalTtlMs: 4000,
        dedupeWindowMs: 5000,
      });
    }
  }
});
