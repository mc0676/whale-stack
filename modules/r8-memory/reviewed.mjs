/**
 * Pure offline joint-acceptance interface for R8 memory deepening.
 * Accepts filter-stage rows ({ decision, event }) and returns the standard
 * deepening analysis plus a content-free `interests` array for consolidated facts.
 */

import { EPISTEMIC_STATUS, EVIDENCE_KINDS, ORIGIN_TYPES, SUGGESTION_TYPES } from './constants.mjs';
import { analyzeMemoryDeepening } from './engine.mjs';
import { compareStrings, isNonEmptyString, validateDomainTriplet } from './validate.mjs';

export const REVIEWED_DOMAIN_KINDS = Object.freeze({
  GROUP_CHAT: 'group_chat',
  PRIVATE_CHAT: 'private_chat',
});

export const DEFAULT_REVIEWED_SHORT_TERM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function isReviewedEventExpired(ev, asOf, policy = {}) {
  if (ev.validUntil !== null && ev.validUntil !== undefined && asOf > ev.validUntil) {
    return true;
  }
  if (ev.explicitRemember || ev.importantExperience || ev.protected) {
    return false;
  }
  if (ev.ttlClass === 'short_term') {
    const shortTtl =
      typeof policy.shortTermTtlMs === 'number' &&
      Number.isFinite(policy.shortTermTtlMs) &&
      policy.shortTermTtlMs > 0
        ? policy.shortTermTtlMs
        : DEFAULT_REVIEWED_SHORT_TERM_TTL_MS;
    return asOf - ev.timestamp >= shortTtl;
  }
  if (
    typeof policy.factStaleAfterMs === 'number' &&
    Number.isFinite(policy.factStaleAfterMs) &&
    policy.factStaleAfterMs > 0
  ) {
    return asOf - ev.timestamp >= policy.factStaleAfterMs;
  }
  return false;
}

/**
 * Strictly validate the public event contract:
 * { version: 1, eventId, timestamp, domain: { kind, domainId, sessionId }, scopeId, subjectId, topicKey, value }
 */
export function validateReviewedEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'event_not_object' };
  }
  if (raw.version !== 1) {
    return { ok: false, reason: 'unsupported_version' };
  }
  if (!isNonEmptyString(raw.eventId)) {
    return { ok: false, reason: 'invalid_eventId' };
  }
  if (
    typeof raw.timestamp !== 'number' ||
    !Number.isSafeInteger(raw.timestamp) ||
    raw.timestamp <= 0
  ) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const cleanDomain = validateDomainTriplet(raw.domain);
  if (!cleanDomain) {
    return {
      ok: false,
      reason:
        !raw.domain || typeof raw.domain !== 'object' || Array.isArray(raw.domain)
          ? 'invalid_domain'
          : !REVIEWED_DOMAIN_KINDS[raw.domain.kind?.toUpperCase?.()] &&
              raw.domain.kind !== 'group_chat' &&
              raw.domain.kind !== 'private_chat'
            ? 'invalid_domain_kind'
            : !isNonEmptyString(raw.domain.domainId)
              ? 'invalid_domainId'
              : 'invalid_sessionId',
    };
  }
  if (!isNonEmptyString(raw.scopeId)) {
    return { ok: false, reason: 'invalid_scopeId' };
  }
  if (!isNonEmptyString(raw.subjectId)) {
    return { ok: false, reason: 'invalid_subjectId' };
  }
  if (!isNonEmptyString(raw.topicKey)) {
    return { ok: false, reason: 'invalid_topicKey' };
  }
  if (!isNonEmptyString(raw.value)) {
    return { ok: false, reason: 'invalid_value' };
  }
  let validUntil = null;
  if (raw.validUntil !== undefined && raw.validUntil !== null) {
    if (
      typeof raw.validUntil !== 'number' ||
      !Number.isSafeInteger(raw.validUntil) ||
      raw.validUntil <= 0
    ) {
      return { ok: false, reason: 'invalid_validUntil' };
    }
    validUntil = raw.validUntil;
  }

  let ttlClass = 'long_term';
  if (raw.ttlClass !== undefined && raw.ttlClass !== null) {
    if (raw.ttlClass !== 'long_term' && raw.ttlClass !== 'short_term') {
      return { ok: false, reason: 'invalid_ttlClass' };
    }
    if (raw.ttlClass === 'long_term' && raw.ephemeral === true) {
      return { ok: false, reason: 'conflicting_ttlClass' };
    }
    ttlClass = raw.ttlClass;
  } else if (raw.ephemeral === true) {
    ttlClass = 'short_term';
  }

  return {
    ok: true,
    value: Object.freeze({
      version: 1,
      eventId: raw.eventId.trim(),
      timestamp: raw.timestamp,
      domain: cleanDomain,
      scopeId: raw.scopeId.trim(),
      subjectId: raw.subjectId.trim(),
      topicKey: raw.topicKey.trim(),
      value: raw.value.trim(),
      ttlClass,
      explicitRemember: Boolean(raw.explicitRemember || raw.pinned),
      importantExperience: Boolean(raw.importantExperience || raw.importance === 'high'),
      validUntil,
    }),
  };
}

