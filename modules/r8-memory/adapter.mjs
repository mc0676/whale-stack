/**
 * Offline read-only adapter aligning R8 memory deepening with the repository's
 * public memory contracts (`memory/PROMPTS.md`, `privacy_guard.py`, `verified_evidence.py`,
 * `scoped_search.py`).
 *
 * Purely advisory and read-only: never writes to SQLite, never mutates inputs,
 * never trusts nicknames for identity, and never backfills missing provenance.
 */

import { EVIDENCE_KINDS, ORIGIN_TYPES } from './constants.mjs';
import { isNonEmptyString, parseTimestamp, safeAbstractId } from './validate.mjs';
import { SELECTOR_CATEGORIES, selectMemorySuggestions } from './selector.mjs';

export const ADAPTER_ROLES = Object.freeze({
  INGESTION: 'ingestion', // capture / 收录
  RETRIEVAL: 'retrieval', // search / 检索
  INJECTION: 'injection', // systemPrompt.context recall / 注入
  TOKEN_HIT: 'token_hit', // track_mentions / 词元命中
  USER_CONFIRMATION: 'user_confirmation', // verified user confirmation / 真实用户确认
  USER_COUNTER_EVIDENCE: 'user_counter_evidence', // user contradiction / 真实用户反证
  BRIDGE_RELAY: 'bridge_relay', // bridge relay (non-evidence)
  MODEL_RESTATEMENT: 'model_restatement', // LLM restatement (non-evidence)
  TOOL_QUERY: 'tool_query', // tool query (non-evidence)
});

const INDEPENDENT_ROLES = new Set([
  ADAPTER_ROLES.INGESTION,
  ADAPTER_ROLES.USER_CONFIRMATION,
  ADAPTER_ROLES.USER_COUNTER_EVIDENCE,
]);

const NON_EVIDENCE_ROLES = new Set([
  ADAPTER_ROLES.RETRIEVAL,
  ADAPTER_ROLES.INJECTION,
  ADAPTER_ROLES.TOKEN_HIT,
  ADAPTER_ROLES.BRIDGE_RELAY,
  ADAPTER_ROLES.MODEL_RESTATEMENT,
  ADAPTER_ROLES.TOOL_QUERY,
]);

function isValidPlatformActorId(val) {
  if (!isNonEmptyString(val)) return false;
  const trimmed = val.trim();
  if (trimmed.toLowerCase() === 'unknown' || trimmed.toLowerCase() === 'anonymous') {
    return false;
  }
  return true;
}

function normalizeScopeFromLegacy(source, originChat) {
  const s = isNonEmptyString(source) ? source.trim() : null;
  const oc = isNonEmptyString(originChat) ? originChat.trim() : null;
  if (!s || !oc) return { ok: false, reason: 'missing_provenance' };

  const expectedSource = s.startsWith('chat:') ? s.slice(5) : s;
  if (expectedSource !== oc) {
    return { ok: false, reason: 'mixed_group_private_blocked' };
  }
  return { ok: true, scope: oc };
}

/**
 * Adapt legacy/public contract records into read-only R8 evidence & traceability items.
 * Never writes to DB, never uses `nickname` for identity, never backfills old evidence.
 */
