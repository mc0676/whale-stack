/**
 * Pure offline incremental reviewed-memory ledger (`createReviewedLedger`).
 *
 * Supports:
 *  - Per-partition incremental ingestion of `reviewEvent` results ({ decision, event })
 *  - Retraction with tombstone replay protection (prevents resurrected facts)
 *  - Conservative conflict handling (conflicted topics are withheld from `interests`)
 *  - Explicit forgetting & expiration policy (event/fact TTL and tombstone TTL)
 *  - Bounded JSON-serializable snapshots storing only hashes & metadata (zero raw chat text)
 *  - Strict isolation by (domain.kind, domain.domainId, domain.sessionId, scopeId, subjectId)
 */

import { createHash } from 'node:crypto';
import { DEFAULT_POLICY } from './constants.mjs';
import { parseTimestamp } from './validate.mjs';
import { REVIEWED_DOMAIN_KINDS, validateReviewedEvent } from './reviewed.mjs';

export const DEFAULT_LEDGER_LIMITS = Object.freeze({
  maxPartitions: 1000,
  maxTopicsPerPartition: 200,
  maxEventsPerTopic: 50,
  maxTombstonesPerPartition: 500,
});

export const DEFAULT_LEDGER_POLICY = Object.freeze({
  consolidationMinIndependent: DEFAULT_POLICY.consolidationMinIndependent,
  factStaleAfterMs: DEFAULT_POLICY.decayStaleAfterMs, // 30 days
  tombstoneTtlMs: 90 * 24 * 60 * 60 * 1000, // 90 days
});

const ALLOWED_DOMAIN_KINDS = new Set(Object.values(REVIEWED_DOMAIN_KINDS));
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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
  const tombstoneTtlMs =
    typeof src.tombstoneTtlMs === 'number' &&
    Number.isFinite(src.tombstoneTtlMs) &&
    src.tombstoneTtlMs > 0
      ? src.tombstoneTtlMs
      : DEFAULT_LEDGER_POLICY.tombstoneTtlMs;

  return Object.freeze({
    consolidationMinIndependent,
    factStaleAfterMs,
    tombstoneTtlMs,
  });
}

function validateDomainScopeSubject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const { domain, scopeId, subjectId } = obj;
  if (!domain || typeof domain !== 'object') return null;
  if (!ALLOWED_DOMAIN_KINDS.has(domain.kind)) return null;
  if (!isNonEmptyString(domain.domainId) || !isNonEmptyString(domain.sessionId)) return null;
  if (!isNonEmptyString(scopeId) || !isNonEmptyString(subjectId)) return null;
  return {
    domain: {
      kind: domain.kind,
      domainId: domain.domainId.trim(),
      sessionId: domain.sessionId.trim(),
    },
    scopeId: scopeId.trim(),
    subjectId: subjectId.trim(),
  };
}

/**
 * Create a pure offline, bounded, retractable reviewed-memory ledger.
 */
