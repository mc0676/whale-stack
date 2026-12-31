/**
 * R8 Memory Deepening Advisory Engine (Pure, Offline, Read-Only).
 *
 * Produces advisory suggestions for:
 *  - consolidation (记忆巩固)
 *  - decay (记忆衰减, protecting explicitRemember items)
 *  - correction (记忆纠错: contradictions, retractions, outdated info)
 *  - person_impression (人物印象建议, strictly distinguishing fact vs speculation)
 *
 * Never mutates formal memory, never alters weights, never crosses domain/scope boundaries,
 * and never counts recall/reinjection or duplicate echoes as independent evidence.
 */

import {
  DIAGNOSTIC_CODES,
  EPISTEMIC_STATUS,
  EVIDENCE_KINDS,
  ORIGIN_TYPES,
  SUGGESTION_TYPES,
} from './constants.mjs';
import {
  normalizePolicy,
  parseTimestamp,
  validateEvidenceItem,
  validateMemoryItem,
} from './validate.mjs';

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

function determineEpistemic(items, minIndependentForFact, hasConflict = false) {
  if (hasConflict) {
    return EPISTEMIC_STATUS.SPECULATION;
  }
  const hasExplicitRemember = items.some((item) => item.explicitRemember);
  if (hasExplicitRemember) {
    return EPISTEMIC_STATUS.FACT;
  }
  const nonSpeculativePrimary = items.filter(
    (item) =>
      item.epistemicHint !== EPISTEMIC_STATUS.SPECULATION &&
      item.originType !== ORIGIN_TYPES.DERIVED,
  );
  if (nonSpeculativePrimary.length >= minIndependentForFact) {
    return EPISTEMIC_STATUS.FACT;
  }
  return EPISTEMIC_STATUS.SPECULATION;
}

function makeTopicGroupKey(subjectId, topicKey) {
  return `${subjectId ?? ''}\0${topicKey ?? ''}`;
}

/**
 * Analyze existing memories and incoming evidence to produce read-only deepening suggestions.
 */
