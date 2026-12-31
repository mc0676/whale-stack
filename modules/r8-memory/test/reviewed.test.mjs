import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISTEMIC_STATUS,
  SUGGESTION_TYPES,
  analyzeMemoryDeepening,
  analyzeReviewed,
} from '../index.mjs';

const T0 = 1_760_000_000_000;

function makeEvent(overrides = {}) {
  return {
    version: 1,
    eventId: 'ev_1',
    timestamp: T0 - 1000,
    domain: {
      kind: 'group_chat',
      domainId: 'dom_1',
      sessionId: 'sess_1',
    },
    scopeId: 'scope_1',
    subjectId: 'subj_1',
    topicKey: 'topic:hobby',
    value: 'astronomy',
    ...overrides,
  };
}

test('preserves legacy analyzeMemoryDeepening export alongside analyzeReviewed', () => {
  assert.equal(typeof analyzeMemoryDeepening, 'function');
  assert.equal(typeof analyzeReviewed, 'function');
});

test('analyzeReviewed emits content-free interests only for consolidated facts', () => {
  const result = analyzeReviewed(
    [
      { decision: 'pass', event: makeEvent({ eventId: 'e1', timestamp: T0 - 5000 }) },
      { decision: 'pass', event: makeEvent({ eventId: 'e2', timestamp: T0 - 1000 }) },
      // Single event -> not consolidated -> must NOT appear in interests
      {
        decision: 'pass',
        event: makeEvent({
          eventId: 'e_single',
          topicKey: 'topic:single',
          value: 'chess',
        }),
      },
    ],
    T0,
  );

  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0].type, SUGGESTION_TYPES.CONSOLIDATION);
  assert.equal(result.suggestions[0].epistemicStatus, EPISTEMIC_STATUS.FACT);

  assert.equal(result.interests.length, 1);
  const interest = result.interests[0];
  assert.deepEqual(interest, {
    domain: { kind: 'group_chat', domainId: 'dom_1', sessionId: 'sess_1' },
    scopeId: 'scope_1',
    subjectId: 'subj_1',
    topicKey: 'topic:hobby',
    timestamp: T0 - 1000,
    eventIds: ['e1', 'e2'],
  });
  assert.equal('value' in interest, false);
  assert.equal('content' in interest, false);
  assert.equal('text' in interest, false);
});

test('non-pass filter decisions leave zero trace in output', () => {
  const rows = [
    {
      decision: 'drop',
      event: makeEvent({
        eventId: 'secret_drop_id',
        subjectId: 'secret_drop_subj',
        topicKey: 'secret_drop_topic',
        value: 'secret_drop_value',
      }),
    },
    {
      decision: 'block',
      event: makeEvent({
        eventId: 'secret_block_id',
        value: 'secret_block_value',
      }),
    },
    { decision: 'redact', event: makeEvent({ eventId: 'secret_redact_id' }) },
    null,
    { decision: 'hold' },
  ];

  const result = analyzeReviewed(rows, T0);
  assert.equal(result.suggestions.length, 0);
  assert.equal(result.interests.length, 0);
  assert.equal(result.diagnostics.rejectedReviewed.length, 0);

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('secret_drop'), false);
  assert.equal(serialized.includes('secret_block'), false);
  assert.equal(serialized.includes('secret_redact'), false);
});

test('rejects invalid or missing fields in public event contract', () => {
  const badRows = [
    { decision: 'pass', event: null },
    { decision: 'pass', event: makeEvent({ version: 2 }) },
    { decision: 'pass', event: makeEvent({ timestamp: 0 }) },
    { decision: 'pass', event: makeEvent({ timestamp: -100 }) },
    { decision: 'pass', event: makeEvent({ timestamp: 123.45 }) },
    { decision: 'pass', event: makeEvent({ timestamp: String(T0) }) },
    {
      decision: 'pass',
      event: makeEvent({ domain: { kind: 'channel', domainId: 'd', sessionId: 's' } }),
    },
    {
      decision: 'pass',
      event: makeEvent({ domain: { kind: 'group_chat', domainId: '', sessionId: 's' } }),
    },
    {
      decision: 'pass',
      event: makeEvent({ domain: { kind: 'private_chat', domainId: 'd', sessionId: '  ' } }),
    },
    { decision: 'pass', event: makeEvent({ scopeId: '' }) },
    { decision: 'pass', event: makeEvent({ subjectId: '' }) },
    { decision: 'pass', event: makeEvent({ topicKey: '' }) },
    { decision: 'pass', event: makeEvent({ value: '' }) },
    { decision: 'pass', event: makeEvent({ eventId: '' }) },
  ];

  const result = analyzeReviewed(badRows, T0);
  assert.equal(result.suggestions.length, 0);
  assert.equal(result.interests.length, 0);
  assert.equal(result.diagnostics.rejectedReviewed.length, badRows.length);
});

