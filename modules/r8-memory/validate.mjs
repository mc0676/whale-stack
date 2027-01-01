/**
 * Strict input validation and normalization for R8 memory deepening.
 * Enforces abstract provenance contracts (sourceDomain, eventId, timestamp, permissionScope)
 * and guarantees input immutability (never mutates caller objects).
 */

import {
  DEFAULT_POLICY,
  EPISTEMIC_STATUS,
  EVIDENCE_KINDS,
  ORIGIN_TYPES,
} from './constants.mjs';

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function compareStrings(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export const ALLOWED_REVIEWED_DOMAIN_KINDS = Object.freeze(new Set(['group_chat', 'private_chat']));

export function validateDomainTriplet(domain) {
  if (!domain || typeof domain !== 'object' || Array.isArray(domain)) {
    return null;
  }
  if (
    !ALLOWED_REVIEWED_DOMAIN_KINDS.has(domain.kind) ||
    !isNonEmptyString(domain.domainId) ||
    !isNonEmptyString(domain.sessionId)
  ) {
    return null;
  }
  return Object.freeze({
    kind: domain.kind,
    domainId: domain.domainId.trim(),
    sessionId: domain.sessionId.trim(),
  });
}

export function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

export function makePartitionKey(sourceDomain, permissionScope) {
  return JSON.stringify([sourceDomain, permissionScope]);
}

export function normalizePolicy(rawPolicy = {}) {
  const policy = rawPolicy && typeof rawPolicy === 'object' ? rawPolicy : {};
  const consolidationMinIndependent =
    Number.isInteger(policy.consolidationMinIndependent) && policy.consolidationMinIndependent >= 1
      ? policy.consolidationMinIndependent
      : DEFAULT_POLICY.consolidationMinIndependent;
  const impressionFactMinIndependent =
    Number.isInteger(policy.impressionFactMinIndependent) && policy.impressionFactMinIndependent >= 1
      ? policy.impressionFactMinIndependent
      : DEFAULT_POLICY.impressionFactMinIndependent;
  const decayStaleAfterMs =
    typeof policy.decayStaleAfterMs === 'number' &&
    Number.isFinite(policy.decayStaleAfterMs) &&
    policy.decayStaleAfterMs > 0
      ? policy.decayStaleAfterMs
      : DEFAULT_POLICY.decayStaleAfterMs;

  return Object.freeze({
    consolidationMinIndependent,
    impressionFactMinIndependent,
    decayStaleAfterMs,
  });
}

const VALID_KINDS = new Set(Object.values(EVIDENCE_KINDS));
const VALID_ORIGINS = new Set(Object.values(ORIGIN_TYPES));

export function validateEvidenceItem(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'evidence_not_object' };
  }
  if (!isNonEmptyString(raw.sourceDomain)) {
    return { ok: false, reason: 'missing_sourceDomain' };
  }
  if (!isNonEmptyString(raw.eventId)) {
    return { ok: false, reason: 'missing_eventId' };
  }
  if (!isNonEmptyString(raw.permissionScope)) {
    return { ok: false, reason: 'missing_permissionScope' };
  }
  const timestamp = parseTimestamp(raw.timestamp);
  if (timestamp === null) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : EVIDENCE_KINDS.OBSERVATION;
  const originType = VALID_ORIGINS.has(raw.originType) ? raw.originType : ORIGIN_TYPES.PRIMARY;

  const isRecallOrReinjection =
    Boolean(raw.isRecall) ||
    Boolean(raw.isReinjection) ||
    Boolean(raw.isSelfRestatement) ||
    kind === EVIDENCE_KINDS.RECALL ||
    kind === EVIDENCE_KINDS.REINJECTION ||
    originType === ORIGIN_TYPES.RECALL ||
    originType === ORIGIN_TYPES.REINJECTION ||
    originType === ORIGIN_TYPES.MEMORY_ECHO ||
    originType === ORIGIN_TYPES.SELF_RESTATEMENT;

  const isEmotionalExpression =
    Boolean(raw.isEmotionalExpression) ||
    Boolean(raw.emotionOnly) ||
    originType === ORIGIN_TYPES.EMOTION_EXPRESSION;

  const emotionIntensity =
    typeof raw.emotionIntensity === 'number' && Number.isFinite(raw.emotionIntensity)
      ? Math.max(0, Math.min(1, raw.emotionIntensity))
      : 0;

  const relayOrOriginId = isNonEmptyString(raw.relayOfEventId)
    ? raw.relayOfEventId.trim()
    : isNonEmptyString(raw.canonicalEventId)
      ? raw.canonicalEventId.trim()
      : isNonEmptyString(raw.originEventId)
        ? raw.originEventId.trim()
        : null;

  const retractedEventIds = [];
  if (isNonEmptyString(raw.retractsEventId)) {
    retractedEventIds.push(raw.retractsEventId.trim());
  }
  if (Array.isArray(raw.retractedEventIds)) {
    for (const id of raw.retractedEventIds) {
      if (isNonEmptyString(id)) {
        retractedEventIds.push(id.trim());
      }
    }
  }

  const validUntil = raw.validUntil !== undefined && raw.validUntil !== null
    ? parseTimestamp(raw.validUntil)
    : null;

  const epistemicHint =
    raw.epistemicHint === EPISTEMIC_STATUS.FACT || raw.epistemicHint === EPISTEMIC_STATUS.SPECULATION
      ? raw.epistemicHint
      : null;

  const category =
    raw.category === 'impression' || isNonEmptyString(raw.impressionTrait)
      ? 'impression'
      : 'memory';

  return {
    ok: true,
    value: Object.freeze({
      sourceDomain: raw.sourceDomain.trim(),
      eventId: raw.eventId.trim(),
      timestamp,
      permissionScope: raw.permissionScope.trim(),
      partitionKey: makePartitionKey(raw.sourceDomain.trim(), raw.permissionScope.trim()),
      kind,
      originType,
      isRecallOrReinjection,
      isEmotionalExpression,
      emotionIntensity,
      originEventId: relayOrOriginId,
      echoOfEventId: isNonEmptyString(raw.echoOfEventId) ? raw.echoOfEventId.trim() : null,
      subjectId: isNonEmptyString(raw.subjectId) ? raw.subjectId.trim() : null,
      topicKey: isNonEmptyString(raw.topicKey)
        ? raw.topicKey.trim()
        : isNonEmptyString(raw.impressionTrait)
          ? raw.impressionTrait.trim()
          : null,
      value: raw.value !== undefined ? raw.value : raw.claimValue !== undefined ? raw.claimValue : null,
      category,
      impressionTrait: isNonEmptyString(raw.impressionTrait) ? raw.impressionTrait.trim() : null,
      epistemicHint,
      explicitRemember: Boolean(raw.explicitRemember || raw.pinned),
      targetMemoryId: isNonEmptyString(raw.targetMemoryId) ? raw.targetMemoryId.trim() : null,
      supersedesMemoryId: isNonEmptyString(raw.supersedesMemoryId) ? raw.supersedesMemoryId.trim() : null,
      supersedesEventId: isNonEmptyString(raw.supersedesEventId) ? raw.supersedesEventId.trim() : null,
      retractedEventIds: Object.freeze([...new Set(retractedEventIds)]),
      validUntil,
    }),
  };
}

