import { LIFE_ACTIONS, PERMISSION_SCOPES, REASON_CODES } from './constants.mjs';
import { createLifePlanner } from './planner.mjs';
import {
  assertFiniteNumber,
  assertNonEmptyString,
  assertPositiveTimestamp,
} from './validate.mjs';

export const REVIEWED_DOMAIN_KINDS = Object.freeze(['group_chat', 'private_chat']);

function assertBoolean(value, fieldName) {
  if (typeof value !== 'boolean') {
    throw new TypeError(`${fieldName} must be a boolean`);
  }
  return value;
}

export function validateReviewedDomain(domain, fieldName = 'domain') {
  if (!domain || typeof domain !== 'object' || Array.isArray(domain)) {
    throw new TypeError(`${fieldName} must be a plain object`);
  }
  const kind = assertNonEmptyString(domain.kind, `${fieldName}.kind`);
  if (!REVIEWED_DOMAIN_KINDS.includes(kind)) {
    throw new TypeError(`${fieldName}.kind must be one of: ${REVIEWED_DOMAIN_KINDS.join(', ')}`);
  }
  const domainId = assertNonEmptyString(domain.domainId, `${fieldName}.domainId`);
  const sessionId = assertNonEmptyString(domain.sessionId, `${fieldName}.sessionId`);
  return { kind, domainId, sessionId };
}

export function makeCollisionFreeKey(parts) {
  return JSON.stringify(parts);
}

export function makePartitionKey(domain, scopeId, subjectId) {
  const d = validateReviewedDomain(domain, 'domain');
  return makeCollisionFreeKey([
    d.kind,
    d.domainId,
    d.sessionId,
    assertNonEmptyString(scopeId, 'scopeId'),
    assertNonEmptyString(subjectId, 'subjectId'),
  ]);
}

export function makeTopicLockKey(partitionKey, topicKey) {
  return makeCollisionFreeKey([partitionKey, assertNonEmptyString(topicKey, 'topicKey')]);
}

export function sameReviewedDomain(a, b) {
  return a.kind === b.kind && a.domainId === b.domainId && a.sessionId === b.sessionId;
}

/**
 * Validate common three-module input:
 * e = { version: 1, eventId, timestamp, domain: { kind, domainId, sessionId }, scopeId, subjectId, topicKey, value }
 */
export function validateReviewedEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) {
    throw new TypeError('event must be a plain object');
  }
  if (e.version !== 1) {
    throw new TypeError('event.version must be 1');
  }
  const eventId = assertNonEmptyString(e.eventId, 'event.eventId');
  const timestamp = assertPositiveTimestamp(e.timestamp, 'event.timestamp');
  const domain = validateReviewedDomain(e.domain, 'event.domain');
  const scopeId = assertNonEmptyString(e.scopeId, 'event.scopeId');
  const subjectId = assertNonEmptyString(e.subjectId, 'event.subjectId');
  const topicKey = assertNonEmptyString(e.topicKey, 'event.topicKey');
  const value = assertNonEmptyString(e.value, 'event.value');

  return {
    version: 1,
    eventId,
    timestamp,
    domain,
    scopeId,
    subjectId,
    topicKey,
    value,
  };
}

function validateReviewedInterest(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new TypeError(`interests[${index}] must be a plain object`);
  }
  const domain = validateReviewedDomain(item.domain, `interests[${index}].domain`);
  const scopeId = assertNonEmptyString(item.scopeId, `interests[${index}].scopeId`);
  const subjectId = assertNonEmptyString(item.subjectId, `interests[${index}].subjectId`);
  const topicKey = assertNonEmptyString(item.topicKey, `interests[${index}].topicKey`);
  const timestamp = assertPositiveTimestamp(item.timestamp, `interests[${index}].timestamp`);
  if (!Array.isArray(item.eventIds)) {
    throw new TypeError(`interests[${index}].eventIds must be an array`);
  }
  const uniqueEventIds = [];
  const seen = new Set();
  for (let i = 0; i < item.eventIds.length; i += 1) {
    const eid = assertNonEmptyString(item.eventIds[i], `interests[${index}].eventIds[${i}]`);
    if (!seen.has(eid)) {
      seen.add(eid);
      uniqueEventIds.push(eid);
    }
  }
  const conflict =
    item.conflict === undefined ? false : assertBoolean(item.conflict, `interests[${index}].conflict`);
  const retracted =
    item.retracted === undefined ? false : assertBoolean(item.retracted, `interests[${index}].retracted`);
  return {
    domain,
    scopeId,
    subjectId,
    topicKey,
    timestamp,
    eventIds: uniqueEventIds,
    conflict,
    retracted,
  };
}

function validateReviewedContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new TypeError('context must be a plain object');
  }
  const domain = validateReviewedDomain(context.domain, 'context.domain');
  const scopeId = assertNonEmptyString(context.scopeId, 'context.scopeId');
  const subjectId = assertNonEmptyString(context.subjectId, 'context.subjectId');
  const now = assertPositiveTimestamp(context.now, 'context.now');
  const allowStudy = assertBoolean(context.allowStudy, 'context.allowStudy');
  const remainingMicroCny = assertFiniteNumber(context.remainingMicroCny, 'context.remainingMicroCny', { min: 0 });
  const studyCostMicroCny = assertFiniteNumber(context.studyCostMicroCny, 'context.studyCostMicroCny', { min: 0 });
  const interacting = assertBoolean(context.interacting, 'context.interacting');
  const maxInputInterests =
    context.maxInputInterests !== undefined
      ? assertFiniteNumber(context.maxInputInterests, 'context.maxInputInterests', { min: 1 })
      : 20_000;

  return {
    domain,
    scopeId,
    subjectId,
    now,
    allowStudy,
    remainingMicroCny,
    studyCostMicroCny,
    interacting,
    maxInputInterests,
  };
}

/**
 * Pure offline joint-acceptance planner entry point.
 * Reuses createLifePlanner(), never shares, never executes actions.
 */
export function planReviewed(interests, context) {
  if (!Array.isArray(interests)) {
    throw new TypeError('interests must be an array');
  }
  const ctx = validateReviewedContext(context);
  if (interests.length > ctx.maxInputInterests) {
    throw new RangeError(
      `interests length (${interests.length}) exceeds maxInputInterests (${ctx.maxInputInterests})`
    );
  }
  const validatedInterests = interests.map((item, idx) => validateReviewedInterest(item, idx));

  const planner = createLifePlanner({ now: ctx.now });
  const ctxDomainKey = makeCollisionFreeKey([ctx.domain.kind, ctx.domain.domainId, ctx.domain.sessionId]);

  planner.setEnergy({ current: 80, max: 100, updatedAt: ctx.now });
  planner.setBudget({
    autonomousRemainingMicroCny: ctx.remainingMicroCny,
    chatReserveMicroCny: 0,
    exhausted: ctx.remainingMicroCny <= 0 && ctx.studyCostMicroCny > 0,
    updatedAt: ctx.now,
  });

  if (ctx.interacting) {
    planner.setInteraction({
      active: true,
      sourceDomain: ctxDomainKey,
      eventId: makeCollisionFreeKey(['interaction', ctx.domain.kind, ctx.domain.domainId, ctx.domain.sessionId, ctx.now]),
      timestamp: ctx.now,
      permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
      sessionKey: makeCollisionFreeKey([ctx.domain.kind, ctx.domain.domainId, ctx.domain.sessionId, ctx.subjectId]),
    });
  }

  let rejectedByScopeOrDomain = false;
  let rejectedByEventCount = false;
  let rejectedByConflictOrRetract = false;

  for (const item of validatedInterests) {
    const matchesFullDomain =
      sameReviewedDomain(item.domain, ctx.domain) &&
      item.scopeId === ctx.scopeId &&
      item.subjectId === ctx.subjectId;

    if (!matchesFullDomain) {
      rejectedByScopeOrDomain = true;
      continue;
    }

    if (item.conflict || item.retracted) {
      rejectedByConflictOrRetract = true;
      continue;
    }

    if (item.eventIds.length < 2) {
      rejectedByEventCount = true;
      continue;
    }

    const permissionScope = ctx.allowStudy
      ? PERMISSION_SCOPES.STUDY_ALLOWED
      : PERMISSION_SCOPES.LOCAL_ONLY;

    const fullKey = makeCollisionFreeKey([
      item.domain.kind,
      item.domain.domainId,
      item.domain.sessionId,
      item.scopeId,
      item.subjectId,
      item.topicKey,
    ]);

    planner.enqueueTask({
      taskId: fullKey,
      kind: 'study',
      topicId: item.topicKey,
      priority: 60,
      energyCost: 15,
      budgetCostMicroCny: ctx.studyCostMicroCny,
      sourceDomain: ctxDomainKey,
      eventId: makeCollisionFreeKey(item.eventIds),
      timestamp: item.timestamp,
      permissionScope,
      dedupeKey: fullKey,
    });
  }

  const decision = planner.decide(ctx.now);

  // Enforce non-sharing and non-executing invariants
  const safeAction =
    decision.action === LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE ? LIFE_ACTIONS.IDLE : decision.action;
  const reason =
    safeAction === LIFE_ACTIONS.IDLE && decision.reason === REASON_CODES.NO_PLAN_IDLE
      ? rejectedByConflictOrRetract
        ? 'evidence_conflict'
        : rejectedByScopeOrDomain
          ? REASON_CODES.PERMISSION_DENIED
          : rejectedByEventCount
            ? 'insufficient_independent_events'
            : decision.reason
      : decision.reason;

  return Object.freeze({
    ...decision,
    action: safeAction,
    reason,
    willExecute: false,
    executeSend: false,
    sideEffects: false,
    backgroundTaskStarted: false,
    domain: { ...ctx.domain },
    scopeId: ctx.scopeId,
    subjectId: ctx.subjectId,
  });
}
