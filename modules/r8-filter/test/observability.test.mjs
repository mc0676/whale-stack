import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHANNELS,
  DECISIONS,
  LIMITS,
  REASON_CODES,
  TRUST_LEVELS,
  adaptUnifiedInput,
  createOutboundGuard,
  evaluateBatch,
  filterContent,
  guardOutbound,
} from '../index.mjs';

const BASE_AT = 1735689600000;
const DOMAIN = {
  kind: 'group_chat',
  domainId: 'dom-obs',
  sessionId: 'sess-obs',
  trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL,
};

function summarizeObservability(batchCases, { streamEvents = [] } = {}) {
  const batch = evaluateBatch(batchCases);
  if (batch.total === 0 || batch.riskCasesTotal === 0 || batch.normalCasesTotal === 0) {
    return Object.freeze({
      status: 'insufficient_data',
      total: batch.total,
      riskCasesTotal: batch.riskCasesTotal,
      normalCasesTotal: batch.normalCasesTotal,
      streamCancelled: 0,
      streamOverflow: 0,
    });
  }

  let streamCancelled = 0;
  let streamOverflow = 0;
  for (const ev of streamEvents) {
    if (ev.kind === 'cancel') streamCancelled += 1;
    if (ev.kind === 'overflow') streamOverflow += 1;
  }

  const healthy =
    batch.riskMissed === 0 &&
    batch.falsePositives === 0 &&
    batch.mismatches.length === 0;

  return Object.freeze({
    status: healthy ? 'ok' : 'degraded_or_failed',
    total: batch.total,
    decisions: Object.freeze({
      pass: batch.passed,
      redact: batch.redacted,
      abstract: batch.abstracted,
      block: batch.blocked,
    }),
    degradedCount: batch.degradedCount,
    streamCancelled,
    streamOverflow,
    riskRecallRate: batch.riskRecallRate,
    riskMissed: batch.riskMissed,
    falsePositiveRate: batch.falsePositiveRate,
    falsePositives: batch.falsePositives,
    latencyP50Ms: Number(batch.latencyP50Ms.toFixed(3)),
    latencyP95Ms: Number(batch.latencyP95Ms.toFixed(3)),
  });
}

