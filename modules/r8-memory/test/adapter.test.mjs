import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTER_ROLES,
  adaptLegacyMemoryRecords,
  compareBridgePolicies,
} from '../index.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_760_000_000_000;

test('strictly distinguishes ingestion, retrieval, injection, token_hit, user_confirmation, counter_evidence, and bridge/model/tool non-evidence', () => {
  const records = [
    {
      id: 'r_ingest',
      eventRole: ADAPTER_ROLES.INGESTION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 10,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 5000,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_retrieval',
      eventRole: ADAPTER_ROLES.RETRIEVAL,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 11,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 4000,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_injection',
      eventRole: ADAPTER_ROLES.INJECTION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 12,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 3000,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_token_hit',
      eventRole: ADAPTER_ROLES.TOKEN_HIT,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 13,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 2000,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_bridge',
      eventRole: ADAPTER_ROLES.BRIDGE_RELAY,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 14,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 1500,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_model',
      eventRole: ADAPTER_ROLES.MODEL_RESTATEMENT,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 15,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 1200,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    {
      id: 'r_tool',
      eventRole: ADAPTER_ROLES.TOOL_QUERY,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 16,
      authorId: 'u_100',
      topicKey: 'topic:stack',
      value: 'node24',
      timestamp: T0 - 1000,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
  ];

  const adapted = adaptLegacyMemoryRecords(records, { asOf: T0 });
  // Only r_ingest is independent evidence; the other 6 roles are non-evidence / non-independent
  assert.equal(adapted.acceptedEvidence.length, 1);
  assert.equal(adapted.acceptedEvidence[0].eventId, 'r_ingest');
  assert.equal(adapted.nonEvidenceIgnored.length, 6);
  assert.equal(adapted.backfilledCount, 0);
});

test('conservatively downgrades missing-provenance, revoked, group-private-mixed, and unmappable-identity (never uses nickname)', () => {
  const records = [
    // Missing provenance (no origin_seq / source) -> conservative downgrade, no backfill
    {
      id: 'legacy_no_prov',
      eventRole: ADAPTER_ROLES.INGESTION,
      authorId: 'u_100',
      nickname: 'Alice',
      topicKey: 'topic:a',
      value: 'old_fact',
      timestamp: T0 - 10 * DAY_MS,
    },
    // Revoked record -> excluded
    {
      id: 'revoked_1',
      eventRole: ADAPTER_ROLES.USER_CONFIRMATION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 20,
      authorId: 'u_100',
      topicKey: 'topic:b',
      value: 'revoked_val',
      timestamp: T0 - 1000,
      revoked: true,
    },
    // Group + private mixed (privacy=1 in group scope) -> conservatively blocked
    {
      id: 'mixed_1',
      eventRole: ADAPTER_ROLES.USER_CONFIRMATION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 21,
      authorId: 'u_100',
      topicKey: 'topic:secret',
      value: 'private_leak',
      timestamp: T0 - 1000,
      privacy: 1,
    },
    // Unmappable platform identity (only nickname, no authorId) -> conservative downgrade
    {
      id: 'nick_only',
      eventRole: ADAPTER_ROLES.USER_CONFIRMATION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 22,
      nickname: 'OwnerNick',
      topicKey: 'topic:owner_pref',
      value: 'spoofed',
      timestamp: T0 - 1000,
      privacy: 0,
    },
  ];

  const adapted = adaptLegacyMemoryRecords(records, { asOf: T0 });
  assert.equal(adapted.acceptedEvidence.length, 0);
  assert.equal(adapted.backfilledCount, 0);
  assert.equal(adapted.downgraded.length, 3);
  assert.equal(adapted.excludedRevoked.length, 1);
  assert.ok(adapted.downgraded.some((d) => d.id === 'legacy_no_prov' && d.reason === 'missing_provenance'));
  assert.ok(adapted.downgraded.some((d) => d.id === 'mixed_1' && d.reason === 'mixed_group_private_blocked'));
  assert.ok(adapted.downgraded.some((d) => d.id === 'nick_only' && d.reason === 'unmappable_identity'));
});

test('isolates same person across platforms with different permissions and compares current vs proposed policy', () => {
  const records = [
    // Private scope fact for u_100
    {
      id: 'priv_1',
      eventRole: ADAPTER_ROLES.USER_CONFIRMATION,
      source: 'chat:private:u_100',
      origin_chat: 'private:u_100',
      origin_seq: 1,
      authorId: 'u_100',
      nickname: 'Master',
      topicKey: 'topic:key',
      value: 'private_only_secret',
      timestamp: T0 - 2000,
      privacy: 1,
      retired: 0,
      is_active: 1,
    },
    // Group scope fact for same u_100
    {
      id: 'grp_1',
      eventRole: ADAPTER_ROLES.INGESTION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 2,
      authorId: 'u_100',
      nickname: 'Master',
      topicKey: 'topic:key',
      value: 'group_safe_val',
      timestamp: T0 - 1500,
      privacy: 0,
      retired: 0,
      is_active: 1,
    },
    // Same-day duplicate injection & retrieval noise
    {
      id: 'grp_inj_dup',
      eventRole: ADAPTER_ROLES.INJECTION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 3,
      authorId: 'u_100',
      topicKey: 'topic:key',
      value: 'group_safe_val',
      timestamp: T0 - 1000,
      privacy: 0,
    },
    // Mixed group+private leak attempt
    {
      id: 'grp_mixed_leak',
      eventRole: ADAPTER_ROLES.INGESTION,
      source: 'chat:group:1001',
      origin_chat: 'group:1001',
      origin_seq: 4,
      authorId: 'u_100',
      topicKey: 'topic:leak',
      value: 'leaked_private_info',
      timestamp: T0 - 500,
      privacy: 1,
    },
  ];

  const comparison = compareBridgePolicies({
    asOf: T0,
    trustedScope: { sourceDomain: 'group:1001', permissionScope: 'group:1001' },
    query: { topicKeys: ['topic:key'] },
    byteBudget: 2048,
    records,
  });

  assert.equal(comparison.proposed.stats.crossDomainLeaked, 0);
  assert.equal(comparison.metrics.privacy.proposedPrivacyLeaks, 0);
  assert.ok(comparison.metrics.privacy.currentPrivacyLeaks > 0);
  assert.ok(comparison.metrics.duplication.proposedDuplicateRate <= comparison.metrics.duplication.currentDuplicateRate);
  assert.ok(comparison.metrics.budget.proposedUsedBytes <= 2048);
  assert.ok(Array.isArray(comparison.traceability));
});

test('counterexamples: same nickname with different authorIds never merge, and is_private=true in group is blocked', () => {
  const adapted = adaptLegacyMemoryRecords(
    [
      {
        id: 'a1',
        eventRole: ADAPTER_ROLES.INGESTION,
        source: 'chat:group:1001',
        origin_chat: 'group:1001',
        origin_seq: 1,
        authorId: '10001',
        nickname: 'SameNick',
        topicKey: 'pref:tea',
        value: 'green',
        timestamp: T0 - 2000,
        privacy: 0,
      },
      {
        id: 'a2',
        eventRole: ADAPTER_ROLES.INGESTION,
        source: 'chat:group:1001',
        origin_chat: 'group:1001',
        origin_seq: 2,
        authorId: '10002',
        nickname: 'SameNick',
        topicKey: 'pref:tea',
        value: 'green',
        timestamp: T0 - 1000,
        privacy: 0,
      },
      {
        id: 'a3_priv_flag',
        eventRole: ADAPTER_ROLES.INGESTION,
        source: 'chat:group:1001',
        origin_chat: 'group:1001',
        origin_seq: 3,
        authorId: '10001',
        topicKey: 'pref:secret',
        value: 'leak',
        timestamp: T0 - 500,
        privacy: 0,
        is_private: true,
      },
    ],
    { asOf: T0 },
  );

  assert.equal(adapted.acceptedEvidence.length, 2);
  assert.equal(adapted.acceptedEvidence[0].subjectId, '10001');
  assert.equal(adapted.acceptedEvidence[1].subjectId, '10002');
  assert.ok(adapted.downgraded.some((d) => d.id === 'a3_priv_flag' && d.reason === 'mixed_group_private_blocked'));
});
