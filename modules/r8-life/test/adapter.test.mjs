import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createLifeAdapter,
  runAdapterDryRun,
} from '../index.mjs';

const T_BASE = Date.UTC(2027, 0, 1, 14, 59, 59, 999); // 22:59:59.999 UTC+8

function makeDomain(id = 'd1', sessionId = 's1') {
  return { kind: 'group_chat', domainId: id, sessionId };
}

function makeInterest(topicKey, ts, eventIds, domain = makeDomain()) {
  return { domain, scopeId: 'sc-1', subjectId: 'sub-1', topicKey, timestamp: ts, eventIds };
}

function makeBudgetContract(autonomousMicroCny = 5000) {
  return {
    prices: {},
    request: { input: 0, output: 0, total: 0, micro_cny: 0 },
    turn: { input: 0, output: 0, total: 0, micro_cny: 0 },
    day: { input: 0, output: 0, total: 0, micro_cny: 0 },
    all: { input: 0, output: 0, total: 0, micro_cny: 0 },
    autonomous: { input: 0, output: 0, total: 0, micro_cny: autonomousMicroCny },
    chatReserve: { input: 0, output: 0, total: 0, micro_cny: 2000 },
    perRequestMaxMicroCny: 1000,
    turnRemainingMicroCny: autonomousMicroCny,
  };
}

test('defaults to disabled (gray rollout) and emits no-op with nextWakeAt=null', () => {
  const adapter = createLifeAdapter({
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 300,
    },
    budgetContract: makeBudgetContract(5000),
  });

  const res = adapter.evaluate({
    now: T_BASE,
    interests: [makeInterest('t1', T_BASE - 1000, ['e1', 'e2'])],
  });
  assert.equal(res.enabled, false);
  assert.equal(res.action, LIFE_ACTIONS.IDLE);
  assert.equal(res.reason, 'feature_disabled');
  assert.equal(res.nextWakeAt, null);
  assert.equal(res.willExecute, false);
});

test('respects adjacent DND boundaries in UTC+8 and computes exact nextWakeAt without idle spinning', () => {
  const adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480, // UTC+8
    dnd: { enabled: true, startHour: 23, endHour: 7 }, // 23:00..07:00 UTC+8
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 300,
    },
    budgetContract: makeBudgetContract(5000),
  });

  // 22:59:59.999 UTC+8 -> NOT in DND yet
  const beforeDnd = adapter.evaluate({
    now: T_BASE,
    interests: [makeInterest('t-before', T_BASE - 1000, ['e1', 'e2'])],
  });
  assert.equal(beforeDnd.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.deepEqual(beforeDnd.allowedEffects, ['read']);
  assert.equal(beforeDnd.willExecute, false);
  adapter.cancel(beforeDnd.proposalId, { now: T_BASE });

  // 23:00:00.000 UTC+8 -> enters DND, nextWakeAt = 2027-01-02 07:00:00.000 UTC+8
  const atDndStart = T_BASE + 1;
  const expectedDndEnd = Date.UTC(2027, 0, 1, 23, 0, 0, 0); // 23:00 UTC == 07:00 UTC+8 next day
  const inDnd = adapter.evaluate({
    now: atDndStart,
    interests: [makeInterest('t-dnd', atDndStart - 1000, ['e3', 'e4'])],
  });
  assert.equal(inDnd.action, LIFE_ACTIONS.REST);
  assert.equal(inDnd.nextWakeAt, expectedDndEnd);

  // Idle with no interests -> nextWakeAt is null (no idle spinning)
  const idle = adapter.evaluate({ now: expectedDndEnd, interests: [] });
  assert.equal(idle.action, LIFE_ACTIONS.IDLE);
  assert.equal(idle.nextWakeAt, null);
});

