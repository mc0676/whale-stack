import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createLifeAdapter,
  createReviewedSession,
  createShadowLifecycle,
  planReviewed,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 10, 0, 0);

function makeMultiDomainInterests(n, targetIndex = n - 1) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const isTarget = i === targetIndex;
    list.push({
      domain: isTarget
        ? { kind: 'group_chat', domainId: 'target-dom', sessionId: 'target-sess' }
        : { kind: 'group_chat', domainId: `other-dom-${i % 50}`, sessionId: `other-sess-${i % 20}` },
      scopeId: isTarget ? 'target-sc' : `sc-${i % 10}`,
      subjectId: isTarget ? 'target-sub' : `sub-${i % 10}`,
      topicKey: `topic-${i}`,
      timestamp: T0 - 1000,
      eventIds: [`ev-${i}-1`, `ev-${i}-2`],
    });
  }
  return list;
}

test('finds matching domain interest at tail of 1000/5000 multi-domain interests without silent truncation', () => {
  const targetDom = { kind: 'group_chat', domainId: 'target-dom', sessionId: 'target-sess' };
  const lc = createShadowLifecycle({
    context: {
      domain: targetDom,
      scopeId: 'target-sc',
      subjectId: 'target-sub',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 300,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 5000,
      cumulativeRemainingMicroCny: 20_000,
      chatReserveMicroCny: 1000,
    },
  });

  const list1k = makeMultiDomainInterests(1000, 999);
  const res1k = lc.step(T0, { interests: list1k });
  assert.equal(res1k.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(res1k.topicId, 'topic-999');
  lc.cancel(res1k.proposalId, { now: T0 + 1 });

  const list5k = makeMultiDomainInterests(5000, 4999);
  const res5k = lc.step(T0 + 10, { interests: list5k });
  assert.equal(res5k.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(res5k.topicId, 'topic-4999');
});

test('guards against seq integer overflow in createReviewedSession', () => {
  const s = createReviewedSession();
  const snap = s.exportSnapshot();
  snap.seq = Number.MAX_SAFE_INTEGER;
  s.hydrateSnapshot(snap);

  assert.throws(
    () =>
      s.propose(
        [
          {
            domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
            scopeId: 'sc-1',
            subjectId: 'sub-1',
            topicKey: 't1',
            timestamp: T0 - 100,
            eventIds: ['e1', 'e2'],
          },
        ],
        {
          domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
          scopeId: 'sc-1',
          subjectId: 'sub-1',
          now: T0,
          allowStudy: true,
          remainingMicroCny: 5000,
          studyCostMicroCny: 300,
          interacting: false,
        }
      ),
    RangeError
  );
});

test('enforces overload failure policy when input interests exceed maxInputInterests', () => {
  const list = makeMultiDomainInterests(105, 0);
  assert.throws(
    () =>
      planReviewed(list, {
        domain: { kind: 'group_chat', domainId: 'target-dom', sessionId: 'target-sess' },
        scopeId: 'target-sc',
        subjectId: 'target-sub',
        now: T0,
        allowStudy: true,
        remainingMicroCny: 5000,
        studyCostMicroCny: 300,
        interacting: false,
        maxInputInterests: 100,
      }),
    RangeError
  );
});

test('zero background timers or computation when inactive', () => {
  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  let timerCalls = 0;
  globalThis.setTimeout = () => {
    timerCalls += 1;
    return 0;
  };
  globalThis.setInterval = () => {
    timerCalls += 1;
    return 0;
  };
  try {
    const adapter = createLifeAdapter({
      enabled: true,
      context: {
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc-1',
        subjectId: 'sub-1',
        allowStudy: true,
        studyCostMicroCny: 300,
      },
      budgetContract: { autonomous: { micro_cny: 5000 }, chatReserve: { micro_cny: 1000 } },
    });
    const res = adapter.evaluate({ now: T0, interests: [] });
    assert.equal(res.action, LIFE_ACTIONS.IDLE);
    assert.equal(res.nextWakeAt, null);
    assert.equal(timerCalls, 0);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.setInterval = origSetInterval;
  }
});
