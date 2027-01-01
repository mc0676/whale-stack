/**
 * Pure offline incremental reviewed-memory ledger (`createReviewedLedger`).
 *
 * Supports:
 *  - Per-partition incremental ingestion of `reviewEvent` results ({ decision, event })
 *  - Retraction with tombstone replay protection + monotonic eviction cutoff watermarks
 *    (prevents resurrected facts even under tombstone/topic/partition capacity eviction)
 *  - Conservative conflict handling (conflicted topics are withheld from `interests`)
 *  - Explicit forgetting & expiration policy (event/fact TTL and tombstone TTL) + clock-rollback safety
 *  - Atomic, bounded JSON-serializable snapshots storing only hashes & metadata (zero raw chat text)
 *  - Strict isolation by (domain.kind, domain.domainId, domain.sessionId, scopeId, subjectId)
 */

import { createHash } from 'node:crypto';
import { DEFAULT_POLICY } from './constants.mjs';
import {
  compareStrings,
  isNonEmptyString,
  parseTimestamp,
  safeAbstractId,
  validateDomainTriplet,
} from './validate.mjs';
import {
  DEFAULT_REVIEWED_SHORT_TERM_TTL_MS,
  isReviewedEventExpired,
  validateReviewedRow,
} from './reviewed.mjs';

export const DEFAULT_LEDGER_LIMITS = Object.freeze({
  maxPartitions: 1000,
  maxTopicsPerPartition: 200,
  maxEventsPerTopic: 50,
  maxTombstonesPerPartition: 500,
});

export const DEFAULT_LEDGER_POLICY = Object.freeze({
  consolidationMinIndependent: DEFAULT_POLICY.consolidationMinIndependent,
  factStaleAfterMs: null, // long-term facts do not auto-expire by default
  shortTermTtlMs: DEFAULT_REVIEWED_SHORT_TERM_TTL_MS, // 30 days for short-term actionable evidence
  tombstoneTtlMs: 90 * 24 * 60 * 60 * 1000, // 90 days
});

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isNonNegativeSafeInt(val) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0;
}

function hashValue(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeFullPartitionKey(domain, scopeId, subjectId) {
  return JSON.stringify([domain.kind, domain.domainId, domain.sessionId, scopeId, subjectId]);
}

function normalizeLimits(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pick = (key) =>
    Number.isInteger(src[key]) && src[key] >= 1 ? src[key] : DEFAULT_LEDGER_LIMITS[key];
  return Object.freeze({
    maxPartitions: pick('maxPartitions'),
    maxTopicsPerPartition: pick('maxTopicsPerPartition'),
    maxEventsPerTopic: pick('maxEventsPerTopic'),
    maxTombstonesPerPartition: pick('maxTombstonesPerPartition'),
  });
}

function normalizeLedgerPolicy(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const consolidationMinIndependent =
    Number.isInteger(src.consolidationMinIndependent) && src.consolidationMinIndependent >= 1
      ? src.consolidationMinIndependent
      : DEFAULT_LEDGER_POLICY.consolidationMinIndependent;
  const factStaleAfterMs =
    typeof src.factStaleAfterMs === 'number' &&
    Number.isFinite(src.factStaleAfterMs) &&
    src.factStaleAfterMs > 0
      ? src.factStaleAfterMs
      : DEFAULT_LEDGER_POLICY.factStaleAfterMs;
  const shortTermTtlMs =
    typeof src.shortTermTtlMs === 'number' &&
    Number.isFinite(src.shortTermTtlMs) &&
    src.shortTermTtlMs > 0
      ? src.shortTermTtlMs
      : DEFAULT_LEDGER_POLICY.shortTermTtlMs;
  const tombstoneTtlMs =
    typeof src.tombstoneTtlMs === 'number' &&
    Number.isFinite(src.tombstoneTtlMs) &&
    src.tombstoneTtlMs > 0
      ? src.tombstoneTtlMs
      : DEFAULT_LEDGER_POLICY.tombstoneTtlMs;

  return Object.freeze({
    consolidationMinIndependent,
    factStaleAfterMs,
    shortTermTtlMs,
    tombstoneTtlMs,
  });
}

function validateDomainScopeSubject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const cleanDomain = validateDomainTriplet(obj.domain);
  if (!cleanDomain) return null;
  if (!isNonEmptyString(obj.scopeId) || !isNonEmptyString(obj.subjectId)) return null;
  return {
    domain: { ...cleanDomain },
    scopeId: obj.scopeId.trim(),
    subjectId: obj.subjectId.trim(),
  };
}

