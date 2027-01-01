import { createHash } from 'node:crypto';
import { LIFE_ACTIONS, MODULE_VERSION, REASON_CODES } from './constants.mjs';
import {
  makePartitionKey,
  makeTopicLockKey,
  sameReviewedDomain,
  validateReviewedDomain,
  validateReviewedEvent,
} from './reviewed.mjs';
import { SESSION_PROPOSAL_STATUSES, createReviewedSession } from './session.mjs';
import {
  assertAbstractId,
  assertFiniteNumber,
  assertNonEmptyString,
  assertPositiveTimestamp as assertPositiveMs,
} from './validate.mjs';

function digestValue(value) {
  return createHash('sha256').update(value.trim()).digest('hex').slice(0, 16);
}

function hasDistinctValueDigests(activeEvents) {
  let first = null;
  for (const meta of activeEvents.values()) {
    if (first === null) {
      first = meta.valueDigest;
    } else if (meta.valueDigest !== first) {
      return true;
    }
  }
  return false;
}

function validateThreeTierBudget(budget) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new TypeError('budget must be a plain object');
  }
  return {
    perRequestMaxMicroCny: assertFiniteNumber(
      budget.perRequestMaxMicroCny,
      'budget.perRequestMaxMicroCny',
      { min: 0, max: Number.MAX_SAFE_INTEGER }
    ),
    turnRemainingMicroCny: assertFiniteNumber(
      budget.turnRemainingMicroCny,
      'budget.turnRemainingMicroCny',
      { min: 0, max: Number.MAX_SAFE_INTEGER }
    ),
    cumulativeRemainingMicroCny: assertFiniteNumber(
      budget.cumulativeRemainingMicroCny,
      'budget.cumulativeRemainingMicroCny',
      { min: 0, max: Number.MAX_SAFE_INTEGER }
    ),
    chatReserveMicroCny: assertFiniteNumber(
      budget.chatReserveMicroCny ?? 0,
      'budget.chatReserveMicroCny',
      { min: 0, max: Number.MAX_SAFE_INTEGER }
    ),
  };
}

function validateLifecycleContext(ctx) {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
    throw new TypeError('context must be a plain object');
  }
  const domain = validateReviewedDomain(ctx.domain, 'context.domain');
  const scopeId = assertAbstractId(ctx.scopeId, 'context.scopeId');
  const subjectId = assertAbstractId(ctx.subjectId, 'context.subjectId');
  const allowStudy = Boolean(ctx.allowStudy);
  const allowPrivateShare = Boolean(ctx.allowPrivateShare);
  const trustedSubject = Boolean(ctx.trustedSubject);
  const interacting = Boolean(ctx.interacting);
  const energy = assertFiniteNumber(ctx.energy ?? 80, 'context.energy', { min: 0, max: 100 });
  const lowEnergyThreshold = assertFiniteNumber(
    ctx.lowEnergyThreshold ?? 25,
    'context.lowEnergyThreshold',
    { min: 0, max: 100 }
  );
  const studyCostMicroCny = assertFiniteNumber(
    ctx.studyCostMicroCny ?? 0,
    'context.studyCostMicroCny',
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  );
  const nightStartHour = ctx.nightStartHour ?? 0;
  const nightEndHour = ctx.nightEndHour ?? 6;
  if (!Number.isInteger(nightStartHour) || nightStartHour < 0 || nightStartHour > 23) {
    throw new RangeError('context.nightStartHour must be an integer in [0, 23]');
  }
  if (!Number.isInteger(nightEndHour) || nightEndHour < 0 || nightEndHour > 23) {
    throw new RangeError('context.nightEndHour must be an integer in [0, 23]');
  }
  return {
    domain,
    scopeId,
    subjectId,
    allowStudy,
    allowPrivateShare,
    trustedSubject,
    interacting,
    energy,
    lowEnergyThreshold,
    studyCostMicroCny,
    nightStartHour,
    nightEndHour,
  };
}

