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

const VALID_STATUS_SET = new Set(Object.values(SESSION_PROPOSAL_STATUSES));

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

function assertBoundedInt(value, fieldName, min = 1) {
  if (!Number.isInteger(value) || value < min) {
    throw new TypeError(`${fieldName} must be an integer >= ${min}`);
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

function parseProposalSeq(proposalId) {
  const match = /^prop-\d+-(\d+)$/.exec(proposalId);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) ? n : null;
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
    maxProposals:
      options.maxProposals !== undefined ? assertBoundedInt(options.maxProposals, 'maxProposals', 1) : 500,
    maxCooldowns:
      options.maxCooldowns !== undefined ? assertBoundedInt(options.maxCooldowns, 'maxCooldowns', 1) : 1000,
    maxDedupe:
      options.maxDedupe !== undefined ? assertBoundedInt(options.maxDedupe, 'maxDedupe', 1) : 1000,
    maxRevocations:
      options.maxRevocations !== undefined ? assertBoundedInt(options.maxRevocations, 'maxRevocations', 1) : 1000,
  };

  let seq = 0;
  let lastDecisionAt = null;
  let totalReservedMicroCny = 0;
  let reservedByPartition = new Map();
  let proposals = new Map();
  let inFlightTopics = new Map();
  let cooldowns = new Map();
  let dedupe = new Map();
  let revocations = new Map();

  function validateAndBuildFromSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new TypeError('snapshot must be a plain object');
    }
    if (snapshot.version !== MODULE_VERSION) {
      throw new TypeError(`Unsupported snapshot version: ${snapshot.version}`);
    }
    if (!Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0) {
      throw new TypeError('snapshot.seq must be a non-negative safe integer');
    }
    const nextSeq = snapshot.seq;
    const nextLastDecisionAt =
      snapshot.lastDecisionAt !== null && snapshot.lastDecisionAt !== undefined
        ? assertTimestamp(snapshot.lastDecisionAt, 'lastDecisionAt')
        : null;

    if (!Array.isArray(snapshot.proposals)) {
      throw new TypeError('snapshot.proposals must be an array');
    }

    const nextProposals = new Map();
    const nextInFlight = new Map();
    let maxObservedSeq = 0;
    let totalReserved = 0;

    for (let i = 0; i < snapshot.proposals.length; i += 1) {
      const p = snapshot.proposals[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        throw new TypeError(`snapshot.proposals[${i}] must be a plain object`);
      }
      const proposalId = assertNonEmptyString(p.proposalId, `proposals[${i}].proposalId`);
      if (nextProposals.has(proposalId)) {
        throw new TypeError(`Duplicate proposalId in snapshot: ${proposalId}`);
      }
      const parsedSeq = parseProposalSeq(proposalId);
      if (parsedSeq !== null && parsedSeq > maxObservedSeq) {
        maxObservedSeq = parsedSeq;
      }

      if (!VALID_STATUS_SET.has(p.status)) {
        throw new TypeError(`Invalid proposal status: ${p.status}`);
      }
      const domain = validateReviewedDomain(p.domain, `proposals[${i}].domain`);
      const scopeId = assertNonEmptyString(p.scopeId, `proposals[${i}].scopeId`);
      const subjectId = assertNonEmptyString(p.subjectId, `proposals[${i}].subjectId`);
      const topicKey = assertNonEmptyString(p.topicKey, `proposals[${i}].topicKey`);

      if (!Array.isArray(p.eventIds)) {
        throw new TypeError(`proposals[${i}].eventIds must be an array`);
      }
      const cleanEventIds = [];
      const seenEvents = new Set();
      for (let j = 0; j < p.eventIds.length; j += 1) {
        const eid = assertNonEmptyString(p.eventIds[j], `proposals[${i}].eventIds[${j}]`);
        if (!seenEvents.has(eid)) {
          seenEvents.add(eid);
          cleanEventIds.push(eid);
        }
      }
      cleanEventIds.sort();

      const expectedPartitionKey = makePartitionKey(domain, scopeId, subjectId);
      const expectedTopicLockKey = makeTopicLockKey(expectedPartitionKey, topicKey);
      const expectedDedupeKey = makeCollisionFreeKey([expectedTopicLockKey, ...cleanEventIds]);

      if (p.partitionKey !== expectedPartitionKey) {
        throw new TypeError(`proposals[${i}].partitionKey mismatch with domain/scope/subject`);
      }
      if (p.topicLockKey !== expectedTopicLockKey) {
        throw new TypeError(`proposals[${i}].topicLockKey mismatch`);
      }
      if (p.dedupeKey !== expectedDedupeKey) {
        throw new TypeError(`proposals[${i}].dedupeKey mismatch`);
      }

      const reservedMicroCny = assertFiniteNumber(
        p.reservedMicroCny,
        `proposals[${i}].reservedMicroCny`,
        { min: 0, max: Number.MAX_SAFE_INTEGER }
      );
      if (TERMINAL_STATUSES.has(p.status) && reservedMicroCny !== 0) {
        throw new TypeError(`Terminal proposal ${proposalId} must have reservedMicroCny === 0`);
      }
      totalReserved += reservedMicroCny;
      if (!Number.isSafeInteger(totalReserved) && totalReserved > Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Total reservedMicroCny exceeds safe integer limit');
      }

      const createdAt = assertPositiveMs(p.createdAt, `proposals[${i}].createdAt`);
      const updatedAt = assertPositiveMs(p.updatedAt, `proposals[${i}].updatedAt`);
      const expiresAt = assertPositiveMs(p.expiresAt, `proposals[${i}].expiresAt`);
      if (updatedAt < createdAt || expiresAt <= createdAt) {
        throw new TypeError(`Invalid timestamps on proposal ${proposalId}`);
      }

      const record = {
        proposalId,
        status: p.status,
        partitionKey: expectedPartitionKey,
        topicLockKey: expectedTopicLockKey,
        dedupeKey: expectedDedupeKey,
        domain,
        scopeId,
        subjectId,
        topicKey,
        eventIds: cleanEventIds,
        reservedMicroCny,
        createdAt,
        updatedAt,
        expiresAt,
      };
      nextProposals.set(proposalId, record);

      if (p.status === SESSION_PROPOSAL_STATUSES.PENDING) {
        if (nextInFlight.has(expectedTopicLockKey)) {
          throw new TypeError(`Duplicate in-flight pending topicLockKey in snapshot: ${expectedTopicLockKey}`);
        }
        nextInFlight.set(expectedTopicLockKey, proposalId);
      }
    }

    if (nextSeq < maxObservedSeq) {
      throw new TypeError(`snapshot.seq (${nextSeq}) regressed below max proposal seq (${maxObservedSeq})`);
    }

    // Validate inFlightTopics matches rebuilt PENDING index
    if (snapshot.inFlightTopics !== undefined) {
      if (!Array.isArray(snapshot.inFlightTopics)) {
        throw new TypeError('snapshot.inFlightTopics must be an array');
      }
      for (const entry of snapshot.inFlightTopics) {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new TypeError('Invalid inFlightTopics entry');
        }
        const [lockKey, pid] = entry;
        if (nextInFlight.get(lockKey) !== pid) {
          throw new TypeError(`snapshot.inFlightTopics mismatch for ${lockKey}`);
        }
      }
      if (snapshot.inFlightTopics.length !== nextInFlight.size) {
        throw new TypeError('snapshot.inFlightTopics count mismatch with pending proposals');
      }
    }

    const nextCooldowns = new Map();
    if (snapshot.cooldowns !== undefined) {
      if (!Array.isArray(snapshot.cooldowns)) throw new TypeError('snapshot.cooldowns must be an array');
      for (const entry of snapshot.cooldowns) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError('Invalid cooldowns entry');
        const k = assertNonEmptyString(entry[0], 'cooldown.key');
        const until = assertPositiveMs(entry[1], 'cooldown.until');
        nextCooldowns.set(k, until);
      }
    }

    const nextDedupe = new Map();
    if (snapshot.dedupe !== undefined) {
      if (!Array.isArray(snapshot.dedupe)) throw new TypeError('snapshot.dedupe must be an array');
      for (const entry of snapshot.dedupe) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError('Invalid dedupe entry');
        const k = assertNonEmptyString(entry[0], 'dedupe.key');
        const exp = assertPositiveMs(entry[1], 'dedupe.expiresAt');
        nextDedupe.set(k, exp);
      }
    }

    const nextRevocations = new Map();
    if (snapshot.revocations !== undefined) {
      if (!Array.isArray(snapshot.revocations)) throw new TypeError('snapshot.revocations must be an array');
      for (const entry of snapshot.revocations) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError('Invalid revocations entry');
        const k = assertNonEmptyString(entry[0], 'revocation.key');
        const at = assertPositiveMs(entry[1], 'revocation.at');
        nextRevocations.set(k, at);
      }
    }

    return {
      nextSeq,
      nextLastDecisionAt,
      nextProposals,
      nextInFlight,
      nextCooldowns,
      nextDedupe,
      nextRevocations,
    };
  }

  function adjustReservedCounters(partitionKey, delta) {
    if (delta === 0) return;
    totalReservedMicroCny += delta;
    const prev = reservedByPartition.get(partitionKey) ?? 0;
    const next = prev + delta;
    if (next <= 0) {
      reservedByPartition.delete(partitionKey);
    } else {
      reservedByPartition.set(partitionKey, next);
    }
  }

  function hydrate(snapshot) {
    // Atomic: validate completely before swapping any live reference
    const validated = validateAndBuildFromSnapshot(snapshot);
    const nextReservedByPartition = new Map();
    let nextTotalReserved = 0;
    for (const p of validated.nextProposals.values()) {
      if (
        (p.status === SESSION_PROPOSAL_STATUSES.PENDING ||
          p.status === SESSION_PROPOSAL_STATUSES.CONFIRMED) &&
        p.reservedMicroCny > 0
      ) {
        nextTotalReserved += p.reservedMicroCny;
        nextReservedByPartition.set(
          p.partitionKey,
          (nextReservedByPartition.get(p.partitionKey) ?? 0) + p.reservedMicroCny
        );
      }
    }
    seq = validated.nextSeq;
    lastDecisionAt = validated.nextLastDecisionAt;
    totalReservedMicroCny = nextTotalReserved;
    reservedByPartition = nextReservedByPartition;
    proposals = validated.nextProposals;
    inFlightTopics = validated.nextInFlight;
    cooldowns = validated.nextCooldowns;
    dedupe = validated.nextDedupe;
    revocations = validated.nextRevocations;
  }

  if (options.snapshot) {
    hydrate(options.snapshot);
  }

  function enforceBounds() {
    while (proposals.size > cfg.maxProposals) {
      let evicted = false;
      for (const [id, p] of proposals.entries()) {
        if (TERMINAL_STATUSES.has(p.status)) {
          proposals.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
    while (cooldowns.size > cfg.maxCooldowns) {
      const oldest = cooldowns.keys().next().value;
      cooldowns.delete(oldest);
    }
    while (dedupe.size > cfg.maxDedupe) {
      const oldest = dedupe.keys().next().value;
      dedupe.delete(oldest);
    }
    while (revocations.size > cfg.maxRevocations) {
      const oldest = revocations.keys().next().value;
      revocations.delete(oldest);
    }
  }

  function releaseProposalResources(proposal, { setCooldown = false, now = null } = {}) {
    if (proposal.reservedMicroCny > 0) {
      adjustReservedCounters(proposal.partitionKey, -proposal.reservedMicroCny);
      proposal.reservedMicroCny = 0;
    }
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
    enforceBounds();
    return { releasedMicroCny: released };
  }

  function getReservedMicroCny(partitionKey = null) {
    if (partitionKey === null) return totalReservedMicroCny;
    return reservedByPartition.get(partitionKey) ?? 0;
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

    let sawExpiredInterest = false;
    let sawCooldownOrInFlight = false;
    let sawCrossTurnDuplicate = false;

    const eligibleInterests = [];
    for (const item of interests) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        eligibleInterests.push(item);
        continue;
      }
      const itemTs = item.timestamp;
      if (Number.isInteger(itemTs) && itemTs > 0 && now - itemTs > cfg.interestMaxAgeMs) {
        sawExpiredInterest = true;
        continue;
      }

      const matchesCtxPartition =
        item.domain &&
        item.domain.kind === context.domain.kind &&
        item.domain.domainId === context.domain.domainId &&
        item.domain.sessionId === context.domain.sessionId &&
        item.scopeId === context.scopeId &&
        item.subjectId === context.subjectId;

      if (matchesCtxPartition && typeof item.topicKey === 'string' && item.topicKey.trim()) {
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

    const remaining = assertFiniteNumber(context.remainingMicroCny, 'context.remainingMicroCny', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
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

    const cost = assertFiniteNumber(context.studyCostMicroCny, 'context.studyCostMicroCny', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
    const totalAfterReserve = getReservedMicroCny() + cost;
    if (!Number.isSafeInteger(totalAfterReserve) || totalAfterReserve > Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Total reservedMicroCny overflow');
    }
    if (seq >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('seq overflow');
    }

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
    adjustReservedCounters(partitionKey, cost);
    inFlightTopics.set(topicLockKey, proposalId);
    dedupe.set(dedupeKey, now + cfg.dedupeWindowMs);
    enforceBounds();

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
        releasedMicroCny: 0,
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
        releasedMicroCny: 0,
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
        releasedMicroCny: 0,
        willExecute: false,
      });
    }

    if (ts < proposal.createdAt) {
      return Object.freeze({
        ok: false,
        status: proposal.status,
        reason: REASON_CODES.STALE_TIME_IGNORED,
        releasedMicroCny: 0,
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
        releasedMicroCny: 0,
        willExecute: false,
      });
    }

    proposal.status = SESSION_PROPOSAL_STATUSES.CONFIRMED;
    proposal.updatedAt = ts;
    inFlightTopics.delete(proposal.topicLockKey);
    cooldowns.set(proposal.topicLockKey, ts + cfg.cooldownMs);
    enforceBounds();

    return Object.freeze({
      ok: true,
      idempotent: false,
      status: SESSION_PROPOSAL_STATUSES.CONFIRMED,
      proposalId: id,
      reservedMicroCny: proposal.reservedMicroCny,
      releasedMicroCny: 0,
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
    if (!proposal) return { ok: false, status: 'not_found', releasedMicroCny: 0 };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.SETTLED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.SETTLED, releasedMicroCny: 0 };
    }
    if (proposal.status !== SESSION_PROPOSAL_STATUSES.CONFIRMED) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition', releasedMicroCny: 0 };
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
    if (!proposal) return { ok: false, status: 'not_found', releasedMicroCny: 0 };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.FAILED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.FAILED, releasedMicroCny: 0 };
    }
    if (TERMINAL_STATUSES.has(proposal.status)) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition', releasedMicroCny: 0 };
    }
    const released = proposal.reservedMicroCny;
    proposal.status = SESSION_PROPOSAL_STATUSES.FAILED;
    proposal.updatedAt = ts;
    releaseProposalResources(proposal, { setCooldown: true, now: ts });
    enforceBounds();
    return { ok: true, idempotent: false, status: SESSION_PROPOSAL_STATUSES.FAILED, releasedMicroCny: released };
  }

  function cancel(proposalId, { now } = {}) {
    const id = assertNonEmptyString(proposalId, 'proposalId');
    const ts = assertPositiveMs(now, 'now');
    const proposal = proposals.get(id);
    if (!proposal) return { ok: false, status: 'not_found', releasedMicroCny: 0 };
    if (proposal.status === SESSION_PROPOSAL_STATUSES.CANCELLED) {
      return { ok: true, idempotent: true, status: SESSION_PROPOSAL_STATUSES.CANCELLED, releasedMicroCny: 0 };
    }
    if (proposal.status !== SESSION_PROPOSAL_STATUSES.PENDING) {
      return { ok: false, status: proposal.status, reason: 'invalid_state_transition', releasedMicroCny: 0 };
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
    enforceBounds();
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
    getStats: () => ({
      proposals: proposals.size,
      inFlight: inFlightTopics.size,
      cooldowns: cooldowns.size,
      dedupe: dedupe.size,
      revocations: revocations.size,
      seq,
      lastDecisionAt,
    }),
  };
}
