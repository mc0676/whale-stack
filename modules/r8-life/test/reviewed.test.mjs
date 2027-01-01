import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  makeCollisionFreeKey,
  planReviewed,
  validateReviewedEvent,
} from '../index.mjs';

const T0 = 1_700_000_000_000;

function makeDomain(overrides = {}) {
  return {
    kind: 'group_chat',
    domainId: 'dom-1',
    sessionId: 'sess-1',
    ...overrides,
  };
}

function makeContext(overrides = {}) {
  return {
    domain: makeDomain(overrides.domain),
    scopeId: 'scope-1',
    subjectId: 'subj-1',
    now: T0 + 10_000,
    allowStudy: true,
    remainingMicroCny: 5000,
    studyCostMicroCny: 1000,
    interacting: false,
    ...overrides,
    ...(overrides.domain ? { domain: makeDomain(overrides.domain) } : {}),
  };
}

function makeInterest(overrides = {}) {
  return {
    domain: makeDomain(overrides.domain),
    scopeId: 'scope-1',
    subjectId: 'subj-1',
    topicKey: 'topic-alpha',
    timestamp: T0 + 5000,
    eventIds: ['evt-1', 'evt-2'],
    ...overrides,
    ...(overrides.domain ? { domain: makeDomain(overrides.domain) } : {}),
  };
}

test('validateReviewedEvent accepts valid group_chat/private_chat events and rejects invalid fields', () => {
  const validGroup = validateReviewedEvent({
    version: 1,
    eventId: 'evt-100',
    timestamp: T0,
    domain: { kind: 'group_chat', domainId: 'g-1', sessionId: 's-1' },
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 'top-1',
    value: 'abstract-signal-a',
  });
  assert.equal(validGroup.version, 1);

  const validPrivate = validateReviewedEvent({
    version: 1,
    eventId: 'evt-101',
    timestamp: T0,
    domain: { kind: 'private_chat', domainId: 'p-1', sessionId: 's-2' },
    scopeId: 'sc-2',
    subjectId: 'sub-2',
    topicKey: 'top-2',
    value: 'abstract-signal-b',
  });
  assert.equal(validPrivate.domain.kind, 'private_chat');

  assert.throws(
    () =>
      validateReviewedEvent({
        version: 2,
        eventId: 'e1',
        timestamp: T0,
        domain: makeDomain(),
        scopeId: 'sc',
        subjectId: 'sub',
        topicKey: 'top',
        value: 'v',
      }),
    TypeError
  );
  assert.throws(
    () =>
      validateReviewedEvent({
        version: 1,
        eventId: 'e1',
        timestamp: 0,
        domain: makeDomain(),
        scopeId: 'sc',
        subjectId: 'sub',
        topicKey: 'top',
        value: 'v',
      }),
    TypeError
  );
  assert.throws(
    () =>
      validateReviewedEvent({
        version: 1,
        eventId: 'e1',
        timestamp: T0,
        domain: { kind: 'public_feed', domainId: 'd', sessionId: 's' },
        scopeId: 'sc',
        subjectId: 'sub',
        topicKey: 'top',
        value: 'v',
      }),
    TypeError
  );
  assert.throws(
    () =>
      validateReviewedEvent({
        version: 1,
        eventId: 'e1',
        timestamp: T0,
        domain: makeDomain(),
        scopeId: 'sc',
        subjectId: 'sub',
        topicKey: 'top',
        value: '   ',
      }),
    TypeError
  );
});

test('planReviewed suggests continue_study only when full domain, permission, >=2 events, due time, and budget match', () => {
  const res = planReviewed([makeInterest()], makeContext());
  assert.equal(res.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(res.willExecute, false);
  assert.equal(res.executeSend, false);
  assert.equal(res.sideEffects, false);
  assert.equal(res.backgroundTaskStarted, false);
  assert.notEqual(res.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
});

test('planReviewed denies study without privilege escalation when allowStudy=false or domain/scope/subject mismatches', () => {
  const noPerm = planReviewed([makeInterest()], makeContext({ allowStudy: false }));
  assert.notEqual(noPerm.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.notEqual(noPerm.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.equal(noPerm.willExecute, false);

  const diffSession = planReviewed(
    [makeInterest({ domain: { sessionId: 'sess-other' } })],
    makeContext()
  );
  assert.equal(diffSession.action, LIFE_ACTIONS.IDLE);

  const diffScope = planReviewed([makeInterest({ scopeId: 'scope-other' })], makeContext());
  assert.equal(diffScope.action, LIFE_ACTIONS.IDLE);

  const diffSubject = planReviewed([makeInterest({ subjectId: 'subj-other' })], makeContext());
  assert.equal(diffSubject.action, LIFE_ACTIONS.IDLE);
});

test('planReviewed requires >=2 distinct independent events, sufficient budget, and respects future timestamps and interacting', () => {
  const duplicateEvents = planReviewed(
    [makeInterest({ eventIds: ['evt-1', 'evt-1'] })],
    makeContext()
  );
  assert.equal(duplicateEvents.action, LIFE_ACTIONS.IDLE);

  const lowBudget = planReviewed(
    [makeInterest()],
    makeContext({ remainingMicroCny: 500, studyCostMicroCny: 1000 })
  );
  assert.equal(lowBudget.action, LIFE_ACTIONS.DEFER);

  const futureInterest = planReviewed(
    [makeInterest({ timestamp: T0 + 50_000 })],
    makeContext({ now: T0 + 10_000 })
  );
  assert.equal(futureInterest.action, LIFE_ACTIONS.IDLE);

  const interacting = planReviewed([makeInterest()], makeContext({ interacting: true }));
  assert.equal(interacting.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(interacting.willExecute, false);
});

test('collision-free keys prevent delimiter-based domain/session collisions', () => {
  const k1 = makeCollisionFreeKey(['group_chat', 'a:b', 'c']);
  const k2 = makeCollisionFreeKey(['group_chat', 'a', 'b:c']);
  assert.notEqual(k1, k2);

  // Domain 'a:b' + session 'c' must NOT match context 'a' + 'b:c'
  const res = planReviewed(
    [makeInterest({ domain: { kind: 'group_chat', domainId: 'a:b', sessionId: 'c' } })],
    makeContext({ domain: { kind: 'group_chat', domainId: 'a', sessionId: 'b:c' } })
  );
  assert.equal(res.action, LIFE_ACTIONS.IDLE);
});