export function createShadowLifecycle(options = {}) {
  const interestMaxAgeMs =
    options.interestMaxAgeMs ?? options.sessionOptions?.interestMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const interestHalfLifeMs =
    options.interestHalfLifeMs ?? options.sessionOptions?.interestHalfLifeMs ?? null;
  const minInterestScore =
    options.minInterestScore ?? options.sessionOptions?.minInterestScore ?? 0.3;
  const shareCooldownMs =
    options.shareCooldownMs ?? options.sessionOptions?.cooldownMs ?? 30 * 60 * 1000;
  const maxEvidenceTopics = options.maxEvidenceTopics ?? 200;
  const maxEventsPerTopic = options.maxEventsPerTopic ?? 100;
  const maxLatestInterests = options.maxLatestInterests ?? 10_000;
  const maxFeedbackTopics = options.maxFeedbackTopics ?? 200;
  const maxShareCooldowns = options.maxShareCooldowns ?? 500;
  const reconcilePending = Boolean(options.reconcilePending);

  const session = createReviewedSession({
    ...options.sessionOptions,
    interestMaxAgeMs,
  });

  let currentContext = validateLifecycleContext(options.context);
  let currentBudget = validateThreeTierBudget(options.budget);
  let evidence = new Map(); // topicLockKey -> { domain, scopeId, subjectId, topicKey, activeEvents, retractedEvents, conflict }
  let latestInterests = null; // null | array of sanitized interest objects
  let topicFeedback = new Map(); // topicLockKey -> { kind, at, seenEventIds: Set }
  let knownEventsByTopic = new Map(); // topicLockKey -> Set<eventId>
  let shareCooldowns = new Map(); // topicLockKey -> untilMs

  function enforceEvidenceBounds() {
    while (evidence.size > maxEvidenceTopics) {
      const oldest = evidence.keys().next().value;
      evidence.delete(oldest);
    }
    while (knownEventsByTopic.size > maxEvidenceTopics) {
      const oldest = knownEventsByTopic.keys().next().value;
      knownEventsByTopic.delete(oldest);
    }
  }

  function enforceFeedbackAndShareBounds() {
    while (topicFeedback.size > maxFeedbackTopics) {
      const oldest = topicFeedback.keys().next().value;
      topicFeedback.delete(oldest);
    }
    while (shareCooldowns.size > maxShareCooldowns) {
      const oldest = shareCooldowns.keys().next().value;
      shareCooldowns.delete(oldest);
    }
  }

  function recordKnownEvents(topicLockKey, eventIds) {
    let set = knownEventsByTopic.get(topicLockKey);
    if (!set) {
      set = new Set();
      knownEventsByTopic.set(topicLockKey, set);
    }
    for (const eid of eventIds) {
      set.add(eid);
      while (set.size > maxEventsPerTopic) {
        const oldest = set.values().next().value;
        set.delete(oldest);
      }
    }
    enforceEvidenceBounds();
  }

  function sanitizeInterestsSnapshot(interests) {
    if (!Array.isArray(interests)) {
      throw new TypeError('interests must be an array');
    }
    if (interests.length > maxLatestInterests) {
      throw new RangeError(
        `interests length (${interests.length}) exceeds maxLatestInterests (${maxLatestInterests})`
      );
    }
    return interests.map((item) => {
      const domain = validateReviewedDomain(item.domain, 'interest.domain');
      const scopeId = assertAbstractId(item.scopeId, 'interest.scopeId');
      const subjectId = assertAbstractId(item.subjectId, 'interest.subjectId');
      const topicKey = assertAbstractId(item.topicKey, 'interest.topicKey');
      const timestamp = assertPositiveMs(item.timestamp, 'interest.timestamp');
      const eventIds = Array.isArray(item.eventIds)
        ? Array.from(new Set(item.eventIds.map((id) => assertAbstractId(id, 'interest.eventId'))))
        : [];
      const score =
        item.score !== undefined
          ? assertFiniteNumber(item.score, 'interest.score', { min: 0, max: 1 })
          : 1;
      return {
        domain,
        scopeId,
        subjectId,
        topicKey,
        timestamp,
        eventIds,
        score,
        shareWorthy: Boolean(item.shareWorthy),
        conflict: Boolean(item.conflict),
        retracted: Boolean(item.retracted),
      };
    });
  }

  function setReviewedInterests(interests) {
    const sanitized = sanitizeInterestsSnapshot(interests);
    latestInterests = sanitized;
    evidence.clear();
    for (const item of sanitized) {
      const pKey = makePartitionKey(item.domain, item.scopeId, item.subjectId);
      const tKey = makeTopicLockKey(pKey, item.topicKey);
      if (!topicFeedback.has(tKey)) {
        recordKnownEvents(tKey, item.eventIds);
      }
    }
    return sanitized.length;
  }

  function markTopicFeedback({ domain, scopeId, subjectId, topicKey, kind, now }) {
    assertPositiveMs(now, 'now');
    const cleanKind = assertNonEmptyString(kind, 'kind');
    if (cleanKind !== 'resolved' && cleanKind !== 'not_interested') {
      throw new TypeError('kind must be "resolved" or "not_interested"');
    }
    const partitionKey = makePartitionKey(domain, scopeId, subjectId);
    const topicLockKey = makeTopicLockKey(partitionKey, topicKey);
    const seen = new Set(knownEventsByTopic.get(topicLockKey) ?? []);
    const evEntry = evidence.get(topicLockKey);
    if (evEntry) {
      for (const eid of evEntry.activeEvents.keys()) {
        seen.add(eid);
      }
    }
    topicFeedback.set(topicLockKey, {
      kind: cleanKind,
      at: now,
      seenEventIds: seen,
    });
    enforceFeedbackAndShareBounds();
    return { ok: true, topicLockKey, kind: cleanKind, at: now };
  }

  function setContext(nextContext) {
    currentContext = validateLifecycleContext(nextContext);
    return { ...currentContext, domain: { ...currentContext.domain } };
  }

  function setBudget(nextBudget) {
    currentBudget = validateThreeTierBudget(nextBudget);
    return { ...currentBudget };
  }

  function ingestEvent(rawEvent) {
    latestInterests = null;
    const e = validateReviewedEvent(rawEvent);
    const partitionKey = makePartitionKey(e.domain, e.scopeId, e.subjectId);
    const topicLockKey = makeTopicLockKey(partitionKey, e.topicKey);
    let entry = evidence.get(topicLockKey);
    if (!entry) {
      entry = {
        domain: { ...e.domain },
        scopeId: e.scopeId,
        subjectId: e.subjectId,
        topicKey: e.topicKey,
        activeEvents: new Map(),
        retractedEvents: new Set(),
        conflict: false,
      };
      evidence.set(topicLockKey, entry);
      enforceEvidenceBounds();
    }
    if (entry.retractedEvents.has(e.eventId)) {
      return { accepted: false, retracted: true, conflict: entry.conflict };
    }
    entry.activeEvents.set(e.eventId, {
      ts: e.timestamp,
      valueDigest: digestValue(e.value),
    });
    while (entry.activeEvents.size > maxEventsPerTopic) {
      const oldestId = entry.activeEvents.keys().next().value;
      entry.activeEvents.delete(oldestId);
    }
    if (!topicFeedback.has(topicLockKey)) {
      recordKnownEvents(topicLockKey, [e.eventId]);
    }
    entry.conflict = hasDistinctValueDigests(entry.activeEvents);
    return {
      accepted: true,
      topicKey: e.topicKey,
      activeCount: entry.activeEvents.size,
      conflict: entry.conflict,
    };
  }

  function retractEvent({ domain, scopeId, subjectId, topicKey, eventId, now }) {
    latestInterests = null;
    assertPositiveMs(now, 'now');
    const eid = assertAbstractId(eventId, 'eventId');
    const partitionKey = makePartitionKey(domain, scopeId, subjectId);
    const topicLockKey = makeTopicLockKey(partitionKey, topicKey);
    const entry = evidence.get(topicLockKey);
    if (!entry) {
      return { retracted: false, activeCount: 0, conflict: false };
    }
    entry.activeEvents.delete(eid);
    entry.retractedEvents.add(eid);
    while (entry.retractedEvents.size > maxEventsPerTopic) {
      const oldestId = entry.retractedEvents.values().next().value;
      entry.retractedEvents.delete(oldestId);
    }
    entry.conflict = hasDistinctValueDigests(entry.activeEvents);
    return { retracted: true, activeCount: entry.activeEvents.size, conflict: entry.conflict };
  }

  function isNightQuietHour(now) {
    const hour = new Date(now).getUTCHours();
    if (currentContext.nightStartHour <= currentContext.nightEndHour) {
      return hour >= currentContext.nightStartHour && hour < currentContext.nightEndHour;
    }
    return hour >= currentContext.nightStartHour || hour < currentContext.nightEndHour;
  }

  function computeDecayedScore(item, now) {
    const base = item.score ?? 1;
    if (!interestHalfLifeMs || interestHalfLifeMs <= 0) return base;
    const elapsed = now - item.timestamp;
    if (elapsed <= 0) return base;
    return base * Math.pow(0.5, elapsed / interestHalfLifeMs);
  }

  function filterLongTermEligibility(items, now) {
    const eligible = [];
    for (const item of items) {
      if (item.timestamp > now) continue;
      if (now - item.timestamp <= interestMaxAgeMs && computeDecayedScore(item, now) < minInterestScore) {
        continue;
      }

      const pKey = makePartitionKey(item.domain, item.scopeId, item.subjectId);
      const tKey = makeTopicLockKey(pKey, item.topicKey);
      const fb = topicFeedback.get(tKey);
      if (fb) {
        if (item.timestamp <= fb.at) continue;
        const freshNewIds = item.eventIds.filter((eid) => !fb.seenEventIds.has(eid));
        if (freshNewIds.length < 2) continue;
        // Independent new evidence arrived after dismissal -> supersede old feedback
        topicFeedback.delete(tKey);
        recordKnownEvents(tKey, item.eventIds);
      }

      eligible.push(item);
    }
    return eligible;
  }

  function buildEligibleInterestsFromEvidence(partitionKey, now) {
    const list = [];
    for (const entry of evidence.values()) {
      const pKey = makePartitionKey(entry.domain, entry.scopeId, entry.subjectId);
      if (pKey !== partitionKey) continue;
      const validIds = [];
      let latestTs = 0;
      for (const [eid, meta] of entry.activeEvents.entries()) {
        if (meta.ts <= now && now - meta.ts <= interestMaxAgeMs) {
          validIds.push(eid);
          if (meta.ts > latestTs) latestTs = meta.ts;
        }
      }
      if (validIds.length > 0 && latestTs > 0) {
        list.push({
          domain: { ...entry.domain },
          scopeId: entry.scopeId,
          subjectId: entry.subjectId,
          topicKey: entry.topicKey,
          timestamp: latestTs,
          eventIds: validIds,
          score: 1,
          shareWorthy: false,
          conflict: entry.conflict,
          retracted: false,
        });
      }
    }
    return list;
  }

  function pruneShareCooldowns(now) {
    for (const [k, until] of shareCooldowns.entries()) {
      if (until <= now) shareCooldowns.delete(k);
    }
  }

  function tryPrivateShareSuggestion(partitionKey, eligibleInterests, now) {
    if (
      currentContext.domain.kind !== 'private_chat' ||
      !currentContext.allowPrivateShare ||
      !currentContext.trustedSubject
    ) {
      return null;
    }
    pruneShareCooldowns(now);
    for (const item of eligibleInterests) {
      if (
        !item.shareWorthy ||
        item.conflict ||
        item.retracted ||
        item.eventIds.length < 2 ||
        now - item.timestamp > interestMaxAgeMs
      ) {
        continue;
      }
      const pKey = makePartitionKey(item.domain, item.scopeId, item.subjectId);
      if (pKey !== partitionKey) continue;
      const tKey = makeTopicLockKey(pKey, item.topicKey);
      const until = shareCooldowns.get(tKey);
      if (until !== undefined && until > now) continue;

      shareCooldowns.set(tKey, now + shareCooldownMs);
      enforceFeedbackAndShareBounds();
      return Object.freeze({
        action: LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE,
        status: 'suggested',
        reason: REASON_CODES.SHARE_SUGGESTED,
        topicId: item.topicKey,
        proposalId: null,
        reservedMicroCny: 0,
        willExecute: false,
        executeSend: false,
        sideEffects: false,
        backgroundTaskStarted: false,
      });
    }
    return null;
  }

  function step(now, { interests } = {}) {
    assertPositiveMs(now, 'now');

    if (interests !== undefined) {
      setReviewedInterests(interests);
      const currentPartitionKey = makePartitionKey(
        currentContext.domain,
        currentContext.scopeId,
        currentContext.subjectId
      );
      const snap = session.exportSnapshot();
      for (const p of snap.proposals) {
        if (
          p.status !== SESSION_PROPOSAL_STATUSES.PENDING ||
          p.partitionKey !== currentPartitionKey
        ) {
          continue;
        }
        if (latestInterests.length === 0) {
          session.cancel(p.proposalId, { now });
        } else if (reconcilePending) {
          if (!verifyEvidenceForProposal(p, now, latestInterests).ok) {
            session.cancel(p.proposalId, { now });
          }
        } else {
          const hasMatchingTopic = latestInterests.some(
            (item) =>
              sameReviewedDomain(item.domain, p.domain) &&
              item.scopeId === p.scopeId &&
              item.subjectId === p.subjectId &&
              item.topicKey === p.topicKey
          );
          if (hasMatchingTopic && !verifyEvidenceForProposal(p, now, latestInterests).ok) {
            session.cancel(p.proposalId, { now });
          }
        }
      }
    }

    if (currentContext.interacting) {
      session.interrupt({
        domain: currentContext.domain,
        scopeId: currentContext.scopeId,
        subjectId: currentContext.subjectId,
        now,
      });
    } else if (currentContext.energy <= currentContext.lowEnergyThreshold) {
      session.sweepExpired(now);
      return Object.freeze({
        action: LIFE_ACTIONS.REST,
        status: 'no_proposal',
        reason: REASON_CODES.ENERGY_LOW,
        proposalId: null,
        reservedMicroCny: 0,
        willExecute: false,
        executeSend: false,
        sideEffects: false,
        backgroundTaskStarted: false,
      });
    } else if (isNightQuietHour(now)) {
      session.sweepExpired(now);
      return Object.freeze({
        action: LIFE_ACTIONS.REST,
        status: 'no_proposal',
        reason: 'night_quiet_hours',
        proposalId: null,
        reservedMicroCny: 0,
        willExecute: false,
        executeSend: false,
        sideEffects: false,
        backgroundTaskStarted: false,
      });
    }

    const partitionKey = makePartitionKey(
      currentContext.domain,
      currentContext.scopeId,
      currentContext.subjectId
    );
    const rawInterests =
      latestInterests !== null
        ? latestInterests
        : buildEligibleInterestsFromEvidence(partitionKey, now);
    const activeInterests = filterLongTermEligibility(rawInterests, now);

    const effectiveRemaining =
      currentContext.studyCostMicroCny > currentBudget.perRequestMaxMicroCny
        ? 0
        : Math.min(currentBudget.turnRemainingMicroCny, currentBudget.cumulativeRemainingMicroCny);

    const proposeRes = session.propose(activeInterests, {
      domain: currentContext.domain,
      scopeId: currentContext.scopeId,
      subjectId: currentContext.subjectId,
      now,
      allowStudy: currentContext.allowStudy,
      remainingMicroCny: effectiveRemaining,
      studyCostMicroCny: currentContext.studyCostMicroCny,
      interacting: currentContext.interacting,
    });

    if (
      !currentContext.interacting &&
      proposeRes.action !== LIFE_ACTIONS.CONTINUE_STUDY &&
      proposeRes.action !== LIFE_ACTIONS.DEFER &&
      proposeRes.reason !== REASON_CODES.COOLDOWN_ACTIVE
    ) {
      const shareDecision = tryPrivateShareSuggestion(partitionKey, activeInterests, now);
      if (shareDecision) return shareDecision;
    }

    return proposeRes;
  }

  function cancelWithReason(proposalId, now, reason) {
    const cancelled = session.cancel(proposalId, { now });
    return Object.freeze({
      ok: false,
      verified: false,
      cancelledReservation: cancelled.ok,
      releasedMicroCny: cancelled.releasedMicroCny ?? 0,
      status: cancelled.status,
      reason,
      willExecute: false,
      executeSend: false,
      sideEffects: false,
      backgroundTaskStarted: false,
    });
  }

  function verifyEvidenceForProposal(proposal, now, directInterests) {
    const sourceList = directInterests !== undefined ? sanitizeInterestsSnapshot(directInterests) : latestInterests;
    if (sourceList !== null) {
      const matching = sourceList.filter(
        (item) =>
          sameReviewedDomain(item.domain, proposal.domain) &&
          item.scopeId === proposal.scopeId &&
          item.subjectId === proposal.subjectId &&
          item.topicKey === proposal.topicKey
      );
      if (matching.length === 0) {
        return { ok: false, reason: 'evidence_retracted_or_expired' };
      }
      if (matching.some((item) => item.conflict || item.retracted)) {
        return {
          ok: false,
          reason: matching.some((item) => item.conflict)
            ? 'evidence_conflict'
            : 'evidence_retracted_or_expired',
        };
      }
      const validItem = matching.find(
        (item) =>
          item.timestamp <= now &&
          now - item.timestamp <= interestMaxAgeMs &&
          computeDecayedScore(item, now) >= minInterestScore &&
          item.eventIds.length >= 2
      );
      if (!validItem) {
        return { ok: false, reason: 'evidence_retracted_or_expired' };
      }
      return { ok: true, reason: null };
    }

    const entry = evidence.get(proposal.topicLockKey);
    if (!entry) {
      return { ok: false, reason: 'evidence_retracted_or_expired' };
    }
    if (entry.conflict) {
      return { ok: false, reason: 'evidence_conflict' };
    }
    let validEvidenceCount = 0;
    for (const meta of entry.activeEvents.values()) {
      if (meta.ts <= now && now - meta.ts <= interestMaxAgeMs) {
        validEvidenceCount += 1;
      }
    }
    if (validEvidenceCount < 2) {
      return { ok: false, reason: 'evidence_retracted_or_expired' };
    }
    return { ok: true, reason: null };
  }

  function reverifyAndConfirm(
    proposalId,
    { now, authorized = true, interests, requireFreshInterests = false } = {}
  ) {
    assertPositiveMs(now, 'now');
    if (interests !== undefined) {
      setReviewedInterests(interests);
    }

    const proposal = session.getProposal(proposalId);
    if (!proposal) {
      return Object.freeze({
        ok: false,
        verified: false,
        cancelledReservation: false,
        releasedMicroCny: 0,
        status: 'not_found',
        reason: 'proposal_not_found',
        willExecute: false,
        executeSend: false,
        sideEffects: false,
      });
    }

    if (proposal.status === SESSION_PROPOSAL_STATUSES.CONFIRMED) {
      return session.confirm(proposalId, { now, authorized });
    }

    if (proposal.status !== SESSION_PROPOSAL_STATUSES.PENDING) {
      return Object.freeze({
        ok: false,
        verified: false,
        cancelledReservation: false,
        releasedMicroCny: 0,
        status: proposal.status,
        reason: 'invalid_state_transition',
        willExecute: false,
        executeSend: false,
        sideEffects: false,
      });
    }

    if (requireFreshInterests && interests === undefined) {
      return cancelWithReason(proposalId, now, 'fresh_upstream_evidence_required');
    }

    const currentPartitionKey = makePartitionKey(
      currentContext.domain,
      currentContext.scopeId,
      currentContext.subjectId
    );
    if (proposal.partitionKey !== currentPartitionKey) {
      return cancelWithReason(proposalId, now, 'session_switched');
    }

    if (!currentContext.allowStudy) {
      return cancelWithReason(proposalId, now, REASON_CODES.PERMISSION_DENIED);
    }

    if (currentContext.interacting) {
      return cancelWithReason(proposalId, now, REASON_CODES.USER_INTERACTION_ACTIVE);
    }

    if (currentContext.energy <= currentContext.lowEnergyThreshold) {
      return cancelWithReason(proposalId, now, REASON_CODES.ENERGY_LOW);
    }

    if (isNightQuietHour(now)) {
      return cancelWithReason(proposalId, now, 'night_quiet_hours');
    }

    if (topicFeedback.has(proposal.topicLockKey)) {
      return cancelWithReason(proposalId, now, 'topic_dismissed');
    }

    const evCheck = verifyEvidenceForProposal(proposal, now, interests);
    if (!evCheck.ok) {
      return cancelWithReason(proposalId, now, evCheck.reason);
    }

    const cost = proposal.reservedMicroCny;
    if (currentContext.studyCostMicroCny !== cost) {
      return cancelWithReason(proposalId, now, 'cost_changed');
    }
    const otherReserved = Math.max(0, session.getReservedMicroCny() - cost);
    const budgetOk =
      cost <= currentBudget.perRequestMaxMicroCny &&
      currentBudget.turnRemainingMicroCny - otherReserved >= cost &&
      currentBudget.cumulativeRemainingMicroCny - otherReserved >= cost;

    if (!budgetOk) {
      return cancelWithReason(proposalId, now, 'budget_tier_exhausted');
    }

    const res = session.confirm(proposalId, { now, authorized });
    return Object.freeze({
      ...res,
      verified: res.ok,
      cancelledReservation: false,
    });
  }

  function exportSnapshot() {
    return {
      version: MODULE_VERSION,
      context: { ...currentContext, domain: { ...currentContext.domain } },
      budget: { ...currentBudget },
      session: session.exportSnapshot(),
      latestInterests: latestInterests
        ? latestInterests.map((x) => ({ ...x, domain: { ...x.domain }, eventIds: [...x.eventIds] }))
        : null,
      topicFeedback: Array.from(topicFeedback.entries()).map(([k, v]) => [
        k,
        { kind: v.kind, at: v.at, seenEventIds: Array.from(v.seenEventIds) },
      ]),
      shareCooldowns: Array.from(shareCooldowns.entries()),
      evidence: Array.from(evidence.entries()).map(([k, v]) => [
        k,
        {
          domain: { ...v.domain },
          scopeId: v.scopeId,
          subjectId: v.subjectId,
          topicKey: v.topicKey,
          conflict: Boolean(v.conflict),
          activeEvents: Array.from(v.activeEvents.entries()).map(([eid, meta]) => [eid, { ...meta }]),
          retractedEvents: Array.from(v.retractedEvents.values()),
        },
      ]),
    };
  }

  function hydrateSnapshot(snap) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
      throw new TypeError('snapshot must be a plain object');
    }
    if (snap.version !== MODULE_VERSION) {
      throw new TypeError(`Unsupported snapshot version: ${snap.version}`);
    }
    const nextCtx = validateLifecycleContext(snap.context);
    const nextBudget = validateThreeTierBudget(snap.budget);
    const nextLatestInterests =
      snap.latestInterests !== null && snap.latestInterests !== undefined
        ? sanitizeInterestsSnapshot(snap.latestInterests)
        : null;

    const nextFeedback = new Map();
    if (Array.isArray(snap.topicFeedback)) {
      for (const pair of snap.topicFeedback) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError('Invalid topicFeedback entry');
        const [k, v] = pair;
        nextFeedback.set(assertNonEmptyString(k, 'feedback.key'), {
          kind: assertNonEmptyString(v.kind, 'feedback.kind'),
          at: assertPositiveMs(v.at, 'feedback.at'),
          seenEventIds: new Set(Array.isArray(v.seenEventIds) ? v.seenEventIds : []),
        });
      }
    }

    const nextShareCooldowns = new Map();
    if (Array.isArray(snap.shareCooldowns)) {
      for (const pair of snap.shareCooldowns) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError('Invalid shareCooldowns entry');
        nextShareCooldowns.set(
          assertNonEmptyString(pair[0], 'shareCooldown.key'),
          assertPositiveMs(pair[1], 'shareCooldown.until')
        );
      }
    }

    const nextEvidence = new Map();
    if (Array.isArray(snap.evidence)) {
      for (const entryPair of snap.evidence) {
        if (!Array.isArray(entryPair) || entryPair.length !== 2) {
          throw new TypeError('Invalid snapshot.evidence entry');
        }
        const [k, v] = entryPair;
        const domain = validateReviewedDomain(v.domain, 'evidence.domain');
        const scopeId = assertAbstractId(v.scopeId, 'evidence.scopeId');
        const subjectId = assertAbstractId(v.subjectId, 'evidence.subjectId');
        const topicKey = assertAbstractId(v.topicKey, 'evidence.topicKey');
        const expectedKey = makeTopicLockKey(makePartitionKey(domain, scopeId, subjectId), topicKey);
        if (k !== expectedKey) {
          throw new TypeError('snapshot.evidence key mismatch with domain/scope/subject/topicKey');
        }
        const retracted = new Set();
        if (Array.isArray(v.retractedEvents)) {
          for (const eid of v.retractedEvents) {
            retracted.add(assertAbstractId(eid, 'evidence.retractedEvent'));
          }
        }
        const active = new Map();
        if (Array.isArray(v.activeEvents)) {
          for (const pair of v.activeEvents) {
            if (!Array.isArray(pair) || pair.length !== 2) {
              throw new TypeError('Invalid evidence.activeEvents entry');
            }
            const eid = assertAbstractId(pair[0], 'evidence.activeEventId');
            const meta = pair[1];
            if (!meta || typeof meta !== 'object') {
              throw new TypeError('Invalid evidence.activeEvent metadata');
            }
            const ts = assertPositiveMs(meta.ts, 'evidence.activeEventTimestamp');
            const valueDigest = assertNonEmptyString(meta.valueDigest, 'evidence.valueDigest');
            if (retracted.has(eid)) {
              throw new TypeError(`Tampered snapshot: event ${eid} in both activeEvents and retractedEvents`);
            }
            active.set(eid, { ts, valueDigest });
          }
        }
        nextEvidence.set(k, {
          domain,
          scopeId,
          subjectId,
          topicKey,
          activeEvents: active,
          retractedEvents: retracted,
          conflict: hasDistinctValueDigests(active),
        });
      }
    }
    session.hydrateSnapshot(snap.session);
    currentContext = nextCtx;
    currentBudget = nextBudget;
    latestInterests = nextLatestInterests;
    topicFeedback = nextFeedback;
    shareCooldowns = nextShareCooldowns;
    evidence = nextEvidence;
    enforceEvidenceBounds();
    enforceFeedbackAndShareBounds();
  }

  return {
    setContext,
    setBudget,
    setReviewedInterests,
    markTopicFeedback,
    ingestEvent,
    retractEvent,
    step,
    reverifyAndConfirm,
    settle: session.settle,
    fail: session.fail,
    cancel: session.cancel,
    revoke: session.revoke,
    sweepExpired: session.sweepExpired,
    getReservedMicroCny: session.getReservedMicroCny,
    getProposal: session.getProposal,
    exportSnapshot,
    hydrateSnapshot,
  };
}

