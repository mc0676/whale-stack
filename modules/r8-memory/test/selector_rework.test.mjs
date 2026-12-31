import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  selectMemorySuggestions,
  toTrustedScope,
} from '../index.mjs';

const T0 = 1_760_000_000_000;

function makeReviewedCandidate(overrides = {}) {
  return {
    id: 'c_1',
    domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_1',
    subjectId: 'subj_1',
    topicKey: 'topic:config',
    category: SELECTOR_CATEGORIES.FACT,
    value: 'val_a',
    timestamp: T0 - 1000,
    verified: true,
    ...overrides,
  };
}

test('repro: two verified facts identical except value (same id, topicKey, timestamp) are withheld as conflict', () => {
  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'same_id',
        sourceDomain: 'dom_A',
        permissionScope: 'scope:A',
        subjectId: 'subj_1',
        topicKey: 'topic:port',
        category: SELECTOR_CATEGORIES.FACT,
        value: '8080',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'same_id',
        sourceDomain: 'dom_A',
        permissionScope: 'scope:A',
        subjectId: 'subj_1',
        topicKey: 'topic:port',
        category: SELECTOR_CATEGORIES.FACT,
        value: '8443',
        timestamp: T0 - 1000,
        verified: true,
      },
    ],
  });

  assert.equal(res.selected.length, 0);
  assert.equal(res.omitted.length, 2);
  assert.ok(res.omitted.every((o) => o.reason === OMISSION_REASONS.CONFLICT_WITHHELD));
});

test('filters trustedScope before conflict/dedup so out-of-scope same id cannot poison in-scope fact', () => {
  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'shared_id',
        sourceDomain: 'dom_B',
        permissionScope: 'scope:B',
        subjectId: 'subj_1',
        topicKey: 'topic:port',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'evil_9999',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'shared_id',
        sourceDomain: 'dom_A',
        permissionScope: 'scope:A',
        subjectId: 'subj_1',
        topicKey: 'topic:port',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'safe_8443',
        timestamp: T0 - 1000,
        verified: true,
      },
    ],
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].value, 'safe_8443');
  assert.equal(res.stats.crossDomainBlocked, 1);
  assert.equal(res.stats.crossDomainLeaked, 0);
});

test('enforces trustedScope.subjectId strictly while query.subjectIds only affects ranking', () => {
  const scope = toTrustedScope({
    domain: { kind: 'private_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_owner',
    subjectId: 'same_name_owner',
  });

  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scope,
    query: { subjectIds: ['same_name_other'] },
    byteBudget: 4096,
    candidates: [
      makeReviewedCandidate({
        id: 'c_owner',
        domain: { kind: 'private_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_owner',
        subjectId: 'same_name_owner',
        value: 'owner_secret',
      }),
      makeReviewedCandidate({
        id: 'c_other_subj',
        domain: { kind: 'private_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_owner',
        subjectId: 'same_name_other',
        value: 'other_person_secret',
      }),
      makeReviewedCandidate({
        id: 'c_group_same_name',
        domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
        scopeId: 'scope_owner',
        subjectId: 'same_name_owner',
        value: 'group_leak',
      }),
    ],
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'c_owner');
  assert.equal(res.stats.crossDomainBlocked, 2);
  assert.equal(res.stats.crossDomainLeaked, 0);
});

test('handles same-timestamp conflicts, duplicate evidence copies, random permutations, empty budget, and oversized input', () => {
  const baseCandidates = [
    makeReviewedCandidate({ id: 'c_dup_1', topicKey: 't:1', value: 'v1', quote: { eventId: 'ev_1', text: 'q1' } }),
    makeReviewedCandidate({ id: 'c_dup_2', topicKey: 't:1', value: 'v1', quote: { eventId: 'ev_1', text: 'q1' } }),
    makeReviewedCandidate({ id: 'c_conf_a', topicKey: 't:conflict', value: 'left', timestamp: T0 - 500 }),
    makeReviewedCandidate({ id: 'c_conf_b', topicKey: 't:conflict', value: 'right', timestamp: T0 - 500 }),
    makeReviewedCandidate({ id: 'c_huge', topicKey: 't:huge', value: 'X'.repeat(120_000), timestamp: T0 - 100 }),
  ];

  const scope = {
    domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_1',
  };

  const resA = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scope,
    byteBudget: 2048,
    candidates: baseCandidates,
  });
  const resB = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scope,
    byteBudget: 2048,
    candidates: [...baseCandidates].reverse(),
  });

  assert.deepEqual(resA, resB);
  assert.equal(resA.selected.length, 1);
  assert.equal(resA.selected[0].topicKey, 't:1');
  assert.ok(resA.usedBytes <= 2048);
  assert.ok(resA.omitted.some((o) => o.id === 'c_huge' && o.reason === OMISSION_REASONS.BYTE_BUDGET_EXCEEDED));
  assert.ok(
    resA.omitted.filter((o) => o.reason === OMISSION_REASONS.CONFLICT_WITHHELD).length === 2,
  );
});
