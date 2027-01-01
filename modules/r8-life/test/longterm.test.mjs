import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createShadowLifecycle,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 8, 0, 0);

function makePrivateDomain(id = 'p1', sessionId = 's1') {
  return { kind: 'private_chat', domainId: id, sessionId };
}

function makeGroupDomain(id = 'g1', sessionId = 's1') {
  return { kind: 'group_chat', domainId: id, sessionId };
}

function makeInterest(topicKey, ts, eventIds, domain = makePrivateDomain()) {
  return { domain, scopeId: 'sc-1', subjectId: 'sub-1', topicKey, timestamp: ts, eventIds };
}

test('natural interest decay stops old topic after half-life threshold without hardcoding', () => {
  const lc = createShadowLifecycle({
    context: {
      domain: makePrivateDomain(),
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 300,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 3000,
      cumulativeRemainingMicroCny: 10_000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: {
      interestMaxAgeMs: 30 * 24 * 3600_000,
      interestHalfLifeMs: 24 * 3600_000,
      minInterestScore: 0.3,
    },
  });

  lc.setReviewedInterests([makeInterest('topic-decay', T0, ['e1', 'e2'])]);
  const fresh = lc.step(T0 + 1000);
  assert.equal(fresh.action, LIFE_ACTIONS.CONTINUE_STUDY);
  lc.cancel(fresh.proposalId, { now: T0 + 1100 });

  // After 3 half-lives (72h), score = 1.0 * 0.125 = 0.125 < 0.3 -> stops studying
  const decayed = lc.step(T0 + 72 * 3600_000);
  assert.notEqual(decayed.action, LIFE_ACTIONS.CONTINUE_STUDY);
});

test('user marking topic resolved/not-interested stops old topic until >=2 independent new events arrive', () => {
  const dom = makePrivateDomain();
  const lc = createShadowLifecycle({
    context: {
      domain: dom,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 300,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 3000,
      cumulativeRemainingMicroCny: 10_000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: {
      cooldownMs: 1000,
      dedupeWindowMs: 1000,
    },
  });

  lc.setReviewedInterests([makeInterest('topic-old', T0, ['e1', 'e2'], dom)]);
  const p1 = lc.step(T0 + 100);
  assert.equal(p1.action, LIFE_ACTIONS.CONTINUE_STUDY);
  lc.cancel(p1.proposalId, { now: T0 + 200 });

  // User marks topic resolved/not interested
  lc.markTopicFeedback({
    domain: dom,
    scopeId: 'sc-1',
    subjectId: 'sub-1',
    topicKey: 'topic-old',
    kind: 'not_interested',
    now: T0 + 300,
  });

  // Old events or single new event cannot revive it
  lc.setReviewedInterests([makeInterest('topic-old', T0 + 500, ['e1', 'e2', 'e3'], dom)]);
  const blocked = lc.step(T0 + 2000);
  assert.notEqual(blocked.action, LIFE_ACTIONS.CONTINUE_STUDY);

  // Two independent new events after dismissal allow reconsideration
  lc.setReviewedInterests([makeInterest('topic-old', T0 + 3000, ['e3', 'e4'], dom)]);
  const revived = lc.step(T0 + 3500);
  assert.equal(revived.action, LIFE_ACTIONS.CONTINUE_STUDY);
});

test('private share suggestion only triggers in trusted authorized private_chat with cooldown, never in group_chat or untrusted private_chat', () => {
  const priv = makePrivateDomain('p-trust', 's-trust');
  const grp = makeGroupDomain('g-1', 's-g1');

  // 1. Group chat cannot suggest private share
  const lcGroup = createShadowLifecycle({
    context: {
      domain: grp,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: false,
      allowPrivateShare: true,
      trustedSubject: true,
      interacting: false,
      studyCostMicroCny: 0,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });
  lcGroup.setReviewedInterests([
    { ...makeInterest('t-share', T0, ['s1', 's2'], grp), shareWorthy: true },
  ]);
  const gRes = lcGroup.step(T0 + 100);
  assert.notEqual(gRes.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);

  // 2. Untrusted or unauthorized private chat cannot suggest private share
  const lcUntrusted = createShadowLifecycle({
    context: {
      domain: priv,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: false,
      allowPrivateShare: true,
      trustedSubject: false,
      interacting: false,
      studyCostMicroCny: 0,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });
  lcUntrusted.setReviewedInterests([
    { ...makeInterest('t-share', T0, ['s1', 's2'], priv), shareWorthy: true },
  ]);
  const uRes = lcUntrusted.step(T0 + 100);
  assert.notEqual(uRes.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);

  // 3. Trusted + authorized private_chat suggests private share once, then cooldown blocks repeat
  const lcTrusted = createShadowLifecycle({
    context: {
      domain: priv,
      scopeId: 'sc-1',
      subjectId: 'sub-1',
      allowStudy: false,
      allowPrivateShare: true,
      trustedSubject: true,
      interacting: false,
      studyCostMicroCny: 0,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
    sessionOptions: {
      cooldownMs: 60_000,
    },
  });
  lcTrusted.setReviewedInterests([
    { ...makeInterest('t-share', T0, ['s1', 's2'], priv), shareWorthy: true },
  ]);
  const s1 = lcTrusted.step(T0 + 100);
  assert.equal(s1.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.equal(s1.executeSend, false);
  assert.equal(s1.willExecute, false);

  const s2 = lcTrusted.step(T0 + 200);
  assert.notEqual(s2.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
});

test('energy affects rest/priority and private chat interaction does not leak across partitions', () => {
  const privA = makePrivateDomain('pA', 'sA');
  const privB = makePrivateDomain('pB', 'sB');
  const lc = createShadowLifecycle({
    context: {
      domain: privA,
      scopeId: 'sc-a',
      subjectId: 'sub-a',
      allowStudy: true,
      interacting: true,
      energy: 80,
      studyCostMicroCny: 300,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 3000,
      cumulativeRemainingMicroCny: 10_000,
      chatReserveMicroCny: 500,
    },
  });

  // Partition A is interacting -> respond_user
  const rA = lc.step(T0 + 100);
  assert.equal(rA.action, LIFE_ACTIONS.RESPOND_USER);

  // Switch to Partition B (not interacting, low energy) -> REST, no leak from A's interaction
  lc.setContext({
    domain: privB,
    scopeId: 'sc-b',
    subjectId: 'sub-b',
    allowStudy: true,
    interacting: false,
    energy: 15,
    studyCostMicroCny: 300,
  });
  const rB = lc.step(T0 + 200);
  assert.equal(rB.action, LIFE_ACTIONS.REST);
});