export function runShadowSimulation({ startMs, days = 7 } = {}) {
  const baseMs = startMs ?? Date.UTC(2027, 0, 1, 0, 0, 0);
  const dom1 = { kind: 'group_chat', domainId: 'dom-sim', sessionId: 'sess-main' };
  const dom2 = { kind: 'group_chat', domainId: 'dom-sim', sessionId: 'sess-alt' };

  let lc = createShadowLifecycle({
    context: {
      domain: dom1,
      scopeId: 'sc-sim',
      subjectId: 'sub-sim',
      allowStudy: true,
      interacting: false,
      studyCostMicroCny: 400,
      nightStartHour: 0,
      nightEndHour: 6,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: 20_000,
      chatReserveMicroCny: 2000,
    },
    sessionOptions: {
      interestMaxAgeMs: 48 * 3600_000,
      cooldownMs: 3 * 3600_000,
      proposalTtlMs: 3600_000,
      dedupeWindowMs: 6 * 3600_000,
    },
  });

  const actionCounts = {
    [LIFE_ACTIONS.RESPOND_USER]: 0,
    [LIFE_ACTIONS.REST]: 0,
    [LIFE_ACTIONS.CONTINUE_STUDY]: 0,
    [LIFE_ACTIONS.DEFER]: 0,
    [LIFE_ACTIONS.IDLE]: 0,
  };

  let proposedCount = 0;
  let confirmedCount = 0;
  let cancelledOnReverifyCount = 0;
  let failedCount = 0;
  let maxReservedMicroCny = 0;
  let repeatSuggestionDetected = false;
  let budgetCrowdingDetected = false;
  let allSuggestionsNonExecuting = true;

  const recentSuggestedAt = new Map();
  const totalTicks = days * 24;
  let cumulativeBudget = 20_000;

  for (let tick = 0; tick < totalTicks; tick += 1) {
    const now = baseMs + tick * 3600_000;
    const day = Math.floor(tick / 24);
    const hour = tick % 24;

    const zeroBudgetWindow = day === 3 && hour >= 12 && hour <= 15;
    const turnBudget = zeroBudgetWindow ? 0 : 2000;
    const interacting = hour === 10 || hour === 20;

    lc.setContext({
      domain: dom1,
      scopeId: 'sc-sim',
      subjectId: 'sub-sim',
      allowStudy: true,
      interacting,
      studyCostMicroCny: 400,
      nightStartHour: 0,
      nightEndHour: 6,
    });
    lc.setBudget({
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: turnBudget,
      cumulativeRemainingMicroCny: zeroBudgetWindow ? 0 : cumulativeBudget,
      chatReserveMicroCny: 2000,
    });

    if (day === 5 && hour === 7) {
      const snap = JSON.parse(JSON.stringify(lc.exportSnapshot()));
      const nextLc = createShadowLifecycle({
        context: snap.context,
        budget: snap.budget,
        sessionOptions: {
          interestMaxAgeMs: 48 * 3600_000,
          cooldownMs: 3 * 3600_000,
          proposalTtlMs: 3600_000,
          dedupeWindowMs: 6 * 3600_000,
        },
      });
      nextLc.hydrateSnapshot(snap);
      lc = nextLc;
    }

    if (hour === 7 || hour === 14) {
      const topic = `topic-d${day}-h${hour}`;
      lc.ingestEvent({
        version: 1,
        eventId: `ev-${tick}-a`,
        timestamp: now - 1000,
        domain: dom1,
        scopeId: 'sc-sim',
        subjectId: 'sub-sim',
        topicKey: topic,
        value: 'consistent-sig',
      });
      lc.ingestEvent({
        version: 1,
        eventId: `ev-${tick}-b`,
        timestamp: now - 500,
        domain: dom1,
        scopeId: 'sc-sim',
        subjectId: 'sub-sim',
        topicKey: topic,
        value: 'consistent-sig',
      });
    }

    const res = lc.step(now);
    actionCounts[res.action] = (actionCounts[res.action] ?? 0) + 1;
    if (res.willExecute !== false || res.executeSend !== false || res.sideEffects !== false) {
      allSuggestionsNonExecuting = false;
    }

    const reservedNow = lc.getReservedMicroCny();
    if (reservedNow > maxReservedMicroCny) maxReservedMicroCny = reservedNow;
    if (reservedNow > cumulativeBudget) budgetCrowdingDetected = true;

    if (res.status === 'proposed' && res.proposalId) {
      proposedCount += 1;
      const lastAt = recentSuggestedAt.get(res.topicId);
      if (lastAt !== undefined && now - lastAt < 3 * 3600_000) {
        repeatSuggestionDetected = true;
      }
      recentSuggestedAt.set(res.topicId, now);

      if (day === 2 && hour === 7) {
        lc.setContext({
          domain: dom2,
          scopeId: 'sc-sim',
          subjectId: 'sub-sim',
          allowStudy: true,
          interacting: false,
          studyCostMicroCny: 400,
        });
        const v = lc.reverifyAndConfirm(res.proposalId, { now: now + 100, authorized: true });
        if (v.cancelledReservation) cancelledOnReverifyCount += 1;
      } else if (day === 6 && hour === 7) {
        lc.retractEvent({
          domain: dom1,
          scopeId: 'sc-sim',
          subjectId: 'sub-sim',
          topicKey: res.topicId,
          eventId: `ev-${tick}-b`,
          now: now + 50,
        });
        const v = lc.reverifyAndConfirm(res.proposalId, { now: now + 100, authorized: true });
        if (v.cancelledReservation) cancelledOnReverifyCount += 1;
      } else if (day === 4 && hour === 7) {
        const v = lc.reverifyAndConfirm(res.proposalId, { now: now + 100, authorized: true });
        if (v.ok) {
          confirmedCount += 1;
          lc.fail(res.proposalId, { now: now + 200 });
          failedCount += 1;
        }
      } else {
        const v = lc.reverifyAndConfirm(res.proposalId, { now: now + 100, authorized: true });
        if (v.ok) {
          confirmedCount += 1;
          cumulativeBudget -= res.reservedMicroCny;
          lc.settle(res.proposalId, { now: now + 200 });
        }
      }
    }
  }

  return {
    days,
    stats: {
      totalTicks,
      actionCounts,
      proposedCount,
      confirmedCount,
      cancelledOnReverifyCount,
      failedCount,
      maxReservedMicroCny,
      finalReservedMicroCny: lc.getReservedMicroCny(),
      remainingCumulativeMicroCny: cumulativeBudget,
    },
    analysis: {
      repeatSuggestionDetected,
      budgetCrowdingDetected,
      starvationDetected: confirmedCount === 0,
      allSuggestionsNonExecuting,
    },
  };
}
