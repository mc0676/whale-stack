import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTER_ROLES,
  SELECTOR_CATEGORIES,
  adaptLegacyMemoryRecords,
  analyzeMemoryDeepening,
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
} from '../index.mjs';

const T0 = 1_760_000_000_000;

test('repro & sentinel: selectMemorySuggestions never echoes email/PII/multilingual id, subject, topic, or quote on cross-domain/retracted/invalid', () => {
  const sentinels = [
    'user@example.com',
    'retracted@example.org',
    'bad_日本語_id',
    '한국어_主题',
    'Приватный_субъект',
    '同名_秘密主体',
    'SECRET_RAW_QUOTE',
  ];

  const res = selectMemorySuggestions({
    asOf: T0,
    trustedScope: { sourceDomain: 'dom_safe', permissionScope: 'scope:safe' },
    byteBudget: 4096,
    retractedEventIds: ['retracted@example.org'],
    candidates: [
      {
        id: 'user@example.com',
        sourceDomain: 'dom_other',
        permissionScope: 'scope:other',
        subjectId: '同名_秘密主体',
        topicKey: '한국어_主题',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'SECRET_RAW_QUOTE',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'retracted@example.org',
        sourceDomain: 'dom_safe',
        permissionScope: 'scope:safe',
        subjectId: 'Приватный_субъект',
        topicKey: '한국어_主题',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'SECRET_RAW_QUOTE',
        timestamp: T0 - 1000,
        verified: true,
      },
      {
        id: 'bad_日本語_id',
        sourceDomain: 'dom_safe',
        permissionScope: 'scope:safe',
        subjectId: 'u1',
        topicKey: 't:bad',
        category: 'invalid_cat',
        value: 'SECRET_RAW_QUOTE',
        timestamp: T0 - 1000,
      },
      {
        id: 'safe_ok_id',
        sourceDomain: 'dom_safe',
        permissionScope: 'scope:safe',
        subjectId: 'u1',
        topicKey: 't:ok',
        category: SELECTOR_CATEGORIES.FACT,
        value: 'safe_value',
        timestamp: T0 - 500,
        verified: true,
      },
    ],
  });

  assert.equal(res.selected.length, 1);
  assert.equal(res.selected[0].id, 'safe_ok_id');
  assert.equal(res.stats.crossDomainBlocked, 1);
  assert.equal(res.stats.retractedBlocked, 1);

  const dumped = JSON.stringify(res);
  for (const s of sentinels) {
    assert.equal(dumped.includes(s), false, `Sentinel leaked in selector output: ${s}`);
  }
});

test('sentinel: engine, reviewed, ledger, and adapter never leak abnormal/cross-domain/retracted IDs or multilingual PII in diagnostics', () => {
  const sentinels = [
    'leak@example.com',
    '日本語_秘密',
    'Приватный_ключ',
    'secret_nick_姓名',
  ];

  // 1. Engine cross-domain target & invalid provenance
  const eng = analyzeMemoryDeepening({
    asOf: T0,
    memories: [
      {
        memoryId: 'm_priv',
        sourceDomain: 'dom_priv',
        permissionScope: 'scope:priv',
        subjectId: 'u1',
        topicKey: 't:1',
        value: 'ok',
        createdAt: T0 - 5000,
        lastVerifiedAt: T0 - 5000,
      },
    ],
    evidence: [
      {
        sourceDomain: 'dom_pub',
        permissionScope: 'scope:pub',
        eventId: 'leak@example.com',
        targetMemoryId: 'm_priv',
        timestamp: T0 - 1000,
        subjectId: 'u1',
        topicKey: 't:1',
        value: 'x',
      },
      {
        sourceDomain: 'dom_pub',
        permissionScope: 'scope:pub',
        eventId: '日本語_秘密',
        timestamp: T0 - 1000,
        value: 'x',
      },
    ],
  });
  const engJson = JSON.stringify(eng.diagnostics);
  for (const s of sentinels) {
    assert.equal(engJson.includes(s), false, `Sentinel leaked in engine diagnostics: ${s}`);
  }

  // 2. Reviewed & Ledger
  const badRows = [
    {
      decision: 'pass',
      event: {
        version: 1,
        eventId: 'leak@example.com',
        timestamp: T0 + 5000, // future
        domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
        scopeId: 'sc1',
        subjectId: 'Приватный_ключ',
        topicKey: '日本語_秘密',
        value: 'secret_val',
      },
    },
  ];
  const rev = analyzeReviewed(badRows, T0);
  const ledger = createReviewedLedger();
  const inc = ledger.ingest(badRows, T0);
  for (const dump of [JSON.stringify(rev), JSON.stringify(inc), JSON.stringify(ledger.snapshot())]) {
    for (const s of sentinels) {
      assert.equal(dump.includes(s), false, `Sentinel leaked in reviewed/ledger: ${s}`);
    }
  }

  // 3. Adapter
  const adapted = adaptLegacyMemoryRecords(
    [
      {
        id: 'leak@example.com',
        eventRole: ADAPTER_ROLES.INGESTION,
        source: 'chat:group:1001',
        origin_chat: 'group:1001',
        origin_seq: 1,
        nickname: 'secret_nick_姓名',
        topicKey: '日本語_秘密',
        value: 'secret_val',
        timestamp: T0 - 1000,
        privacy: 1,
      },
    ],
    { asOf: T0 },
  );
  const adpJson = JSON.stringify(adapted);
  for (const s of sentinels) {
    assert.equal(adpJson.includes(s), false, `Sentinel leaked in adapter: ${s}`);
  }
});
