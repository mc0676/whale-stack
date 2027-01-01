import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  REASON_CODES,
  createLifeAdapter,
  createShadowLifecycle,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 10, 0, 0);

function makeDom(kind = 'group_chat', id = 'd1', sess = 's1') {
  return { kind, domainId: id, sessionId: sess };
}

function makeInt(topicKey, ts, eventIds, domain = makeDom()) {
  return { domain, scopeId: 'sc-1', subjectId: 'sub-1', topicKey, timestamp: ts, eventIds };
}

test('reverifyAndConfirm blocks and releases reservation when interacting becomes true after step', () => {
  const dom = makeDom();
  const baseCtx = {
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    interacting: false,
    energy: 80,
    studyCostMicroCny: 100,
    nightStartHour: 0,
    nightEndHour: 6,
  };
  const lc = createShadowLifecycle({
    context: baseCtx,
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: { cooldownMs: 1000, dedupeWindowMs: 1000 },
  });

  const ints = [makeInt('t-int', T0 - 100, ['e1', 'e2'], dom)];
  const p = lc.step(T0, { interests: ints });
  assert.equal(p.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(p.status, 'proposed');
  assert.equal(lc.getReservedMicroCny(), 100);

  // User starts interacting before confirm
  lc.setContext({ ...baseCtx, interacting: true, now: T0 + 1 });
  const c = lc.reverifyAndConfirm(p.proposalId, {
    now: T0 + 2,
    authorized: true,
    interests: ints,
  });
  assert.equal(c.ok, false);
  assert.equal(c.cancelledReservation, true);
  assert.equal(c.releasedMicroCny, 100);
  assert.equal(c.reason, REASON_CODES.USER_INTERACTION_ACTIVE);
  assert.equal(lc.getReservedMicroCny(), 0);

  // After interaction ends: valid plan with fresh events can be proposed again
  lc.setContext({ ...baseCtx, interacting: false });
  const resumed = lc.step(T0 + 2000, {
    interests: [makeInt('t-int', T0 + 1500, ['e3', 'e4'], dom)],
  });
  assert.equal(resumed.action, LIFE_ACTIONS.CONTINUE_STUDY);
  lc.cancel(resumed.proposalId, { now: T0 + 2001 });

  // If marked resolved while/after interacting, it must NOT resume
  lc.markTopicFeedback({
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 't-int',
    kind: 'resolved',
    now: T0 + 2100,
  });
  const afterResolved = lc.step(T0 + 3500, {
    interests: [makeInt('t-int', T0 + 1500, ['e3', 'e4'], dom)],
  });
  assert.notEqual(afterResolved.action, LIFE_ACTIONS.CONTINUE_STUDY);
});

test('reverifyAndConfirm matrix blocks on low energy, night quiet hours, resolved feedback, and adapter DND', () => {
  const dom = makeDom();
  const baseCtx = {
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: true,
    interacting: false,
    energy: 80,
    studyCostMicroCny: 100,
    nightStartHour: 0,
    nightEndHour: 6,
  };
  const budget = {
    perRequestMaxMicroCny: 500,
    turnRemainingMicroCny: 5000,
    cumulativeRemainingMicroCny: 5000,
    chatReserveMicroCny: 500,
  };

  // 1. Low energy before confirm
  const lc1 = createShadowLifecycle({ context: baseCtx, budget });
  const p1 = lc1.step(T0, { interests: [makeInt('t-energy', T0 - 10, ['a1', 'a2'], dom)] });
  lc1.setContext({ ...baseCtx, energy: 15 });
  const r1 = lc1.reverifyAndConfirm(p1.proposalId, { now: T0 + 10, authorized: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, REASON_CODES.ENERGY_LOW);
  assert.equal(lc1.getReservedMicroCny(), 0);

  // 2. Night quiet hours at confirm time
  const tBeforeNight = Date.UTC(2027, 0, 1, 23, 59, 0);
  const lc2 = createShadowLifecycle({ context: baseCtx, budget });
  const p2 = lc2.step(tBeforeNight, { interests: [makeInt('t-night', tBeforeNight - 10, ['b1', 'b2'], dom)] });
  const r2 = lc2.reverifyAndConfirm(p2.proposalId, { now: Date.UTC(2027, 0, 2, 0, 1, 0), authorized: true });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'night_quiet_hours');
  assert.equal(lc2.getReservedMicroCny(), 0);

  // 3. Topic marked resolved before confirm
  const lc3 = createShadowLifecycle({ context: baseCtx, budget });
  const p3 = lc3.step(T0, { interests: [makeInt('t-res', T0 - 10, ['c1', 'c2'], dom)] });
  lc3.markTopicFeedback({ domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', topicKey: 't-res', kind: 'resolved', now: T0 + 5 });
  const r3 = lc3.reverifyAndConfirm(p3.proposalId, { now: T0 + 10, authorized: true });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'topic_dismissed');
  assert.equal(lc3.getReservedMicroCny(), 0);

  // 4. Adapter enters DND before confirm
  const tBeforeDnd = Date.UTC(2027, 0, 1, 14, 59, 59, 0); // 22:59:59 UTC+8
  const adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: baseCtx,
    budgetContract: { autonomous: { micro_cny: 5000 }, chatReserve: { micro_cny: 500 } },
  });
  const p4 = adapter.evaluate({
    now: tBeforeDnd,
    interests: [makeInt('t-dnd', tBeforeDnd - 10, ['d1', 'd2'], dom)],
  });
  assert.equal(p4.status, 'proposed');
  const r4 = adapter.reverifyAndConfirm(p4.proposalId, {
    now: tBeforeDnd + 2000, // 23:00:01 UTC+8 -> inside DND
    authorized: true,
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'dnd_quiet_window');
  assert.equal(adapter.getReservedMicroCny(), 0);
});

test('private share path blocks under interacting, low energy, night quiet, and resolved feedback', () => {
  const priv = makeDom('private_chat', 'p1', 's1');
  const baseCtx = {
    domain: priv,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    allowStudy: false,
    allowPrivateShare: true,
    trustedSubject: true,
    interacting: false,
    energy: 80,
    studyCostMicroCny: 0,
    nightStartHour: 0,
    nightEndHour: 6,
  };
  const budget = {
    perRequestMaxMicroCny: 500,
    turnRemainingMicroCny: 1000,
    cumulativeRemainingMicroCny: 1000,
    chatReserveMicroCny: 500,
  };
  const ints = [{ ...makeInt('t-share', T0 - 10, ['s1', 's2'], priv), shareWorthy: true }];

  const lc = createShadowLifecycle({ context: baseCtx, budget });
  lc.setContext({ ...baseCtx, interacting: true });
  assert.equal(lc.step(T0, { interests: ints }).action, LIFE_ACTIONS.RESPOND_USER);

  lc.setContext({ ...baseCtx, energy: 10 });
  assert.equal(lc.step(T0 + 10, { interests: ints }).action, LIFE_ACTIONS.REST);

  lc.setContext(baseCtx);
  assert.equal(lc.step(Date.UTC(2027, 0, 2, 1, 0, 0), { interests: ints }).action, LIFE_ACTIONS.REST);

  lc.markTopicFeedback({ domain: priv, scopeId: 'sc-1', subjectId: 'sub-1', topicKey: 't-share', kind: 'not_interested', now: T0 + 20 });
  assert.notEqual(lc.step(T0 + 30, { interests: ints }).action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
});
