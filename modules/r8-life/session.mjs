import { LIFE_ACTIONS, MODULE_VERSION, REASON_CODES } from './constants.mjs';
import {
  makeCollisionFreeKey,
  planReviewed,
  validateReviewedDomain,
} from './reviewed.mjs';
import { assertFiniteNumber, assertNonEmptyString, assertTimestamp } from './validate.mjs';

export const SESSION_PROPOSAL_STATUSES = Object.freeze({
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  TIMED_OUT: 'timed_out',
  CANCELLED: 'cancelled',
  INTERRUPTED: 'interrupted',
  REVOKED: 'revoked',
  SETTLED: 'settled',
});

const TERMINAL_STATUSES = new Set([
  SESSION_PROPOSAL_STATUSES.FAILED,
  SESSION_PROPOSAL_STATUSES.TIMED_OUT,
  SESSION_PROPOSAL_STATUSES.CANCELLED,
  SESSION_PROPOSAL_STATUSES.INTERRUPTED,
  SESSION_PROPOSAL_STATUSES.REVOKED,
  SESSION_PROPOSAL_STATUSES.SETTLED,
]);

function assertPositiveMs(value, fieldName) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${fieldName} must be a positive integer ms`);
  }
  return value;
}

function makePartitionKey(domain, scopeId, subjectId) {
  const d = validateReviewedDomain(domain, 'domain');
  const sc = assertNonEmptyString(scopeId, 'scopeId');
  const sb = assertNonEmptyString(subjectId, 'subjectId');
  return makeCollisionFreeKey([d.kind, d.domainId, d.sessionId, sc, sb]);
}

function makeTopicLockKey(partitionKey, topicKey) {
  return makeCollisionFreeKey([partitionKey, assertNonEmptyString(topicKey, 'topicKey')]);
}

export function createReviewedSession(options = {}) {
  const cfg = {
    interestMaxAgeMs:
      options.interestMaxAgeMs !== undefined
        ? assertPositiveMs(options.interestMaxAgeMs, 'interestMaxAgeMs')
        : 7 * 24 * 60 * 60 * 1000,
    cooldownMs:
      options.cooldownMs !== undefined
        ? assertPositiveMs(options.cooldownMs, 'cooldownMs')
        : 30 * 60 * 1000,
    proposalTtlMs:
      options.proposalTtlMs !== undefined
        ? assertPositiveMs(options.proposalTtlMs, 'proposalTtlMs')
        : 10 * 60 * 1000,
    dedupeWindowMs:
      options.dedupeWindowMs !== undefined
        ? assertPositiveMs(options.dedupeWindowMs, 'dedupeWindowMs')
        : 60 * 60 * 1000,
  };

  let seq = 0;
  let lastDecisionAt = null;
  const proposals = new Map(); // proposalId -> record
  const inFlightTopics = new Map(); // topicLockKey -> proposalId
  const cooldowns = new Map(); // topicLockKey -> untilMs
  const dedupe = new Map(); // dedupeKey -> expiresAtMs
  const revocations = new Map(); // partitionKey -> revokedAtMs

  function hydrate(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new TypeError('snapshot must be a plain object');
    }
    if (snapshot.version !== MODULE_VERSION) {
      throw new TypeError(`Unsupported snapshot version: ${snapshot.version}`);
    }
    seq = Number.isInteger(snapshot.seq) && snapshot.seq >= 0 ? snapshot.seq : 0;
    lastDecisionAt =
      snapshot.lastDecisionAt !== null && snapshot.lastDecisionAt !== undefined
        ? assertTimestamp(snapshot.lastDecisionAt, 'lastDecisionAt')
        : null;

    proposals.clear();
    if (Array.isArray(snapshot.proposals)) {
      for (const p of snapshot.proposals) {
        proposals.set(p.proposalId, { ...p, domain: { ...p.domain }, eventIds: [...p.eventIds] });
      }
    }
    inFlightTopics.clear();
    if (Array.isArray(snapshot.inFlightTopics)) {
      for (const [k, v] of snapshot.inFlightTopics) {
        inFlightTopics.set(k, v);
      }
    }
    cooldowns.clear();
    if (Array.isArray(snapshot.cooldowns)) {
      for (const [k, v] of snapshot.cooldowns) {
        cooldowns.set(k, assertTimestamp(v, 'cooldown.until'));
      }
    }
    dedupe.clear();
    if (Array.isArray(snapshot.dedupe)) {
      for (const [k, v] of snapshot.dedupe) {
        dedupe.set(k, assertTimestamp(v, 'dedupe.expiresAt'));
      }
    }
    revocations.clear();
    if (Array.isArray(snapshot.revocations)) {
      for (const [k, v] of snapshot.revocations) {
        revocations.set(k, assertTimestamp(v, 'revocation.at'));
      }
    }
  }

  if (options.snapshot) {
    hydrate(options.snapshot);
  }

  function releaseProposalResources(proposal, { setCooldown = false, now = null } = {}) {
    proposal.reservedMicroCny = 0;
    if (inFlightTopics.get(proposal.topicLockKey) === proposal.proposalId) {
      inFlightTopics.delete(proposal.topicLockKey);
    }
    if (setCooldown && now !== null) {
      cooldowns.set(proposal.topicLockKey, now + cfg.cooldownMs);
    }
  }

  function sweepExpired(now) {
    assertPositiveMs(now, 'now');
    for (const [k, until] of cooldowns.entries()) {
      if (until <= now) cooldowns.delete(k);
    }
    for (const [k, expiresAt] of dedupe.entries()) {
      if (expiresAt <= now) dedupe.delete(k);
    }
    let released = 0;
    for (const proposal of proposals.values()) {
      if (proposal.status === SESSION_PROPOSAL_STATUSES.PENDING && now >= proposal.expiresAt) {
        proposal.status = SESSION_PROPOSAL_STATUSES.TIMED_OUT;
        proposal.updatedAt = now;
        released += proposal.reservedMicroCny;
        releaseProposalResources(proposal);
      }
    }
    return { releasedMicroCny: released };
  }

  function getReservedMicroCny(partitionKey = null) {
    let total = 0;
    for (const proposal of proposals.values()) {
      if (
        (proposal.status === SESSION_PROPOSAL_STATUSES.PENDING ||
          proposal.status === SESSION_PROPOSAL_STATUSES.CONFIRMED) &&
        (partitionKey === null || proposal.partitionKey === partitionKey)
      ) {
        total += proposal.reservedMicroCny;
      }
    }
    return total;
  }

  function propose(interests, context) {
    if (!Array.isArray(interests)) {
      throw new TypeError('interests must be an array');
    }
    if (!context || typeof context !== 'object' || Array.isArray(context)) {
      throw new TypeError('context must be a plain object');
    }
    const now = assertPositiveMs(context.now, 'context.now');
    if (lastDecisionAt !== null && now < lastDecisionAt) {
      return Object.freeze({
        action: LIFE_ACTIONS.IDLE,
        status: 'rejected',
        reason: REASON_CODES.STALE_TIME_IGNORED,
        proposalId: null,
        reservedMicroCny: 0,
        willExecute: false,
        executeSend: false,
        sideEffects: false,
        backgroundTaskStarted: false,
      });
    }
    lastDecisionAt = now;
    sweepExpired(now);

    const partitionKey = makePartitionKey(context.domain, context.scopeId, context.subjectId);

    // Check revocation boundary
    if (revocations.has(partitionKey)) {
      return Object.freeze({
        action: LIFE_ACTIONS.IDLE,
        status: 'revoked',
        reason: REASON_CODES.PERMISSION_DENIED,
        proposalId: null,
        reservedMicroCny: 0,
        willExecute: false,
        executeSend: false,
        sideEffects: false,
        backgroundTaskStarted: false,
      });
    }

    // Filter interests by validity window, in-flight lock, cooldown, and cross-turn dedupe
    let sawExpiredInterest = false;
    let sawCooldownOrInFlight = false;
    let sawCrossTurnDuplicate = false;

    const eligibleInterests = [];
    for (const item of interests) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        // Let planReviewed throw on malformed items
        eligibleInterests.push(item);
        continue;
      }
      const itemTs = item.timestamp;
      if (Number.isInteger(itemTs) && itemTs > 0 && now - itemTs > cfg.interestMaxAgeMs) {
        sawExpiredInterest = true;
        continue;
      }

      const itemPartition =
        item.domain && item.scopeId && item.subjectId
          ? makePartitionKey(item.domain, item.scopeId, item.subjectId)
          : null;

      if (itemPartition === partitionKey && typeof item.topicKey === 'string' && item.topicKey.trim()) {
        const topicLockKey = makeTopicLockKey(partitionKey, item.topicKey);
        if (inFlightTopics.has(topicLockKey)) {
          sawCooldownOrInFlight = true;
          continue;
        }
        const cdUntil = cooldowns.get(topicLockKey);
        if (cdUntil !== undefined && cdUntil > now) {
          sawCooldownOrInFlight = true;
          continue;
        }
        if (Array.isArray(item.eventIds)) {
          const dedupeKey = makeCollisionFreeKey([
            topicLockKey,
            ...Array.from(new Set(item.eventIds)).sort(),
          ]);
          const exp = dedupe.get(dedupeKey);
          if (exp !== undefined && exp > now) {
            sawCrossTurnDuplicate = true;
            continue;
          }
        }
      }

      eligibleInterests.push(item);
    }

    const remaining = assertFiniteNumber(context.remainingMicroCny, 'context.remainingMicroCny', { min: 0 });
    const reservedInPartition = getReservedMicroCny(partitionKey);
    const availableMicroCny = Math.max(0, remaining - reservedInPartition);

    const decision = planReviewed(eligibleInterests, {
      ...context,
      remainingMicroCny: availableMicroCny,
    });

    if (decision.action !== LIFE_ACTIONS.CONTINUE_STUDY) {
      let reason = decision.reason;
      if (decision.action === LIFE_ACTIONS.IDLE) {
        if (sawCooldownOrInFlight) reason = REASON_CODES.COOLDOWN_ACTIVE;
        else if (sawCrossTurnDuplicate) reason = REASON_CODES.DUPLICATE_IGNORED;
        else if (sawExpiredInterest) reason = 'interest_expired';
      }
      return Object.freeze({
        ...decision,
        reason,
        status: decision.action === LIFE_ACTIONS.DEFER ? 'deferred' : 'no_proposal',
        proposalId: null,
        reservedMicroCny: 0,
        budgetOwner: 'caller_unreserved',
      });
    }

    // Reserve budget and create pending proposal
    const cost = assertFiniteNumber(context.studyCostMicroCny, 'context.studyCostMicroCny', { min: 0 });
    const topicKey = assertNonEmptyString(decision.topicId, 'topicKey');
    const topicLockKey = makeTopicLockKey(partitionKey, topicKey);
    const matched = eligibleInterests.find(
      (x) =>
        x &&
        x.topicKey === topicKey &&
        makePartitionKey(x.domain, x.scopeId, x.subjectId) === partitionKey
    );
    const uniqueEventIds = matched ? Array.from(new Set(matched.eventIds)).sort() : [];
    const dedupeKey = makeCollisionFreeKey([topicLockKey, ...uniqueEventIds]);

    seq += 1;
    const proposalId = `prop-${now}-${seq}`;
    const record = {
      proposalId,
      status: SESSION_PROPOSAL_STATUSES.PENDING,
      partitionKey,
      topicLockKey,
      dedupeKey,
      domain: { ...context.domain },
      scopeId: context.scopeId,
      subjectId: context.subjectId,
      topicKey,
      eventIds: uniqueEventIds,
      reservedMicroCny: cost,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + cfg.proposalTtlMs,
    };

    proposals.set(proposalId, record);
    inFlightTopics.set(topicLockKey, proposalId);
    dedupe.set(dedupeKey, now + cfg.dedupeWindowMs);

    return Object.freeze({
      ...decision,
      status: 'proposed',
      proposalId,
      reservedMicroCny: cost,
      expiresAt: record.expiresAt,
      budgetOwner: 'session_reserved_until_confirm_or_release',
      willExecute: false,
      executeSend: false,
      sideEffects: false,
      backgroundTaskStarted: false,
    });
  }

  function confirm(proposalId, { now, authorized = false } = {}) {
    const id = assertNonEmptyString(proposalId, 'proposalId');
    const ts = assertPositiveMs(now, 'now');
    const proposal = proposals.get(id);
    if (!proposal) {
      return Object.freeze({
        ok: false,
        status: 'not_found',
        reason: 'proposal_not_found',
        willExecute: false,
      });
    }

    if (proposal.status === SESSION_PROPOSAL_STATUSES.CONFIRMED) {
      return Object.freeze({
        ok: true,
        idempotent: true,
        status: SESSION_PROPOSAL_STATUSES.CONFIRMED,
        proposalId: id,
        reservedMicroCny: proposal.reservedMicroCny,
        budgetOwner: 'caller_ledger_after_confirm',
        willExecute: false,
        executeSend: false,
        sideEffects: false,
      });
    }

    if (TERMINAL_STATUSES.has(proposal.status)) {
      return Object.freeze({
        ok: false,
        idempotent: false,
        status: proposal.status,
        reason: 'invalid_state_transition',
        willExecute: false,
      });
    }

    if (ts < proposal.createdAt) {
      return Object.freeze({
        ok: false,
        status: proposal.status,
        reason: REASON_CODES.STALE_TIME_IGNORED,
        willExecute: false,
      });
    }

    if (revocations.has(proposal.partitionKey)) {
      const released = proposal.reservedMicroCny;
      proposal.status = SESSION_PROPOSAL_STATUSES.REVOKED;
      proposal.updatedAt = ts;
      releaseProposalResources(proposal);
      return Object.freeze({
        ok: false,
        status: SESSION_PROPOSAL_STATUSES.REVOKED,
        reason: REASON_CODES.PERMISSION_DENIED,
        releasedMicroCny: released,
        willExecute: false,
      });
    }

    if (ts >= proposal.expiresAt) {
      const released = proposal.reservedMicroCny;
      proposal.status = SESSION_PROPOSAL_STATUSES.TIMED_OUT;
      proposal.updatedAt = ts;
      releaseProposalResources(proposal);
      return Object.freeze({
        ok: false,
        status: SESSION_PROPOSAL_STATUSES.TIMED_OUT,
        reason: 'proposal_expired',
        releasedMicroCny: released,
        willExecute: false,
      });
    }

    if (authorized !== true) {
      return Object.freeze({
        ok: false,
        status: proposal.status,
        reason: 'authorization_required',
        willExecute: false,
      });
    }

    proposal.status = SESSION_PROPOSAL_STATUSES.CONFIRMED;
    proposal.updatedAt = ts;
    inFlightTopics.delete(proposal.topicLockKey);
    cooldowns.set(proposal.topicLockKey, ts + cfg.cooldownMs);

    return Object.freeze({
      ok: true,
      idempotent: false,
      status: SESSION_PROPOSAL_STATUSES.CONFIRMED,
      proposalId: id,
      reservedMicroCny: proposal.reservedMicroCny,
      budgetOwner: 'caller_ledger_after_confirm',
      willExecute: false,
      executeSend: false,
      sideEffects: false,
    });
  }

  function settle(proposalId, { now } = {}) {
    const id = assertNonEmptyString(proposalId, 'proposalId');
    const ts = assertPositiveMs(now, 'now');
    const proposal = proposals.get(id);
    if (!proposal) return { ok: false, status: 'not_found' };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.SETTLED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.SETTLED, releasedMicroCny: 0 };
    }
    if (proposal.status !== SESSION_PROPOSAL_STATUSES.CONFIRMED) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition' };
    }
    const released = proposal.reservedMicroCny;
    proposal.status = SESSION_PROPOSAL_STATUSES.SETTLED;
    proposal.updatedAt = ts;
    releaseProposalResources(proposal);
    return { ok: true, idempotent: false, status: SESSION_PROPOSAL_STATUSES.SETTLED, releasedMicroCny: released };
  }

  function fail(proposalId, { now } = {}) {
    const id = assertNonEmptyString(proposalId, 'proposalId');
    const ts = assertPositiveMs(now, 'now');
    const proposal = proposals.get(id);
    if (!proposal) return { ok: false, status: 'not_found' };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.FAILED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.FAILED, releasedMicroCny: 0 };
    }
    if (TERMINAL_STATUSES.has(proposal.status)) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition' };
    }
    const released = proposal.reservedMicroCny;
    proposal.status = SESSION_PROPOSAL_STATUSES.FAILED;
    proposal.updatedAt = ts;
    releaseProposalResources(proposal, { setCooldown: true, now: ts });
    return { ok: true, idempotent: false, status: SESSION_PROPOSAL_STATUSES.FAILED, releasedMicroCny: released };
  }

  function cancel(proposalId, { now } = {}) {
    const id = assertNonEmptyString(proposalId, 'proposalId');
    const ts = assertPositiveMs(now, 'now');
    const proposal = proposals.get(id);
    if (!proposal) return { ok: false, status: 'not_found' };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.CANCELLED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.CANCELLED, releasedMicroCny: 0 };
    }
    if (proposal.status !== SESSION_PROPOSAL_STATUSES.PENDING) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition' };
    }
    const released = proposal.reservedMicroCny;
    proposal.status = SESSION_PROPOSAL_STATUSES.CANCELLED;
    proposal.updatedAt = ts;
    releaseProposalResources(proposal);
    return { ok: true, idempotent: false, status: SESSION_PROPOSAL_STATUSES.CANCELLED, releasedMicroCny: released };
  }

  function interrupt({ domain, scopeId, subjectId, now }) {
    const ts = assertPositiveMs(now, 'now');
    const partitionKey = makePartitionKey(domain, scopeId, subjectId);
    const interruptedIds = [];
    let released = 0;
    for (const proposal of proposals.values()) {
      if (
        proposal.partitionKey === partitionKey &&
        proposal.status === SESSION_PROPOSAL_STATUSES.PENDING
      ) {
        proposal.status = SESSION_PROPOSAL_STATUSES.INTERRUPTED;
        proposal.updatedAt = ts;
        released += proposal.reservedMicroCny;
        releaseProposalResources(proposal);
        interruptedIds.push(proposal.proposalId);
      }
    }
    return { interruptedIds, releasedMicroCny: released };
  }

  function revoke({ domain, scopeId, subjectId, now }) {
    const ts = assertPositiveMs(now, 'now');
    const partitionKey = makePartitionKey(domain, scopeId, subjectId);
    revocations.set(partitionKey, ts);
    const revokedIds = [];
    let released = 0;
    for (const proposal of proposals.values()) {
      if (
        proposal.partitionKey === partitionKey &&
        proposal.status === SESSION_PROPOSAL_STATUSES.PENDING
      ) {
        proposal.status = SESSION_PROPOSAL_STATUSES.REVOKED;
        proposal.updatedAt = ts;
        released += proposal.reservedMicroCny;
        releaseProposalResources(proposal);
        revokedIds.push(proposal.proposalId);
      }
    }
    return { revoked: true, revokedIds, releasedMicroCny: released };
  }

  function exportSnapshot() {
    return {
      version: MODULE_VERSION,
      seq,
      lastDecisionAt,
      proposals: Array.from(proposals.values()).map((p) => ({
        ...p,
        domain: { ...p.domain },
        eventIds: [...p.eventIds],
      })),
      inFlightTopics: Array.from(inFlightTopics.entries()),
      cooldowns: Array.from(cooldowns.entries()),
      dedupe: Array.from(dedupe.entries()),
      revocations: Array.from(revocations.entries()),
    };
  }

  return {
    propose,
    confirm,
    settle,
    fail,
    cancel,
    sweepExpired,
    interrupt,
    revoke,
    getReservedMicroCny,
    exportSnapshot,
    hydrateSnapshot: hydrate,
    getProposal: (id) => (proposals.has(id) ? { ...proposals.get(id) } : null),
  };
}