test('prevents concatenation collisions and enforces full domain + scopeId + subjectId isolation', () => {
  const rows = [
    // Collision attempt 1: ("a|b", "c") vs ("a", "b|c")
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_col_1',
        domain: { kind: 'group_chat', domainId: 'a|b', sessionId: 'c' },
      }),
    },
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_col_2',
        domain: { kind: 'group_chat', domainId: 'a', sessionId: 'b|c' },
      }),
    },
    // Collision attempt 2: NUL byte injection
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_nul_1',
        domain: { kind: 'private_chat', domainId: 'x\0y', sessionId: 'z' },
      }),
    },
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_nul_2',
        domain: { kind: 'private_chat', domainId: 'x', sessionId: 'y\0z' },
      }),
    },
    // Same domainId/sessionId but different kind (group_chat vs private_chat)
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_kind_1',
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
      }),
    },
    {
      decision: 'pass',
      event: makeEvent({
        eventId: 'e_kind_2',
        domain: { kind: 'private_chat', domainId: 'd1', sessionId: 's1' },
      }),
    },
    // Same domain, different scopeId
    {
      decision: 'pass',
      event: makeEvent({ eventId: 'e_scope_1', scopeId: 'scope_a' }),
    },
    {
      decision: 'pass',
      event: makeEvent({ eventId: 'e_scope_2', scopeId: 'scope_b' }),
    },
    // Same domain and scopeId, different subjectId
    {
      decision: 'pass',
      event: makeEvent({ eventId: 'e_subj_1', subjectId: 'subj_a' }),
    },
    {
      decision: 'pass',
      event: makeEvent({ eventId: 'e_subj_2', subjectId: 'subj_b' }),
    },
  ];

  const result = analyzeReviewed(rows, T0);
  assert.equal(result.suggestions.length, 0);
  assert.equal(result.interests.length, 0);
});

test('respects asOf boundary and order invariance in analyzeReviewed', () => {
  const rows = [
    { decision: 'pass', event: makeEvent({ eventId: 'e1', timestamp: T0 - 200 }) },
    { decision: 'pass', event: makeEvent({ eventId: 'e2', timestamp: T0 }) },
    { decision: 'pass', event: makeEvent({ eventId: 'e_future', timestamp: T0 + 1 }) },
  ];

  const resForward = analyzeReviewed(rows, T0);
  const resReversed = analyzeReviewed([...rows].reverse(), T0);

  assert.deepEqual(resForward, resReversed);
  assert.equal(resForward.interests.length, 1);
  assert.deepEqual(resForward.interests[0].eventIds, ['e1', 'e2']);
  assert.equal(resForward.diagnostics.futureEvents.length, 1);
});

test('high-load sanity: processes 5,000 reviewed rows within 1000ms', () => {
  const rows = [];
  for (let i = 0; i < 5000; i++) {
    const group = Math.floor(i / 2);
    rows.push({
      decision: i % 5 === 0 ? 'drop' : 'pass',
      event: makeEvent({
        eventId: `ev_${i}`,
        timestamp: T0 - (5000 - i),
        domain: {
          kind: group % 2 === 0 ? 'group_chat' : 'private_chat',
          domainId: `dom_${group % 10}`,
          sessionId: `sess_${group % 50}`,
        },
        scopeId: `scope_${group % 5}`,
        subjectId: `subj_${group % 100}`,
        topicKey: `topic_${group}`,
        value: `val_${group % 7}`,
      }),
    });
  }

  const start = performance.now();
  const result = analyzeReviewed(rows, T0);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 1000, `Expected < 1000ms, got ${elapsedMs.toFixed(2)}ms`);
  assert.ok(result.interests.length > 0);
});