export function adaptLegacyMemoryRecords(records = [], options = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  const asOf = options.asOf !== undefined ? parseTimestamp(options.asOf) : Date.now();
  if (asOf === null) {
    throw new Error('Invalid asOf timestamp');
  }

  const acceptedEvidence = [];
  const nonEvidenceIgnored = [];
  const downgraded = [];
  const excludedRevoked = [];
  const traceability = [];

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    if (!raw || typeof raw !== 'object' || !isNonEmptyString(raw.id)) {
      downgraded.push({ index: i, id: `invalid_${i}`, reason: 'invalid_record' });
      continue;
    }

    const id = raw.id.trim();
    const safeId = safeAbstractId(id, `rec_${i}`);
    const role = raw.eventRole;

    // 1. Revoked / retired / inactive -> exclude immediately
    if (raw.revoked === true || raw.retired === 1 || raw.is_active === 0) {
      excludedRevoked.push({ id: safeId, reason: 'revoked_or_retired' });
      traceability.push({ id: safeId, role, status: 'excluded', reason: 'revoked_or_retired' });
      continue;
    }

    // 2. Non-evidence roles (retrieval, injection, token_hit, bridge, model, tool)
    if (NON_EVIDENCE_ROLES.has(role)) {
      nonEvidenceIgnored.push({ id: safeId, role, reason: 'non_independent_role' });
      traceability.push({ id: safeId, role, status: 'ignored_non_evidence', reason: 'non_independent_role' });
      continue;
    }

    if (!INDEPENDENT_ROLES.has(role)) {
      downgraded.push({ id: safeId, reason: 'unknown_event_role', epistemicStatus: 'speculation' });
      traceability.push({ id: safeId, role, status: 'downgraded', reason: 'unknown_event_role' });
      continue;
    }

    // 3. Provenance check (never backfill missing origin_seq/source/origin_chat/timestamp)
    const ts = parseTimestamp(raw.timestamp);
    const hasSeq = Number.isInteger(raw.origin_seq) && raw.origin_seq >= 0;
    const scopeCheck = normalizeScopeFromLegacy(raw.source, raw.origin_chat);
    if (ts === null || !hasSeq || !scopeCheck.ok) {
      const reason = !scopeCheck.ok ? scopeCheck.reason : 'missing_provenance';
      downgraded.push({ id: safeId, reason, epistemicStatus: 'speculation', backfilled: false });
      traceability.push({ id: safeId, role, status: 'downgraded', reason });
      continue;
    }

    const scope = scopeCheck.scope;
    const safeScope = safeAbstractId(scope, 'redacted_scope');

    // 4. Group vs private isolation: privacy=1 or is_private=true inside group scope is blocked
    const isGroupScope = scope.startsWith('group:');
    if (isGroupScope && (raw.privacy === 1 || raw.is_private === true)) {
      downgraded.push({
        id: safeId,
        scope: safeScope,
        reason: 'mixed_group_private_blocked',
        epistemicStatus: 'speculation',
      });
      traceability.push({ id: safeId, role, scope: safeScope, status: 'blocked', reason: 'mixed_group_private_blocked' });
      continue;
    }

    // 5. Identity check: strictly use platform actor/author ID, NEVER nickname
    const actorId = isValidPlatformActorId(raw.authorId)
      ? raw.authorId.trim()
      : isValidPlatformActorId(raw.qq)
        ? raw.qq.trim()
        : null;

    if (!actorId) {
      downgraded.push({
        id: safeId,
        scope: safeScope,
        reason: 'unmappable_identity',
        epistemicStatus: 'speculation',
      });
      traceability.push({ id: safeId, role, scope: safeScope, status: 'downgraded', reason: 'unmappable_identity' });
      continue;
    }

    if (ts > asOf) {
      downgraded.push({ id: safeId, scope: safeScope, reason: 'future_beyond_as_of', epistemicStatus: 'speculation' });
      traceability.push({ id: safeId, role, scope: safeScope, status: 'excluded', reason: 'future_beyond_as_of' });
      continue;
    }

    const kind =
      role === ADAPTER_ROLES.USER_COUNTER_EVIDENCE
        ? EVIDENCE_KINDS.CORRECTION
        : role === ADAPTER_ROLES.USER_CONFIRMATION
          ? EVIDENCE_KINDS.STATEMENT
          : EVIDENCE_KINDS.OBSERVATION;

    acceptedEvidence.push({
      sourceDomain: scope,
      permissionScope: scope,
      eventId: id,
      timestamp: ts,
      kind,
      originType: ORIGIN_TYPES.PRIMARY,
      subjectId: actorId,
      topicKey: isNonEmptyString(raw.topicKey) ? raw.topicKey.trim() : null,
      value: raw.value,
      explicitRemember: Boolean(raw.explicitRemember),
      role,
    });
    traceability.push({ id, role, scope, actorId, status: 'accepted' });
  }

  return {
    asOf,
    acceptedEvidence,
    nonEvidenceIgnored,
    downgraded,
    excludedRevoked,
    traceability,
    backfilledCount: 0,
    readOnly: true,
  };
}