export function validateReviewedRow(row) {
  if (row.ttlClass !== undefined) {
    if (
      row.event &&
      typeof row.event === 'object' &&
      row.event.ttlClass !== undefined &&
      row.event.ttlClass !== row.ttlClass
    ) {
      return { ok: false, reason: 'conflicting_ttlClass' };
    }
    return { ok: false, reason: 'misplaced_ttlClass_on_row' };
  }
  return validateReviewedEvent(row.event);
}

/**
 * Analyze filter-reviewed rows ({ decision, event }) as of `asOf`.
 * Only `decision === 'pass'` with a valid event enters memory analysis;
 * all other decisions leave zero trace.
 */
export function analyzeReviewed(rows, asOf, options = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array');
  }
  const policy = options && typeof options === 'object' ? options.policy || {} : {};
  const effectiveAsOf = asOf !== undefined ? asOf : Date.now();

  const evidence = [];
  const rejectedReviewed = [];
  const expiredReviewed = [];
  const partitionMeta = new Map();
  const eventTimestampByKey = new Map();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || row.decision !== 'pass') {
      // Non-pass decisions must leave zero trace and never act as evidence.
      continue;
    }

    const res = validateReviewedRow(row);
    if (!res.ok) {
      rejectedReviewed.push({
        index: i,
        code: 'invalid_reviewed_event',
        reason: res.reason,
      });
      continue;
    }

    const ev = res.value;
    if (ev.timestamp <= effectiveAsOf && isReviewedEventExpired(ev, effectiveAsOf, policy)) {
      expiredReviewed.push({
        eventId: ev.eventId,
        code: 'expired_reviewed_event',
      });
      continue;
    }

    // Collision-free structured keys encoding full domain, scopeId, and subjectId
    const sourceDomain = JSON.stringify([
      ev.domain.kind,
      ev.domain.domainId,
      ev.domain.sessionId,
    ]);
    const permissionScope = JSON.stringify([ev.scopeId, ev.subjectId]);
    const metaKey = JSON.stringify([sourceDomain, permissionScope]);

    if (!partitionMeta.has(metaKey)) {
      partitionMeta.set(metaKey, {
        domain: {
          kind: ev.domain.kind,
          domainId: ev.domain.domainId,
          sessionId: ev.domain.sessionId,
        },
        scopeId: ev.scopeId,
        subjectId: ev.subjectId,
      });
    }

    const evTsKey = JSON.stringify([sourceDomain, permissionScope, ev.eventId]);
    if (!eventTimestampByKey.has(evTsKey)) {
      eventTimestampByKey.set(evTsKey, ev.timestamp);
    }

    evidence.push({
      sourceDomain,
      permissionScope,
      eventId: ev.eventId,
      timestamp: ev.timestamp,
      kind: EVIDENCE_KINDS.OBSERVATION,
      originType: ORIGIN_TYPES.PRIMARY,
      subjectId: ev.subjectId,
      topicKey: ev.topicKey,
      value: ev.value,
      explicitRemember: ev.explicitRemember,
      validUntil: ev.validUntil,
    });
  }

  const analysis = analyzeMemoryDeepening({
    memories: [],
    evidence,
    asOf: effectiveAsOf,
  });

  analysis.diagnostics.rejectedReviewed = rejectedReviewed;
  analysis.diagnostics.expiredReviewed = expiredReviewed;

  const interests = [];
  for (const s of analysis.suggestions) {
    if (
      s.type !== SUGGESTION_TYPES.CONSOLIDATION ||
      s.epistemicStatus !== EPISTEMIC_STATUS.FACT
    ) {
      continue;
    }
    const meta = partitionMeta.get(JSON.stringify([s.sourceDomain, s.permissionScope]));
    if (!meta) continue;

    let latestTs = 0;
    for (const eid of s.evidenceEventIds) {
      const ts = eventTimestampByKey.get(
        JSON.stringify([s.sourceDomain, s.permissionScope, eid]),
      );
      if (typeof ts === 'number' && ts > latestTs) {
        latestTs = ts;
      }
    }

    interests.push({
      domain: { ...meta.domain },
      scopeId: meta.scopeId,
      subjectId: meta.subjectId,
      topicKey: s.topicKey,
      timestamp: latestTs,
      eventIds: [...s.evidenceEventIds].sort(compareStrings),
    });
  }

  interests.sort(
    (a, b) =>
      compareStrings(a.domain.kind, b.domain.kind) ||
      compareStrings(a.domain.domainId, b.domain.domainId) ||
      compareStrings(a.domain.sessionId, b.domain.sessionId) ||
      compareStrings(a.scopeId, b.scopeId) ||
      compareStrings(a.subjectId, b.subjectId) ||
      compareStrings(a.topicKey, b.topicKey) ||
      a.timestamp - b.timestamp,
  );

  return {
    ...analysis,
    interests,
  };
}
