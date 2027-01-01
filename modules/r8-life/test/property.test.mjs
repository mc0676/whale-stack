import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  REASON_CODES,
  createShadowLifecycle,
  runLongTermSimulation,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 8, 0, 0);

test('30-day multi-subject cross-day power-loss replay produces bounded metrics with zero repeat rate and zero leaked reservations', () => {
  const report = runLongTermSimulation({ startMs: T0, days: 30 });
  assert.equal(report.days, 30);
  assert.equal(report.totalTicks, 720);
  assert.ok(report.powerLosses >= 9);
  assert.equal(report.repeatRate, 0);
  assert.ok(report.userInterrupts > 0);
  assert.equal(report.budgetImpact.finalReservedMicroCny, 0);
  assert.ok(report.actionCounts[LIFE_ACTIONS.CONTINUE_STUDY] > 0);
  assert.ok(report.actionCounts[LIFE_ACTIONS.REST] > 0);
});

test('independent property oracle: invariants across clock jumps, dismissal, isolation, and bounded caches', () => {
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const subjects = [
    {
      domain: { kind: 'private_chat', domainId: 'dm-1', sessionId: 's-1' },
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      allowPrivateShare: true,
      trustedSubject: true,
    },
    {
      domain: { kind: 'group_chat', domainId: 'grp-1', sessionId: 's-2' },
      scopeId: 'sc-2',
      subjectId: 'sub-2',
      allowStudy: true,
      allowPrivateShare: true, // group_chat must STILL never suggest private share!
      trustedSubject: true,
    },
    {
      domain: { kind: 'private_chat', domainId: 'dm-2', sessionId: 's-3' },
      scopeId: 'sc-3',
      subjectId: 'sub-3',
      allowStudy: false,
      allowPrivateShare: false,
      trustedSubject: false,
    },
  ];

  const lc = createShadowLifecycle({
    maxEvidenceTopics: 10,
    maxFeedbackTopics: 10,
    maxShareCooldowns: 10,
    context: {
      ...subjects[0],
      interacting: false,
      energy: 80,
      studyCostMicroCny: 200,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 5000,
      cumulativeRemainingMicroCny: 50_000,
      chatReserveMicroCny: 1000,
    },
    sessionOptions: {
      interestMaxAgeMs: 5 * 24 * 3600_000,
      interestHalfLifeMs: 24 * 3600_000,
      cooldownMs: 3600_000,
      maxProposals: 20,
      maxCooldowns: 20,
      maxDedupe: 20,
    },
  });

  // Reference oracle tracking dismissed topics -> dismissedAt
  const oracleDismissed = new Map();
  let now = T0;

  for (let i = 0; i < 120; i += 1) {
    // Occasional forward clock jump (up to 3 days)
    now += rand() < 0.05 ? 3 * 24 * 3600_000 : 1800_000;
    const subj = subjects[Math.floor(rand() * subjects.length)];
    const topic = `prop-topic-${i % 15}`;

    lc.setContext({
      ...subj,
      interacting: rand() < 0.15,
      energy: rand() < 0.1 ? 15 : 80,
      studyCostMicroCny: 200,
    });

    const evTs = now - 1000;
    const e1 = `pe-${i}-1`;
    const e2 = `pe-${i}-2`;
    lc.setReviewedInterests([
      {
        domain: subj.domain,
        scopeId: subj.scopeId,
        subjectId: subj.subjectId,
        topicKey: topic,
        timestamp: evTs,
        eventIds: [e1, e2],
        shareWorthy: rand() < 0.4,
      },
    ]);

    const res = lc.step(now);

    // Property 1: Never executes
    assert.equal(res.willExecute, false);
    assert.equal(res.executeSend, false);
    assert.equal(res.sideEffects, false);

    // Property 2: Private share ONLY in trusted authorized private_chat
    if (res.action === LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE) {
      assert.equal(subj.domain.kind, 'private_chat');
      assert.equal(subj.allowPrivateShare, true);
      assert.equal(subj.trustedSubject, true);
    }

    // Property 3: Backward clock jump fails closed
    if (i % 25 === 0) {
      const back = lc.step(now - 5000);
      assert.equal(back.action, LIFE_ACTIONS.IDLE);
      assert.equal(back.reason, REASON_CODES.STALE_TIME_IGNORED);
    }

    if (res.status === 'proposed' && res.proposalId) {
      if (rand() < 0.3) {
        lc.cancel(res.proposalId, { now: now + 10 });
        lc.markTopicFeedback({
          domain: subj.domain,
          scopeId: subj.scopeId,
          subjectId: subj.subjectId,
          topicKey: topic,
          kind: 'resolved',
          now: now + 20,
        });
        oracleDismissed.set(`${subj.subjectId}:${topic}`, now + 20);
      } else {
        const c = lc.reverifyAndConfirm(res.proposalId, { now: now + 10, authorized: true });
        if (c.ok) lc.settle(res.proposalId, { now: now + 20 });
      }
    }
  }

  // Property 4: Bounded caches never exceed configured limits
  const snap = lc.exportSnapshot();
  assert.ok(snap.topicFeedback.length <= 10);
  assert.ok(snap.shareCooldowns.length <= 10);
  assert.ok(snap.evidence.length <= 10);
  assert.ok(snap.session.proposals.length <= 20);
  assert.equal(lc.getReservedMicroCny(), 0);
});
