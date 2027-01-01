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

const SAFE_ABSTRACT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function safeAbstractId(value, fallback = 'redacted') {
  if (typeof value === 'string' && SAFE_ABSTRACT_ID_RE.test(value)) {
    return value;
  }
  return fallback;
}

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

const ISO_STRICT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year, month) {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

export function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = ISO_STRICT_RE.exec(trimmed);
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

    if (month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;

    let offsetMs = 0;
    if (match[8] !== 'Z') {
      const sign = match[9] === '-' ? -1 : 1;
      const offH = Number(match[10]);
      const offM = Number(match[11]);
      if (offH > 23 || offM > 59) return null;
      offsetMs = sign * (offH * 60 + offM) * 60_000;
    }

    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
    return Number.isSafeInteger(utcMs) && utcMs >= 0 ? utcMs : null;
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

  let validUntil = null;
  if (raw.validUntil !== undefined && raw.validUntil !== null) {
    validUntil = parseTimestamp(raw.validUntil);
    if (validUntil === null) {
      return { ok: false, reason: 'invalid_validUntil' };
    }
  }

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

  let validUntil = null;
  if (raw.validUntil !== undefined && raw.validUntil !== null) {
    validUntil = parseTimestamp(raw.validUntil);
    if (validUntil === null) {
      return { ok: false, reason: 'invalid_validUntil' };
    }
  }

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