test('manual pause and revoke invalidate queued and in-flight proposals and release budget', () => {
  const adapter = createLifeAdapter({
    enabled: true,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 400,
    },
    budgetContract: makeBudgetContract(5000),
  });

  const p1 = adapter.evaluate({
    now: T_BASE,
    interests: [makeInterest('t-pause', T_BASE - 1000, ['e1', 'e2'])],
  });
  assert.equal(p1.status, 'proposed');
  assert.equal(adapter.getReservedMicroCny(), 400);

  // Manual pause invalidates in-flight proposal and releases budget
  const paused = adapter.setManualPaused(true, { now: T_BASE + 100 });
  assert.equal(paused.manualPaused, true);
  assert.equal(adapter.getReservedMicroCny(), 0);

  const confirmAfterPause = adapter.reverifyAndConfirm(p1.proposalId, {
    now: T_BASE + 200,
    authorized: true,
  });
  assert.equal(confirmAfterPause.ok, false);

  const whilePaused = adapter.evaluate({
    now: T_BASE + 300,
    interests: [makeInterest('t-new', T_BASE + 250, ['e3', 'e4'])],
  });
  assert.equal(whilePaused.action, LIFE_ACTIONS.IDLE);
  assert.equal(whilePaused.reason, 'manual_paused');
  assert.equal(whilePaused.nextWakeAt, null);

  // Resume works cleanly
  adapter.setManualPaused(false, { now: T_BASE + 400 });
  const afterResume = adapter.evaluate({
    now: T_BASE + 500,
    interests: [makeInterest('t-new', T_BASE + 250, ['e3', 'e4'])],
  });
  assert.equal(afterResume.status, 'proposed');
});

test('respects globalLurk, active channel interaction, budget exhaustion, restart, and high concurrency', () => {
  const adapter = createLifeAdapter({
    enabled: true,
    context: {
      domain: makeDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 400,
    },
    budgetContract: makeBudgetContract(5000),
  });

  // Global lurk blocks autonomous study
  adapter.setGlobalLurk(true);
  const lurkRes = adapter.evaluate({
    now: T_BASE,
    interests: [makeInterest('t1', T_BASE - 100, ['e1', 'e2'])],
  });
  assert.equal(lurkRes.action, LIFE_ACTIONS.IDLE);
  assert.equal(lurkRes.reason, 'global_lurk');
  assert.equal(lurkRes.nextWakeAt, null);
  adapter.setGlobalLurk(false);

  // Active group/private chat prioritizes user response
  const chatRes = adapter.evaluate({
    now: T_BASE + 100,
    activeChannels: { groupActive: true, privateActive: false },
    interests: [makeInterest('t1', T_BASE - 100, ['e1', 'e2'])],
  });
  assert.equal(chatRes.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(chatRes.nextWakeAt, null);

  // Budget exhaustion returns defer with nextWakeAt=null
  adapter.setBudgetContract(makeBudgetContract(0));
  const lowBudgetRes = adapter.evaluate({
    now: T_BASE + 200,
    interests: [makeInterest('t1', T_BASE - 100, ['e1', 'e2'])],
  });
  assert.equal(lowBudgetRes.action, LIFE_ACTIONS.DEFER);
  assert.equal(lowBudgetRes.nextWakeAt, null);

  // Restore budget, high concurrency burst across 30 topics
  adapter.setBudgetContract(makeBudgetContract(1200));
  let proposed = 0;
  for (let i = 0; i < 30; i += 1) {
    const r = adapter.evaluate({
      now: T_BASE + 300 + i,
      interests: [makeInterest(`burst-${i}`, T_BASE + 250, [`b-${i}-1`, `b-${i}-2`])],
    });
    if (r.status === 'proposed') proposed += 1;
  }
  assert.equal(proposed, 3); // 3 * 400 = 1200 exact budget cap
  assert.equal(adapter.getReservedMicroCny(), 1200);

  // Snapshot restart preserves state
  const snap = JSON.parse(JSON.stringify(adapter.exportSnapshot()));
  const restored = createLifeAdapter({
    enabled: true,
    context: snap.lifecycle.context,
    budgetContract: makeBudgetContract(1200),
  });
  restored.hydrateSnapshot(snap);
  assert.equal(restored.getReservedMicroCny(), 1200);
});

test('runAdapterDryRun executes end-to-end read-only dry-run cleanly', () => {
  const report = runAdapterDryRun({ startMs: T_BASE });
  assert.equal(report.darkLaunchBlocked, true);
  assert.equal(report.allSuggestionsReadOnly, true);
  assert.equal(report.allNonExecuting, true);
  assert.equal(report.pauseInvalidatedReserved, true);
  assert.equal(report.finalReservedMicroCny, 0);
});

test('counterexamples: UTC-5 timezone DND, globalLurk blocks reverify, and future-interest nextWakeAt ignores other partitions', () => {
  const dom = makeDomain('d1', 's1');
  const otherDom = makeDomain('d2', 's2');
  const adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: -300, // UTC-5
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 300,
    },
    budgetContract: makeBudgetContract(5000),
  });

  // 2027-01-02T04:00:00Z == 2027-01-01T23:00:00 UTC-5 -> in DND
  const tUtc5Dnd = Date.UTC(2027, 0, 2, 4, 0, 0);
  const dndRes = adapter.evaluate({ now: tUtc5Dnd, interests: [] });
  assert.equal(dndRes.action, LIFE_ACTIONS.REST);
  assert.equal(dndRes.nextWakeAt, Date.UTC(2027, 0, 2, 12, 0, 0)); // 07:00 UTC-5

  // Outside DND: future interest from OTHER domain must NOT set nextWakeAt
  const tDay = Date.UTC(2027, 0, 2, 15, 0, 0);
  const idleOther = adapter.evaluate({
    now: tDay,
    interests: [makeInterest('other', tDay + 10_000, ['x1', 'x2'], otherDom)],
  });
  assert.equal(idleOther.action, LIFE_ACTIONS.IDLE);
  assert.equal(idleOther.nextWakeAt, null);

  // Same-domain future interest DOES set nextWakeAt
  const idleSame = adapter.evaluate({
    now: tDay,
    interests: [makeInterest('same', tDay + 10_000, ['y1', 'y2'], dom)],
  });
  assert.equal(idleSame.nextWakeAt, tDay + 10_000);

  // Propose then turn on globalLurk -> reverifyAndConfirm cancels reservation
  const p = adapter.evaluate({
    now: tDay + 10_000,
    interests: [makeInterest('same', tDay + 10_000, ['y1', 'y2'], dom)],
  });
  assert.equal(p.status, 'proposed');
  adapter.setGlobalLurk(true);
  const blockedConfirm = adapter.reverifyAndConfirm(p.proposalId, { now: tDay + 10_100, authorized: true });
  assert.equal(blockedConfirm.ok, false);
  assert.equal(blockedConfirm.reason, 'global_lurk');
  assert.equal(adapter.getReservedMicroCny(), 0);
});