/**
 * Create a pure offline, bounded, retractable reviewed-memory ledger.
 */
export function createReviewedLedger(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const limits = normalizeLimits(opts.limits);
  const policy = normalizeLedgerPolicy(opts.policy);

  const partitions = new Map();
  let globalCutoffTs = 0;
  let lastObservedAsOf = 0;

  function getOrCreatePartition(domain, scopeId, subjectId) {
    const pk = makeFullPartitionKey(domain, scopeId, subjectId);
    if (!partitions.has(pk)) {
      partitions.set(pk, {
        domain: { ...domain },
        scopeId,
        subjectId,
        lastActivityTs: 0,
        cutoffTs: 0,
        topics: new Map(),
        tombstones: new Map(),
      });
    }
    return { pk, partition: partitions.get(pk) };
  }

  function evictPartitionBounds(partition) {
    // 1. Bound events per topic (advance topic/partition cutoff if events are evicted)
    for (const [topicKey, eventsMap] of partition.topics.entries()) {
      if (eventsMap.size > limits.maxEventsPerTopic) {
        const sorted = [...eventsMap.values()].sort(
          (a, b) => a.timestamp - b.timestamp || compareStrings(a.eventId, b.eventId),
        );
        const toRemove = sorted.length - limits.maxEventsPerTopic;
        for (let i = 0; i < toRemove; i++) {
          if (sorted[i].timestamp > partition.cutoffTs) {
            partition.cutoffTs = sorted[i].timestamp;
          }
          eventsMap.delete(sorted[i].eventId);
        }
      }
      if (eventsMap.size === 0) {
        partition.topics.delete(topicKey);
      }
    }

    // 2. Bound topics per partition (evict oldest latest-timestamp topic and advance cutoff)
    if (partition.topics.size > limits.maxTopicsPerPartition) {
      const topicEntries = [...partition.topics.entries()].map(([topicKey, eventsMap]) => {
        let maxTs = 0;
        for (const ev of eventsMap.values()) {
          if (ev.timestamp > maxTs) maxTs = ev.timestamp;
        }
        return { topicKey, maxTs };
      });
      topicEntries.sort((a, b) => a.maxTs - b.maxTs || compareStrings(a.topicKey, b.topicKey));
      const toRemove = topicEntries.length - limits.maxTopicsPerPartition;
      for (let i = 0; i < toRemove; i++) {
        if (topicEntries[i].maxTs > partition.cutoffTs) {
          partition.cutoffTs = topicEntries[i].maxTs;
        }
        partition.topics.delete(topicEntries[i].topicKey);
      }
    }

    // 3. Bound tombstones per partition (evict oldest retractedAt and advance cutoff!)
    if (partition.tombstones.size > limits.maxTombstonesPerPartition) {
      const sorted = [...partition.tombstones.entries()].sort(
        (a, b) => a[1] - b[1] || compareStrings(a[0], b[0]),
      );
      const toRemove = sorted.length - limits.maxTombstonesPerPartition;
      for (let i = 0; i < toRemove; i++) {
        const [evictedId, evictedAt] = sorted[i];
        if (evictedAt > partition.cutoffTs) {
          partition.cutoffTs = evictedAt;
        }
        partition.tombstones.delete(evictedId);
      }
    }
  }

  function evictGlobalPartitionBound() {
    if (partitions.size <= limits.maxPartitions) return;
    const entries = [...partitions.entries()].map(([pk, p]) => ({
      pk,
      lastActivityTs: p.lastActivityTs,
    }));
    entries.sort((a, b) => a.lastActivityTs - b.lastActivityTs || compareStrings(a.pk, b.pk));
    const toRemove = entries.length - limits.maxPartitions;
    for (let i = 0; i < toRemove; i++) {
      const p = partitions.get(entries[i].pk);
      if (p) {
        globalCutoffTs = Math.max(globalCutoffTs, p.cutoffTs, p.lastActivityTs);
      }
      partitions.delete(entries[i].pk);
    }
  }

  /**
   * Explicit forgetting & expiration pass using monotonic effectiveAsOf.
   */
  function prune(rawAsOf) {
    const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
    if (asOf === null) {
      throw new Error('Invalid asOf timestamp');
    }
    const clockRollback = asOf < lastObservedAsOf;
    const effectiveAsOf = Math.max(lastObservedAsOf, asOf);
    lastObservedAsOf = effectiveAsOf;

    let expiredEvents = 0;
    let expiredTombstones = 0;

    for (const [pk, partition] of partitions.entries()) {
      for (const [topicKey, eventsMap] of partition.topics.entries()) {
        for (const [eventId, ev] of eventsMap.entries()) {
          if (isReviewedEventExpired(ev, effectiveAsOf, policy)) {
            eventsMap.delete(eventId);
            expiredEvents++;
          }
        }
        if (eventsMap.size === 0) {
          partition.topics.delete(topicKey);
        }
      }

      for (const [eventId, retractedAt] of partition.tombstones.entries()) {
        if (effectiveAsOf - retractedAt >= policy.tombstoneTtlMs) {
          if (retractedAt > partition.cutoffTs) {
            partition.cutoffTs = retractedAt;
          }
          partition.tombstones.delete(eventId);
          expiredTombstones++;
        }
      }

      if (
        partition.topics.size === 0 &&
        partition.tombstones.size === 0 &&
        partition.cutoffTs === 0
      ) {
        partitions.delete(pk);
      } else if (partition.topics.size === 0 && partition.tombstones.size === 0) {
        globalCutoffTs = Math.max(globalCutoffTs, partition.cutoffTs);
        partitions.delete(pk);
      }
    }

    return { asOf, effectiveAsOf, clockRollback, expiredEvents, expiredTombstones };
  }

  function computeTopicStatus(eventsMap, asOf) {
    const active = [];
    for (const ev of eventsMap.values()) {
      if (ev.timestamp <= asOf && !isReviewedEventExpired(ev, asOf, policy)) {
        active.push(ev);
      }
    }
    if (active.length === 0) {
      return { activeCount: 0, conflicted: false, consolidated: false, eventIds: [], latestTs: 0 };
    }

    const distinctHashes = new Set(active.map((e) => e.valueHash));
    const conflicted = distinctHashes.size > 1;
    const hasProtected = active.some((e) => e.protected);
    const consolidated =
      !conflicted && (hasProtected || active.length >= policy.consolidationMinIndependent);

    let latestTs = 0;
    const eventIds = [];
    for (const e of active) {
      eventIds.push(e.eventId);
      if (e.timestamp > latestTs) latestTs = e.timestamp;
    }
    eventIds.sort(compareStrings);

    return {
      activeCount: active.length,
      conflicted,
      consolidated,
      eventIds,
      latestTs,
    };
  }

  function getInterests(rawAsOf) {
    const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
    if (asOf === null) {
      throw new Error('Invalid asOf timestamp');
    }

    const interests = [];
    for (const partition of partitions.values()) {
      for (const [topicKey, eventsMap] of partition.topics.entries()) {
        const status = computeTopicStatus(eventsMap, asOf);
        if (!status.consolidated) continue;
        interests.push({
          domain: { ...partition.domain },
          scopeId: partition.scopeId,
          subjectId: partition.subjectId,
          topicKey,
          timestamp: status.latestTs,
          eventIds: status.eventIds,
        });
      }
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

    return interests;
  }

  function ingest(rows, rawAsOf) {
    if (!Array.isArray(rows)) {
      throw new TypeError('rows must be an array');
    }
    const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
    if (asOf === null) {
      throw new Error('Invalid asOf timestamp');
    }

    const pruneStats = prune(asOf);

    const diagnostics = {
      rejectedReviewed: [],
      futureEvents: [],
      retractedReplayBlocked: [],
      cutoffRejected: [],
      duplicateEvents: [],
      conflictedTopics: [],
      clockRollback: pruneStats.clockRollback,
      expiredPruned: pruneStats,
    };

    const validEvents = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || row.decision !== 'pass') {
        continue;
      }
      const res = validateReviewedRow(row);
      if (!res.ok) {
        diagnostics.rejectedReviewed.push({
          index: i,
          code: 'invalid_reviewed_event',
          reason: res.reason,
        });
        continue;
      }
      const ev = res.value;
      if (ev.timestamp > asOf) {
        diagnostics.futureEvents.push({
          eventId: safeAbstractId(ev.eventId, `ev_future_${i}`),
          timestamp: ev.timestamp,
          asOf,
          code: 'future_evidence_beyond_as_of',
        });
        continue;
      }
      validEvents.push(ev);
    }

    validEvents.sort(
      (a, b) =>
        compareStrings(a.domain.kind, b.domain.kind) ||
        compareStrings(a.domain.domainId, b.domain.domainId) ||
        compareStrings(a.domain.sessionId, b.domain.sessionId) ||
        compareStrings(a.scopeId, b.scopeId) ||
        compareStrings(a.subjectId, b.subjectId) ||
        compareStrings(a.topicKey, b.topicKey) ||
        a.timestamp - b.timestamp ||
        compareStrings(a.eventId, b.eventId),
    );

    const touchedConflictedTopics = new Set();

    for (const ev of validEvents) {
      const pk = makeFullPartitionKey(ev.domain, ev.scopeId, ev.subjectId);
      const existingPart = partitions.get(pk);
      const effectiveCutoff = Math.max(globalCutoffTs, existingPart ? existingPart.cutoffTs : 0);

      if (existingPart && existingPart.tombstones.has(ev.eventId)) {
        diagnostics.retractedReplayBlocked.push({
          eventId: safeAbstractId(ev.eventId, 'ev_redacted'),
          code: 'retracted_replay_blocked',
        });
        continue;
      }

      if (effectiveCutoff > 0 && ev.timestamp <= effectiveCutoff) {
        diagnostics.cutoffRejected.push({
          eventId: safeAbstractId(ev.eventId, 'ev_redacted'),
          timestamp: ev.timestamp,
          cutoffTs: effectiveCutoff,
          code: 'stale_or_evicted_cutoff_rejected',
        });
        continue;
      }

      const { partition } = getOrCreatePartition(ev.domain, ev.scopeId, ev.subjectId);

      if (!partition.topics.has(ev.topicKey)) {
        partition.topics.set(ev.topicKey, new Map());
      }
      const eventsMap = partition.topics.get(ev.topicKey);

      if (eventsMap.has(ev.eventId)) {
        diagnostics.duplicateEvents.push({
          eventId: ev.eventId,
          code: 'duplicate_event',
        });
        continue;
      }

      eventsMap.set(ev.eventId, {
        eventId: ev.eventId,
        timestamp: ev.timestamp,
        valueHash: hashValue(ev.value),
        ttlClass: ev.ttlClass,
        protected: Boolean(ev.explicitRemember || ev.importantExperience),
        validUntil: ev.validUntil,
      });

      if (ev.timestamp > partition.lastActivityTs) {
        partition.lastActivityTs = ev.timestamp;
      }

      const status = computeTopicStatus(eventsMap, asOf);
      if (status.conflicted) {
        touchedConflictedTopics.add(JSON.stringify([pk, ev.topicKey]));
      }

      evictPartitionBounds(partition);
    }

    evictGlobalPartitionBound();

    for (const key of touchedConflictedTopics) {
      const [pk, topicKey] = JSON.parse(key);
      const p = partitions.get(pk);
      if (!p) continue;
      diagnostics.conflictedTopics.push({
        domain: { ...p.domain },
        scopeId: p.scopeId,
        subjectId: p.subjectId,
        topicKey,
        code: 'conservative_conflict_withheld',
      });
    }

    const interests = getInterests(asOf);

    return {
      asOf,
      interests,
      diagnostics,
      summary: {
        partitionCount: partitions.size,
        interestCount: interests.length,
        globalCutoffTs,
        lastObservedAsOf,
        advisoryOnly: true,
        mutatesFormalMemory: false,
      },
    };
  }

  function retract(retractions, rawAsOf) {
    const list = Array.isArray(retractions) ? retractions : [retractions];
    const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
    if (asOf === null) {
      throw new Error('Invalid asOf timestamp');
    }
    const clockRollback = asOf < lastObservedAsOf;
    lastObservedAsOf = Math.max(lastObservedAsOf, asOf);

    const diagnostics = {
      rejectedRetractions: [],
      futureRetractions: [],
      clockRollback,
      retractedCount: 0,
    };

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const meta = validateDomainScopeSubject(item);
      const targetId = isNonEmptyString(item?.retractsEventId)
        ? item.retractsEventId.trim()
        : isNonEmptyString(item?.eventId)
          ? item.eventId.trim()
          : null;
      const ts = item?.timestamp !== undefined ? parseTimestamp(item.timestamp) : asOf;

      if (!meta || !targetId || ts === null) {
        diagnostics.rejectedRetractions.push({ index: i, code: 'invalid_retraction' });
        continue;
      }
      if (ts > asOf) {
        diagnostics.futureRetractions.push({
          eventId: targetId,
          timestamp: ts,
          asOf,
          code: 'future_evidence_beyond_as_of',
        });
        continue;
      }

      const { partition } = getOrCreatePartition(meta.domain, meta.scopeId, meta.subjectId);
      const prevTombstone = partition.tombstones.get(targetId) || 0;
      partition.tombstones.set(targetId, Math.max(prevTombstone, ts));
      if (ts > partition.lastActivityTs) {
        partition.lastActivityTs = ts;
      }

      for (const [topicKey, eventsMap] of partition.topics.entries()) {
        if (eventsMap.delete(targetId)) {
          diagnostics.retractedCount++;
        }
        if (eventsMap.size === 0) {
          partition.topics.delete(topicKey);
        }
      }

      evictPartitionBounds(partition);
    }

    evictGlobalPartitionBound();

    return {
      asOf,
      interests: getInterests(asOf),
      diagnostics,
    };
  }

  function snapshot() {
    const sortedPartitions = [...partitions.entries()]
      .sort((a, b) => compareStrings(a[0], b[0]))
      .map(([, p]) => {
        const topics = [...p.topics.entries()]
          .sort((a, b) => compareStrings(a[0], b[0]))
          .map(([topicKey, eventsMap]) => ({
            topicKey,
            events: [...eventsMap.values()]
              .sort((a, b) => a.timestamp - b.timestamp || compareStrings(a.eventId, b.eventId))
              .map((e) => ({
                eventId: e.eventId,
                timestamp: e.timestamp,
                valueHash: e.valueHash,
                ttlClass: e.ttlClass || 'long_term',
                protected: Boolean(e.protected),
                validUntil: e.validUntil ?? null,
              })),
          }));

        const tombstones = [...p.tombstones.entries()]
          .sort((a, b) => a[1] - b[1] || compareStrings(a[0], b[0]))
          .map(([eventId, retractedAt]) => ({ eventId, retractedAt }));

        return {
          domain: { ...p.domain },
          scopeId: p.scopeId,
          subjectId: p.subjectId,
          lastActivityTs: p.lastActivityTs,
          cutoffTs: p.cutoffTs,
          topics,
          tombstones,
        };
      });

    return {
      version: 1,
      policy: { ...policy },
      limits: { ...limits },
      globalCutoffTs,
      lastObservedAsOf,
      partitions: sortedPartitions,
    };
  }

  function restore(rawSnapshot) {
    if (!rawSnapshot || typeof rawSnapshot !== 'object' || rawSnapshot.version !== 1) {
      throw new Error('Invalid ledger snapshot: unsupported version');
    }
    if (!Array.isArray(rawSnapshot.partitions)) {
      throw new Error('Invalid ledger snapshot: partitions must be an array');
    }

    const nextGlobalCutoff =
      rawSnapshot.globalCutoffTs !== undefined ? rawSnapshot.globalCutoffTs : 0;
    const nextLastObservedAsOf =
      rawSnapshot.lastObservedAsOf !== undefined ? rawSnapshot.lastObservedAsOf : 0;
    if (!isNonNegativeSafeInt(nextGlobalCutoff) || !isNonNegativeSafeInt(nextLastObservedAsOf)) {
      throw new Error('Invalid ledger snapshot: malformed watermark timestamps');
    }

    const stagedPartitions = new Map();

    for (const rawPart of rawSnapshot.partitions) {
      const meta = validateDomainScopeSubject(rawPart);
      if (!meta) {
        throw new Error('Invalid ledger snapshot: malformed partition metadata');
      }
      const lastActivityTs = rawPart.lastActivityTs !== undefined ? rawPart.lastActivityTs : 0;
      const cutoffTs = rawPart.cutoffTs !== undefined ? rawPart.cutoffTs : 0;
      if (!isNonNegativeSafeInt(lastActivityTs) || !isNonNegativeSafeInt(cutoffTs)) {
        throw new Error('Invalid ledger snapshot: malformed partition timestamps');
      }

      const pk = makeFullPartitionKey(meta.domain, meta.scopeId, meta.subjectId);
      if (stagedPartitions.has(pk)) {
        throw new Error('Invalid ledger snapshot: duplicate partition');
      }

      const partition = {
        domain: { ...meta.domain },
        scopeId: meta.scopeId,
        subjectId: meta.subjectId,
        lastActivityTs,
        cutoffTs,
        topics: new Map(),
        tombstones: new Map(),
      };

      if (rawPart.topics !== undefined && !Array.isArray(rawPart.topics)) {
        throw new Error('Invalid ledger snapshot: topics must be an array');
      }
      if (Array.isArray(rawPart.topics)) {
        for (const t of rawPart.topics) {
          if (!t || !isNonEmptyString(t.topicKey) || !Array.isArray(t.events)) {
            throw new Error('Invalid ledger snapshot: malformed topic');
          }
          const eventsMap = new Map();
          for (const ev of t.events) {
            if (
              !ev ||
              !isNonEmptyString(ev.eventId) ||
              typeof ev.timestamp !== 'number' ||
              !Number.isSafeInteger(ev.timestamp) ||
              ev.timestamp <= 0 ||
              typeof ev.valueHash !== 'string' ||
              !SHA256_HEX_RE.test(ev.valueHash)
            ) {
              throw new Error('Invalid ledger snapshot: malformed event record');
            }
            if (
              ev.ttlClass !== undefined &&
              ev.ttlClass !== 'long_term' &&
              ev.ttlClass !== 'short_term'
            ) {
              throw new Error('Invalid ledger snapshot: invalid ttlClass');
            }
            eventsMap.set(ev.eventId.trim(), {
              eventId: ev.eventId.trim(),
              timestamp: ev.timestamp,
              valueHash: ev.valueHash,
              ttlClass: ev.ttlClass === 'short_term' ? 'short_term' : 'long_term',
              protected: Boolean(ev.protected),
              validUntil:
                typeof ev.validUntil === 'number' &&
                Number.isSafeInteger(ev.validUntil) &&
                ev.validUntil > 0
                  ? ev.validUntil
                  : null,
            });
          }
          if (eventsMap.size > 0) {
            partition.topics.set(t.topicKey.trim(), eventsMap);
          }
        }
      }

      if (rawPart.tombstones !== undefined && !Array.isArray(rawPart.tombstones)) {
        throw new Error('Invalid ledger snapshot: tombstones must be an array');
      }
      if (Array.isArray(rawPart.tombstones)) {
        for (const tb of rawPart.tombstones) {
          if (
            !tb ||
            !isNonEmptyString(tb.eventId) ||
            typeof tb.retractedAt !== 'number' ||
            !Number.isSafeInteger(tb.retractedAt) ||
            tb.retractedAt <= 0
          ) {
            throw new Error('Invalid ledger snapshot: malformed tombstone');
          }
          partition.tombstones.set(tb.eventId.trim(), tb.retractedAt);
        }
      }

      stagedPartitions.set(pk, partition);
    }

    // Atomic commit after full validation succeeds
    partitions.clear();
    for (const [pk, p] of stagedPartitions.entries()) {
      partitions.set(pk, p);
      evictPartitionBounds(p);
    }
    globalCutoffTs = nextGlobalCutoff;
    lastObservedAsOf = nextLastObservedAsOf;
    evictGlobalPartitionBound();
  }

  if (opts.snapshot !== undefined) {
    restore(opts.snapshot);
  }

  return {
    ingest,
    retract,
    prune,
    getInterests,
    snapshot,
    restore,
    limits,
    policy,
  };
}
