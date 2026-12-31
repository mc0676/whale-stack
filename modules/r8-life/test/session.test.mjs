import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  REASON_CODES,
  SESSION_PROPOSAL_STATUSES,
  createReviewedSession,
} from '../index.mjs';

const T0 = Date.UTC(2026, 11, 31, 23, 50, 0); // 2026-12-31T23:50:00Z
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function domainA(sessionId = 'sess-a') {
  return { kind: 'group_chat', domainId: 'dom-a', sessionId };
}

function domainB(sessionId = 'sess-b') {
  return { kind: 'private_chat', domainId: 'dom-b', sessionId };
}

function makeInterest(topicKey, ts, eventIds, domain = domainA(), scopeId = 'sc-1', subjectId = 'sub-1') {
  return { domain, scopeId, subjectId, topicKey, timestamp: ts, eventIds };
}

function makeCtx(now, overrides = {}) {
  return {
    domain: domainA(),
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    now,
    allowStudy: true,
    remainingMicroCny: 5000,
    studyCostMicroCny: 1000,
    interacting: false,
    ...overrides,
  };
}

test('rejects 1-year-old expired interest and enforces cross-turn dedupe and cooldown', () => {
  const s = createReviewedSession({
    interestMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    cooldownMs: 30 * 60 * 1000,
    dedupeWindowMs: 60 * 60 * 1000,
  });

  const oldInterest = makeInterest('topic-old', T0 - ONE_YEAR_MS, ['e1', 'e2']);
  const rOld = s.propose([oldInterest], makeCtx(T0));
  assert.equal(rOld.action, LIFE_ACTIONS.IDLE);
  assert.equal(rOld.proposalId, null);
  assert.equal(rOld.reason, 'interest_expired');

  // Fresh interest succeeds
  const fresh = makeInterest('topic-fresh', T0 - 1000, ['e3', 'e4']);
  const p1 = s.propose([fresh], makeCtx(T0));
  assert.equal(p1.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(p1.status, 'proposed');
  assert.equal(p1.reservedMicroCny, 1000);
  assert.equal(p1.willExecute, false);

  // Confirm with authorization
  const c1 = s.confirm(p1.proposalId, { now: T0 + 500, authorized: true });
  assert.equal(c1.ok, true);
  assert.equal(c1.status, SESSION_PROPOSAL_STATUSES.CONFIRMED);
  assert.equal(c1.budgetOwner, 'caller_ledger_after_confirm');
  assert.equal(c1.willExecute, false);

  // Duplicate confirm is idempotent
  const c2 = s.confirm(p1.proposalId, { now: T0 + 600, authorized: true });
  assert.equal(c2.ok, true);
  assert.equal(c2.idempotent, true);

  // Repeated propose in cooldown is blocked
  const pDup = s.propose([makeInterest('topic-fresh', T0 + 1000, ['e5', 'e6'])], makeCtx(T0 + 2000));
  assert.equal(pDup.action, LIFE_ACTIONS.IDLE);
  assert.equal(pDup.reason, REASON_CODES.COOLDOWN_ACTIVE);
});

test('enforces authorization requirement and isolates partitions', () => {
  const s = createReviewedSession();
  const iA = makeInterest('topic-a', T0, ['a1', 'a2'], domainA(), 'sc-1', 'sub-a');
  const iB = makeInterest('topic-a', T0, ['b1', 'b2'], domainB(), 'sc-2', 'sub-b');

  const pA = s.propose([iA], makeCtx(T0 + 100, { domain: domainA(), scopeId: 'sc-1', subjectId: 'sub-a' }));
  assert.equal(pA.status, 'proposed');

  // Confirm without authorization does not advance
  const unauth = s.confirm(pA.proposalId, { now: T0 + 200, authorized: false });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.reason, 'authorization_required');
  assert.equal(s.getProposal(pA.proposalId).status, SESSION_PROPOSAL_STATUSES.PENDING);

  // Revoke partition A -> does not affect partition B
  s.revoke({ domain: domainA(), scopeId: 'sc-1', subjectId: 'sub-a', now: T0 + 300 });
  assert.equal(s.getReservedMicroCny(), 0);

  const pB = s.propose([iB], makeCtx(T0 + 400, { domain: domainB(), scopeId: 'sc-2', subjectId: 'sub-b' }));
  assert.equal(pB.status, 'proposed');
  assert.equal(pB.action, LIFE_ACTIONS.CONTINUE_STUDY);
});

