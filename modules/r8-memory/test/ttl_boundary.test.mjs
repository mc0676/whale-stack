import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

function makeEvent(id, ts, overrides = {}) {
  return {
    version: 1,
    eventId: id,
    timestamp: ts,
    domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_1',
    subjectId: 'subj_1',
    topicKey: 'topic:x',
    value: 'val_x',
    ...overrides,
  };
}

test('repro: misplaced row.ttlClass, unknown enum, and conflicting ttlClass never silently upgrade to long_term', () => {
  const badRows = [
    // Misplaced ttlClass on row top-level instead of row.event.ttlClass
    { decision: 'pass', ttlClass: 'short_term', event: makeEvent('e_misplaced_1', T0 - 40 * DAY_MS) },
    { decision: 'pass', ttlClass: 'short_term', event: makeEvent('e_misplaced_2', T0) },
    // Conflicting row.ttlClass vs row.event.ttlClass
    {
      decision: 'pass',
      ttlClass: 'short_term',
      event: makeEvent('e_conflict_1', T0 - 1000, { topicKey: 't:conf', ttlClass: 'long_term' }),
    },
    {
      decision: 'pass',
      ttlClass: 'short_term',
      event: makeEvent('e_conflict_2', T0, { topicKey: 't:conf', ttlClass: 'long_term' }),
    },
    // Unknown ttlClass enum
    {
      decision: 'pass',
      event: makeEvent('e_unknown_1', T0 - 1000, { topicKey: 't:unk', ttlClass: 'forever' }),
    },
    {
      decision: 'pass',
      event: makeEvent('e_unknown_2', T0, { topicKey: 't:unk', ttlClass: 'forever' }),
    },
    // Conflicting ttlClass='long_term' with ephemeral=true
    {
      decision: 'pass',
      event: makeEvent('e_eph_conf_1', T0 - 1000, { topicKey: 't:eph', ttlClass: 'long_term', ephemeral: true }),
    },
    {
      decision: 'pass',
      event: makeEvent('e_eph_conf_2', T0, { topicKey: 't:eph', ttlClass: 'long_term', ephemeral: true }),
    },
  ];

  const full = analyzeReviewed(badRows, T0);
  assert.equal(full.interests.length, 0);
  assert.equal(full.diagnostics.rejectedReviewed.length, badRows.length);
  assert.ok(full.diagnostics.rejectedReviewed.some((r) => r.reason === 'misplaced_ttlClass_on_row'));
  assert.ok(full.diagnostics.rejectedReviewed.some((r) => r.reason === 'conflicting_ttlClass'));
  assert.ok(full.diagnostics.rejectedReviewed.some((r) => r.reason === 'invalid_ttlClass'));

  const ledger = createReviewedLedger();
  const inc = ledger.ingest(badRows, T0);
  assert.equal(inc.interests.length, 0);
  assert.equal(inc.diagnostics.rejectedReviewed.length, badRows.length);

  // Selector also rejects unknown/conflicting ttlClass
  const sel = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_1', permissionScope: 'scope_1' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'sel_unk',
        sourceDomain: 'dom_1',
        permissionScope: 'scope_1',
        subjectId: 'u1',
        topicKey: 't:1',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'v1',
        timestamp: T0 - 1000,
        ttlClass: 'permanent_magic',
        verified: true,
      },
      {
        id: 'sel_conf',
        sourceDomain: 'dom_1',
        permissionScope: 'scope_1',
        subjectId: 'u1',
        topicKey: 't:2',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'v2',
        timestamp: T0 - 1000,
        ttlClass: 'long_term',
        ephemeral: true,
        verified: true,
      },
    ],
  });
  assert.equal(sel.selected.length, 0);
  assert.equal(
    sel.omitted.filter((o) => o.reason === OMISSION_REASONS.INVALID_CANDIDATE).length,
    2,
  );
});

test('short-term evidence expiry does not delete long-term facts across restart, incremental, full-batch, and selector', () => {
  const rows = [
    // Long-term fact on topic:shared (40d old + today)
    { decision: 'pass', event: makeEvent('lt_1', T0 - 40 * DAY_MS, { topicKey: 'topic:shared', value: 'v_ok' }) },
    { decision: 'pass', event: makeEvent('lt_2', T0 - 1000, { topicKey: 'topic:shared', value: 'v_ok' }) },
    // Short-term evidence on same topic:shared (40d old -> expires at T0)
    { decision: 'pass', event: makeEvent('st_old', T0 - 40 * DAY_MS, { topicKey: 'topic:shared', value: 'v_ok', ttlClass: 'short_term' }) },
  ];

  const full = analyzeReviewed(rows, T0);
  assert.equal(full.interests.length, 1);
  assert.deepEqual(full.interests[0].eventIds, ['lt_1', 'lt_2']);

  let ledger = createReviewedLedger();
  ledger.ingest(rows.slice(0, 1).concat(rows.slice(2)), T0 - 35 * DAY_MS);
  ledger = createReviewedLedger({ snapshot: ledger.snapshot() }); // restart
  ledger.ingest(rows.slice(1, 2), T0);
  const inc = ledger.getInterests(T0);

  assert.deepEqual(inc, full.interests);

  // Selector keeps long-term fact while omitting expired short-term
  const sel = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_1', permissionScope: 'scope_1' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'lt_cand',
        sourceDomain: 'dom_1',
        permissionScope: 'scope_1',
        subjectId: 'subj_1',
        topicKey: 'topic:shared',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'v_ok',
        timestamp: T0 - 40 * DAY_MS,
        ttlClass: 'long_term',
        verified: true,
      },
      {
        id: 'st_cand',
        sourceDomain: 'dom_1',
        permissionScope: 'scope_1',
        subjectId: 'subj_1',
        topicKey: 'topic:short',
        category: SELECTOR_CATEGORIES.OPEN_TODO,
        value: 'expired_todo',
        timestamp: T0 - 40 * DAY_MS,
        ttlClass: 'short_term',
        verified: true,
      },
    ],
  });
  assert.equal(sel.selected.length, 1);
  assert.equal(sel.selected[0].id, 'lt_cand');
});
