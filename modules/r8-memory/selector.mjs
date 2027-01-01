/**
 * Pure offline memory suggestion selector (`selectMemorySuggestions`).
 *
 * Selects structured advisory memory items within a trusted session scope
 * under a strict UTF-8 byte budget, preserving quote integrity, suppressing
 * high-frequency chatter, deduplicating, withholding conflicts conservatively,
 * and tracing all omissions deterministically.
 *
 * Never mutates actual injection or weights.
 */

import {
  compareStrings,
  isNonEmptyString,
  parseTimestamp,
  safeAbstractId,
  validateDomainTriplet,
  valuesEqual,
} from './validate.mjs';
import { DEFAULT_REVIEWED_SHORT_TERM_TTL_MS } from './reviewed.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

export const SELECTOR_CATEGORIES = Object.freeze({
  FACT: 'fact',
  SPECULATION: 'speculation',
  EXPLICIT_REMEMBER: 'explicit_remember',
  OPEN_TODO: 'open_todo',
  CORRECTED: 'corrected',
});

export const OMISSION_REASONS = Object.freeze({
  INVALID_CANDIDATE: 'invalid_candidate',
  CROSS_DOMAIN_ISOLATED: 'cross_domain_isolated',
  RETRACTED: 'retracted',
  UNVERIFIED_OR_RECALL: 'unverified_or_recall',
  FUTURE_BEYOND_AS_OF: 'future_beyond_as_of',
  OUTDATED: 'outdated',
  CONFLICT_WITHHELD: 'conflict_withheld',
  DUPLICATE: 'duplicate',
  CHATTER_SUPPRESSED: 'chatter_suppressed',
  BYTE_BUDGET_EXCEEDED: 'byte_budget_exceeded',
});

const VALID_CATEGORIES = new Set(Object.values(SELECTOR_CATEGORIES));

const CATEGORY_PRIORITY = Object.freeze({
  [SELECTOR_CATEGORIES.EXPLICIT_REMEMBER]: 1000,
  [SELECTOR_CATEGORIES.CORRECTED]: 900,
  [SELECTOR_CATEGORIES.OPEN_TODO]: 850,
  [SELECTOR_CATEGORIES.FACT]: 700,
  [SELECTOR_CATEGORIES.SPECULATION]: 300,
});

function utf8Bytes(str) {
  return Buffer.byteLength(str, 'utf8');
}

/**
 * Normalize either new `{ domain: { kind, domainId, sessionId }, scopeId, subjectId? }`
 * or legacy `{ sourceDomain, permissionScope, subjectId? }` into a collision-free trusted scope
 * aligned with `createReviewedLedger` and `analyzeReviewed`.
 */
export function toTrustedScope(rawScope) {
  if (!rawScope || typeof rawScope !== 'object') {
    throw new Error('Invalid trustedScope: must be an object');
  }

  const subjectId = isNonEmptyString(rawScope.subjectId) ? rawScope.subjectId.trim() : null;

  if (rawScope.domain && typeof rawScope.domain === 'object') {
    const cleanDomain = validateDomainTriplet(rawScope.domain);
    if (!cleanDomain || !isNonEmptyString(rawScope.scopeId)) {
      throw new Error('Invalid trustedScope: malformed domain triplet or scopeId');
    }
    const cleanScopeId = rawScope.scopeId.trim();
    return Object.freeze({
      sourceDomain: JSON.stringify([cleanDomain.kind, cleanDomain.domainId, cleanDomain.sessionId]),
      permissionScope: cleanScopeId,
      domain: cleanDomain,
      scopeId: cleanScopeId,
      subjectId,
    });
  }

  if (!isNonEmptyString(rawScope.sourceDomain) || !isNonEmptyString(rawScope.permissionScope)) {
    throw new Error('Invalid trustedScope: sourceDomain and permissionScope are required');
  }

  return Object.freeze({
    sourceDomain: rawScope.sourceDomain.trim(),
    permissionScope: rawScope.permissionScope.trim(),
    domain: null,
    scopeId: null,
    subjectId,
  });
}

