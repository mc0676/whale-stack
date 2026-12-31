import { LIFE_ACTIONS, MODULE_VERSION, REASON_CODES } from './constants.mjs';
import {
  makeCollisionFreeKey,
  validateReviewedDomain,
  validateReviewedEvent,
} from './reviewed.mjs';
import { SESSION_PROPOSAL_STATUSES, createReviewedSession } from './session.mjs';
import { assertFiniteNumber, assertNonEmptyString } from './validate.mjs';

function assertPositiveMs(value, fieldName) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${fieldName} must be a positive integer ms`);
  }
  return value;
}

function makePartitionKey(domain, scopeId, subjectId) {
  const d = validateReviewedDomain(domain, 'domain');
  return makeCollisionFreeKey([
    d.kind,
    d.domainId,
    d.sessionId,
    assertNonEmptyString(scopeId, 'scopeId'),
    assertNonEmptyString(subjectId, 'subjectId'),
  ]);
}

function makeTopicLockKey(partitionKey, topicKey) {
  return makeCollisionFreeKey([partitionKey, assertNonEmptyString(topicKey, 'topicKey')]);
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
  const scopeId = assertNonEmptyString(ctx.scopeId, 'context.scopeId');
  const subjectId = assertNonEmptyString(ctx.subjectId, 'context.subjectId');
  const allowStudy = Boolean(ctx.allowStudy);
  const interacting = Boolean(ctx.interacting);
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
    interacting,
    studyCostMicroCny,
    nightStartHour,
    nightEndHour,
  };
}

export function createShadowLifecycle(options = {}) {
  const interestMaxAgeMs =
    options.interestMaxAgeMs ?? options.sessionOptions?.interestMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const session = createReviewedSession({
    ...options.sessionOptions,
    interestMaxAgeMs,
  });

  let currentContext = validateLifecycleContext(options.context);
  let currentBudget = validateThreeTierBudget(options.budget);
  let evidence = new Map(); // topicLockKey -> { domain, scopeId, subjectId, topicKey, activeEvents: Map, retractedEvents: Set }

  function setContext(nextContext) {
    currentContext = validateLifecycleContext(nextContext);
    return { ...currentContext, domain: { ...currentContext.domain } };
  }

  function setBudget(nextBudget) {
    currentBudget = validateThreeTierBudget(nextBudget);
    return { ...currentBudget };
  }

  function ingestEvent(rawEvent) {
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
      };
      evidence.set(topicLockKey, entry);
    }
    if (entry.retractedEvents.has(e.eventId)) {
      return { accepted: false, retracted: true };
    }
    entry.activeEvents.set(e.eventId, e.timestamp);
    return { accepted: true, topicKey: e.topicKey, activeCount: entry.activeEvents.size };
  }

  function retractEvent({ domain, scopeId, subjectId, topicKey, eventId, now }) {
    assertPositiveMs(now, 'now');
    const eid = assertNonEmptyString(eventId, 'eventId');
    const partitionKey = makePartitionKey(domain, scopeId, subjectId);
    const topicLockKey = makeTopicLockKey(partitionKey, topicKey);
    const entry = evidence.get(topicLockKey);
    if (!entry) {
      return { retracted: false, activeCount: 0 };
    }
    entry.activeEvents.delete(eid);
    entry.retractedEvents.add(eid);
    return { retracted: true, activeCount: entry.activeEvents.size };
  }

  function isNightQuietHour(now) {
    const hour = new Date(now).getUTCHours();
    if (currentContext.nightStartHour <= currentContext.nightEndHour) {
      return hour >= currentContext.nightStartHour && hour < currentContext.nightEndHour;
    }
    return hour >= currentContext.nightStartHour || hour < currentContext.nightEndHour;
  }

  function buildEligibleInterestsForPartition(partitionKey, now) {
    const list = [];
    for (const entry of evidence.values()) {
      const pKey = makePartitionKey(entry.domain, entry.scopeId, entry.subjectId);
      if (pKey !== partitionKey) continue;
      const validIds = [];
      let latestTs = 0;
      for (const [eid, ts] of entry.activeEvents.entries()) {
        if (ts <= now && now - ts <= interestMaxAgeMs) {
          validIds.push(eid);
          if (ts > latestTs) latestTs = ts;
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
        });
      }
    }
    return list;
  }

  function step(now) {
    assertPositiveMs(now, 'now');

    if (currentContext.interacting) {
      session.interrupt({
        domain: currentContext.domain,
        scopeId: currentContext.scopeId,
        subjectId: currentContext.subjectId,
        now,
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
    const interests = buildEligibleInterestsForPartition(partitionKey, now);

    // Three-tier budget gate: per-request cap + min(turn, cumulative)
    const effectiveRemaining =
      currentContext.studyCostMicroCny > currentBudget.perRequestMaxMicroCny
        ? 0
        : Math.min(currentBudget.turnRemainingMicroCny, currentBudget.cumulativeRemainingMicroCny);

    return session.propose(interests, {
      domain: currentContext.domain,
      scopeId: currentContext.scopeId,
      subjectId: currentContext.subjectId,
      now,
      allowStudy: currentContext.allowStudy,
      remainingMicroCny: effectiveRemaining,
      studyCostMicroCny: currentContext.studyCostMicroCny,
      interacting: currentContext.interacting,
    });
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

  function reverifyAndConfirm(proposalId, { now, authorized = true } = {}) {
    assertPositiveMs(now, 'now');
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

    // 1. Re-verify active session match
    const currentPartitionKey = makePartitionKey(
      currentContext.domain,
      currentContext.scopeId,
      currentContext.subjectId
    );
    if (proposal.partitionKey !== currentPartitionKey) {
      return cancelWithReason(proposalId, now, 'session_switched');
    }

    // 2. Re-verify current permission
    if (!currentContext.allowStudy) {
      return cancelWithReason(proposalId, now, REASON_CODES.PERMISSION_DENIED);
    }

    // 3. Re-verify latest valid evidence (>= 2 non-retracted, non-expired events)
    const entry = evidence.get(proposal.topicLockKey);
    let validEvidenceCount = 0;
    if (entry) {
      for (const ts of entry.activeEvents.values()) {
        if (ts <= now && now - ts <= interestMaxAgeMs) {
          validEvidenceCount += 1;
        }
      }
    }
    if (validEvidenceCount < 2) {
      return cancelWithReason(proposalId, now, 'evidence_retracted_or_expired');
    }

    // 4. Re-verify three-tier budget (accounting for other active reservations)
    const cost = proposal.reservedMicroCny;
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
      evidence: Array.from(evidence.entries()).map(([k, v]) => [
        k,
        {
          domain: { ...v.domain },
          scopeId: v.scopeId,
          subjectId: v.subjectId,
          topicKey: v.topicKey,
          activeEvents: Array.from(v.activeEvents.entries()),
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
    const nextEvidence = new Map();
    if (Array.isArray(snap.evidence)) {
      for (const entryPair of snap.evidence) {
        if (!Array.isArray(entryPair) || entryPair.length !== 2) {
          throw new TypeError('Invalid snapshot.evidence entry');
        }
        const [k, v] = entryPair;
        const domain = validateReviewedDomain(v.domain, 'evidence.domain');
        const scopeId = assertNonEmptyString(v.scopeId, 'evidence.scopeId');
        const subjectId = assertNonEmptyString(v.subjectId, 'evidence.subjectId');
        const topicKey = assertNonEmptyString(v.topicKey, 'evidence.topicKey');
        const expectedKey = makeTopicLockKey(makePartitionKey(domain, scopeId, subjectId), topicKey);
        if (k !== expectedKey) {
          throw new TypeError('snapshot.evidence key mismatch with domain/scope/subject/topicKey');
        }
        const retracted = new Set();
        if (Array.isArray(v.retractedEvents)) {
          for (const eid of v.retractedEvents) {
            retracted.add(assertNonEmptyString(eid, 'evidence.retractedEvent'));
          }
        }
        const active = new Map();
        if (Array.isArray(v.activeEvents)) {
          for (const pair of v.activeEvents) {
            if (!Array.isArray(pair) || pair.length !== 2) {
              throw new TypeError('Invalid evidence.activeEvents entry');
            }
            const eid = assertNonEmptyString(pair[0], 'evidence.activeEventId');
            const ts = assertPositiveMs(pair[1], 'evidence.activeEventTimestamp');
            if (retracted.has(eid)) {
              throw new TypeError(`Tampered snapshot: event ${eid} in both activeEvents and retractedEvents`);
            }
            active.set(eid, ts);
          }
        }
        nextEvidence.set(k, {
          domain,
          scopeId,
          subjectId,
          topicKey,
          activeEvents: active,
          retractedEvents: retracted,
        });
      }
    }
    session.hydrateSnapshot(snap.session);
    currentContext = nextCtx;
    currentBudget = nextBudget;
    evidence = nextEvidence;
  }

  return {
    setContext,
    setBudget,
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

    // Reset turn budget each morning at 06:00; simulate zero-budget window on day 3 hours 12..15
    const zeroBudgetWindow = day === 3 && hour >= 12 && hour <= 15;
    const turnBudget = zeroBudgetWindow ? 0 : 2000;

    // Busy user interaction windows at 10:00 and 20:00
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

    // Day 5: simulate process restart via snapshot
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

    // Feed abstract events periodically during daytime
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
        value: 'sig-a',
      });
      lc.ingestEvent({
        version: 1,
        eventId: `ev-${tick}-b`,
        timestamp: now - 500,
        domain: dom1,
        scopeId: 'sc-sim',
        subjectId: 'sub-sim',
        topicKey: topic,
        value: 'sig-b',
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
        // Day 2: session switch before confirm -> must cancel reservation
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
        // Day 6: retract evidence before confirm -> must cancel reservation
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
        // Day 4: tool failure after confirm -> release reservation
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
