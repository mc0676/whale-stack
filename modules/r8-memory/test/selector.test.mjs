import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SELECTOR_CATEGORIES,
  selectMemorySuggestions,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

function makeCandidate(overrides = {}) {
  return {
    id: 'c_1',
    sourceDomain: 'dom_A',
    permissionScope: 'scope:A',
    subjectId: 'subj_1',
    topicKey: 'topic:general',
    category: SELECTOR_CATEGORIES.FACT,
    value: 'detail_value',
    timestamp: T0 - 1000,
    verified: true,
    ...overrides,
  };
}

test('strictly enforces UTF-8 byte budget (CJK multi-byte) and keeps quotes intact', () => {
  const quoteText = '这是一段包含多字节UTF-8字符的完整引用，绝不能在中间被截断！';
  const candidates = [
    makeCandidate({
      id: 'c_core_1',
      category: SELECTOR_CATEGORIES.EXPLICIT_REMEMBER,
      topicKey: 'topic:deploy',
      value: '必须保留完整引用',
      quote: { eventId: 'e1', text: quoteText },
      timestamp: T0 - 500,
    }),
    makeCandidate({
      id: 'c_core_2',
      category: SELECTOR_CATEGORIES.FACT,
      topicKey: 'topic:extra',
      value: '超预算的补充细节'.repeat(20),
      quote: { eventId: 'e2', text: '另一段很长的完整引用'.repeat(15) },
      timestamp: T0 - 1000,
    }),
  ];

  const budget = 512;
  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    query: { topicKeys: ['topic:deploy', 'topic:extra'] },
    byteBudget: budget,
    candidates,
  });

  assert.equal(res.advisoryOnly, true);
  assert.equal(res.mutatesInjection, false);
  assert.equal(res.mutatesWeights, false);
  assert.ok(res.usedBytes <= budget);
  assert.equal(Buffer.byteLength(JSON.stringify(res.selected), 'utf8'), res.usedBytes);
  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].quote.text, quoteText);
  assert.ok(res.omitted.some((o) => o.id === 'c_core_2' && o.reason === 'byte_budget_exceeded'));
});

test('prevents high-frequency chatter from drowning core details under 2K budget', () => {
  const candidates = [];
  for (let i = 0; i < 60; i++) {
    candidates.push(
      makeCandidate({
        id: `chatter_${i}`,
        topicKey: `chatter:topic_${i}`,
        category: SELECTOR_CATEGORIES.SPECULATION,
        isChatter: true,
        frequency: 50,
        value: `水话_${i}_日常闲聊内容`,
        timestamp: T0 - i * 10, // very recent!
      }),
    );
  }
  candidates.push(
    makeCandidate({
      id: 'core_explicit',
      category: SELECTOR_CATEGORIES.EXPLICIT_REMEMBER,
      topicKey: 'topic:db_migration',
      value: 'migrate_v3_first',
      timestamp: T0 - 2 * DAY_MS,
    }),
    makeCandidate({
      id: 'core_todo',
      category: SELECTOR_CATEGORIES.OPEN_TODO,
      topicKey: 'topic:db_migration',
      value: 'verify_backup_before_run',
      timestamp: T0 - 1 * DAY_MS,
    }),
    makeCandidate({
      id: 'core_corrected',
      category: SELECTOR_CATEGORIES.CORRECTED,
      topicKey: 'topic:port',
      value: 'use_port_8443_not_8080',
      timestamp: T0 - 3 * DAY_MS,
    }),
  );

  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    query: { topicKeys: ['topic:db_migration', 'topic:port'] },
    byteBudget: 2048,
    candidates,
  });

  const selectedIds = new Set(res.selected.map((s) => s.id));
  assert.ok(selectedIds.has('core_explicit'));
  assert.ok(selectedIds.has('core_todo'));
  assert.ok(selectedIds.has('core_corrected'));
  assert.ok(res.stats.chatterSuppressed > 0);
  assert.ok(res.usedBytes <= 2048);
});

