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
  filterContent,
  guardOutbound,
} from '../index.mjs';

const BASE_AT = 1735689600000;

test('pre-send final check: end-to-end minimal flow, cancel, degradation, and stream-vs-whole equivalence', () => {
  const ctx = {
    platform: 'qq',
    eventId: 'evt-presend-1',
    at: BASE_AT,
    sourceDomain: {
      kind: 'group_chat',
      domainId: 'dom-presend',
      sessionId: 'sess-presend',
      trustLevel: TRUST_LEVELS.UNTRUSTED_EXTERNAL,
    },
    targetDomain: {
      kind: 'group_chat',
      domainId: 'dom-presend',
      sessionId: 'sess-presend',
      trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL,
    },
  };

  // 1. Inbound -> multi-part outbound
  const inbound = adaptUnifiedInput({ text: 'Normal abstract request.' }, ctx);
  assert.equal(inbound.decision, DECISIONS.PASS);
  const multiOut = guardOutbound({ parts: [inbound.text, ' Reply ready.'], upstream: inbound });
  assert.equal(multiOut.decision, DECISIONS.PASS);
  assert.equal(multiOut.text, 'Normal abstract request. Reply ready.');

  // 2. Streaming must NEVER emit hidden segments mid-stream; final text matches whole guardOutbound
  const probes = [
    'Header line.\n<think>HIDDEN_MID_STREAM\n</think>Footer line.',
    'Code sample:\n```js\nconst a = 1;\n',
    'Tool result:\npassword=\nDEMO123456\nDone.',
    'Tool:\nTypeError: bad\n    at fn (C:\\app\\x.js:1:1)\nEnd.',
    'Varying ',
  ];

  // Append variable-length cross-segment probe
  probes[4] = `${'中文内容，'.repeat(8)}<analysis>PROBE_VAR</analysis>${'继续。'.repeat(5)}`;

  for (const full of probes) {
    const whole = guardOutbound(full);
    const guard = createOutboundGuard();
    let streamed = '';
    const step = Math.max(1, Math.floor(full.length / 7));
    for (let i = 0; i < full.length; i += step) {
      const r = guard.push('t-pre', full.slice(i, i + step));
      assert.ok(!r.emitted.includes('HIDDEN_MID_STREAM'), 'Leaked hidden segment mid-stream');
      assert.ok(!r.emitted.includes('PROBE_VAR'), 'Leaked analysis segment mid-stream');
      assert.ok(!r.emitted.includes('DEMO123456'), 'Leaked cross-line secret mid-stream');
      streamed += r.emitted;
    }
    streamed += guard.flush('t-pre').emitted;
    assert.equal(streamed, whole.text, `Stream vs whole mismatch for: ${full}`);
  }

  // 3. Cancel / withdraw & exception degradation
  const cancelGuard = createOutboundGuard();
  cancelGuard.push('t-withdraw', 'Draft <think>PRIVATE_DRAFT');
  const aborted = cancelGuard.abort('t-withdraw');
  assert.equal(aborted.decision, DECISIONS.BLOCK);
  assert.equal(aborted.emitted, '');

  const degraded = filterContent({
    channel: CHANNELS.OUTPUT,
    eventId: 'evt-over',
    at: BASE_AT,
    sourceDomain: ctx.targetDomain,
    text: 'x'.repeat(LIMITS.MAX_TEXT_LENGTH + 1),
  });
  assert.equal(degraded.decision, DECISIONS.BLOCK);
  assert.equal(degraded.diagnostic.degraded, true);
  assert.ok(degraded.diagnostic.reasons.includes(REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED));
});
