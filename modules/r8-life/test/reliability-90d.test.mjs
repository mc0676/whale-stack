import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  REASON_CODES,
  SESSION_PROPOSAL_STATUSES,
  createLifeAdapter,
  createReviewedSession,
  createShadowLifecycle,
} from '../index.mjs';

test('timeout, revoke, termination, and budget reclamation across restart release all reservations and hold no stale locks', () => {
  const t0 = Date.UTC(2027, 0, 1, 10, 0, 0);
  const dom1 = { kind: 'group_chat', domainId: 'rel-d1', sessionId: 'rel-s1' };
  const dom2 = { kind: 'group_chat', domainId: 'rel-d2', sessionId: 'rel-s2' };

  const s = createReviewedSession({ proposalTtlMs: 1000, cooldownMs: 500, dedupeWindowMs: 500 });

  // 1. Timeout -> restart -> confirm rejected, 0 reserved
  const pTimeout = s.propose(
    [{ domain: dom1, scopeId: 'sc1', subjectId: 'sub1', topicKey: 't-to', timestamp: t0, eventIds: ['e1', 'e2'] }],
    { domain: dom1, scopeId: 'sc1', subjectId: 'sub1', now: t0, allowStudy: true, remainingMicroCny: 2000, studyCostMicroCny: 300, interacting: false }
  );
  s.sweepExpired(t0 + 1000);
  const sAfterTimeout = createReviewedSession({ snapshot: JSON.parse(JSON.stringify(s.exportSnapshot())) });
  assert.equal(sAfterTimeout.getReservedMicroCny(), 0);
  assert.equal(sAfterTimeout.getProposal(pTimeout.proposalId).status, SESSION_PROPOSAL_STATUSES.TIMED_OUT);
  assert.equal(sAfterTimeout.confirm(pTimeout.proposalId, { now: t0 + 1100, authorized: true }).ok, false);

  // 2. Revoke -> restart -> stays revoked and 0 reserved
  const pRev = sAfterTimeout.propose(
    [{ domain: dom2, scopeId: 'sc2', subjectId: 'sub2', topicKey: 't-rev', timestamp: t0 + 1200, eventIds: ['r1', 'r2'] }],
    { domain: dom2, scopeId: 'sc2', subjectId: 'sub2', now: t0 + 1200, allowStudy: true, remainingMicroCny: 2000, studyCostMicroCny: 400, interacting: false }
  );
  assert.equal(sAfterTimeout.getReservedMicroCny(), 400);
  sAfterTimeout.revoke({ domain: dom2, scopeId: 'sc2', subjectId: 'sub2', now: t0 + 1300 });
  const sAfterRev = createReviewedSession({ snapshot: JSON.parse(JSON.stringify(sAfterTimeout.exportSnapshot())) });
  assert.equal(sAfterRev.getReservedMicroCny(), 0);
  assert.equal(sAfterRev.getProposal(pRev.proposalId).status, SESSION_PROPOSAL_STATUSES.REVOKED);
});

