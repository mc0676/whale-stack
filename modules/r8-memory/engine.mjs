/**
 * R8 Memory Deepening Advisory Engine (Pure, Offline, Read-Only).
 *
 * Produces advisory suggestions for:
 *  - consolidation (记忆巩固)
 *  - decay (记忆衰减, protecting explicitRemember items)
 *  - correction (记忆纠错: contradictions, retractions, outdated info)
 *  - person_impression (人物印象建议, strictly distinguishing fact vs speculation)
 *
 * Guarantees:
 *  - Strictly respects asOf snapshot boundary (no future evidence/retractions/memories)
 *  - Order-invariant across permutations of input memories and evidence
 *  - Never mutates formal memory, never alters weights
 *  - Strict (sourceDomain, permissionScope) partition isolation
 *  - Excludes recall/reinjection and same-origin echoes from independent evidence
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

function compareStrings(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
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
      item.originType !== ORIGIN_TYPES.DERIVED &&
      !item.isEmotionalExpression &&
      !(item.emotionIntensity >= 0.7 && item.epistemicHint !== EPISTEMIC_STATUS.FACT),
  );
  if (nonSpeculativePrimary.length >= minIndependentForFact) {
    return EPISTEMIC_STATUS.FACT;
  }
  return EPISTEMIC_STATUS.SPECULATION;
}

function makeTopicGroupKey(subjectId, topicKey) {
  return JSON.stringify([subjectId ?? null, topicKey ?? null]);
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
    futureEvents: [],
    futureMemories: [],
    duplicateEvents: [],
    ignoredNonIndependent: [],
    retractedEvents: [],
    outdatedEvents: [],
    isolationViolations: [],
    protectedFromDecay: [],
  };

  // 1. Validate memories, enforce asOf snapshot boundary, and sort deterministically
  const validMemories = [];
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
    if (mem.createdAt > asOf || mem.lastVerifiedAt > asOf) {
      diagnostics.futureMemories.push({
        memoryId: mem.memoryId,
        sourceDomain: mem.sourceDomain,
        permissionScope: mem.permissionScope,
        createdAt: mem.createdAt,
        lastVerifiedAt: mem.lastVerifiedAt,
        asOf,
        code: DIAGNOSTIC_CODES.FUTURE_MEMORY,
      });
      continue;
    }
    validMemories.push(mem);
  }

  validMemories.sort(
    (a, b) =>
      compareStrings(a.partitionKey, b.partitionKey) ||
      a.createdAt - b.createdAt ||
      compareStrings(a.memoryId, b.memoryId),
  );

  const memoriesByPartition = new Map();
  const memoryByPartitionAndId = new Map();
  const memoryPartitionsById = new Map();

  for (const mem of validMemories) {
    if (!memoriesByPartition.has(mem.partitionKey)) {
      memoriesByPartition.set(mem.partitionKey, []);
      memoryByPartitionAndId.set(mem.partitionKey, new Map());
    }
    memoriesByPartition.get(mem.partitionKey).push(mem);
    memoryByPartitionAndId.get(mem.partitionKey).set(mem.memoryId, mem);
    if (!memoryPartitionsById.has(mem.memoryId)) {
      memoryPartitionsById.set(mem.memoryId, new Set());
    }
    memoryPartitionsById.get(mem.memoryId).add(mem.partitionKey);
  }

  // 2. Validate evidence, enforce asOf snapshot boundary, and sort deterministically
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
    if (ev.timestamp > asOf) {
      diagnostics.futureEvents.push({
        eventId: ev.eventId,
        sourceDomain: ev.sourceDomain,
        permissionScope: ev.permissionScope,
        timestamp: ev.timestamp,
        asOf,
        code: DIAGNOSTIC_CODES.FUTURE_EVIDENCE,
      });
      continue;
    }
    validRawEvents.push(ev);
  }

  // Deterministic sort: primary events before echoes, older before newer, then by eventId
  validRawEvents.sort((a, b) => {
    const pkCmp = compareStrings(a.partitionKey, b.partitionKey);
    if (pkCmp !== 0) return pkCmp;
    const echoA = a.echoOfEventId || (a.originEventId && a.originEventId !== a.eventId) ? 1 : 0;
    const echoB = b.echoOfEventId || (b.originEventId && b.originEventId !== b.eventId) ? 1 : 0;
    if (echoA !== echoB) return echoA - echoB;
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const kindCmp = compareStrings(a.kind, b.kind);
    if (kindCmp !== 0) return kindCmp;
    const idCmp = compareStrings(a.eventId, b.eventId);
    if (idCmp !== 0) return idCmp;
    return compareStrings(JSON.stringify(a.value), JSON.stringify(b.value));
  });

  // Sort future diagnostics deterministically as well
  diagnostics.futureEvents.sort(
    (a, b) =>
      compareStrings(a.sourceDomain, b.sourceDomain) ||
      compareStrings(a.permissionScope, b.permissionScope) ||
      a.timestamp - b.timestamp ||
      compareStrings(a.eventId, b.eventId),
  );
  diagnostics.futureMemories.sort(
    (a, b) =>
      compareStrings(a.sourceDomain, b.sourceDomain) ||
      compareStrings(a.permissionScope, b.permissionScope) ||
      compareStrings(a.memoryId, b.memoryId),
  );

  const eventIdPartitions = new Map();
  for (const ev of validRawEvents) {
    if (!eventIdPartitions.has(ev.eventId)) {
      eventIdPartitions.set(ev.eventId, new Set());
    }
    eventIdPartitions.get(ev.eventId).add(ev.partitionKey);
  }

  const seenEventIdsByPartition = new Map();
  const seenOriginKeysByPartition = new Map();
  const retractionsByPartition = new Map();
  const recallCountByPartitionTopic = new Map();
  const validEvidenceByPartition = new Map();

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
    if (refMemId) {
      const samePartitionMem = memoryByPartitionAndId.get(pk)?.get(refMemId);
      const allMemPartitions = memoryPartitionsById.get(refMemId);
      if (!samePartitionMem && allMemPartitions && allMemPartitions.size > 0) {
        const [firstOtherPk] = allMemPartitions;
        const otherMem = memoryByPartitionAndId.get(firstOtherPk)?.get(refMemId);
        diagnostics.isolationViolations.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          targetMemoryId: refMemId,
          targetSourceDomain: otherMem?.sourceDomain ?? null,
          targetPermissionScope: otherMem?.permissionScope ?? null,
          code: DIAGNOSTIC_CODES.CROSS_DOMAIN_TARGET_BLOCKED,
        });
        continue;
      }
      if (
        samePartitionMem &&
        samePartitionMem.subjectId !== null &&
        ev.subjectId !== null &&
        samePartitionMem.subjectId !== ev.subjectId
      ) {
        diagnostics.rejectedEvidence.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          targetMemoryId: refMemId,
          code: DIAGNOSTIC_CODES.SUBJECT_MISMATCH,
          reason: 'target_memory_subject_mismatch',
        });
        continue;
      }
    }

    // Handle retractions (scoped strictly to same partition and <= asOf)
    if (ev.kind === EVIDENCE_KINDS.RETRACTION) {
      const retractedSet = retractionsByPartition.get(pk);
      const sortedRetractIds = [...ev.retractedEventIds].sort(compareStrings);
      for (const targetEventId of sortedRetractIds) {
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
  const allPartitions = [...new Set([
    ...memoriesByPartition.keys(),
    ...validEvidenceByPartition.keys(),
    ...retractionsByPartition.keys(),
  ])].sort(compareStrings);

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

    const handledMemoryIds = new Set();
    const consumedEventIds = new Set();

    // 3a. Check existing memories for full/partial retraction or expiration
    for (const mem of memories) {
      if (mem.evidenceEventIds.length > 0) {
        const retractedBacking = mem.evidenceEventIds.filter((id) => retractedIds.has(id));
        if (retractedBacking.length > 0) {
          const remainingBacking = mem.evidenceEventIds.filter((id) => !retractedIds.has(id));
          if (remainingBacking.length === 0) {
            handledMemoryIds.add(mem.memoryId);
            suggestions.push({
              type: SUGGESTION_TYPES.CORRECTION,
              action: mem.explicitRemember
                ? 'review_retracted_protected_memory'
                : 'retract_memory',
              memoryId: mem.memoryId,
              category: mem.category,
              sourceDomain: mem.sourceDomain,
              permissionScope: mem.permissionScope,
              subjectId: mem.subjectId,
              topicKey: mem.topicKey,
              epistemicStatus: mem.epistemicStatus,
              protected: mem.explicitRemember,
              requiresReview: mem.explicitRemember,
              reason: 'all_backing_evidence_retracted',
              retractedEventIds: retractedBacking,
              advisoryOnly: true,
              mutatesFormalMemory: false,
            });
            continue;
          }

          const requiredMin =
            mem.category === 'impression'
              ? policy.impressionFactMinIndependent
              : policy.consolidationMinIndependent;

          if (
            !mem.explicitRemember &&
            mem.epistemicStatus === EPISTEMIC_STATUS.FACT &&
            remainingBacking.length < requiredMin
          ) {
            handledMemoryIds.add(mem.memoryId);
            suggestions.push({
              type: SUGGESTION_TYPES.CORRECTION,
              action: 'downgrade_after_partial_retraction',
              memoryId: mem.memoryId,
              category: mem.category,
              sourceDomain: mem.sourceDomain,
              permissionScope: mem.permissionScope,
              subjectId: mem.subjectId,
              topicKey: mem.topicKey,
              epistemicStatus: EPISTEMIC_STATUS.SPECULATION,
              protected: false,
              requiresReview: true,
              remainingEvidenceCount: remainingBacking.length,
              retractedEventIds: retractedBacking,
              reason: 'backing_evidence_partially_retracted_below_fact_threshold',
              advisoryOnly: true,
              mutatesFormalMemory: false,
            });
            continue;
          }
        }
      }

      if (mem.validUntil !== null && asOf > mem.validUntil) {
        handledMemoryIds.add(mem.memoryId);
        suggestions.push({
          type: SUGGESTION_TYPES.CORRECTION,
          action: 'mark_outdated',
          memoryId: mem.memoryId,
          category: mem.category,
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

    // 3b. Index active evidence for O(1) lookup per memory
    const evidenceByTargetMemId = new Map();
    const evidenceBySubjectTopic = new Map();
    for (const ev of activeEvidence) {
      if (ev.targetMemoryId) {
        if (!evidenceByTargetMemId.has(ev.targetMemoryId)) {
          evidenceByTargetMemId.set(ev.targetMemoryId, []);
        }
        evidenceByTargetMemId.get(ev.targetMemoryId).push(ev);
      }
      if (ev.supersedesMemoryId && ev.supersedesMemoryId !== ev.targetMemoryId) {
        if (!evidenceByTargetMemId.has(ev.supersedesMemoryId)) {
          evidenceByTargetMemId.set(ev.supersedesMemoryId, []);
        }
        evidenceByTargetMemId.get(ev.supersedesMemoryId).push(ev);
      }
      if (ev.topicKey !== null) {
        const stKey = makeTopicGroupKey(ev.subjectId, ev.topicKey);
        if (!evidenceBySubjectTopic.has(stKey)) {
          evidenceBySubjectTopic.set(stKey, []);
        }
        evidenceBySubjectTopic.get(stKey).push(ev);
      }
    }

    for (const mem of memories) {
      if (handledMemoryIds.has(mem.memoryId)) continue;

      const byTarget = evidenceByTargetMemId.get(mem.memoryId);
      const byTopic =
        mem.topicKey !== null
          ? evidenceBySubjectTopic.get(makeTopicGroupKey(mem.subjectId, mem.topicKey))
          : undefined;

      if (!byTarget && !byTopic) continue;

      let matching;
      if (byTarget && byTopic) {
        const seenMatchIds = new Set();
        matching = [];
        for (const ev of byTarget) {
          if (!seenMatchIds.has(ev.eventId)) {
            seenMatchIds.add(ev.eventId);
            matching.push(ev);
          }
        }
        for (const ev of byTopic) {
          if (!seenMatchIds.has(ev.eventId)) {
            seenMatchIds.add(ev.eventId);
            matching.push(ev);
          }
        }
      } else {
        matching = byTarget || byTopic;
      }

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
        const latest = [...contradicting].sort(
          (a, b) => b.timestamp - a.timestamp || compareStrings(b.eventId, a.eventId),
        )[0];
        for (const ev of contradicting) consumedEventIds.add(ev.eventId);

        const corrEpistemic = determineEpistemic(
          contradicting,
          policy.consolidationMinIndependent,
          false,
        );
        const onlyEmotionalOrSpeculative = contradicting.every(
          (ev) =>
            ev.isEmotionalExpression ||
            ev.epistemicHint === EPISTEMIC_STATUS.SPECULATION ||
            ev.originType === ORIGIN_TYPES.DERIVED ||
            ev.emotionIntensity >= 0.7,
        );
        const requiresReview =
          (mem.explicitRemember &&
            !latest.explicitRemember &&
            latest.kind !== EVIDENCE_KINDS.CORRECTION) ||
          (mem.epistemicStatus === EPISTEMIC_STATUS.FACT &&
            onlyEmotionalOrSpeculative &&
            latest.kind !== EVIDENCE_KINDS.CORRECTION);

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
          epistemicStatus: corrEpistemic,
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
      if (ev.topicKey === null) {
        diagnostics.rejectedEvidence.push({
          eventId: ev.eventId,
          sourceDomain: ev.sourceDomain,
          permissionScope: ev.permissionScope,
          code: DIAGNOSTIC_CODES.MISSING_TOPIC_KEY,
          reason: 'untargeted_evidence_missing_topicKey',
        });
        continue;
      }
      const gKey = JSON.stringify([ev.category, ev.subjectId ?? null, ev.topicKey ?? null]);
      if (!groups.has(gKey)) {
        groups.set(gKey, []);
      }
      groups.get(gKey).push(ev);
    }

    const sortedGroupKeys = [...groups.keys()].sort(compareStrings);
    for (const gKey of sortedGroupKeys) {
      const items = groups.get(gKey);
      const sample = items[0];
      const distinctValues = [];
      for (const item of items) {
        if (!distinctValues.some((v) => valuesEqual(v, item.value))) {
          distinctValues.push(item.value);
        }
      }
      const hasConflict = distinctValues.length > 1;

      if (sample.category === 'impression') {
        const latest = [...items].sort(
          (a, b) => b.timestamp - a.timestamp || compareStrings(b.eventId, a.eventId),
        )[0];
        const matchingLatest = items.filter((it) => valuesEqual(it.value, latest.value));
        const epistemicStatus = determineEpistemic(
          matchingLatest,
          policy.impressionFactMinIndependent,
          hasConflict,
        );
        let earliestTs = items[0].timestamp;
        let latestTs = items[0].timestamp;
        let minValidUntil = null;
        for (const it of items) {
          if (it.timestamp < earliestTs) earliestTs = it.timestamp;
          if (it.timestamp > latestTs) latestTs = it.timestamp;
          if (it.validUntil !== null && (minValidUntil === null || it.validUntil < minValidUntil)) {
            minValidUntil = it.validUntil;
          }
        }
        const uncertainty = hasConflict
          ? 0.85
          : epistemicStatus === EPISTEMIC_STATUS.FACT
            ? 0.15
            : 0.7;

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
          uncertainty,
          validUntil: minValidUntil,
          provenance: {
            sourceDomain: sample.sourceDomain,
            permissionScope: sample.permissionScope,
            eventIds: items.map((e) => e.eventId),
            earliestTimestamp: earliestTs,
            latestTimestamp: latestTs,
          },
          independentEvidenceCount: items.length,
          evidenceEventIds: items.map((e) => e.eventId),
          advisoryOnly: true,
          mutatesFormalMemory: false,
        });
        continue;
      }

      if (hasConflict) {
        const sorted = [...items].sort(
          (a, b) => b.timestamp - a.timestamp || compareStrings(b.eventId, a.eventId),
        );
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

      if (mem.explicitRemember || mem.importantExperience) {
        diagnostics.protectedFromDecay.push({
          memoryId: mem.memoryId,
          sourceDomain: mem.sourceDomain,
          permissionScope: mem.permissionScope,
          elapsedMs,
          code: mem.explicitRemember
            ? DIAGNOSTIC_CODES.PROTECTED_FROM_DECAY
            : DIAGNOSTIC_CODES.IMPORTANT_EXPERIENCE_PROTECTED,
        });
        continue;
      }

      const tKey = makeTopicGroupKey(mem.subjectId, mem.topicKey);
      const recallOnlyIgnored = recallTopicMap.get(tKey) || 0;

      suggestions.push({
        type: SUGGESTION_TYPES.DECAY,
        action: 'decay_candidate',
        recommendedEffect: 'lower_priority',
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

  // Single-pass O(S) suggestion aggregation by type and partition
  const byType = {
    [SUGGESTION_TYPES.CONSOLIDATION]: 0,
    [SUGGESTION_TYPES.DECAY]: 0,
    [SUGGESTION_TYPES.CORRECTION]: 0,
    [SUGGESTION_TYPES.PERSON_IMPRESSION]: 0,
  };
  const suggestionCountByPk = new Map();
  for (const s of suggestions) {
    if (s.type in byType) {
      byType[s.type]++;
    }
    const pk = JSON.stringify([s.sourceDomain, s.permissionScope]);
    suggestionCountByPk.set(pk, (suggestionCountByPk.get(pk) || 0) + 1);
  }

  // Per-partition summary (strictly isolated counts)
  const byPartition = {};
  for (const pk of allPartitions) {
    const [sourceDomain, permissionScope] = JSON.parse(pk);
    const retractedSet = retractionsByPartition.get(pk) || new Set();
    let independentActiveEvidence = 0;
    for (const ev of validEvidenceByPartition.get(pk) || []) {
      if (!retractedSet.has(ev.eventId) && !(ev.validUntil !== null && asOf > ev.validUntil)) {
        independentActiveEvidence++;
      }
    }
    byPartition[`${sourceDomain}|${permissionScope}`] = {
      sourceDomain,
      permissionScope,
      totalSuggestions: suggestionCountByPk.get(pk) || 0,
      independentActiveEvidence,
    };
  }

  const summary = {
    totalSuggestions: suggestions.length,
    byType,
    byPartition,
    partitionsAnalyzed: allPartitions.length,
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