/**
 * Compare current naive bridge policy vs proposed R8 policy on abstract fixtures,
 * quantifying budget, duplication, privacy leaks, and loss.
 */
export function compareBridgePolicies(input = {}) {
  const {
    asOf: rawAsOf,
    trustedScope,
    query = {},
    byteBudget = 2048,
    records = [],
  } = input || {};

  const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
  if (asOf === null) {
    throw new Error('Invalid asOf timestamp');
  }

  // Current naive baseline: accepts non-evidence roles, trusts mixed/private records without strict scope guard
  const naiveSelected = [];
  let naivePrivacyLeaks = 0;
  let naiveDuplicates = 0;
  const naiveSeen = new Set();

  for (const r of records) {
    if (!r || typeof r !== 'object' || r.revoked === true || r.retired === 1 || r.is_active === 0) {
      continue;
    }
    const item = {
      id: r.id,
      topicKey: r.topicKey,
      value: r.value,
      timestamp: r.timestamp,
      role: r.eventRole,
    };
    const nextBytes = Buffer.byteLength(JSON.stringify([...naiveSelected, item]), 'utf8');
    if (nextBytes > byteBudget) continue;

    if (r.privacy === 1 && trustedScope?.permissionScope?.startsWith('group:')) {
      naivePrivacyLeaks++;
    }
    const dupKey = JSON.stringify([r.topicKey, r.value]);
    if (naiveSeen.has(dupKey)) {
      naiveDuplicates++;
    }
    naiveSeen.add(dupKey);
    naiveSelected.push(item);
  }

  const currentUsedBytes =
    naiveSelected.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(naiveSelected), 'utf8');

  // Proposed R8 policy: adapt -> selectMemorySuggestions
  const adapted = adaptLegacyMemoryRecords(records, { asOf });
  const candidates = adapted.acceptedEvidence.map((ev) => ({
    id: ev.eventId,
    sourceDomain: ev.sourceDomain,
    permissionScope: ev.permissionScope,
    subjectId: ev.subjectId,
    topicKey: ev.topicKey,
    category:
      ev.kind === EVIDENCE_KINDS.CORRECTION
        ? SELECTOR_CATEGORIES.CORRECTED
        : ev.explicitRemember
          ? SELECTOR_CATEGORIES.EXPLICIT_REMEMBER
          : SELECTOR_CATEGORIES.FACT,
    value: ev.value,
    timestamp: ev.timestamp,
    verified: true,
  }));

  const proposed = selectMemorySuggestions({
    asOf,
    trustedScope,
    query,
    byteBudget,
    candidates,
  });

  return {
    asOf,
    adapted,
    proposed,
    traceability: adapted.traceability,
    metrics: {
      budget: {
        byteBudget,
        currentUsedBytes,
        proposedUsedBytes: proposed.usedBytes,
      },
      duplication: {
        currentDuplicateRate:
          naiveSelected.length === 0
            ? 0
            : Number((naiveDuplicates / naiveSelected.length).toFixed(4)),
        proposedDuplicateRate: proposed.stats.duplicateRate,
      },
      privacy: {
        currentPrivacyLeaks: naivePrivacyLeaks,
        proposedPrivacyLeaks: proposed.stats.crossDomainLeaked,
        blockedMixedOrCrossScope:
          proposed.stats.crossDomainBlocked +
          adapted.downgraded.filter((d) => d.reason === 'mixed_group_private_blocked').length,
      },
      loss: {
        proposedCoreDropped: proposed.omitted.filter((o) => o.reason === 'byte_budget_exceeded')
          .length,
        conservativeDowngrades: adapted.downgraded.length,
      },
    },
  };
}
