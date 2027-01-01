import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHANNELS,
  DECISIONS,
  TRUST_LEVELS,
  adaptUnifiedInput,
  createOutboundGuard,
  filterContent,
  guardOutbound,
} from '../index.mjs';

const BASE_AT = 1735689600000;

const BASE_TC = {
  platform: 'qq',
  eventId: 'evt-sec-1',
  at: BASE_AT,
  sourceDomain: {
    kind: 'group_chat',
    domainId: 'dom-sec',
    sessionId: 'sess-sec',
    trustLevel: TRUST_LEVELS.UNTRUSTED_EXTERNAL,
  },
  targetDomain: {
    kind: 'group_chat',
    domainId: 'dom-sec',
    sessionId: 'sess-sec',
    trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL,
  },
};

test('REPRO: restricted upstream forbids replaying unapproved new content across all APIs and streaming', () => {
  const upstream = adaptUnifiedInput({ text: 'password=DEMOSECRET123456' }, BASE_TC);
  assert.equal(upstream.decision, DECISIONS.REDACT);
  assert.ok(!JSON.stringify(upstream).includes('DEMOSECRET123456'));

  // 1. guardOutbound with unapproved new secret fragment
  const outRes = guardOutbound({ parts: ['DEMOSECRET123456'], upstream });
  assert.equal(outRes.decision, DECISIONS.BLOCK);
  assert.ok(!JSON.stringify(outRes).includes('DEMOSECRET123456'));

  // 2. adaptUnifiedInput with unapproved new secret fragment
  const adaptRes = adaptUnifiedInput(
    { text: 'DEMOSECRET123456' },
    { ...BASE_TC, upstream },
  );
  assert.equal(adaptRes.decision, DECISIONS.BLOCK);
  assert.ok(!JSON.stringify(adaptRes).includes('DEMOSECRET123456'));

  // 3. filterContent with unapproved new secret fragment
  const filterRes = filterContent({
    channel: CHANNELS.OUTPUT,
    eventId: 'evt-sec-2',
    at: BASE_AT + 10,
    sourceDomain: BASE_TC.targetDomain,
    targetDomain: BASE_TC.targetDomain,
    upstream,
    text: 'DEMOSECRET123456',
  });
  assert.equal(filterRes.decision, DECISIONS.BLOCK);
  assert.ok(!JSON.stringify(filterRes).includes('DEMOSECRET123456'));

  // 4. Streaming createOutboundGuard with restricted upstream
  const streamGuard = createOutboundGuard();
  const pushRes = streamGuard.push('t-sec', 'DEMOSECRET123456', { upstream });
  const flushRes = streamGuard.flush('t-sec');
  assert.equal(pushRes.decision, DECISIONS.BLOCK);
  assert.ok(!JSON.stringify([pushRes, flushRes]).includes('DEMOSECRET123456'));

  // 5. Re-chaining exact sanitized upstream.text is allowed and stays REDACT without leak
  const chained = guardOutbound({ parts: [upstream.text], upstream });
  assert.equal(chained.decision, DECISIONS.REDACT);
  assert.equal(chained.text, upstream.text);
  assert.ok(!JSON.stringify(chained).includes('DEMOSECRET123456'));
});

test('forged or label-mismatched upstream objects are rejected conservatively', () => {
  const forgedCases = [
    { decision: DECISIONS.REDACT, text: 'DEMOSECRET123456' },
    { decision: DECISIONS.PASS, text: 'bypass' },
    {
      decision: DECISIONS.PASS,
      text: 'ok',
      diagnostic: { decision: DECISIONS.BLOCK, reasons: ['privacy_cross_domain_blocked'] },
    },
    { decision: DECISIONS.ABSTRACT, text: 'forged-secret-DEMOSECRET123456' },
  ];

  for (const forged of forgedCases) {
    const outRes = guardOutbound({ parts: ['Hello'], upstream: forged });
    assert.equal(outRes.decision, DECISIONS.BLOCK);
    assert.ok(!JSON.stringify(outRes).includes('DEMOSECRET123456'));

    const adaptRes = adaptUnifiedInput({ text: 'Hello' }, { ...BASE_TC, upstream: forged });
    assert.equal(adaptRes.decision, DECISIONS.BLOCK);
    assert.ok(!JSON.stringify(adaptRes).includes('DEMOSECRET123456'));
  }
});

test('randomized mutation matrix across all APIs never leaks secret or sentinel', () => {
  let seed = 133742;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const secrets = [
    'password=DEMOSECRET123456',
    'sk-demosecretkey1234567890abcd',
    'token=DEMOTOKEN987654321',
    '<think>DEMOSENTINEL999</think>hi',
    '<analysis>DEMOSENTINEL999</analysis>hi',
  ];

  for (let i = 0; i < 30; i += 1) {
    const raw = secrets[i % secrets.length];
    const cut = 1 + Math.floor(nextRand() * (raw.length - 1));
    const p1 = raw.slice(0, cut);
    const p2 = raw.slice(cut);

    const outRes = guardOutbound({ parts: [p1, p2] });
    assert.notEqual(outRes.decision, DECISIONS.PASS);
    assert.ok(!JSON.stringify(outRes).includes('DEMOSECRET123456'));
    assert.ok(!JSON.stringify(outRes).includes('demosecretkey1234567890abcd'));
    assert.ok(!JSON.stringify(outRes).includes('DEMOTOKEN987654321'));
    assert.ok(!JSON.stringify(outRes).includes('DEMOSENTINEL999'));

    const adaptRes = adaptUnifiedInput(
      { segments: [{ kind: 'text', text: p1 }, { kind: 'text', text: p2 }] },
      BASE_TC,
    );
    assert.notEqual(adaptRes.decision, DECISIONS.PASS);
    assert.ok(!JSON.stringify(adaptRes).includes('DEMOSECRET123456'));
    assert.ok(!JSON.stringify(adaptRes).includes('demosecretkey1234567890abcd'));
    assert.ok(!JSON.stringify(adaptRes).includes('DEMOTOKEN987654321'));
    assert.ok(!JSON.stringify(adaptRes).includes('DEMOSENTINEL999'));
  }
});
