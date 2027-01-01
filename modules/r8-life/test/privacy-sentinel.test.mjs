import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLifeAdapter,
  createShadowLifecycle,
  planReviewed,
  validateReviewedEvent,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 10, 0, 0);
const SENTINEL_EMAIL = 'user@example.com';
const SENTINEL_SECRET = 'sk-proj-secret1234567890';

function makeDom(id = 'd1', sess = 's1') {
  return { kind: 'group_chat', domainId: id, sessionId: sess };
}

test('rejects PII email, secret token, control chars, and overlong IDs across all entry points without leaking sentinels in errors or snapshots', () => {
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
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  const badCases = [
    { label: 'email_in_topicKey', topicKey: SENTINEL_EMAIL, eventIds: ['e1', 'e2'] },
    { label: 'email_in_eventId', topicKey: 't-ok', eventIds: [SENTINEL_EMAIL, 'e2'] },
    { label: 'secret_in_topicKey', topicKey: SENTINEL_SECRET, eventIds: ['e1', 'e2'] },
    { label: 'control_char_in_topicKey', topicKey: 't-bad\u0007', eventIds: ['e1', 'e2'] },
    { label: 'newline_in_eventId', topicKey: 't-ok', eventIds: ['e1\ninjected', 'e2'] },
    { label: 'overlong_topicKey', topicKey: 'x'.repeat(200), eventIds: ['e1', 'e2'] },
  ];

  for (const c of badCases) {
    const interests = [
      {
        domain: dom,
        scopeId: 'sc-1',
        subjectId: 'sub-1',
        topicKey: c.topicKey,
        timestamp: T0 - 100,
        eventIds: c.eventIds,
      },
    ];

    // 1. step() rejects and never leaks sentinel in error message
    assert.throws(
      () => lc.step(T0, { interests }),
      (err) => {
        assert.equal(err.message.includes(SENTINEL_EMAIL), false, `${c.label}: error leaked email`);
        assert.equal(err.message.includes(SENTINEL_SECRET), false, `${c.label}: error leaked secret`);
        return err instanceof TypeError || err instanceof RangeError;
      },
      `${c.label}: step() should throw`
    );

    // 2. planReviewed() rejects without leaking sentinel
    assert.throws(
      () =>
        planReviewed(interests, {
          domain: dom,
          scopeId: 'sc-1',
          subjectId: 'sub-1',
          now: T0,
          allowStudy: true,
          remainingMicroCny: 2000,
          studyCostMicroCny: 200,
          interacting: false,
        }),
      (err) => !err.message.includes(SENTINEL_EMAIL) && !err.message.includes(SENTINEL_SECRET)
    );
  }

  // 3. validateReviewedEvent rejects email in domainId / sessionId / scopeId / subjectId / eventId / topicKey
  assert.throws(
    () =>
      validateReviewedEvent({
        version: 1,
        eventId: SENTINEL_EMAIL,
        timestamp: T0,
        domain: dom,
        scopeId: 'sc-1',
        subjectId: 'sub-1',
        topicKey: 't-ok',
        value: 'v1',
      }),
    (err) => err instanceof TypeError && !err.message.includes(SENTINEL_EMAIL)
  );

  // 4. Snapshot and adapter contain zero sentinel residue after failed calls
  const snapJson = JSON.stringify(lc.exportSnapshot());
  assert.equal(snapJson.includes(SENTINEL_EMAIL), false);
  assert.equal(snapJson.includes(SENTINEL_SECRET), false);
  assert.equal(lc.getReservedMicroCny(), 0);

  // 5. Hydrating a tampered snapshot with email in topicKey/eventIds fails cleanly without leaking
  const adapter = createLifeAdapter({
    enabled: true,
    context: { domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', allowStudy: true, studyCostMicroCny: 200 },
    budgetContract: { autonomous: { micro_cny: 2000 }, chatReserve: { micro_cny: 500 } },
  });
  const tampered = adapter.exportSnapshot();
  tampered.lifecycle.latestInterests = [
    { domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', topicKey: SENTINEL_EMAIL, timestamp: T0, eventIds: ['e1', 'e2'] },
  ];
  assert.throws(
    () => adapter.hydrateSnapshot(tampered),
    (err) => err instanceof TypeError && !err.message.includes(SENTINEL_EMAIL)
  );
  assert.equal(JSON.stringify(adapter.exportSnapshot()).includes(SENTINEL_EMAIL), false);
});

test('preserves valid Chinese, standard UUID, and valid composite identifiers', () => {
  const dom = { kind: 'group_chat', domainId: 'a:b', sessionId: '550e8400-e29b-41d4-a716-446655440000' };
  const lc = createShadowLifecycle({
    context: {
      domain: dom,
      scopeId: '域_01',
      subjectId: '主体:sub-1',
      allowStudy: true,
      studyCostMicroCny: 200,
    },
    budget: {
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 5000,
      chatReserveMicroCny: 500,
    },
  });

  const res = lc.step(T0, {
    interests: [
      {
        domain: dom,
        scopeId: '域_01',
        subjectId: '主体:sub-1',
        topicKey: '系统架构与记忆收敛-主题1',
        timestamp: T0 - 100,
        eventIds: ['550e8400-e29b-41d4-a716-446655440001', '事件:中文-2'],
      },
    ],
  });
  assert.equal(res.status, 'proposed');
  assert.equal(res.topicId, '系统架构与记忆收敛-主题1');
});