function extractCandidateScope(raw) {
  if (raw.domain && typeof raw.domain === 'object') {
    const cleanDomain = validateDomainTriplet(raw.domain);
    if (!cleanDomain || !isNonEmptyString(raw.scopeId)) {
      return null;
    }
    return {
      isTriplet: true,
      sourceDomain: JSON.stringify([cleanDomain.kind, cleanDomain.domainId, cleanDomain.sessionId]),
      permissionScope: raw.scopeId.trim(),
    };
  }
  if (isNonEmptyString(raw.sourceDomain) && isNonEmptyString(raw.permissionScope)) {
    return {
      isTriplet: false,
      sourceDomain: raw.sourceDomain.trim(),
      permissionScope: raw.permissionScope.trim(),
    };
  }
  return null;
}

function cloneQuote(rawQuote) {
  if (!rawQuote || typeof rawQuote !== 'object') return undefined;
  const out = {};
  if (isNonEmptyString(rawQuote.eventId)) out.eventId = rawQuote.eventId.trim();
  if (typeof rawQuote.text === 'string') out.text = rawQuote.text;
  if (isNonEmptyString(rawQuote.sourceRef)) out.sourceRef = rawQuote.sourceRef.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildQueryContext(query) {
  const topicSet = new Set(Array.isArray(query.topicKeys) ? query.topicKeys : []);
  const subjectSet = new Set(Array.isArray(query.subjectIds) ? query.subjectIds : []);
  const keywords = Array.isArray(query.keywords)
    ? query.keywords.filter(isNonEmptyString).map((k) => k.toLowerCase())
    : [];
  return { topicSet, subjectSet, keywords };
}

function scoreCandidate(item, asOf, queryCtx) {
  let score = CATEGORY_PRIORITY[item.category] ?? 0;
  const { topicSet, subjectSet, keywords } = queryCtx;

  const topicMatched = topicSet.has(item.topicKey);
  if (topicMatched) score += 500;
  if (item.subjectId && subjectSet.has(item.subjectId)) score += 250;

  if (keywords.length > 0) {
    const haystack = `${item.topicKey} ${typeof item.value === 'string' ? item.value : ''}`.toLowerCase();
    for (const kw of keywords) {
      if (haystack.includes(kw)) score += 150;
    }
  }

  const ageMs = Math.max(0, asOf - item.timestamp);
  score += 200 * Math.exp(-ageMs / (7 * DAY_MS));

  const isChatter = Boolean(item.isChatter) || (Number(item.frequency) >= 10 && !topicMatched);
  if (isChatter) {
    score -= 600;
  }

  return { score, isChatter };
}

/**
 * Select structured memory suggestions within `trustedScope` and `byteBudget` (UTF-8 bytes).
 */
export function selectMemorySuggestions(input = {}) {
  const {
    asOf: rawAsOf,
    trustedScope: rawTrustedScope,
    query = {},
    byteBudget = 4096,
    maxChatterItems = 2,
    shortTermTtlMs = DEFAULT_REVIEWED_SHORT_TERM_TTL_MS,
    retractedEventIds = [],
    candidates = [],
  } = input || {};

  const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
  if (asOf === null) {
    throw new Error('Invalid asOf timestamp');
  }
  const trusted = toTrustedScope(rawTrustedScope);

  if (!Number.isInteger(byteBudget) || byteBudget < 0) {
    throw new Error('Invalid byteBudget: must be a non-negative integer');
  }
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }

  const retractedSet = new Set(
    Array.isArray(retractedEventIds)
      ? retractedEventIds.filter(isNonEmptyString).map((s) => s.trim())
      : [],
  );

  const omitted = [];
  const omissionReasons = {};
  const recordOmission = (entry) => {
    omitted.push(entry);
    omissionReasons[entry.reason] = (omissionReasons[entry.reason] || 0) + 1;
  };

  let crossDomainBlocked = 0;
  let retractedBlocked = 0;
  let duplicatesRemoved = 0;
  let chatterSuppressed = 0;

  const inScopeCandidates = [];

  // 1. Filter by retraction & trustedScope FIRST (prevents out-of-scope IDs from poisoning in-scope)
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i];
    if (!raw || typeof raw !== 'object' || !isNonEmptyString(raw.id)) {
      recordOmission({
        id: `invalid_${i}`,
        reason: OMISSION_REASONS.INVALID_CANDIDATE,
      });
      continue;
    }

    const id = raw.id.trim();
    const quoteEventId =
      raw.quote && typeof raw.quote === 'object' && isNonEmptyString(raw.quote.eventId)
        ? raw.quote.eventId.trim()
        : null;

    if (
      raw.retracted === true ||
      retractedSet.has(id) ||
      (isNonEmptyString(raw.eventId) && retractedSet.has(raw.eventId.trim())) ||
      (quoteEventId && retractedSet.has(quoteEventId))
    ) {
      retractedBlocked++;
      recordOmission({
        ref: `cand_${i}`,
        reason: OMISSION_REASONS.RETRACTED,
      });
      continue;
    }

    const candScope = extractCandidateScope(raw);
    const candSubjectId = isNonEmptyString(raw.subjectId) ? raw.subjectId.trim() : null;
    const subjectMismatch = trusted.subjectId !== null && candSubjectId !== trusted.subjectId;
    const formatMismatch = candScope && candScope.isTriplet !== (trusted.domain !== null);

    if (
      !candScope ||
      formatMismatch ||
      candScope.sourceDomain !== trusted.sourceDomain ||
      candScope.permissionScope !== trusted.permissionScope ||
      subjectMismatch
    ) {
      crossDomainBlocked++;
      recordOmission({
        ref: `cand_${i}`,
        reason: OMISSION_REASONS.CROSS_DOMAIN_ISOLATED,
      });
      continue;
    }

    if (raw.verified === false || raw.isRecall === true || raw.isReinjection === true) {
      recordOmission({
        ref: `cand_${i}`,
        reason: OMISSION_REASONS.UNVERIFIED_OR_RECALL,
      });
      continue;
    }

    const ts = parseTimestamp(raw.timestamp);
    if (
      ts === null ||
      !isNonEmptyString(raw.topicKey) ||
      !VALID_CATEGORIES.has(raw.category) ||
      raw.value === undefined
    ) {
      recordOmission({
        ref: `cand_${i}`,
        reason: OMISSION_REASONS.INVALID_CANDIDATE,
      });
      continue;
    }

    if (ts > asOf) {
      recordOmission({
        id: safeAbstractId(id, `cand_${i}`),
        topicKey: safeAbstractId(raw.topicKey.trim(), 'redacted_topic'),
        reason: OMISSION_REASONS.FUTURE_BEYOND_AS_OF,
      });
      continue;
    }

    let validUntil = null;
    if (raw.validUntil !== undefined && raw.validUntil !== null) {
      validUntil = parseTimestamp(raw.validUntil);
      if (validUntil === null) {
        recordOmission({
          ref: `cand_${i}`,
          reason: OMISSION_REASONS.INVALID_CANDIDATE,
        });
        continue;
      }
    }
    if (validUntil !== null && asOf > validUntil) {
      recordOmission({
        id: safeAbstractId(id, `cand_${i}`),
        topicKey: safeAbstractId(raw.topicKey.trim(), 'redacted_topic'),
        reason: OMISSION_REASONS.OUTDATED,
      });
      continue;
    }

    if (raw.ttlClass !== undefined && raw.ttlClass !== null) {
      if (raw.ttlClass !== 'long_term' && raw.ttlClass !== 'short_term') {
        recordOmission({
          ref: `cand_${i}`,
          reason: OMISSION_REASONS.INVALID_CANDIDATE,
        });
        continue;
      }
      if (raw.ttlClass === 'long_term' && raw.ephemeral === true) {
        recordOmission({
          ref: `cand_${i}`,
          reason: OMISSION_REASONS.INVALID_CANDIDATE,
        });
        continue;
      }
    }

    const isShortTerm = raw.ttlClass === 'short_term' || raw.ephemeral === true;
    if (
      isShortTerm &&
      typeof shortTermTtlMs === 'number' &&
      Number.isFinite(shortTermTtlMs) &&
      shortTermTtlMs > 0 &&
      asOf - ts >= shortTermTtlMs
    ) {
      recordOmission({
        id: safeAbstractId(id, `cand_${i}`),
        topicKey: safeAbstractId(raw.topicKey.trim(), 'redacted_topic'),
        reason: OMISSION_REASONS.OUTDATED,
      });
      continue;
    }

    inScopeCandidates.push({
      id,
      sourceDomain: trusted.sourceDomain,
      permissionScope: trusted.permissionScope,
      subjectId: candSubjectId,
      topicKey: raw.topicKey.trim(),
      category: raw.category,
      value: raw.value,
      timestamp: ts,
      isChatter: Boolean(raw.isChatter),
      frequency: typeof raw.frequency === 'number' ? raw.frequency : 1,
      quote: cloneQuote(raw.quote),
    });
  }

  // 2. Deterministic sort before conflict & deduplication (permutation-invariant)
  inScopeCandidates.sort(
    (a, b) =>
      b.timestamp - a.timestamp ||
      compareStrings(a.id, b.id) ||
      compareStrings(JSON.stringify(a.value), JSON.stringify(b.value)),
  );

  // 2a. Same-(subjectId, id) conflict & duplicate check (different subjects with same id never collide)
  const byId = new Map();
  for (const item of inScopeCandidates) {
    const subjIdKey = JSON.stringify([item.subjectId, item.id]);
    if (!byId.has(subjIdKey)) byId.set(subjIdKey, []);
    byId.get(subjIdKey).push(item);
  }

  const afterIdCheck = [];
  for (const items of byId.values()) {
    const distinctVals = [];
    for (const it of items) {
      if (!distinctVals.some((v) => valuesEqual(v, it.value))) {
        distinctVals.push(it.value);
      }
    }
    if (distinctVals.length > 1) {
      for (const it of items) {
        recordOmission({
          id: it.id,
          category: it.category,
          subjectId: it.subjectId,
          topicKey: it.topicKey,
          reason: OMISSION_REASONS.CONFLICT_WITHHELD,
        });
      }
      continue;
    }
    // Same id & same value -> keep first (newest), omit rest as duplicate
    afterIdCheck.push(items[0]);
    for (let i = 1; i < items.length; i++) {
      duplicatesRemoved++;
      recordOmission({
        id: items[i].id,
        category: items[i].category,
        subjectId: items[i].subjectId,
        topicKey: items[i].topicKey,
        reason: OMISSION_REASONS.DUPLICATE,
      });
    }
  }

  // 2b. Correction superseding & same-(subjectId, topicKey) conflict withholding
  const bySubjectTopic = new Map();
  for (const item of afterIdCheck) {
    const stKey = JSON.stringify([item.subjectId, item.topicKey]);
    if (!bySubjectTopic.has(stKey)) bySubjectTopic.set(stKey, []);
    bySubjectTopic.get(stKey).push(item);
  }

  const afterConflictCheck = [];
  for (const items of bySubjectTopic.values()) {
    const corrections = items.filter((it) => it.category === SELECTOR_CATEGORIES.CORRECTED);
    let active = items;

    if (corrections.length > 0) {
      const latestCorrTs = Math.max(...corrections.map((c) => c.timestamp));
      const kept = [];
      for (const it of items) {
        const isSupersededFactOrSpec =
          (it.category === SELECTOR_CATEGORIES.FACT ||
            it.category === SELECTOR_CATEGORIES.SPECULATION) &&
          it.timestamp <= latestCorrTs;
        const isOlderCorrection =
          it.category === SELECTOR_CATEGORIES.CORRECTED && it.timestamp < latestCorrTs;

        if (isSupersededFactOrSpec || isOlderCorrection) {
          recordOmission({
            id: it.id,
            category: it.category,
            subjectId: it.subjectId,
            topicKey: it.topicKey,
            reason: OMISSION_REASONS.OUTDATED,
          });
        } else {
          kept.push(it);
        }
      }
      active = kept;
    }

    // Check conflicts per category within the same (subjectId, topicKey)
    // (e.g. an open_todo and an explicit_remember on the same topicKey do not conflict with each other,
    //  whereas two facts or two corrections with different values on the same topicKey do conflict).
    const byCategory = new Map();
    for (const it of active) {
      if (!byCategory.has(it.category)) byCategory.set(it.category, []);
      byCategory.get(it.category).push(it);
    }

    for (const catItems of byCategory.values()) {
      const distinctVals = [];
      for (const it of catItems) {
        if (!distinctVals.some((v) => valuesEqual(v, it.value))) {
          distinctVals.push(it.value);
        }
      }
      if (distinctVals.length > 1) {
        for (const it of catItems) {
          recordOmission({
            id: it.id,
            category: it.category,
            subjectId: it.subjectId,
            topicKey: it.topicKey,
            reason: OMISSION_REASONS.CONFLICT_WITHHELD,
          });
        }
        continue;
      }
      afterConflictCheck.push(...catItems);
    }
  }

  // 2c. Value/evidence deduplication
  afterConflictCheck.sort(
    (a, b) =>
      b.timestamp - a.timestamp ||
      compareStrings(a.id, b.id) ||
      compareStrings(JSON.stringify(a.value), JSON.stringify(b.value)),
  );

  const queryCtx = buildQueryContext(query);
  const seenDedupeKeys = new Set();
  const deduped = [];

  for (const item of afterConflictCheck) {
    const dedupeKey = JSON.stringify([
      item.category,
      item.subjectId,
      item.topicKey,
      item.value,
    ]);
    if (seenDedupeKeys.has(dedupeKey)) {
      duplicatesRemoved++;
      recordOmission({
        id: item.id,
        category: item.category,
        subjectId: item.subjectId,
        topicKey: item.topicKey,
        reason: OMISSION_REASONS.DUPLICATE,
      });
      continue;
    }
    seenDedupeKeys.add(dedupeKey);
    const { score, isChatter } = scoreCandidate(item, asOf, queryCtx);
    deduped.push({ ...item, score, isChatter });
  }

  // 3. Rank by score desc, timestamp desc, id asc
  deduped.sort(
    (a, b) =>
      b.score - a.score ||
      b.timestamp - a.timestamp ||
      compareStrings(a.id, b.id),
  );

  // 4. Select under strict UTF-8 byte budget (O(1) incremental byte accounting) & anti-chatter cap
  const selected = [];
  let runningBytes = 0;
  let chatterSelected = 0;

  for (const item of deduped) {
    if (item.isChatter && chatterSelected >= maxChatterItems) {
      chatterSuppressed++;
      recordOmission({
        id: item.id,
        category: item.category,
        subjectId: item.subjectId,
        topicKey: item.topicKey,
        reason: OMISSION_REASONS.CHATTER_SUPPRESSED,
      });
      continue;
    }

    const outputItem = {
      id: item.id,
      category: item.category,
      sourceDomain: item.sourceDomain,
      permissionScope: item.permissionScope,
      subjectId: item.subjectId,
      topicKey: item.topicKey,
      value: item.value,
      timestamp: item.timestamp,
      ...(item.quote ? { quote: item.quote } : {}),
      advisoryOnly: true,
    };

    const itemBytes = utf8Bytes(JSON.stringify(outputItem));
    const nextBytes = selected.length === 0 ? 2 + itemBytes : runningBytes + 1 + itemBytes;
    if (nextBytes > byteBudget) {
      recordOmission({
        id: item.id,
        category: item.category,
        subjectId: item.subjectId,
        topicKey: item.topicKey,
        byteSize: itemBytes,
        reason: OMISSION_REASONS.BYTE_BUDGET_EXCEEDED,
      });
      continue;
    }

    selected.push(outputItem);
    runningBytes = nextBytes;
    if (item.isChatter) {
      chatterSelected++;
    }
  }

  omitted.sort(
    (a, b) =>
      compareStrings(a.reason, b.reason) ||
      compareStrings(a.id ?? a.ref ?? '', b.id ?? b.ref ?? '') ||
      compareStrings(a.topicKey ?? '', b.topicKey ?? ''),
  );

  const usedBytes = runningBytes;
  const eligibleInScope = deduped.length;
  const totalInputCandidates = candidates.length;

  return {
    asOf,
    byteBudget,
    usedBytes,
    trustedScope: {
      sourceDomain: trusted.sourceDomain,
      permissionScope: trusted.permissionScope,
      ...(trusted.domain ? { domain: trusted.domain } : {}),
      ...(trusted.scopeId ? { scopeId: trusted.scopeId } : {}),
      ...(trusted.subjectId ? { subjectId: trusted.subjectId } : {}),
    },
    selected,
    omitted,
    stats: {
      totalInputCandidates,
      eligibleInScope,
      selectedCount: selected.length,
      omittedCount: omitted.length,
      coverageRate: eligibleInScope === 0 ? 1 : Number((selected.length / eligibleInScope).toFixed(4)),
      omissionReasons,
      duplicateRate:
        totalInputCandidates === 0
          ? 0
          : Number((duplicatesRemoved / totalInputCandidates).toFixed(4)),
      crossDomainBlocked,
      crossDomainLeaked: 0,
      retractedBlocked,
      chatterSuppressed,
    },
    advisoryOnly: true,
    mutatesInjection: false,
    mutatesWeights: false,
  };
}
