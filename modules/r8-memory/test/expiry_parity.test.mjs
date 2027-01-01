import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeReviewed,
  createReviewedLedger,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

function makePassRow(id, ts, overrides = {}) {
  return {
    decision: 'pass',
    event: {
      version: 1,
      eventId: id,
      timestamp: ts,
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      topicKey: 'topic:long_term',
      value: 'persistent_fact',
      ...overrides,
    },
  };
}

test('repro: default createReviewedLedger matches analyzeReviewed at 30, 31, 60, and 365 days', () => {
  for (const days of [30, 31, 60, 365]) {
    const rows = [
      makePassRow(`e1_${days}`, T0 - days * DAY_MS),
      makePassRow(`e2_${days}`, T0),
    ];

    const full = analyzeReviewed(rows, T0);
    const ledger = createReviewedLedger();
    ledger.ingest(rows, T0);
    const inc = ledger.getInterests(T0);

    assert.equal(full.interests.length, 1, `analyzeReviewed should yield 1 interest at ${days}d`);
    assert.deepEqual(
      inc,
      full.interests,
      `default createReviewedLedger must match analyzeReviewed at ${days}d`,
    );
  }
});

test('distinguishes long-term facts from short-term actionable evidence, protects explicitRemember, and supports expiry + new evidence + restart + policy change', () => {
  const rows = [
    // Long-term fact (365 days apart) -> stays valid
    makePassRow('lt_1', T0 - 365 * DAY_MS, { topicKey: 'fact:origin', value: 'beijing' }),
    makePassRow('lt_2', T0, { topicKey: 'fact:origin', value: 'beijing' }),
    // Short-term actionable evidence (31 days old + today) -> old one expires under default 30d shortTermTtlMs
    makePassRow('st_old', T0 - 31 * DAY_MS, {
      topicKey: 'todo:deploy',
      value: 'restart_svc',
      ttlClass: 'short_term',
    }),
    makePassRow('st_new', T0, {
      topicKey: 'todo:deploy',
      value: 'restart_svc',
      ttlClass: 'short_term',
    }),
    // Protected explicitRemember even under finite factStaleAfterMs
    makePassRow('prot_1', T0 - 100 * DAY_MS, {
      topicKey: 'pref:allergy',
      value: 'peanuts',
      explicitRemember: true,
    }),
    makePassRow('prot_2', T0 - 90 * DAY_MS, {
      topicKey: 'pref:allergy',
      value: 'peanuts',
      explicitRemember: true,
    }),
  ];

  // 1. Default policy: long-term consolidates, short-term old expired (only 1 left -> not consolidated), protected consolidates
  const ledger = createReviewedLedger();
  ledger.ingest(rows, T0);
  const defaultInterests = ledger.getInterests(T0);
  const topics = defaultInterests.map((i) => i.topicKey).sort();
  assert.deepEqual(topics, ['fact:origin', 'pref:allergy']);

  // Same policy on analyzeReviewed matches ledger
  const fullDefault = analyzeReviewed(rows, T0);
  assert.deepEqual(defaultInterests, fullDefault.interests);

  // 2. New short-term evidence arrives after expiry -> consolidates with st_new!
  ledger.ingest(
    [
      makePassRow('st_new_2', T0 + 1000, {
        topicKey: 'todo:deploy',
        value: 'restart_svc',
        ttlClass: 'short_term',
      }),
    ],
    T0 + 1000,
  );
  assert.ok(ledger.getInterests(T0 + 1000).some((i) => i.topicKey === 'todo:deploy'));

  // 3. Restart preserves protected + long-term + short-term state; retraction removes lt_1
  const restarted = createReviewedLedger({ snapshot: ledger.snapshot() });
  restarted.retract(
    {
      eventId: 'lt_1',
      domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
      scopeId: 'scope_1',
      subjectId: 'subj_1',
      timestamp: T0 + 2000,
    },
    T0 + 2000,
  );
  assert.equal(
    restarted.getInterests(T0 + 2000).some((i) => i.topicKey === 'fact:origin'),
    false,
  );

  // 4. Policy change: even with tight finite factStaleAfterMs = 10d, protected explicitRemember is NOT lost
  const strictLedger = createReviewedLedger({
    policy: { factStaleAfterMs: 10 * DAY_MS, shortTermTtlMs: 5 * DAY_MS },
  });
  strictLedger.ingest(rows, T0);
  assert.ok(strictLedger.getInterests(T0).some((i) => i.topicKey === 'pref:allergy'));
});
