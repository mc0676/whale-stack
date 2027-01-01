import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createShadowLifecycle,
  runShadowSimulation,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 8, 0, 0); // 08:00 UTC

function makeDomain(id = 'd1', sessionId = 's1') {
  return { kind: 'group_chat', domainId: id, sessionId };
}

function makeEvent(eventId, ts, topicKey = 'topic-1', domain = makeDomain(), value = 'consistent-signal') {
  return {
    version: 1,
    eventId,
    timestamp: ts,
    domain,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey,
    value,
  };
}

test('cancels reservation if evidence is retracted after proposal and before confirmation', () => {
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 500,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 1000,
    },
  });

  lc.ingestEvent(makeEvent('e1', T0 + 100));
  lc.ingestEvent(makeEvent('e2', T0 + 200));

  const proposed = lc.step(T0 + 300);
  assert.equal(proposed.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(proposed.status, 'proposed');
  assert.equal(lc.getReservedMicroCny(), 500);

  // Retract one event -> only 1 independent event left (<2)
  lc.retractEvent({
    domain: makeDomain(),
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 'topic-1',
    eventId: 'e2',
    now: T0 + 400,
  });

  const confirmRes = lc.reverifyAndConfirm(proposed.proposalId, {
    now: T0 + 500,
    authorized: true,
  });
  assert.equal(confirmRes.ok, false);
  assert.equal(confirmRes.cancelledReservation, true);
  assert.equal(confirmRes.releasedMicroCny, 500);
  assert.equal(confirmRes.reason, 'evidence_retracted_or_expired');
  assert.equal(lc.getReservedMicroCny(), 0);
  assert.equal(confirmRes.willExecute, false);
});

test('cancels reservation if session switches after proposal and before confirmation', () => {
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: makeDomain('d1', 'sess-1'),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 500,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 1000,
    },
  });

  lc.ingestEvent(makeEvent('e1', T0 + 100, 'topic-1', makeDomain('d1', 'sess-1')));
  lc.ingestEvent(makeEvent('e2', T0 + 200, 'topic-1', makeDomain('d1', 'sess-1')));

  const proposed = lc.step(T0 + 300);
  assert.equal(proposed.status, 'proposed');
  assert.equal(lc.getReservedMicroCny(), 500);

  // Switch active session
  lc.setContext({
    domain: makeDomain('d1', 'sess-2'),
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    interacting: false,
    studyCostMicroCny: 500,
  });

  const confirmRes = lc.reverifyAndConfirm(proposed.proposalId, {
    now: T0 + 400,
    authorized: true,
  });
  assert.equal(confirmRes.ok, false);
  assert.equal(confirmRes.cancelledReservation, true);
  assert.equal(confirmRes.releasedMicroCny, 500);
  assert.equal(confirmRes.reason, 'session_switched');
  assert.equal(lc.getReservedMicroCny(), 0);
});

test('cancels reservation if any of the 3 budget tiers (per-request, turn, cumulative) becomes insufficient', () => {
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 600,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 1000,
      cumulativeRemainingMicroCny: 2000,
      chatReserveMicroCny: 500,
    },
  });

  lc.ingestEvent(makeEvent('e1', T0 + 100));
  lc.ingestEvent(makeEvent('e2', T0 + 200));

  const proposed = lc.step(T0 + 300);
  assert.equal(proposed.status, 'proposed');

  // Cumulative budget drops below studyCostMicroCny before confirmation
  lc.setBudget({
    perRequestMaxMicroCny: 1000,
    turnRemainingMicroCny: 1000,
    cumulativeRemainingMicroCny: 400,
    chatReserveMicroCny: 500,
  });

  const confirmRes = lc.reverifyAndConfirm(proposed.proposalId, {
    now: T0 + 400,
    authorized: true,
  });
  assert.equal(confirmRes.ok, false);
  assert.equal(confirmRes.cancelledReservation, true);
  assert.equal(confirmRes.releasedMicroCny, 600);
  assert.equal(confirmRes.reason, 'budget_tier_exhausted');
  assert.equal(lc.getReservedMicroCny(), 0);
});