test('handles concurrent proposals, in-flight topic lock, and budget reservation contention', () => {
  const s = createReviewedSession();
  const t1 = makeInterest('topic-1', T0, ['e1', 'e2']);
  const t2 = makeInterest('topic-2', T0, ['e3', 'e4']);

  // Remaining = 1500, cost = 1000 -> first reserves 1000
  const p1 = s.propose([t1], makeCtx(T0 + 100, { remainingMicroCny: 1500, studyCostMicroCny: 1000 }));
  assert.equal(p1.status, 'proposed');
  assert.equal(s.getReservedMicroCny(), 1000);

  // Concurrent same topic -> blocked by in-flight lock
  const p1Dup = s.propose([makeInterest('topic-1', T0 + 150, ['e1b', 'e2b'])], makeCtx(T0 + 200, { remainingMicroCny: 5000 }));
  assert.equal(p1Dup.action, LIFE_ACTIONS.IDLE);
  assert.equal(p1Dup.reason, REASON_CODES.COOLDOWN_ACTIVE);

  // Concurrent second topic -> only 500 unreserved left < 1000 cost -> deferred
  const p2 = s.propose([t2], makeCtx(T0 + 250, { remainingMicroCny: 1500, studyCostMicroCny: 1000 }));
  assert.equal(p2.action, LIFE_ACTIONS.DEFER);
  assert.equal(p2.reason, REASON_CODES.BUDGET_INSUFFICIENT);

  // Cancel first -> releases 1000 -> second can now propose
  const cancelled = s.cancel(p1.proposalId, { now: T0 + 300 });
  assert.equal(cancelled.releasedMicroCny, 1000);
  assert.equal(s.getReservedMicroCny(), 0);

  const p2Retry = s.propose([t2], makeCtx(T0 + 400, { remainingMicroCny: 1500, studyCostMicroCny: 1000 }));
  assert.equal(p2Retry.status, 'proposed');
});