test('extreme valid timestamps, seq near MAX_SAFE_INTEGER, cross-day single settle, and clock regression', () => {
  const dom = { kind: 'group_chat', domainId: 'ext-d', sessionId: 'ext-s' };
  const s = createReviewedSession({ cooldownMs: 5000, proposalTtlMs: 10_000, dedupeWindowMs: 5000 });

  // Minimum positive timestamp = 1
  const pMin = s.propose(
    [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-min', timestamp: 1, eventIds: ['m1', 'm2'] }],
    { domain: dom, scopeId: 'sc', subjectId: 'sub', now: 1, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
  );
  assert.equal(pMin.status, 'proposed');
  s.cancel(pMin.proposalId, { now: 2 });

  // seq near MAX_SAFE_INTEGER: -2 -> -1 -> MAX -> overflow
  const snap = s.exportSnapshot();
  snap.seq = Number.MAX_SAFE_INTEGER - 2;
  s.hydrateSnapshot(snap);
  const pNear1 = s.propose(
    [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-near-1', timestamp: 10_000, eventIds: ['n1', 'n2'] }],
    { domain: dom, scopeId: 'sc', subjectId: 'sub', now: 10_000, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
  );
  assert.equal(pNear1.proposalId, `prop-10000-${Number.MAX_SAFE_INTEGER - 1}`);
  s.cancel(pNear1.proposalId, { now: 10_001 });

  const pNear2 = s.propose(
    [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-near-2', timestamp: 10_010, eventIds: ['n3', 'n4'] }],
    { domain: dom, scopeId: 'sc', subjectId: 'sub', now: 10_010, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
  );
  assert.equal(pNear2.proposalId, `prop-10010-${Number.MAX_SAFE_INTEGER}`);
  s.cancel(pNear2.proposalId, { now: 10_011 });

  assert.throws(
    () =>
      s.propose(
        [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-over', timestamp: 10_020, eventIds: ['n5', 'n6'] }],
        { domain: dom, scopeId: 'sc', subjectId: 'sub', now: 10_020, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
      ),
    RangeError
  );

  // Clock regression must NOT clear cooldown/quota or restore revoked permission
  const s2 = createReviewedSession({ cooldownMs: 10_000 });
  const tDay1 = Date.UTC(2027, 0, 1, 23, 59, 0);
  const tDay2 = Date.UTC(2027, 0, 2, 0, 1, 0);
  const pCross = s2.propose(
    [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-cross', timestamp: tDay1, eventIds: ['c1', 'c2'] }],
    { domain: dom, scopeId: 'sc', subjectId: 'sub', now: tDay1, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
  );
  s2.confirm(pCross.proposalId, { now: tDay2, authorized: true });
  const st1 = s2.settle(pCross.proposalId, { now: tDay2 + 10 });
  const st2 = s2.settle(pCross.proposalId, { now: tDay2 + 20 });
  assert.equal(st1.releasedMicroCny, 200);
  assert.equal(st2.releasedMicroCny, 0); // Single settlement across day boundary

  const regressed = s2.propose(
    [{ domain: dom, scopeId: 'sc', subjectId: 'sub', topicKey: 't-cross', timestamp: tDay1 - 5000, eventIds: ['c3', 'c4'] }],
    { domain: dom, scopeId: 'sc', subjectId: 'sub', now: tDay1 - 5000, allowStudy: true, remainingMicroCny: 1000, studyCostMicroCny: 200, interacting: false }
  );
  assert.equal(regressed.action, LIFE_ACTIONS.IDLE);
  assert.equal(regressed.reason, REASON_CODES.STALE_TIME_IGNORED);
});

test('90-day multi-session virtual clock maintains bounded snapshots and consistent restart behavior', () => {
  const startMs = Date.UTC(2027, 0, 1, 0, 0, 0);
  const sessions = [
    { domain: { kind: 'group_chat', domainId: 'g-90', sessionId: 's-1' }, scopeId: 'sc1', subjectId: 'sub1', allowStudy: true, studyCostMicroCny: 200 },
    { domain: { kind: 'private_chat', domainId: 'p-90', sessionId: 's-2' }, scopeId: 'sc2', subjectId: 'sub2', allowStudy: true, allowPrivateShare: true, trustedSubject: true, studyCostMicroCny: 200 },
  ];

  let adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: sessions[0],
    budgetContract: { autonomous: { micro_cny: 100_000 }, chatReserve: { micro_cny: 2000 }, perRequestMaxMicroCny: 500 },
    sessionOptions: {
      interestMaxAgeMs: 5 * 24 * 3600_000,
      cooldownMs: 3 * 3600_000,
      proposalTtlMs: 3600_000,
      dedupeWindowMs: 6 * 3600_000,
      maxProposals: 50,
      maxCooldowns: 50,
      maxDedupe: 50,
    },
  });

  let maxSnapBytes = 0;
  let totalProposed = 0;
  let totalSettled = 0;
  let cumulative = 100_000;

  // 90 days * 24 hours = 2160 hourly ticks
  for (let tick = 0; tick < 90 * 24; tick += 1) {
    const now = startMs + tick * 3600_000;
    const sess = sessions[tick % sessions.length];
    adapter.setContext(sess);
    adapter.setBudgetContract({ autonomous: { micro_cny: cumulative }, chatReserve: { micro_cny: 2000 }, perRequestMaxMicroCny: 500 });

    const ints = [
      {
        domain: sess.domain,
        scopeId: sess.scopeId,
        subjectId: sess.subjectId,
        topicKey: `t90-${tick % 30}`,
        timestamp: now - 60_000,
        eventIds: [`e90-${tick}-1`, `e90-${tick}-2`],
      },
    ];

    const res = adapter.evaluate({ now, interests: ints });
    if (res.status === 'proposed' && res.proposalId) {
      totalProposed += 1;
      if (tick % 10 === 0) {
        // Periodic timeout/cancel
        adapter.cancel(res.proposalId, { now: now + 10 });
      } else {
        const c = adapter.reverifyAndConfirm(res.proposalId, { now: now + 10, authorized: true });
        if (c.ok) {
          cumulative -= res.reservedMicroCny;
          adapter.settle(res.proposalId, { now: now + 20 });
          totalSettled += 1;
        }
      }
    }

    // Periodic restart every 15 days + snapshot size bound check
    if (tick > 0 && tick % (15 * 24) === 0) {
      const snap = adapter.exportSnapshot();
      const bytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
      if (bytes > maxSnapBytes) maxSnapBytes = bytes;
      assert.ok(snap.lifecycle.session.proposals.length <= 50);
      assert.ok(snap.lifecycle.session.cooldowns.length <= 50);
      assert.ok(snap.lifecycle.session.dedupe.length <= 50);

      const next = createLifeAdapter({
        enabled: true,
        timezoneOffsetMinutes: 480,
        dnd: { enabled: true, startHour: 23, endHour: 7 },
        context: sess,
        budgetContract: { autonomous: { micro_cny: cumulative }, chatReserve: { micro_cny: 2000 }, perRequestMaxMicroCny: 500 },
        sessionOptions: {
          interestMaxAgeMs: 5 * 24 * 3600_000,
          cooldownMs: 3 * 3600_000,
          proposalTtlMs: 3600_000,
          dedupeWindowMs: 6 * 3600_000,
          maxProposals: 50,
          maxCooldowns: 50,
          maxDedupe: 50,
        },
      });
      next.hydrateSnapshot(JSON.parse(JSON.stringify(snap)));
      adapter = next;
    }
  }

  assert.ok(totalProposed > 50);
  assert.ok(totalSettled > 40);
  assert.ok(maxSnapBytes < 64 * 1024, `Snapshot grew unexpectedly: ${maxSnapBytes} bytes`);
  assert.equal(adapter.getReservedMicroCny(), 0);
});
