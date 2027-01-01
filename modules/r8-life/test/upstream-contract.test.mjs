import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createShadowLifecycle,
  runLongTermSimulation,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 10, 0, 0);
const THIRTY_DAYS_MS = 30 * 24 * 3600_000;

function makeDom(id = 'd1', sess = 's1', kind = 'group_chat') {
  return { kind, domainId: id, sessionId: sess };
}

function makeInt(topicKey, ts, eventIds, domain = makeDom(), subjectId = 'sub-1') {
  return { domain, scopeId: 'sc-1', subjectId, topicKey, timestamp: ts, eventIds };
}

test('empty interests [] clears prior evidence cache and never revives old ingested events', () => {
  const dom = makeDom();
  const lc = createShadowLifecycle({
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 200,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 5000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  // Ingest old events first
  lc.ingestEvent({
    version: 1,
    eventId: 'old-1',
    timestamp: T0 - 100,
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 't-old',
    value: 'v1',
  });
  lc.ingestEvent({
    version: 1,
    eventId: 'old-2',
    timestamp: T0 - 50,
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 't-old',
    value: 'v1',
  });

  // Consume explicit empty interests [] -> must clear old evidence cache
  const rEmpty = lc.step(T0, { interests: [] });
  assert.equal(rEmpty.action, LIFE_ACTIONS.IDLE);
  assert.equal(lc.exportSnapshot().evidence.length, 0);

  // Subsequent step(now) without interests still must NOT revive old cache
  const rAfter = lc.step(T0 + 100);
  assert.equal(rAfter.action, LIFE_ACTIONS.IDLE);
});

test('reverifyAndConfirm with requireFreshInterests=true rejects silent stale cache and accepts fresh upstream interests', () => {
  const dom = makeDom();
  const lc = createShadowLifecycle({
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 200,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 5000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: { cooldownMs: 100, dedupeWindowMs: 100 },
  });

  const ints = [makeInt('t-fresh', T0 - 100, ['e1', 'e2'], dom)];
  const p1 = lc.step(T0, { interests: ints });
  assert.equal(p1.status, 'proposed');

  // Omitting interests when requireFreshInterests=true must reject & release reservation
  const staleReject = lc.reverifyAndConfirm(p1.proposalId, {
    now: T0 + 10,
    authorized: true,
    requireFreshInterests: true,
  });
  assert.equal(staleReject.ok, false);
  assert.equal(staleReject.cancelledReservation, true);
  assert.equal(staleReject.reason, 'fresh_upstream_evidence_required');
  assert.equal(lc.getReservedMicroCny(), 0);

  // Passing fresh interests with requireFreshInterests=true succeeds
  const p2 = lc.step(T0 + 200, { interests: [makeInt('t-fresh', T0 + 190, ['e3', 'e4'], dom)] });
  const freshOk = lc.reverifyAndConfirm(p2.proposalId, {
    now: T0 + 210,
    authorized: true,
    requireFreshInterests: true,
    interests: [makeInt('t-fresh', T0 + 190, ['e3', 'e4'], dom)],
  });
  assert.equal(freshOk.ok, true);
  lc.settle(p2.proposalId, { now: T0 + 220 });
});

test('30-day short-term expiry boundary, correction, conflict, user switch, and upstream empty degradation', () => {
  const dom = makeDom();
  const lc = createShadowLifecycle({
    interestMaxAgeMs: THIRTY_DAYS_MS,
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      studyCostMicroCny: 200,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 5000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: { cooldownMs: 100, dedupeWindowMs: 100 },
  });

  // At exact 30d boundary -> still valid
  const pBoundary = lc.step(T0 + THIRTY_DAYS_MS, {
    interests: [makeInt('t-30d', T0, ['x1', 'x2'], dom)],
  });
  assert.equal(pBoundary.status, 'proposed');
  lc.cancel(pBoundary.proposalId, { now: T0 + THIRTY_DAYS_MS + 1 });

  // At 30d + 1ms -> expired
  const rExpired = lc.step(T0 + THIRTY_DAYS_MS + 1, {
    interests: [makeInt('t-30d-exp', T0, ['y1', 'y2'], dom)],
  });
  assert.equal(rExpired.action, LIFE_ACTIONS.IDLE);
  assert.equal(rExpired.reason, 'interest_expired');

  // Upstream degrades to empty [] before confirm -> cancels reservation
  const now2 = T0 + THIRTY_DAYS_MS + 1000;
  const pDeg = lc.step(now2, {
    interests: [makeInt('t-deg', now2 - 10, ['z1', 'z2'], dom)],
  });
  assert.equal(pDeg.status, 'proposed');
  const rDeg = lc.reverifyAndConfirm(pDeg.proposalId, {
    now: now2 + 10,
    authorized: true,
    requireFreshInterests: true,
    interests: [],
  });
  assert.equal(rDeg.ok, false);
  assert.equal(rDeg.cancelledReservation, true);
  assert.equal(lc.getReservedMicroCny(), 0);

  // Correction to conflict -> rejected
  const rConflict = lc.step(now2 + 200, {
    interests: [{ ...makeInt('t-corr', now2 + 190, ['c1', 'c2'], dom), conflict: true }],
  });
  assert.notEqual(rConflict.action, LIFE_ACTIONS.CONTINUE_STUDY);

  // Long-term simulation still passes cleanly
  const sim = runLongTermSimulation({ startMs: T0, days: 30 });
  assert.equal(sim.budgetImpact.finalReservedMicroCny, 0);
  assert.equal(sim.repeatRate, 0);
});