test('handles out-of-order timestamps, cross-day boundaries, and snapshot restart', () => {
  const s1 = createReviewedSession({
    interestMaxAgeMs: 24 * 60 * 60 * 1000,
    cooldownMs: 30 * 60 * 1000,
    dedupeWindowMs: 20 * 60 * 1000,
    proposalTtlMs: 15 * 60 * 1000,
  });

  // Propose at 2026-12-31T23:55:00Z (T0 + 5m)
  const tPropose = T0 + 5 * 60 * 1000;
  const p1 = s1.propose([makeInterest('topic-day', T0, ['d1', 'd2'])], makeCtx(tPropose));
  assert.equal(p1.status, 'proposed');

  // Out-of-order confirm with timestamp < createdAt rejected
  const staleConfirm = s1.confirm(p1.proposalId, { now: tPropose - 1000, authorized: true });
  assert.equal(staleConfirm.ok, false);
  assert.equal(staleConfirm.reason, REASON_CODES.STALE_TIME_IGNORED);

  // Export snapshot, restart across midnight to 2027-01-01T00:05:00Z
  const snap = JSON.parse(JSON.stringify(s1.exportSnapshot()));
  const s2 = createReviewedSession({
    snapshot: snap,
    interestMaxAgeMs: 24 * 60 * 60 * 1000,
    cooldownMs: 30 * 60 * 1000,
    dedupeWindowMs: 20 * 60 * 1000,
    proposalTtlMs: 15 * 60 * 1000,
  });

  // Time regression on restored session rejected
  const stalePropose = s2.propose([makeInterest('topic-other', T0, ['x1', 'x2'])], makeCtx(tPropose - 100));
  assert.equal(stalePropose.reason, REASON_CODES.STALE_TIME_IGNORED);

  // Confirm after midnight (within 15m TTL) succeeds and settles
  const tMidnightPlus5 = T0 + 15 * 60 * 1000;
  const confirmed = s2.confirm(p1.proposalId, { now: tMidnightPlus5, authorized: true });
  assert.equal(confirmed.ok, true);
  assert.equal(s2.getReservedMicroCny(), 1000);

  const settled = s2.settle(p1.proposalId, { now: tMidnightPlus5 + 1000 });
  assert.equal(settled.ok, true);
  assert.equal(settled.releasedMicroCny, 1000);
  assert.equal(s2.getReservedMicroCny(), 0);

  // Across day boundary: still in 30m cooldown at 00:10, allowed at 00:36 with new events
  const stillCooling = s2.propose(
    [makeInterest('topic-day', tMidnightPlus5 + 5 * 60 * 1000, ['d3', 'd4'])],
    makeCtx(tMidnightPlus5 + 5 * 60 * 1000)
  );
  assert.equal(stillCooling.action, LIFE_ACTIONS.IDLE);
  assert.equal(stillCooling.reason, REASON_CODES.COOLDOWN_ACTIVE);

  const afterCooldown = s2.propose(
    [makeInterest('topic-day', tMidnightPlus5 + 31 * 60 * 1000, ['d3', 'd4'])],
    makeCtx(tMidnightPlus5 + 31 * 60 * 1000)
  );
  assert.equal(afterCooldown.status, 'proposed');
});

test('failure replay: timeout, fail, user interrupt, and post-revoke confirm block', () => {
  const s = createReviewedSession({ proposalTtlMs: 5000, cooldownMs: 4000 });

  // 1. Timeout releases budget
  const p1 = s.propose([makeInterest('t-timeout', T0, ['e1', 'e2'])], makeCtx(T0 + 100));
  const cExpired = s.confirm(p1.proposalId, { now: T0 + 5100, authorized: true });
  assert.equal(cExpired.ok, false);
  assert.equal(cExpired.status, SESSION_PROPOSAL_STATUSES.TIMED_OUT);
  assert.equal(cExpired.releasedMicroCny, 1000);
  assert.equal(s.getReservedMicroCny(), 0);

  // 2. Fail releases budget & sets cooldown
  const p2 = s.propose([makeInterest('t-fail', T0 + 6000, ['e3', 'e4'])], makeCtx(T0 + 6100));
  const failed = s.fail(p2.proposalId, { now: T0 + 6200 });
  assert.equal(failed.ok, true);
  assert.equal(failed.releasedMicroCny, 1000);
  assert.equal(s.getReservedMicroCny(), 0);

  // 3. User interrupt releases pending proposal
  const p3 = s.propose([makeInterest('t-int', T0 + 7000, ['e5', 'e6'])], makeCtx(T0 + 7100));
  assert.equal(s.getReservedMicroCny(), 1000);
  const intr = s.interrupt({ domain: domainA(), scopeId: 'sc-1', subjectId: 'sub-1', now: T0 + 7200 });
  assert.deepEqual(intr.interruptedIds, [p3.proposalId]);
  assert.equal(intr.releasedMicroCny, 1000);
  assert.equal(s.getReservedMicroCny(), 0);

  // 4. Confirm after revoke is blocked
  const p4 = s.propose([makeInterest('t-rev', T0 + 8000, ['e7', 'e8'])], makeCtx(T0 + 8100));
  s.revoke({ domain: domainA(), scopeId: 'sc-1', subjectId: 'sub-1', now: T0 + 8200 });
  const cRevoked = s.confirm(p4.proposalId, { now: T0 + 8300, authorized: true });
  assert.equal(cRevoked.ok, false);
  assert.equal(cRevoked.status, SESSION_PROPOSAL_STATUSES.REVOKED);
});