test('7-day controlled-clock shadow simulation produces privacy-free stats with zero leaks and no repeat/crowding/starvation', () => {
  const report = runShadowSimulation({ startMs: T0, days: 7 });
  assert.equal(report.days, 7);
  assert.ok(report.stats.totalTicks >= 7 * 24);
  assert.ok(report.stats.actionCounts[LIFE_ACTIONS.REST] > 0);
  assert.ok(report.stats.actionCounts[LIFE_ACTIONS.RESPOND_USER] > 0);
  assert.ok(report.stats.actionCounts[LIFE_ACTIONS.CONTINUE_STUDY] > 0);
  assert.equal(report.stats.finalReservedMicroCny, 0);
  assert.equal(report.analysis.repeatSuggestionDetected, false);
  assert.equal(report.analysis.budgetCrowdingDetected, false);
  assert.equal(report.analysis.starvationDetected, false);
  assert.equal(report.analysis.allSuggestionsNonExecuting, true);
});

test('counterexamples: rejects tampered evidence snapshot, accounts for other reservations, and handles reverify without auth', () => {
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 600,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 1200,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  lc.ingestEvent(makeEvent('e1', T0 + 10, 't1'));
  lc.ingestEvent(makeEvent('e2', T0 + 20, 't1'));
  const p1 = lc.step(T0 + 30);
  assert.equal(p1.status, 'proposed');

  // Reverify without authorization keeps proposal pending without executing
  const noAuth = lc.reverifyAndConfirm(p1.proposalId, { now: T0 + 40, authorized: false });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.reason, 'authorization_required');
  assert.equal(lc.getReservedMicroCny(), 600);

  // Confirm p1 with auth, then propose p2 -> 600 + 600 = 1200 <= 1200
  const ok1 = lc.reverifyAndConfirm(p1.proposalId, { now: T0 + 50, authorized: true });
  assert.equal(ok1.ok, true);

  lc.ingestEvent(makeEvent('e3', T0 + 60, 't2'));
  lc.ingestEvent(makeEvent('e4', T0 + 70, 't2'));
  const p2 = lc.step(T0 + 80);
  assert.equal(p2.status, 'proposed');

  // Now turnRemainingMicroCny drops to 1000 (< 600 + 600 = 1200) -> p2 must cancel on reverify!
  lc.setBudget({
    perRequestMaxMicroCny: 1000,
    turnRemainingMicroCny: 1000,
    cumulativeRemainingMicroCny: 5000,
    chatReserveMicroCny: 500,
  });
  const fail2 = lc.reverifyAndConfirm(p2.proposalId, { now: T0 + 90, authorized: true });
  assert.equal(fail2.ok, false);
  assert.equal(fail2.cancelledReservation, true);
  assert.equal(fail2.reason, 'budget_tier_exhausted');
  assert.equal(lc.getReservedMicroCny(), 600);

  // Tampered evidence snapshot (key mismatch) throws atomically without corrupting live state
  const badSnap = lc.exportSnapshot();
  badSnap.evidence[0][0] = 'tampered-key';
  assert.throws(() => lc.hydrateSnapshot(badSnap), TypeError);
  assert.equal(lc.getReservedMicroCny(), 600);
});

