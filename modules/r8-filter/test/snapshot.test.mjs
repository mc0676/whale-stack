import test from 'node:test';
import assert from 'node:assert/strict';

import * as r8 from '../index.mjs';

const EXPECTED_EXPORTS = [
  'AUTHORITY_CLAIM_KEYS',
  'CHANNELS',
  'DECISIONS',
  'DECISION_SEVERITY',
  'FACT_BOUNDARIES',
  'LIMITS',
  'REASON_CODES',
  'REVIEW_DOMAIN_KINDS',
  'REVIEW_EVENT_VERSION',
  'SENSITIVE_KEYS',
  'TRUST_LEVELS',
  'UNIFIED_PLATFORMS',
  'VALID_CHANNELS',
  'VALID_DECISIONS',
  'VALID_TRUST_LEVELS',
  'adaptUnifiedInput',
  'buildAbstractHint',
  'buildExplanation',
  'createCognitiveFilter',
  'createOutboundGuard',
  'detectAuthorityEscalationInText',
  'detectInstructionInjection',
  'detectPrivacyCrossDomain',
  'evaluateBatch',
  'filterContent',
  'guardOutbound',
  'hasUnsafeControlChars',
  'isSafeToken',
  'isValidTimestamp',
  'maxDecision',
  'redactText',
  'reviewEvent',
  'sanitizeStructured',
  'validateEnvelope',
];

test('public exports snapshot remains identical', () => {
  assert.deepEqual(Object.keys(r8).sort(), EXPECTED_EXPORTS);
});

test('independent behavior snapshot across all primary entrypoints', () => {
  const domain = {
    kind: 'group_chat',
    domainId: 'dom-snap',
    sessionId: 'sess-snap',
    trustLevel: r8.TRUST_LEVELS.TRUSTED_INTERNAL,
  };

  // 1. filterContent
  const f = r8.filterContent({
    channel: r8.CHANNELS.INPUT,
    eventId: 'evt-snap-1',
    at: 1735689600000,
    sourceDomain: domain,
    targetDomain: domain,
    text: 'Snapshot neutral text.',
    media: [{ kind: 'image', description: 'Safe chart', url: 'https://example.invalid/a.png' }],
  });
  assert.equal(f.decision, r8.DECISIONS.REDACT);
  assert.equal(f.media[0].description, 'Safe chart');

  // 2. adaptUnifiedInput
  const a = r8.adaptUnifiedInput(
    {
      text: 'Snapshot unified text.',
      media: [{ kind: 'image', description: 'Safe chart' }],
    },
    {
      platform: 'qq',
      eventId: 'evt-snap-2',
      at: 1735689600000,
      sourceDomain: domain,
      targetDomain: domain,
    },
  );
  assert.equal(a.decision, r8.DECISIONS.PASS);
  assert.equal(a.media[0].description, 'Safe chart');

  // 3. guardOutbound
  const g = r8.guardOutbound({ parts: ['Hello ', '<think>x</think>world'] });
  assert.equal(g.decision, r8.DECISIONS.REDACT);
  assert.equal(g.text, 'Hello world');

  // 4. reviewEvent
  const rev = r8.reviewEvent(
    {
      version: 1,
      eventId: 'evt-snap-3',
      timestamp: 1735689600000,
      domain: { kind: 'group_chat', domainId: 'dom-snap', sessionId: 'sess-snap' },
      scopeId: 'scope-snap',
      subjectId: 'subj-snap',
      topicKey: 'topic.snap',
      value: 'Snapshot review text.',
    },
    { kind: 'group_chat', domainId: 'dom-snap', sessionId: 'sess-snap' },
  );
  assert.equal(rev.decision, r8.DECISIONS.PASS);
  assert.equal(rev.event.value, 'Snapshot review text.');
});
