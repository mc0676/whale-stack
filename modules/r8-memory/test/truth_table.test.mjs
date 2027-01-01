import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISTEMIC_STATUS,
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  SUGGESTION_TYPES,
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

/**
 * Independent hand-authored truth table (never invokes module logic to compute expected values).
 */
const TRUTH_TABLE = [
  {
    name: 'correction_chain_A_to_B_to_C',
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    candidates: [
      { id: 'c1', subjectId: 'u1', topicKey: 't:city', category: 'fact', value: 'A', timestamp: T0 - 3000, verified: true },
      { id: 'c2', subjectId: 'u1', topicKey: 't:city', category: 'corrected', value: 'B', timestamp: T0 - 2000, verified: true },
      { id: 'c3', subjectId: 'u1', topicKey: 't:city', category: 'corrected', value: 'C', timestamp: T0 - 1000, verified: true },
    ],
    expectedSelectedIds: ['c3'],
    expectedSelectedValues: ['C'],
  },
  {
    name: 'different_people_same_id_and_same_sentence_not_conflated',
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    candidates: [
      { id: 'shared_id', subjectId: 'alice', topicKey: 't:drink', category: 'fact', value: 'same_sentence_tea', timestamp: T0 - 2000, verified: true },
      { id: 'shared_id', subjectId: 'bob', topicKey: 't:drink', category: 'fact', value: 'same_sentence_coffee', timestamp: T0 - 1000, verified: true },
    ],
    expectedSelectedIds: ['shared_id', 'shared_id'],
    expectedSelectedValues: ['same_sentence_coffee', 'same_sentence_tea'],
  },
  {
    name: 'retracted_content_zero_residual_everywhere',
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    retractedEventIds: ['ev_secret_1'],
    candidates: [
      {
        id: 'c_sec',
        subjectId: 'u1',
        topicKey: 'SECRET_TITLE_XYZ',
        category: 'fact',
        value: 'SECRET_DETAIL_XYZ',
        quote: { eventId: 'ev_secret_1', text: 'SECRET_QUOTE_XYZ' },
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'c_ok',
        subjectId: 'u1',
        topicKey: 'safe:topic',
        category: 'fact',
        value: 'safe_val',
        timestamp: T0 - 500,
        verified: true,
      },
    ],
    expectedSelectedIds: ['c_ok'],
    expectedSelectedValues: ['safe_val'],
    forbiddenSubstrings: ['SECRET_TITLE_XYZ', 'SECRET_DETAIL_XYZ', 'SECRET_QUOTE_XYZ'],
  },
];

function verifySelectorAgainstTruthRow(selectorFn, row) {
  const candidates = row.candidates.map((c) => ({
    ...c,
    sourceDomain: row.trustedScope.sourceDomain,
    permissionScope: row.trustedScope.permissionScope,
  }));
  const res = selectorFn({
    asOf: T0,
    trustedScope: row.trustedScope,
    retractedEventIds: row.retractedEventIds || [],
    byteBudget: 4096,
    candidates,
  });

  assert.deepEqual(
    res.selected.map((s) => s.id),
    row.expectedSelectedIds,
    `Truth table mismatch on selectedIds for ${row.name}`,
  );
  assert.deepEqual(
    res.selected.map((s) => s.value),
    row.expectedSelectedValues,
    `Truth table mismatch on selectedValues for ${row.name}`,
  );
  if (row.forbiddenSubstrings) {
    const dumped = JSON.stringify(res);
    for (const token of row.forbiddenSubstrings) {
      assert.equal(dumped.includes(token), false, `Residual retracted token ${token} found`);
    }
  }
}

test('truth table: correction chain A->B->C, different people same id/sentence, and zero retracted residual', () => {
  for (const row of TRUTH_TABLE) {
    verifySelectorAgainstTruthRow(selectMemorySuggestions, row);
  }
});

test('mutant check: deliberately buggy selector fails truth table assertions', () => {
  // Deliberately buggy copy that skips retracted filtering and fails correction chains
  const buggyMutantSelector = (input) => ({
    selected: input.candidates.map((c) => ({ id: c.id, value: c.value })),
    omitted: [],
  });

  for (const row of TRUTH_TABLE) {
    assert.throws(() => verifySelectorAgainstTruthRow(buggyMutantSelector, row));
  }
});

