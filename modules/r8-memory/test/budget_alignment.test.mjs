import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMISSION_REASONS,
  SELECTOR_CATEGORIES,
  selectMemorySuggestions,
  toTrustedScope,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

test('mainline budget alignment: uses only caller remaining bytes (12288 - 8192 - 1200 = 2896), handles CJK/newline/JSON escapes, 3-day overlap, window switch, and privacy', () => {
  const TOTAL_BUDGET = 12288;
  const WINDOW_DELTA_MAX = 8192;
  const MEMO_RESERVED = 1200;
  const remainingMemoryBudget = TOTAL_BUDGET - WINDOW_DELTA_MAX - MEMO_RESERVED; // 2896

  const scopeA = toTrustedScope({
    domain: { kind: 'group_chat', domainId: 'dom_main', sessionId: 'sess_3d' },
    scopeId: 'scope_main',
  });
  const scopeB = toTrustedScope({
    domain: { kind: 'private_chat', domainId: 'dom_other', sessionId: 'sess_priv' },
    scopeId: 'scope_priv',
  });

  const escapedQuoteText = '第一行中文引用\n第二行带"双引号"和\\反斜杠\t与制表符';
  const candidates = [
    // Day 1 (2 days ago) fact overlapping with today's fact & quote
    {
      id: 'd1_overlap',
      domain: { kind: 'group_chat', domainId: 'dom_main', sessionId: 'sess_3d' },
      scopeId: 'scope_main',
      subjectId: 'u_1',
      topicKey: 'topic:release',
      category: SELECTOR_CATEGORIES.FACT,
      value: 'release_v2',
      quote: { eventId: 'ev_rel_1', text: escapedQuoteText },
      timestamp: T0 - 2 * DAY_MS,
      verified: true,
    },
    // Today's entry (same fact & quote -> deduplicates d1_overlap, keeps today's entry & intact quote)
    {
      id: 'd3_today_keep',
      domain: { kind: 'group_chat', domainId: 'dom_main', sessionId: 'sess_3d' },
      scopeId: 'scope_main',
      subjectId: 'u_1',
      topicKey: 'topic:release',
      category: SELECTOR_CATEGORIES.FACT,
      value: 'release_v2',
      quote: { eventId: 'ev_rel_1', text: escapedQuoteText },
      timestamp: T0 - 1000,
      verified: true,
    },
    // Today's open_todo with CJK & newlines
    {
      id: 'd3_today_todo',
      domain: { kind: 'group_chat', domainId: 'dom_main', sessionId: 'sess_3d' },
      scopeId: 'scope_main',
      subjectId: 'u_1',
      topicKey: 'topic:checklist',
      category: SELECTOR_CATEGORIES.OPEN_TODO,
      value: '核对配置\n确认回退',
      timestamp: T0 - 500,
      verified: true,
    },
    // Private-domain item (must be isolated and never leak into diagnostics/omitted)
    {
      id: 'priv_secret_email@example.com',
      domain: { kind: 'private_chat', domainId: 'dom_other', sessionId: 'sess_priv' },
      scopeId: 'scope_priv',
      subjectId: 'PRIV_SUBJ_SECRET',
      topicKey: 'PRIV_TOPIC_SECRET',
      category: SELECTOR_CATEGORIES.EXPLICIT_REMEMBER,
      value: 'PRIV_VALUE_SECRET',
      timestamp: T0 - 100,
      verified: true,
    },
    // Oversized / lower-priority older items to exceed 2896-byte budget
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `d1_older_${i}`,
      domain: { kind: 'group_chat', domainId: 'dom_main', sessionId: 'sess_3d' },
      scopeId: 'scope_main',
      subjectId: 'u_1',
      topicKey: `topic:older_${i}`,
      category: SELECTOR_CATEGORIES.FACT,
      value: `旧窗口细节_${i}_` + '多字节内容\n'.repeat(20),
      timestamp: T0 - 2 * DAY_MS - i * 1000,
      verified: true,
    })),
  ];

  // Window A -> Window B -> back to Window A
  const resA1 = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scopeA,
    query: { topicKeys: ['topic:release', 'topic:checklist'] },
    byteBudget: remainingMemoryBudget,
    candidates,
  });
  const resB = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scopeB,
    byteBudget: remainingMemoryBudget,
    candidates,
  });
  const resA2 = selectMemorySuggestions({
    asOf: T0,
    trustedScope: scopeA,
    query: { topicKeys: ['topic:release', 'topic:checklist'] },
    byteBudget: remainingMemoryBudget,
    candidates,
  });

  // Strict UTF-8 JSON-escaped byte budget check
  assert.equal(resA1.byteBudget, 2896);
  assert.ok(resA1.usedBytes <= 2896);
  assert.equal(Buffer.byteLength(JSON.stringify(resA1.selected), 'utf8'), resA1.usedBytes);

  // Today's entries retained & quote intact
  const selectedIds = new Set(resA1.selected.map((s) => s.id));
  assert.ok(selectedIds.has('d3_today_keep'));
  assert.ok(selectedIds.has('d3_today_todo'));
  const keptRel = resA1.selected.find((s) => s.id === 'd3_today_keep');
  assert.equal(keptRel.quote.text, escapedQuoteText);

  // Deduplication & traceable budget omission
  assert.ok(resA1.omitted.some((o) => o.id === 'd1_overlap' && o.reason === OMISSION_REASONS.DUPLICATE));
  assert.ok(
    resA1.omitted.some(
      (o) => o.reason === OMISSION_REASONS.BYTE_BUDGET_EXCEEDED && typeof o.byteSize === 'number',
    ),
  );

  // Window switch back to A is identical, and zero private leakage in A
  assert.deepEqual(resA1, resA2);
  assert.equal(resA1.stats.crossDomainLeaked, 0);
  assert.equal(resB.selected.length, 1);
  const dumpedA = JSON.stringify(resA1);
  assert.equal(dumpedA.includes('priv_secret_email@example.com'), false);
  assert.equal(dumpedA.includes('PRIV_SUBJ_SECRET'), false);
  assert.equal(dumpedA.includes('PRIV_VALUE_SECRET'), false);
});