export function validateMemoryItem(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'memory_not_object' };
  }
  if (!isNonEmptyString(raw.memoryId)) {
    return { ok: false, reason: 'missing_memoryId' };
  }
  if (!isNonEmptyString(raw.sourceDomain)) {
    return { ok: false, reason: 'missing_sourceDomain' };
  }
  if (!isNonEmptyString(raw.permissionScope)) {
    return { ok: false, reason: 'missing_permissionScope' };
  }
  const createdAt = parseTimestamp(raw.createdAt);
  if (createdAt === null) {
    return { ok: false, reason: 'invalid_createdAt' };
  }
  const lastVerifiedAt =
    raw.lastVerifiedAt !== undefined && raw.lastVerifiedAt !== null
      ? parseTimestamp(raw.lastVerifiedAt)
      : raw.updatedAt !== undefined && raw.updatedAt !== null
        ? parseTimestamp(raw.updatedAt)
        : createdAt;

  if (lastVerifiedAt === null) {
    return { ok: false, reason: 'invalid_lastVerifiedAt' };
  }

  const validUntil = raw.validUntil !== undefined && raw.validUntil !== null
    ? parseTimestamp(raw.validUntil)
    : null;

  const evidenceEventIds = Array.isArray(raw.evidenceEventIds)
    ? Object.freeze(raw.evidenceEventIds.filter(isNonEmptyString).map((s) => s.trim()))
    : Object.freeze([]);

  return {
    ok: true,
    value: Object.freeze({
      memoryId: raw.memoryId.trim(),
      sourceDomain: raw.sourceDomain.trim(),
      permissionScope: raw.permissionScope.trim(),
      partitionKey: makePartitionKey(raw.sourceDomain.trim(), raw.permissionScope.trim()),
      subjectId: isNonEmptyString(raw.subjectId) ? raw.subjectId.trim() : null,
      topicKey: isNonEmptyString(raw.topicKey) ? raw.topicKey.trim() : null,
      value: raw.value !== undefined ? raw.value : null,
      category: raw.category === 'impression' ? 'impression' : 'memory',
      epistemicStatus:
        raw.epistemicStatus === EPISTEMIC_STATUS.SPECULATION
          ? EPISTEMIC_STATUS.SPECULATION
          : EPISTEMIC_STATUS.FACT,
      explicitRemember: Boolean(raw.explicitRemember || raw.pinned),
      importantExperience: Boolean(raw.importantExperience || raw.importance === 'high'),
      createdAt,
      lastVerifiedAt,
      validUntil,
      evidenceEventIds,
    }),
  };
}