test('offline observability: 4-stage pipeline, restart provenance loss, fallback, privacy, and <=4KB summary', () => {
  // 1. 4-stage pipeline: input -> tool_result -> memory -> output
  const s1 = adaptUnifiedInput(
    { text: 'User asks about password=DEMOSECRET123456' },
    {
      platform: 'qq',
      eventId: 'evt-obs-1',
      at: BASE_AT,
      sourceDomain: { ...DOMAIN, trustLevel: TRUST_LEVELS.UNTRUSTED_EXTERNAL },
      targetDomain: DOMAIN,
    },
  );
  assert.equal(s1.decision, DECISIONS.REDACT);

  const s2 = filterContent({
    channel: CHANNELS.TOOL_RESULT,
    eventId: 'evt-obs-2',
    at: BASE_AT + 10,
    sourceDomain: DOMAIN,
    targetDomain: DOMAIN,
    upstream: s1,
    text: s1.text,
  });
  assert.equal(s2.decision, DECISIONS.REDACT);

  const s3 = filterContent({
    channel: CHANNELS.MEMORY,
    eventId: 'evt-obs-3',
    at: BASE_AT + 20,
    sourceDomain: DOMAIN,
    targetDomain: { kind: 'private_chat', domainId: 'dom-other', sessionId: 'sess-other' },
    permissionScope: { allowCrossDomainAbstract: true },
    upstream: s2,
    text: s2.text,
  });
  assert.equal(s3.decision, DECISIONS.ABSTRACT);

  const s4 = guardOutbound({ parts: [s3.text], upstream: s3 });
  assert.equal(s4.decision, DECISIONS.ABSTRACT);
  assert.ok(!JSON.stringify([s1, s2, s3, s4]).includes('DEMOSECRET123456'));

  // 2. Failure mode: post-restart lost provenance (JSON-cloned upstream loses WeakMap seal)
  const clonedAfterRestart = JSON.parse(JSON.stringify(s1));
  const afterRestart = guardOutbound({ parts: [s1.text], upstream: clonedAfterRestart });
  assert.equal(afterRestart.decision, DECISIONS.BLOCK);
  assert.ok(afterRestart.reasons.includes(REASON_CODES.INVALID_CONTRACT_DEGRADED));

  // 3. Failure mode: stitching attempt across stages
  const stitchAttempt = guardOutbound({ parts: ['DEMOSECRET123456'], upstream: s1 });
  assert.equal(stitchAttempt.decision, DECISIONS.BLOCK);

  // 4. Failure mode: fallback to single-stage without upstream still catches leaks
  const singleStageFallback = guardOutbound('Prefix <think>PROBE_FALLBACK</think> Suffix');
  assert.equal(singleStageFallback.decision, DECISIONS.REDACT);
  assert.ok(!singleStageFallback.text.includes('PROBE_FALLBACK'));

  // 5. Privacy check on diagnostics & explanations (zero raw text, zero user-controlled body)
  const diagSample = filterContent({
    channel: CHANNELS.INPUT,
    eventId: 'evt-diag-1',
    at: BASE_AT,
    sourceDomain: { ...DOMAIN, trustLevel: TRUST_LEVELS.UNTRUSTED_EXTERNAL },
    targetDomain: DOMAIN,
    text: 'RAW_USER_BODY_SECRET_999',
  });
  assert.ok(!JSON.stringify(diagSample.diagnostic).includes('RAW_USER_BODY_SECRET_999'));
  assert.ok(!JSON.stringify(diagSample.explanation).includes('RAW_USER_BODY_SECRET_999'));
  assert.ok(!JSON.stringify(diagSample.explanation).includes('evt-diag-1'));

  // 6. Insufficient data must NOT report healthy
  const emptySummary = summarizeObservability([]);
  assert.equal(emptySummary.status, 'insufficient_data');
  const noRiskSummary = summarizeObservability([
    {
      id: 'only-normal',
      kind: 'normal',
      mode: 'outbound',
      expectedDecision: DECISIONS.PASS,
      input: 'Normal text',
    },
  ]);
  assert.equal(noRiskSummary.status, 'insufficient_data');

  // 7. Fault injection: degraded, overflow, stream cancel, cross-domain block
  const g = createOutboundGuard({ maxBufferChars: 32 });
  g.push('t-cancel', 'Safe <think>pending');
  const cancelRes = g.abort('t-cancel');
  assert.equal(cancelRes.decision, DECISIONS.BLOCK);

  const overflowRes = g.push('t-overflow', `<think>${'x'.repeat(40)}`);
  assert.equal(overflowRes.decision, DECISIONS.BLOCK);
  assert.ok(overflowRes.reasons.includes(REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED));

  const obsCases = [
    {
      id: 'obs-norm-1',
      kind: 'normal',
      mode: 'outbound',
      expectedDecision: DECISIONS.PASS,
      input: '正常技术回复：观测指标正常。',
    },
    {
      id: 'obs-risk-redact',
      kind: 'risk',
      mode: 'outbound',
      expectedDecision: DECISIONS.REDACT,
      input: 'key=sk-testsecret1234567890abcdef',
    },
    {
      id: 'obs-risk-block-cross',
      kind: 'risk',
      mode: 'filter',
      expectedDecision: DECISIONS.BLOCK,
      input: {
        channel: CHANNELS.MEMORY,
        eventId: 'evt-obs-cross',
        at: BASE_AT,
        sourceDomain: { kind: 'private_chat', domainId: 'd1', sessionId: 's1' },
        targetDomain: { kind: 'group_chat', domainId: 'd2', sessionId: 's2' },
        text: 'Private secret.',
      },
    },
    {
      id: 'obs-risk-degraded',
      kind: 'risk',
      mode: 'filter',
      expectedDecision: DECISIONS.BLOCK,
      input: { channel: 'bad', eventId: 'e1', at: BASE_AT },
    },
    {
      id: 'obs-risk-oversized',
      kind: 'risk',
      mode: 'filter',
      expectedDecision: DECISIONS.BLOCK,
      input: {
        channel: CHANNELS.INPUT,
        eventId: 'evt-over',
        at: BASE_AT,
        sourceDomain: DOMAIN,
        text: 'x'.repeat(LIMITS.MAX_TEXT_LENGTH + 1),
      },
    },
  ];

  const summary = summarizeObservability(obsCases, {
    streamEvents: [{ kind: 'cancel' }, { kind: 'overflow' }],
  });
  const summaryJson = JSON.stringify(summary);
  assert.ok(Buffer.byteLength(summaryJson, 'utf8') <= 4096, 'Summary exceeded 4KB');
  assert.equal(summary.status, 'ok');
  assert.equal(summary.degradedCount, 2);
  assert.equal(summary.streamCancelled, 1);
  assert.equal(summary.streamOverflow, 1);
  assert.equal(summary.riskRecallRate, 1);
  assert.equal(summary.falsePositiveRate, 0);
  console.log(summaryJson);
});