test('empty interests cancels pending proposal immediately, reconcilePending cancels dropped topics, and requireFreshInterests defaults on adapter', () => {
  const dom = makeDomain('d-rec', 's-rec');
  const ctx = {
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    studyCostMicroCny: 250,
  };
  const sessionOptions = { cooldownMs: 50, dedupeWindowMs: 50 };

  // 1. Empty interests [] immediately cancels pending proposal and releases reservation
  const aEmpty = createLifeAdapter({
    enabled: true,
    context: ctx,
    budgetContract: makeBudgetContract(2000),
    sessionOptions,
  });
  const pEmpty = aEmpty.evaluate({
    now: T_BASE,
    interests: [makeInterest('t-empty', T_BASE - 10, ['e1', 'e2'], dom)],
  });
  assert.equal(pEmpty.status, 'proposed');
  assert.equal(aEmpty.getReservedMicroCny(), 250);
  const afterEmpty = aEmpty.evaluate({ now: T_BASE + 100, interests: [] });
  assert.equal(afterEmpty.action, LIFE_ACTIONS.IDLE);
  assert.equal(aEmpty.getReservedMicroCny(), 0);

  // 2. reconcilePending: true cancels topicA when updated full snapshot only contains topicB
  const aRec = createLifeAdapter({
    enabled: true,
    reconcilePending: true,
    context: ctx,
    budgetContract: makeBudgetContract(2000),
    sessionOptions,
  });
  const pA = aRec.evaluate({
    now: T_BASE,
    interests: [makeInterest('topic-a', T_BASE - 10, ['a1', 'a2'], dom)],
  });
  assert.equal(pA.status, 'proposed');
  assert.equal(aRec.getReservedMicroCny(), 250);
  const pB = aRec.evaluate({
    now: T_BASE + 100,
    interests: [makeInterest('topic-b', T_BASE + 90, ['b1', 'b2'], dom)],
  });
  assert.equal(pB.status, 'proposed');
  assert.equal(aRec.getReservedMicroCny(), 250); // topic-a cancelled, only topic-b reserved

  // 3. requireFreshInterests: true rejects confirmation without interests and releases reservation
  const aFresh = createLifeAdapter({
    enabled: true,
    requireFreshInterests: true,
    context: ctx,
    budgetContract: makeBudgetContract(2000),
    sessionOptions,
  });
  const pFresh = aFresh.evaluate({
    now: T_BASE,
    interests: [makeInterest('topic-f', T_BASE - 10, ['f1', 'f2'], dom)],
  });
  assert.equal(pFresh.status, 'proposed');
  assert.equal(aFresh.getReservedMicroCny(), 250);
  const rejected = aFresh.reverifyAndConfirm(pFresh.proposalId, { now: T_BASE + 100, authorized: true });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.cancelledReservation, true);
  assert.equal(rejected.reason, 'fresh_upstream_evidence_required');
  assert.equal(aFresh.getReservedMicroCny(), 0);
});