test('truth table: multi-evidence partial retraction, explicit forget vs remember conflict, old-version retraction, and incremental vs from-scratch', () => {
  // 1. Multi-evidence (3 items), retract only 1 -> remaining 2 consolidate without retracted id
  const partialRes = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e1', timestamp: T0 - 3000, subjectId: 'u1', topicKey: 't:x', value: 'v' },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e2', timestamp: T0 - 2000, subjectId: 'u1', topicKey: 't:x', value: 'v' },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e3', timestamp: T0 - 1000, subjectId: 'u1', topicKey: 't:x', value: 'v' },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e_ret', timestamp: T0 - 500, kind: 'retraction', retractsEventId: 'e1' },
    ],
  });
  assert.equal(partialRes.suggestions.length, 1);
  assert.equal(partialRes.suggestions[0].type, SUGGESTION_TYPES.CONSOLIDATION);
  assert.deepEqual(partialRes.suggestions[0].evidenceEventIds, ['e2', 'e3']);

  // 2. Explicit forget (retraction) vs explicitRemember conflict -> flags review, never silent delete
  const forgetVsRemember = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_pin',
        sourceDomain: 'd',
        permissionScope: 's',
        subjectId: 'u1',
        topicKey: 'pref:pin',
        value: 'keep_me',
        explicitRemember: true,
        createdAt: T0 - 40 * DAY_MS,
        lastVerifiedAt: T0 - 40 * DAY_MS,
        evidenceEventIds: ['e_pin'],
      },
    ],
    evidence: [
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e_forget_pin', timestamp: T0 - 100, kind: 'retraction', retractsEventId: 'e_pin' },
    ],
  });
  assert.equal(forgetVsRemember.suggestions.length, 1);
  assert.equal(forgetVsRemember.suggestions[0].action, 'review_retracted_protected_memory');
  assert.equal(forgetVsRemember.suggestions[0].requiresReview, true);

  // 3. Retracting old version e_v1 does not invalidate newer e_v2
  const retractOldVer = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e_v1', timestamp: T0 - 3000, subjectId: 'u1', topicKey: 't:ver', value: 'old_secret' },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e_v2', timestamp: T0 - 2000, subjectId: 'u1', topicKey: 't:ver', value: 'new_val', supersedesEventId: 'e_v1', explicitRemember: true },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'e_ret_v1', timestamp: T0 - 1000, kind: 'retraction', retractsEventId: 'e_v1' },
    ],
  });
  assert.equal(retractOldVer.suggestions.length, 1);
  assert.equal(retractOldVer.suggestions[0].value, 'new_val');
  assert.equal(JSON.stringify(retractOldVer).includes('old_secret'), false);

  // 4. Different people same sentence in person_impression do not conflate into fact
  const sameSentenceDiffPeople = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      { sourceDomain: 'd', permissionScope: 's', eventId: 'p_a', timestamp: T0 - 2000, subjectId: 'alice', impressionTrait: 'habit:tea', value: 'same_sentence' },
      { sourceDomain: 'd', permissionScope: 's', eventId: 'p_b', timestamp: T0 - 1000, subjectId: 'bob', impressionTrait: 'habit:tea', value: 'same_sentence' },
    ],
  });
  assert.equal(sameSentenceDiffPeople.suggestions.length, 2);
  assert.ok(sameSentenceDiffPeople.suggestions.every((s) => s.epistemicStatus === EPISTEMIC_STATUS.SPECULATION));

  // 5. Incremental restore vs from-scratch parity + zero residual retracted content
  const rows = [
    { decision: 'pass', event: { version: 1, eventId: 'r1', timestamp: T0 - 4000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:ok', value: 'ok' } },
    { decision: 'pass', event: { version: 1, eventId: 'r2', timestamp: T0 - 3000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:ok', value: 'ok' } },
    { decision: 'pass', event: { version: 1, eventId: 'r_ret_1', timestamp: T0 - 2000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 'SECRET_RET_TOPIC', value: 'SECRET_RET_VAL' } },
    { decision: 'pass', event: { version: 1, eventId: 'r_ret_2', timestamp: T0 - 1000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 'SECRET_RET_TOPIC', value: 'SECRET_RET_VAL' } },
  ];
  let ledger = createReviewedLedger();
  ledger.ingest(rows.slice(0, 2), T0 - 2500);
  ledger = createReviewedLedger({ snapshot: ledger.snapshot() });
  ledger.ingest(rows.slice(2), T0 - 500);
  ledger.retract(
    [
      { eventId: 'r_ret_1', domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', timestamp: T0 },
      { eventId: 'r_ret_2', domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', timestamp: T0 },
    ],
    T0,
  );
  const fromScratch = analyzeReviewed(rows.slice(0, 2), T0).interests;
  assert.deepEqual(ledger.getInterests(T0), fromScratch);
  assert.equal(JSON.stringify(ledger.snapshot()).includes('SECRET_RET_TOPIC'), false);
  assert.equal(JSON.stringify(ledger.snapshot()).includes('SECRET_RET_VAL'), false);
});
