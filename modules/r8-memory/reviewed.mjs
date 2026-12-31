/**
 * Pure offline joint-acceptance interface for R8 memory deepening.
 * Accepts filter-stage rows ({ decision, event }) and returns the standard
 * deepening analysis plus a content-free `interests` array for consolidated facts.
 */

import { EPISTEMIC_STATUS, EVIDENCE_KINDS, ORIGIN_TYPES, SUGGESTION_TYPES } from './constants.mjs';
import { analyzeMemoryDeepening } from './engine.mjs';

export const REVIEWED_DOMAIN_KINDS = Object.freeze({
  GROUP_CHAT: 'group_chat',
  PRIVATE_CHAT: 'private_chat',
});

const ALLOWED_DOMAIN_KINDS = new Set(Object.values(REVIEWED_DOMAIN_KINDS));

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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
  if (!raw.domain || typeof raw.domain !== 'object' || Array.isArray(raw.domain)) {
    return { ok: false, reason: 'invalid_domain' };
  }
  if (!ALLOWED_DOMAIN_KINDS.has(raw.domain.kind)) {
    return { ok: false, reason: 'invalid_domain_kind' };
  }
  if (!isNonEmptyString(raw.domain.domainId)) {
    return { ok: false, reason: 'invalid_domainId' };
  }
  if (!isNonEmptyString(raw.domain.sessionId)) {
    return { ok: false, reason: 'invalid_sessionId' };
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

  return {
    ok: true,
    value: Object.freeze({
      version: 1,
      eventId: raw.eventId.trim(),
      timestamp: raw.timestamp,
      domain: Object.freeze({
        kind: raw.domain.kind,
        domainId: raw.domain.domainId.trim(),
        sessionId: raw.domain.sessionId.trim(),
      }),
      scopeId: raw.scopeId.trim(),
      subjectId: raw.subjectId.trim(),
      topicKey: raw.topicKey.trim(),
      value: raw.value.trim(),
    }),
  };
}

/**
 * Analyze filter-reviewed rows ({ decision, event }) as of `asOf`.
 * Only `decision === 'pass'` with a valid event enters memory analysis;
 * all other decisions leave zero trace.
 */
export function analyzeReviewed(rows, asOf) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array');
  }

  const evidence = [];
  const rejectedReviewed = [];
  const partitionMeta = new Map();
  const eventTimestampByKey = new Map();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || row.decision !== 'pass') {
      // Non-pass decisions must leave zero trace and never act as evidence.
      continue;
    }

    const res = validateReviewedEvent(row.event);
    if (!res.ok) {
      rejectedReviewed.push({
        index: i,
        code: 'invalid_reviewed_event',
        reason: res.reason,
      });
      continue;
    }

    const ev = res.value;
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
    });
  }

  const analysis = analyzeMemoryDeepening({
    memories: [],
    evidence,
    asOf,
  });

  analysis.diagnostics.rejectedReviewed = rejectedReviewed;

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