export function analyzeMemoryDeepening(input = {}) {
  const {
    memories: rawMemories = [],
    evidence: rawEvidence = [],
    asOf: rawAsOf,
    policy: rawPolicy = {},
  } = input || {};

  const asOf = rawAsOf !== undefined ? parseTimestamp(rawAsOf) : Date.now();
  if (asOf === null) {
    throw new Error('Invalid asOf timestamp');
  }
  const policy = normalizePolicy(rawPolicy);

  const diagnostics = {
    rejectedEvidence: [],
    rejectedMemories: [],
    duplicateEvents: [],
    ignoredNonIndependent: [],
    retractedEvents: [],
    outdatedEvents: [],
    isolationViolations: [],
    protectedFromDecay: [],
  };

  // 1. Validate & partition memories (never mutate inputs)
  const memoriesByPartition = new Map();
  const memoryById = new Map();

  for (let i = 0; i < (Array.isArray(rawMemories) ? rawMemories.length : 0); i++) {
    const res = validateMemoryItem(rawMemories[i]);
    if (!res.ok) {
      diagnostics.rejectedMemories.push({
        index: i,
        code: DIAGNOSTIC_CODES.INVALID_MEMORY,
        reason: res.reason,
      });
      continue;
    }
    const mem = res.value;
    memoryById.set(mem.memoryId, mem);
    if (!memoriesByPartition.has(mem.partitionKey)) {
      memoriesByPartition.set(mem.partitionKey, []);
    }
    memoriesByPartition.get(mem.partitionKey).push(mem);
  }

  // 2. Validate evidence, deduplicate, and separate retractions / recall / independent
  const seenEventIdsByPartition = new Map();
  const seenOriginKeysByPartition = new Map();
  const retractionsByPartition = new Map();
  const recallCountByPartitionTopic = new Map();
  const validEvidenceByPartition = new Map();
  const eventIdPartitions = new Map();

  const validRawEvents = [];
  for (let i = 0; i < (Array.isArray(rawEvidence) ? rawEvidence.length : 0); i++) {
    const res = validateEvidenceItem(rawEvidence[i]);
    if (!res.ok) {
      diagnostics.rejectedEvidence.push({
        index: i,
        code: DIAGNOSTIC_CODES.INVALID_PROVENANCE,
        reason: res.reason,
      });
      continue;
    }
    const ev = res.value;
    validRawEvents.push(ev);
    if (!eventIdPartitions.has(ev.eventId)) {
      eventIdPartitions.set(ev.eventId, new Set());
    }
    eventIdPartitions.get(ev.eventId).add(ev.partitionKey);
  }

  for (const ev of validRawEvents) {
    const pk = ev.partitionKey;

    if (!seenEventIdsByPartition.has(pk)) {
      seenEventIdsByPartition.set(pk, new Set());
      seenOriginKeysByPartition.set(pk, new Set());
      retractionsByPartition.set(pk, new Set());
      validEvidenceByPartition.set(pk, []);
      recallCountByPartitionTopic.set(pk, new Map());
    }

    const seenEvents = seenEventIdsByPartition.get(pk);
    if (seenEvents.has(ev.eventId)) {
      diagnostics.duplicateEvents.push({
        eventId: ev.eventId,
        sourceDomain: ev.sourceDomain,
        permissionScope: ev.permissionScope,
        code: DIAGNOSTIC_CODES.DUPLICATE_EVENT,
      });
      continue;
    }
    seenEvents.add(ev.eventId);

    // Cross-domain targetMemoryId / supersedesMemoryId isolation check
    const refMemId = ev.targetMemoryId || ev.supersedesMemoryId;
    if (refMemId && memoryById.has(refMemId)) {
      const targetMem = memoryById.get(refMemId);
      if (targetMem.partitionKey !== pk) {
        diagnostics.isolationViolations.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          targetMemoryId: refMemId,
          targetSourceDomain: targetMem.sourceDomain,
          targetPermissionScope: targetMem.permissionScope,
          code: DIAGNOSTIC_CODES.CROSS_DOMAIN_TARGET_BLOCKED,
        });
        continue;
      }
    }

    // Handle retractions (scoped strictly to same partition)
    if (ev.kind === EVIDENCE_KINDS.RETRACTION) {
      const retractedSet = retractionsByPartition.get(pk);
      for (const targetEventId of ev.retractedEventIds) {
        const targetPartitions = eventIdPartitions.get(targetEventId);
        if (targetPartitions && !targetPartitions.has(pk)) {
          diagnostics.isolationViolations.push({
            eventId: ev.eventId,
            sourceDomain: ev.sourceDomain,
            permissionScope: ev.permissionScope,
            targetEventId,
            code: DIAGNOSTIC_CODES.CROSS_DOMAIN_RETRACTION_BLOCKED,
          });
          continue;
        }
        retractedSet.add(targetEventId);
      }
      continue;
    }

    // Exclude recall / reinjection from independent evidence
    if (ev.isRecallOrReinjection) {
      diagnostics.ignoredNonIndependent.push({
        eventId: ev.eventId,
        sourceDomain: ev.sourceDomain,
        permissionScope: ev.permissionScope,
        kind: ev.kind,
        originType: ev.originType,
        code: DIAGNOSTIC_CODES.NON_INDEPENDENT_RECALL,
      });
      const topicMap = recallCountByPartitionTopic.get(pk);
      const tKey = makeTopicGroupKey(ev.subjectId, ev.topicKey);
      topicMap.set(tKey, (topicMap.get(tKey) || 0) + 1);
      continue;
    }

    // Exclude duplicate origin/echo events within the same partition
    const originKey = ev.echoOfEventId || ev.originEventId || ev.eventId;
    const seenOrigins = seenOriginKeysByPartition.get(pk);
    if (originKey !== ev.eventId && (seenOrigins.has(originKey) || seenEvents.has(originKey))) {
      diagnostics.ignoredNonIndependent.push({
        eventId: ev.eventId,
        sourceDomain: ev.sourceDomain,
        permissionScope: ev.permissionScope,
        originKey,
        code: DIAGNOSTIC_CODES.DUPLICATE_ORIGIN_ECHO,
      });
      continue;
    }
    if (seenOrigins.has(originKey)) {
      diagnostics.ignoredNonIndependent.push({
        eventId: ev.eventId,
        sourceDomain: ev.sourceDomain,
        permissionScope: ev.permissionScope,
        originKey,
        code: DIAGNOSTIC_CODES.DUPLICATE_ORIGIN_ECHO,
      });
      continue;
    }
    seenOrigins.add(originKey);

    validEvidenceByPartition.get(pk).push(ev);
  }

  // 3. Process each partition independently (strict cross-domain isolation)
  const allPartitions = new Set([
    ...memoriesByPartition.keys(),
    ...validEvidenceByPartition.keys(),
    ...retractionsByPartition.keys(),
  ]);

  const suggestions = [];

  for (const pk of allPartitions) {
    const memories = memoriesByPartition.get(pk) || [];
    const rawPartitionEvidence = validEvidenceByPartition.get(pk) || [];
    const retractedIds = retractionsByPartition.get(pk) || new Set();
    const recallTopicMap = recallCountByPartitionTopic.get(pk) || new Map();

    // Filter out retracted and expired/superseded evidence
    const explicitlySupersededEventIds = new Set();
    for (const ev of rawPartitionEvidence) {
      if (ev.supersedesEventId) {
        explicitlySupersededEventIds.add(ev.supersedesEventId);
      }
    }

    const activeEvidence = [];
    for (const ev of rawPartitionEvidence) {
      if (retractedIds.has(ev.eventId)) {
        diagnostics.retractedEvents.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          code: DIAGNOSTIC_CODES.RETRACTED_EVIDENCE,
        });
        continue;
      }
      if (ev.validUntil !== null && asOf > ev.validUntil) {
        diagnostics.outdatedEvents.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          reason: 'expired_valid_until',
          code: DIAGNOSTIC_CODES.OUTDATED_EVIDENCE,
        });
        continue;
      }
      if (explicitlySupersededEventIds.has(ev.eventId)) {
        diagnostics.outdatedEvents.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          reason: 'superseded_by_newer_event',
          code: DIAGNOSTIC_CODES.OUTDATED_EVIDENCE,
        });
        continue;
      }
      activeEvidence.push(ev);
    }

    // Track which memories were handled by retraction/correction/corroboration
    const handledMemoryIds = new Set();
    const consumedEventIds = new Set();

    // 3a. Check existing memories for retracted backing evidence or expiration
    for (const mem of memories) {
      if (
        mem.evidenceEventIds.length > 0 &&
        mem.evidenceEventIds.every((id) => retractedIds.has(id))
      ) {
        handledMemoryIds.add(mem.memoryId);
        suggestions.push({
          type: SUGGESTION_TYPES.CORRECTION,
          action: mem.explicitRemember ? 'review_retracted_protected_memory' : 'retract_memory',
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          subjectId: mem.subjectId,
          topicKey: mem.topicKey,
          epistemicStatus: mem.epistemicStatus,
          protected: mem.explicitRemember,
          requiresReview: mem.explicitRemember,
          reason: 'all_backing_evidence_retracted',
          retractedEventIds: [...mem.evidenceEventIds],
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
        continue;
      }

      if (mem.validUntil !== null && asOf > mem.validUntil) {
        handledMemoryIds.add(mem.memoryId);
        suggestions.push({
          type: SUGGESTION_TYPES.CORRECTION,
          action: 'mark_outdated',
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          subjectId: mem.subjectId,
          topicKey: mem.topicKey,
          epistemicStatus: mem.epistemicStatus,
          protected: mem.explicitRemember,
          requiresReview: mem.explicitRemember,
          reason: 'expired_valid_until',
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
      }
    }

    // 3b. Match active evidence against existing memories
    for (const mem of memories) {
      if (handledMemoryIds.has(mem.memoryId)) continue;

      const matching = activeEvidence.filter((ev) => {
        if (ev.targetMemoryId === mem.memoryId || ev.supersedesMemoryId === mem.memoryId) {
          return true;
        }
        if (mem.topicKey !== null && ev.topicKey === mem.topicKey && ev.subjectId === mem.subjectId) {
          return true;
        }
        return false;
      });

      if (matching.length === 0) continue;

      const memKnownIds = new Set(mem.evidenceEventIds);
      const fresh = matching.filter((ev) => !memKnownIds.has(ev.eventId));
      if (fresh.length === 0) continue;

      const contradicting = fresh.filter(
        (ev) =>
          !valuesEqual(ev.value, mem.value) &&
          (ev.timestamp > mem.lastVerifiedAt ||
            ev.kind === EVIDENCE_KINDS.CORRECTION ||
            ev.supersedesMemoryId === mem.memoryId),
      );

      if (contradicting.length > 0) {
        handledMemoryIds.add(mem.memoryId);
        // Pick latest contradicting evidence
        const latest = [...contradicting].sort((a, b) => b.timestamp - a.timestamp)[0];
        for (const ev of contradicting) consumedEventIds.add(ev.eventId);

        const requiresReview =
          mem.explicitRemember &&
          !latest.explicitRemember &&
          latest.kind !== EVIDENCE_KINDS.CORRECTION;

        suggestions.push({
          type: SUGGESTION_TYPES.CORRECTION,
          action: requiresReview ? 'protected_memory_conflict' : 'supersede_outdated',
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          subjectId: mem.subjectId,
          topicKey: mem.topicKey,
          oldValue: mem.value,
          newValue: latest.value,
          epistemicStatus: determineEpistemic(
            contradicting,
            policy.consolidationMinIndependent,
            false,
          ),
          protected: mem.explicitRemember,
          requiresReview,
          independentEvidenceCount: contradicting.length,
          evidenceEventIds: contradicting.map((e) => e.eventId),
          reason: 'contradicted_by_newer_independent_evidence',
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
        continue;
      }

      const corroborating = fresh.filter(
        (ev) => valuesEqual(ev.value, mem.value) && ev.timestamp >= mem.lastVerifiedAt,
      );
      if (corroborating.length > 0) {
        handledMemoryIds.add(mem.memoryId);
        for (const ev of corroborating) consumedEventIds.add(ev.eventId);

        suggestions.push({
          type: SUGGESTION_TYPES.CONSOLIDATION,
          action: 'reinforce_existing',
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          subjectId: mem.subjectId,
          topicKey: mem.topicKey,
          value: mem.value,
          epistemicStatus: mem.epistemicStatus,
          protected: mem.explicitRemember,
          independentEvidenceCount: corroborating.length,
          evidenceEventIds: corroborating.map((e) => e.eventId),
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
      }
    }

    // 3c. Group unconsumed active evidence by (category, subjectId, topicKey)
    const remaining = activeEvidence.filter((ev) => !consumedEventIds.has(ev.eventId));
    const groups = new Map();

    for (const ev of remaining) {
      const gKey = `${ev.category}\0${makeTopicGroupKey(ev.subjectId, ev.topicKey)}`;
      if (!groups.has(gKey)) {
        groups.set(gKey, []);
      }
      groups.get(gKey).push(ev);
    }

    for (const items of groups.values()) {
      const sample = items[0];
      // Check if values conflict within the group
      const distinctValues = [];
      for (const item of items) {
        if (!distinctValues.some((v) => valuesEqual(v, item.value))) {
          distinctValues.push(item.value);
        }
      }
      const hasConflict = distinctValues.length > 1;

      if (sample.category === 'impression') {
        const latest = [...items].sort((a, b) => b.timestamp - a.timestamp)[0];
        const matchingLatest = items.filter((it) => valuesEqual(it.value, latest.value));
        const epistemicStatus = determineEpistemic(
          matchingLatest,
          policy.impressionFactMinIndependent,
          hasConflict,
        );
        suggestions.push({
          type: SUGGESTION_TYPES.PERSON_IMPRESSION,
          action: hasConflict ? 'impression_with_conflict' : 'propose_impression',
          sourceDomain: sample.sourceDomain,
          permissionScope: sample.permissionScope,
          subjectId: sample.subjectId,
          topicKey: sample.topicKey,
          proposedValue: latest.value,
          epistemicStatus,
          hasConflict,
          independentEvidenceCount: items.length,
          evidenceEventIds: items.map((e) => e.eventId),
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
        continue;
      }

      // Standard memory consolidation
      if (hasConflict) {
        // Older values are outdated by the latest independent observation
        const sorted = [...items].sort((a, b) => b.timestamp - a.timestamp);
        const latest = sorted[0];
        const matchingLatest = items.filter((it) => valuesEqual(it.value, latest.value));
        const epistemicStatus = determineEpistemic(
          matchingLatest,
          policy.consolidationMinIndependent,
          false,
        );
        suggestions.push({
          type: SUGGESTION_TYPES.CORRECTION,
          action: 'resolve_in_batch_outdated',
          sourceDomain: sample.sourceDomain,
          permissionScope: sample.permissionScope,
          subjectId: sample.subjectId,
          topicKey: sample.topicKey,
          oldValue: sorted[sorted.length - 1].value,
          newValue: latest.value,
          epistemicStatus,
          independentEvidenceCount: items.length,
          evidenceEventIds: items.map((e) => e.eventId),
          reason: 'newer_independent_evidence_supersedes_older_in_batch',
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
        continue;
      }

      const hasExplicitRemember = items.some((it) => it.explicitRemember);
      if (hasExplicitRemember || items.length >= policy.consolidationMinIndependent) {
        const epistemicStatus = determineEpistemic(
          items,
          policy.consolidationMinIndependent,
          false,
        );
        suggestions.push({
          type: SUGGESTION_TYPES.CONSOLIDATION,
          action: hasExplicitRemember ? 'create_protected_candidate' : 'create_candidate',
          sourceDomain: sample.sourceDomain,
          permissionScope: sample.permissionScope,
          subjectId: sample.subjectId,
          topicKey: sample.topicKey,
          value: sample.value,
          epistemicStatus,
          protected: hasExplicitRemember,
          independentEvidenceCount: items.length,
          evidenceEventIds: items.map((e) => e.eventId),
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
      }
    }

    // 3d. Decay check for unhandled existing memories
    for (const mem of memories) {
      if (handledMemoryIds.has(mem.memoryId)) continue;
      const elapsedMs = asOf - mem.lastVerifiedAt;
      if (elapsedMs < policy.decayStaleAfterMs) continue;

      if (mem.explicitRemember) {
        diagnostics.protectedFromDecay.push({
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          elapsedMs,
          code: DIAGNOSTIC_CODES.PROTECTED_FROM_DECAY,
        });
        continue;
      }

      const tKey = makeTopicGroupKey(mem.subjectId, mem.topicKey);
      const recallOnlyIgnored = recallTopicMap.get(tKey) || 0;

      suggestions.push({
        type: SUGGESTION_TYPES.DECAY,
        action: 'decay_candidate',
        memoryId: mem.memoryId,
        sourceDomain: mem.sourceDomain,
        permissionScope: mem.permissionScope,
        subjectId: mem.subjectId,
        topicKey: mem.topicKey,
        epistemicStatus: mem.epistemicStatus,
        elapsedMs,
        recallOnlyIgnored,
        reason: 'stale_without_independent_evidence',
        advisoryOnly: true,
        mutatesFormalMemory: false,
      });
    }
  }

  const summary = {
    totalSuggestions: suggestions.length,
    byType: {
      [SUGGESTION_TYPES.CONSOLIDATION]: suggestions.filter(
        (s) => s.type === SUGGESTION_TYPES.CONSOLIDATION,
      ).length,
      [SUGGESTION_TYPES.DECAY]: suggestions.filter((s) => s.type === SUGGESTION_TYPES.DECAY).length,
      [SUGGESTION_TYPES.CORRECTION]: suggestions.filter(
        (s) => s.type === SUGGESTION_TYPES.CORRECTION,
      ).length,
      [SUGGESTION_TYPES.PERSON_IMPRESSION]: suggestions.filter(
        (s) => s.type === SUGGESTION_TYPES.PERSON_IMPRESSION,
      ).length,
    },
    partitionsAnalyzed: allPartitions.size,
    advisoryOnly: true,
    mutatesFormalMemory: false,
  };

  return {
    asOf,
    policy,
    suggestions,
    diagnostics,
    summary,
  };
}