test('blocks retracted, unverified, future, and non-current-domain items', () => {
  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    byteBudget: 4096,
    candidates: [
      makeCandidate({ id: 'ok_1', value: 'valid_fact' }),
      makeCandidate({ id: 'ret_1', retracted: true, value: 'secret_retracted' }),
      makeCandidate({ id: 'other_dom', sourceDomain: 'dom_B', value: 'secret_dom_B' }),
      makeCandidate({ id: 'other_scope', permissionScope: 'scope:B', value: 'secret_scope_B' }),
      makeCandidate({ id: 'future_1', timestamp: T0 + 1000, value: 'secret_future' }),
      makeCandidate({ id: 'unverified_1', verified: false, value: 'unverified_claim' }),
    ],
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'ok_1');
  assert.equal(res.stats.crossDomainLeaked, 0);
  assert.equal(res.stats.crossDomainBlocked, 2);
  assert.equal(res.stats.retractedBlocked, 1);
});

test('simulates A -> B -> A, multi-window, cross-day, owner vs group same-name, and 2K/4K/8K comparison', () => {
  const sharedDataset = [
    // Domain A (private owner) across multiple days & windows
    makeCandidate({
      id: 'a_day1_explicit',
      sourceDomain: 'private:owner',
      permissionScope: 'scope:private:owner',
      subjectId: 'same_name',
      topicKey: 'topic:auth',
      category: SELECTOR_CATEGORIES.EXPLICIT_REMEMBER,
      value: 'owner_token_policy',
      timestamp: T0 - 5 * DAY_MS,
    }),
    makeCandidate({
      id: 'a_day3_todo',
      sourceDomain: 'private:owner',
      permissionScope: 'scope:private:owner',
      subjectId: 'same_name',
      topicKey: 'topic:auth',
      category: SELECTOR_CATEGORIES.OPEN_TODO,
      value: 'rotate_key_friday',
      timestamp: T0 - 2 * DAY_MS,
    }),
    makeCandidate({
      id: 'a_recent_fact',
      sourceDomain: 'private:owner',
      permissionScope: 'scope:private:owner',
      subjectId: 'same_name',
      topicKey: 'topic:auth',
      category: SELECTOR_CATEGORIES.FACT,
      value: 'mfa_enabled',
      timestamp: T0 - 60_000,
    }),
    // Duplicate of a_recent_fact
    makeCandidate({
      id: 'a_recent_fact_dup',
      sourceDomain: 'private:owner',
      permissionScope: 'scope:private:owner',
      subjectId: 'same_name',
      topicKey: 'topic:auth',
      category: SELECTOR_CATEGORIES.FACT,
      value: 'mfa_enabled',
      timestamp: T0 - 30_000,
    }),
    // Extra padding facts to test 2K vs 4K vs 8K scaling
    ...Array.from({ length: 20 }, (_, i) =>
      makeCandidate({
        id: `a_extra_${i}`,
        sourceDomain: 'private:owner',
        permissionScope: 'scope:private:owner',
        subjectId: 'same_name',
        topicKey: `topic:extra_${i}`,
        category: SELECTOR_CATEGORIES.FACT,
        value: `extra_detail_${i}_` + 'x'.repeat(180),
        timestamp: T0 - (i + 1) * 3600_000,
      }),
    ),
    // Domain B (group chat with same subjectId 'same_name')
    makeCandidate({
      id: 'b_group_fact',
      sourceDomain: 'group:g1',
      permissionScope: 'scope:group:g1',
      subjectId: 'same_name',
      topicKey: 'topic:auth',
      category: SELECTOR_CATEGORIES.FACT,
      value: 'group_public_note',
      timestamp: T0 - 10_000,
    }),
  ];

  // Window 1: A
  const winA1 = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'private:owner', permissionScope: 'scope:private:owner' },
    query: { topicKeys: ['topic:auth'], subjectIds: ['same_name'] },
    byteBudget: 2048,
    candidates: sharedDataset,
  });
  // Window 2: B
  const winB = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'group:g1', permissionScope: 'scope:group:g1' },
    query: { topicKeys: ['topic:auth'], subjectIds: ['same_name'] },
    byteBudget: 2048,
    candidates: sharedDataset,
  });
  // Window 3: back to A (A -> B -> A continuity)
  const winA2 = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'private:owner', permissionScope: 'scope:private:owner' },
    query: { topicKeys: ['topic:auth'], subjectIds: ['same_name'] },
    byteBudget: 2048,
    candidates: sharedDataset,
  });

  assert.deepEqual(winA1.selected, winA2.selected);
  assert.equal(winA1.stats.crossDomainLeaked, 0);
  assert.equal(winB.stats.crossDomainLeaked, 0);
  assert.equal(winB.selected.length, 1);
  assert.equal(winB.selected[0].id, 'b_group_fact');
  assert.ok(winA1.stats.duplicateRate > 0);

  // 2K vs 4K vs 8K comparison
  const res2k = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'private:owner', permissionScope: 'scope:private:owner' },
    query: { topicKeys: ['topic:auth'] },
    byteBudget: 2048,
    candidates: sharedDataset,
  });
  const res4k = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'private:owner', permissionScope: 'scope:private:owner' },
    query: { topicKeys: ['topic:auth'] },
    byteBudget: 4096,
    candidates: sharedDataset,
  });
  const res8k = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'private:owner', permissionScope: 'scope:private:owner' },
    query: { topicKeys: ['topic:auth'] },
    byteBudget: 8192,
    candidates: sharedDataset,
  });

  assert.ok(res2k.usedBytes <= 2048);
  assert.ok(res4k.usedBytes <= 4096);
  assert.ok(res8k.usedBytes <= 8192);
  assert.ok(res2k.stats.coverageRate <= res4k.stats.coverageRate);
  assert.ok(res4k.stats.coverageRate <= res8k.stats.coverageRate);
});