export function createReviewedLedger(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const limits = normalizeLimits(opts.limits);
  const policy = normalizeLedgerPolicy(opts.policy);

  // Map<partitionKey, { domain, scopeId, subjectId, lastActivityTs, topics: Map<topicKey, Map<eventId, { eventId, timestamp, valueHash }>>, tombstones: Map<eventId, number> }>
  const partitions = new Map();

  function getOrCreatePartition(domain, scopeId, subjectId) {
    const pk = makeFullPartitionKey(domain, scopeId, subjectId);
    if (!partitions.has(pk)) {
      partitions.set(pk, {
        domain: { ...domain },
        scopeId,
        subjectId,
        lastActivityTs: 0,
        topics: new Map(),
        tombstones: new Map(),
      });
    }
    return { pk, partition: partitions.get(pk) };
  }

  function evictPartitionBounds(partition) {
    // Bound events per topic (keep newest timestamps, break ties deterministically by eventId)
    for (const [topicKey, eventsMap] of partition.topics.entries()) {
      if (eventsMap.size > limits.maxEventsPerTopic) {
        const sorted = [...eventsMap.values()].sort(
          (a, b) => a.timestamp - b.timestamp || compareStrings(a.eventId, b.eventId),
        );
        const toRemove = sorted.length - limits.maxEventsPerTopic;
        for (let i = 0; i < toRemove; i++) {
          eventsMap.delete(sorted[i].eventId);
        }
      }
      if (eventsMap.size === 0) {
        partition.topics.delete(topicKey);
      }
    }

    // Bound topics per partition (evict oldest latest-timestamp topic)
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
        partition.topics.delete(topicEntries[i].topicKey);
      }
    }

    // Bound tombstones per partition (evict oldest retractedAt)
    if (partition.tombstones.size > limits.maxTombstonesPerPartition) {
      const sorted = [...partition.tombstones.entries()].sort(
        (a, b) => a[1] - b[1] || compareStrings(a[0], b[0]),
      );
      const toRemove = sorted.length - limits.maxTombstonesPerPartition;
      for (let i = 0; i < toRemove; i++) {
        partition.tombstones.delete(sorted[i][0]);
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
      partitions.delete(entries[i].pk);
    }
  }

  /**
   * Explicit forgetting & expiration pass as of `asOf`.
   */
  function prune(rawAsOf) {
    const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
    if (asOf === null) {
      throw new Error('Invalid asOf timestamp');
    }
    let expiredEvents = 0;
    let expiredTombstones = 0;

    for (const [pk, partition] of partitions.entries()) {
      for (const [topicKey, eventsMap] of partition.topics.entries()) {
        for (const [eventId, ev] of eventsMap.entries()) {
          if (asOf - ev.timestamp >= policy.factStaleAfterMs) {
            eventsMap.delete(eventId);
            expiredEvents++;
          }
        }
        if (eventsMap.size === 0) {
          partition.topics.delete(topicKey);
        }
      }

      for (const [eventId, retractedAt] of partition.tombstones.entries()) {
        if (asOf - retractedAt >= policy.tombstoneTtlMs) {
          partition.tombstones.delete(eventId);
          expiredTombstones++;
        }
      }

      if (partition.topics.size === 0 && partition.tombstones.size === 0) {
        partitions.delete(pk);
      }
    }

    return { asOf, expiredEvents, expiredTombstones };
  }

  function computeTopicStatus(eventsMap, asOf) {
    const active = [];
    for (const ev of eventsMap.values()) {
      if (ev.timestamp <= asOf && asOf - ev.timestamp < policy.factStaleAfterMs) {
        active.push(ev);
      }
    }
    if (active.length === 0) {
      return { activeCount: 0, conflicted: false, consolidated: false, eventIds: [], latestTs: 0 };
    }

    const distinctHashes = new Set(active.map((e) => e.valueHash));
    const conflicted = distinctHashes.size > 1;
    const consolidated = !conflicted && active.length >= policy.consolidationMinIndependent;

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
      duplicateEvents: [],
      conflictedTopics: [],
      expiredPruned: pruneStats,
    };

    // Validate pass rows first and sort deterministically so input order never changes outcome
    const validEvents = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || row.decision !== 'pass') {
        // Non-pass decisions leave zero trace
        continue;
      }
      const res = validateReviewedEvent(row.event);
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
          eventId: ev.eventId,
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
      const { pk, partition } = getOrCreatePartition(ev.domain, ev.scopeId, ev.subjectId);

      if (partition.tombstones.has(ev.eventId)) {
        diagnostics.retractedReplayBlocked.push({
          eventId: ev.eventId,
          code: 'retracted_replay_blocked',
        });
        continue;
      }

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

    const diagnostics = {
      rejectedRetractions: [],
      futureRetractions: [],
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
      partition.tombstones.set(targetId, ts);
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
          topics,
          tombstones,
        };
      });

    return {
      version: 1,
      policy: { ...policy },
      limits: { ...limits },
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

    partitions.clear();

    for (const rawPart of rawSnapshot.partitions) {
      const meta = validateDomainScopeSubject(rawPart);
      if (!meta) {
        throw new Error('Invalid ledger snapshot: malformed partition metadata');
      }
      const { partition } = getOrCreatePartition(meta.domain, meta.scopeId, meta.subjectId);
      partition.lastActivityTs =
        typeof rawPart.lastActivityTs === 'number' && Number.isFinite(rawPart.lastActivityTs)
          ? rawPart.lastActivityTs
          : 0;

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
            eventsMap.set(ev.eventId.trim(), {
              eventId: ev.eventId.trim(),
              timestamp: ev.timestamp,
              valueHash: ev.valueHash,
            });
          }
          if (eventsMap.size > 0) {
            partition.topics.set(t.topicKey.trim(), eventsMap);
          }
        }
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

      evictPartitionBounds(partition);
    }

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