test('rejects conflicting values on same topicKey in ingestEvent and stores no raw value text', () => {
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 400,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  lc.ingestEvent({ ...makeEvent('e1', T0 + 10, 't-conflict'), value: 'secret-raw-text-alpha' });
  lc.ingestEvent({ ...makeEvent('e2', T0 + 20, 't-conflict'), value: 'secret-raw-text-beta' });

  const res = lc.step(T0 + 30);
  assert.notEqual(res.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(lc.getReservedMicroCny(), 0);

  const snapJson = JSON.stringify(lc.exportSnapshot());
  assert.equal(snapJson.includes('secret-raw-text-alpha'), false);
  assert.equal(snapJson.includes('secret-raw-text-beta'), false);
});

test('accepts memory-module interests directly and cancels reservation on reverify when updated interests conflict, expire, or cost changes', () => {
  const dom = makeDomain();
  const lc = createShadowLifecycle({
    now: T0,
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 400,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 3000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: {
      interestMaxAgeMs: 10_000,
      cooldownMs: 5000,
      proposalTtlMs: 5000,
    },
  });

  const directInterests = [
    {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      topicKey: 'topic-direct-1',
      timestamp: T0 + 100,
      eventIds: ['m1', 'm2'],
    },
    {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      topicKey: 'topic-direct-2',
      timestamp: T0 + 110,
      eventIds: ['m3', 'm4'],
    },
  ];

  // Simultaneous multi-proposals via direct interests
  const p1 = lc.step(T0 + 200, { interests: directInterests });
  assert.equal(p1.status, 'proposed');
  assert.equal(p1.topicId, 'topic-direct-1');

  // Reverify with conflicted updated interests -> must cancel reservation
  const conflictedInterests = [
    { ...directInterests[0], conflict: true },
    directInterests[1],
  ];
  const rConflict = lc.reverifyAndConfirm(p1.proposalId, {
    now: T0 + 300,
    authorized: true,
    interests: conflictedInterests,
  });
  assert.equal(rConflict.ok, false);
  assert.equal(rConflict.cancelledReservation, true);
  assert.equal(rConflict.reason, 'evidence_conflict');
  assert.equal(lc.getReservedMicroCny(), 0);

  // Propose topic-direct-2, then change studyCostMicroCny before confirm -> must cancel reservation
  const p2 = lc.step(T0 + 400, { interests: directInterests });
  assert.equal(p2.status, 'proposed');
  assert.equal(p2.topicId, 'topic-direct-2');

  lc.setContext({
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    interacting: false,
    studyCostMicroCny: 800,
  });

  const rCostChanged = lc.reverifyAndConfirm(p2.proposalId, {
    now: T0 + 500,
    authorized: true,
    interests: directInterests,
  });
  assert.equal(rCostChanged.ok, false);
  assert.equal(rCostChanged.cancelledReservation, true);
  assert.equal(rCostChanged.reason, 'cost_changed');
  assert.equal(lc.getReservedMicroCny(), 0);
});

test('stress: secondary confirm idempotency, bounded evidence cache, source switch, and retraction replay', () => {
  const dom1 = makeDomain('d1', 's1');
  const dom2 = makeDomain('d2', 's2');
  const lc = createShadowLifecycle({
    now: T0,
    maxEvidenceTopics: 2,
    maxEventsPerTopic: 3,
    context: {
      domain: dom1,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 300,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  // Bounded evidence cache: 3 topics ingested with maxEvidenceTopics=2
  for (const t of ['t-1', 't-2', 't-3']) {
    lc.ingestEvent(makeEvent(`${t}-a`, T0 + 10, t, dom1, 'v1'));
    lc.ingestEvent(makeEvent(`${t}-b`, T0 + 20, t, dom1, 'v1'));
  }
  assert.ok(lc.exportSnapshot().evidence.length <= 2);

  // Propose & confirm t-3, then secondary confirm is idempotent
  const p = lc.step(T0 + 30);
  assert.equal(p.status, 'proposed');
  const c1 = lc.reverifyAndConfirm(p.proposalId, { now: T0 + 40, authorized: true });
  assert.equal(c1.ok, true);
  assert.equal(c1.idempotent, false);
  const c2 = lc.reverifyAndConfirm(p.proposalId, { now: T0 + 50, authorized: true });
  assert.equal(c2.ok, true);
  assert.equal(c2.idempotent, true);
  lc.settle(p.proposalId, { now: T0 + 60 });
  assert.equal(lc.getReservedMicroCny(), 0);

  // Source switch to dom2 and retraction replay
  lc.setContext({
    domain: dom2,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    interacting: false,
    studyCostMicroCny: 300,
  });
  lc.ingestEvent(makeEvent('d2-a', T0 + 70, 't-dom2', dom2, 'v2'));
  lc.ingestEvent(makeEvent('d2-b', T0 + 80, 't-dom2', dom2, 'v2'));
  const pDom2 = lc.step(T0 + 90);
  assert.equal(pDom2.status, 'proposed');

  lc.retractEvent({
    domain: dom2,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 't-dom2',
    eventId: 'd2-b',
    now: T0 + 100,
  });
  const afterRetract = lc.reverifyAndConfirm(pDom2.proposalId, { now: T0 + 110, authorized: true });
  assert.equal(afterRetract.ok, false);
  assert.equal(afterRetract.cancelledReservation, true);
  assert.equal(lc.getReservedMicroCny(), 0);
});
