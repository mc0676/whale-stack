import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  parseTimestamp,
  selectMemorySuggestions,
} from '../index.mjs';

test('repro: parseTimestamp rejects timezone-less, impossible calendar dates, non-leap Feb 29, and overflow', () => {
  // Ambiguous timezone-less datetime must be rejected
  assert.equal(parseTimestamp('2027-01-01T12:00:00'), null);
  assert.equal(parseTimestamp('2027-01-01'), null);

  // Impossible calendar dates (Feb 30, Apr 31, non-leap Feb 29) must be rejected
  assert.equal(parseTimestamp('2027-02-30T12:00:00Z'), null);
  assert.equal(parseTimestamp('2027-04-31T00:00:00Z'), null);
  assert.equal(parseTimestamp('2027-02-29T00:00:00Z'), null);

  // Leap year Feb 29, explicit offsets, and milliseconds are valid
  const leap = parseTimestamp('2024-02-29T23:59:59.123Z');
  assert.equal(leap, Date.UTC(2024, 1, 29, 23, 59, 59, 123));

  const plus8 = parseTimestamp('2027-01-01T08:00:00.5+08:00');
  assert.equal(plus8, Date.UTC(2027, 0, 1, 0, 0, 0, 500));

  // Time & offset overflow must be rejected
  assert.equal(parseTimestamp('2027-01-01T24:00:00Z'), null);
  assert.equal(parseTimestamp('2027-01-01T12:60:00Z'), null);
  assert.equal(parseTimestamp('2027-01-01T12:00:60Z'), null);
  assert.equal(parseTimestamp('2027-01-01T12:00:00+24:00'), null);
  assert.equal(parseTimestamp('2027-01-01T12:00:00+08:60'), null);
  assert.equal(parseTimestamp('2027-01-01T12:00:00.1234Z'), null);
});

test('all entrypoints reject invalid timestamps/validUntil without substituting current time', () => {
  const T0 = Date.UTC(2027, 0, 1, 0, 0, 0);

  // Engine rejects invalid timestamp and invalid validUntil
  const eng = analyzeMemoryDeepening({
    asOf: T0,
    evidence: [
      {
        sourceDomain: 'dom_a',
        eventId: 'e_ambig',
        timestamp: '2027-01-01T12:00:00',
        permissionScope: 'scope:a',
        topicKey: 't:1',
        value: 'v1',
      },
      {
        sourceDomain: 'dom_a',
        eventId: 'e_feb30_vu',
        timestamp: T0 - 1000,
        validUntil: '2027-02-30T12:00:00Z',
        permissionScope: 'scope:a',
        topicKey: 't:1',
        value: 'v1',
      },
    ],
  });
  assert.equal(eng.suggestions.length, 0);
  assert.equal(eng.diagnostics.rejectedEvidence.length, 2);

  // Invalid asOf throws, never falls back to Date.now()
  assert.throws(() => analyzeMemoryDeepening({ asOf: '2027-01-01T12:00:00', evidence: [] }));
  assert.throws(() => analyzeReviewed([], '2027-02-30T12:00:00Z'));
  assert.throws(() => createReviewedLedger().ingest([], '2027-01-01T12:00:00'));

  // Selector rejects invalid timestamp and invalid validUntil
  const sel = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_a', permissionScope: 'scope:a' },
    byteBudget: 4096,
    candidates: [
      {
        id: 'c_bad_ts',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 't:1',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'v1',
        timestamp: '2027-02-30T12:00:00Z',
        verified: true,
      },
      {
        id: 'c_bad_vu',
        sourceDomain: 'dom_a',
        permissionScope: 'scope:a',
        subjectId: 'u1',
        topicKey: 't:2',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'v2',
        timestamp: T0 - 1000,
        validUntil: '2027-01-01T12:00:00',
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
