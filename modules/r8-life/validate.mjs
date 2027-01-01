import {
  PERMISSION_SCOPE_LIST,
  PERMISSION_SCOPES,
  TASK_STATUS_LIST,
  TASK_STATUSES,
} from './constants.mjs';

export function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const EMAIL_PII_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const URI_PII_RE = /\b(?:https?:\/\/|mailto:|tel:)/i;
const SECRET_TOKEN_RE =
  /(?:^|[:=])(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE\s+KEY-----)/i;

export function assertAbstractId(value, fieldName, { maxLength = 128 } = {}) {
  if (typeof value !== 'string') {
    throw new TypeError(`${fieldName} must be a non-empty abstract string`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new TypeError(`${fieldName} contains disallowed control characters`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty abstract string`);
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(`${fieldName} exceeds max length (${maxLength})`);
  }
  if (/\s/.test(trimmed)) {
    throw new TypeError(`${fieldName} must not contain whitespace`);
  }
  if (EMAIL_PII_RE.test(trimmed) || URI_PII_RE.test(trimmed)) {
    throw new TypeError(`${fieldName} contains disallowed PII or URI pattern`);
  }
  if (SECRET_TOKEN_RE.test(trimmed)) {
    throw new TypeError(`${fieldName} contains disallowed secret pattern`);
  }
  return trimmed;
}

export function assertTimestamp(value, fieldName = 'timestamp') {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${fieldName} must be a non-negative integer Unix ms`);
  }
  return value;
}

export function assertPositiveTimestamp(value, fieldName = 'timestamp') {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${fieldName} must be a positive integer ms`);
  }
  return value;
}

export function assertFiniteNumber(value, fieldName, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${fieldName} must be a finite number in [${min}, ${max}]`);
  }
  return value;
}

export function normalizePermissionScope(scope) {
  if (scope === undefined || scope === null) {
    return PERMISSION_SCOPES.LOCAL_ONLY;
  }
  const normalized = assertNonEmptyString(scope, 'permissionScope');
  if (!PERMISSION_SCOPE_LIST.includes(normalized)) {
    throw new TypeError(`Invalid permissionScope: ${normalized}`);
  }
  return normalized;
}

export function canStudyWithScope(scope) {
  return (
    scope === PERMISSION_SCOPES.STUDY_ALLOWED ||
    scope === PERMISSION_SCOPES.PRIVATE_SHARE_ALLOWED ||
    scope === PERMISSION_SCOPES.AUTONOMOUS_ALL
  );
}

export function canPrivateShareWithScope(scope) {
  return (
    scope === PERMISSION_SCOPES.PRIVATE_SHARE_ALLOWED ||
    scope === PERMISSION_SCOPES.AUTONOMOUS_ALL
  );
}

/**
 * Validate abstract cross-module metadata:
 * sourceDomain, eventId, timestamp, permissionScope
 */
export function validateAbstractEnvelope(input, { requirePermission = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Input envelope must be a plain object');
  }
  const sourceDomain = assertNonEmptyString(input.sourceDomain, 'sourceDomain');
  const eventId = assertNonEmptyString(input.eventId, 'eventId');
  const timestamp = assertTimestamp(input.timestamp, 'timestamp');
  const permissionScope = requirePermission
    ? normalizePermissionScope(input.permissionScope)
    : input.permissionScope !== undefined
      ? normalizePermissionScope(input.permissionScope)
      : PERMISSION_SCOPES.LOCAL_ONLY;

  return {
    sourceDomain,
    eventId,
    timestamp,
    permissionScope,
  };
}

export function validateInterestSignal(input) {
  const env = validateAbstractEnvelope(input);
  const topicId = assertNonEmptyString(input.topicId, 'topicId');
  const score = assertFiniteNumber(input.score, 'score', { min: 0, max: 1 });
  const shareWorthy = input.shareWorthy === undefined ? false : Boolean(input.shareWorthy);
  const targetDomain =
    input.targetDomain !== undefined ? assertNonEmptyString(input.targetDomain, 'targetDomain') : null;

  return {
    ...env,
    topicId,
    score,
    shareWorthy,
    targetDomain,
  };
}