test('counterexamples: zero byteBudget, correction supersedes old fact, retractedEventIds, and frozen input', () => {
  const zeroRes = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_A', permissionScope: 'scope:A' },
    byteBudget: 0,
    candidates: [makeCandidate({ id: 'c1', value: 'v1' })],
  });
  assert.equal(zeroRes.selected.length, 0);
  assert.equal(zeroRes.usedBytes, 0);

  const candidates = Object.freeze([
    Object.freeze(
      makeCandidate({
        id: 'old_wrong_fact',
        category: SELECTOR_CATEGORIES.FACT,
        topicKey: 'topic:port',
        value: '8080',
        timestamp: T0 - 5000,
      }),
    ),
    Object.freeze(
      makeCandidate({
        id: 'new_correction',
        category: SELECTOR_CATEGORIES.CORRECTED,
        topicKey: 'topic:port',
        value: '8443',
        timestamp: T0 - 1000,
      }),
    ),
    Object.freeze(
      makeCandidate({
        id: 'quoted_retracted',
        category: SELECTOR_CATEGORIES.FACT,
        topicKey: 'topic:secret',
        value: 'do_not_show',
        quote: Object.freeze({ eventId: 'ev_retracted_99', text: 'retracted quote' }),
        timestamp: T0 - 500,
      }),
    ),
  ]);

  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: Object.freeze({ sourceDomain: 'dom_A', permissionScope: 'scope:A' }),
    retractedEventIds: ['ev_retracted_99'],
    byteBudget: 4096,
    candidates,
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'new_correction');
  assert.ok(res.omitted.some((o) => o.id === 'old_wrong_fact' && o.reason === 'outdated'));
  assert.ok(res.omitted.some((o) => o.id === 'quoted_retracted' && o.reason === 'retracted'));
});
