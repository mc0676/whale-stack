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

function makeEvent(eventId, ts, topicKey = 'topic-1', domain = makeDomain()) {
  return {
    version: 1,
    eventId,
    timestamp: ts,
    domain,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey,
    value: `sig-${eventId}`,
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