export function validateTaskInput(input) {
  const env = validateAbstractEnvelope(input);
  const taskId = assertNonEmptyString(input.taskId, 'taskId');
  const kind = assertNonEmptyString(input.kind ?? 'study', 'kind');
  const topicId = input.topicId !== undefined ? assertNonEmptyString(input.topicId, 'topicId') : null;
  const priority =
    input.priority !== undefined ? assertFiniteNumber(input.priority, 'priority', { min: 0, max: 100 }) : 50;
  const energyCost =
    input.energyCost !== undefined ? assertFiniteNumber(input.energyCost, 'energyCost', { min: 0, max: 100 }) : 15;
  const budgetCostMicroCny =
    input.budgetCostMicroCny !== undefined
      ? assertFiniteNumber(input.budgetCostMicroCny, 'budgetCostMicroCny', { min: 0 })
      : 0;
  const status = input.status !== undefined ? assertNonEmptyString(input.status, 'status') : TASK_STATUSES.PENDING;
  if (!TASK_STATUS_LIST.includes(status)) {
    throw new TypeError(`Invalid task status: ${status}`);
  }
  const dedupeKey =
    input.dedupeKey !== undefined
      ? assertNonEmptyString(input.dedupeKey, 'dedupeKey')
      : `${env.sourceDomain}:${env.eventId}`;

  return {
    ...env,
    taskId,
    kind,
    topicId,
    priority,
    energyCost,
    budgetCostMicroCny,
    status,
    dedupeKey,
    deferUntil:
      input.deferUntil !== undefined && input.deferUntil !== null
        ? assertTimestamp(input.deferUntil, 'deferUntil')
        : null,
    progress: input.progress !== undefined ? assertFiniteNumber(input.progress, 'progress', { min: 0, max: 1 }) : 0,
  };
}

export function validateEnergyInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Energy input must be an object');
  }
  const current = assertFiniteNumber(input.current, 'energy.current', { min: 0, max: 100 });
  const max = input.max !== undefined ? assertFiniteNumber(input.max, 'energy.max', { min: 1, max: 100 }) : 100;
  const updatedAt = input.updatedAt !== undefined ? assertTimestamp(input.updatedAt, 'energy.updatedAt') : 0;
  return {
    current: Math.min(current, max),
    max,
    updatedAt,
  };
}

export function validateBudgetInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Budget input must be an object');
  }
  const autonomousRemainingMicroCny =
    input.autonomousRemainingMicroCny !== undefined
      ? assertFiniteNumber(input.autonomousRemainingMicroCny, 'budget.autonomousRemainingMicroCny', { min: 0 })
      : 0;
  const chatReserveMicroCny =
    input.chatReserveMicroCny !== undefined
      ? assertFiniteNumber(input.chatReserveMicroCny, 'budget.chatReserveMicroCny', { min: 0 })
      : 0;
  const exhausted = input.exhausted === true || autonomousRemainingMicroCny <= 0;
  const updatedAt = input.updatedAt !== undefined ? assertTimestamp(input.updatedAt, 'budget.updatedAt') : 0;

  return {
    autonomousRemainingMicroCny,
    chatReserveMicroCny,
    exhausted,
    updatedAt,
  };
}

export function validateInteractionInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Interaction input must be an object');
  }
  const active = Boolean(input.active);
  const env = validateAbstractEnvelope(input, { requirePermission: false });
  return {
    ...env,
    active,
    sessionKey: input.sessionKey !== undefined ? assertNonEmptyString(input.sessionKey, 'sessionKey') : null,
  };
}

export function validateCooldownInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Cooldown input must be an object');
  }
  const key = assertNonEmptyString(input.key, 'cooldown.key');
  const until = assertTimestamp(input.until, 'cooldown.until');
  const reason = input.reason !== undefined ? assertNonEmptyString(input.reason, 'cooldown.reason') : null;
  return { key, until, reason };
}
