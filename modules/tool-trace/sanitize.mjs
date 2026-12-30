import {
  TOOL_STATES,
  ERROR_KINDS,
  UNOBSERVABLE_KINDS,
  UNKNOWN_TOOL_NAME,
} from './constants.mjs';

const VALID_TOOL_STATE_SET = new Set(Object.values(TOOL_STATES));
const VALID_ERROR_KIND_SET = new Set(Object.values(ERROR_KINDS));

const ANON_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RAW_NUMERIC_ACCOUNT_PATTERN = /^\d{5,}$/;
const UNSAFE_PREFIX_PATTERN = /^(?:onebot|group|private|qq|bili|user|uid|peer|nick|chat)[-_]/i;
const STATIC_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ETIME',
  'ESOCKETTIMEDOUT',
  'ERR_TIMEOUT',
  'ABORT_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const BLOCKED_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ERR_BLOCKED',
  'ERR_ACCESS_DENIED',
]);

const CANCELLED_ERROR_CODES = new Set([
  'ABORT_ERR',
  'ERR_ABORTED',
  'ECANCELED',
]);

export function isValidTs(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isSafeAnonymousId(v) {
  if (typeof v !== 'string') return false;
  const trimmed = v.trim();
  if (trimmed !== v || trimmed.length === 0 || trimmed.length > 64) return false;
  if (!ANON_ID_PATTERN.test(trimmed)) return false;
  if (RAW_NUMERIC_ACCOUNT_PATTERN.test(trimmed)) return false;
  if (UNSAFE_PREFIX_PATTERN.test(trimmed)) return false;
  return true;
}

export function sanitizeAnonymousId(v) {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return isSafeAnonymousId(trimmed) ? trimmed : null;
}

export function normalizeAllowedNames(allowedNames) {
  const set = new Set();
  if (!allowedNames || typeof allowedNames[Symbol.iterator] !== 'function' || typeof allowedNames === 'string') {
    return set;
  }
  for (const name of allowedNames) {
    if (typeof name === 'string' && STATIC_NAME_PATTERN.test(name)) {
      set.add(name);
    }
  }
  return set;
}

export function sanitizeToolName(name, allowedSet) {
  if (typeof name !== 'string' || !allowedSet || typeof allowedSet.has !== 'function') {
    return UNKNOWN_TOOL_NAME;
  }
  return allowedSet.has(name) ? name : UNKNOWN_TOOL_NAME;
}

// 仅读取 err.name 与 err.code，严禁读取或透传 err.message / err.stack / 任意正文。
export function classifyError(err) {
  if (err === null || err === undefined || typeof err !== 'object') {
    return ERROR_KINDS.ERROR;
  }
  const errName = typeof err.name === 'string' ? err.name : '';
  const errCode = typeof err.code === 'string' ? err.code : '';

  if (errName === 'AbortError' || CANCELLED_ERROR_CODES.has(errCode)) {
    return ERROR_KINDS.CANCELLED;
  }
  if (errName === 'TimeoutError' || TIMEOUT_ERROR_CODES.has(errCode)) {
    return ERROR_KINDS.TIMEOUT;
  }
  if (BLOCKED_ERROR_CODES.has(errCode)) {
    return ERROR_KINDS.BLOCKED;
  }
  return ERROR_KINDS.ERROR;
}

export function normalizeTerminalState({ state, errorKind, error } = {}) {
  if (typeof state === 'string' && VALID_TOOL_STATE_SET.has(state)) {
    return state;
  }
  if (typeof errorKind === 'string' && VALID_ERROR_KIND_SET.has(errorKind)) {
    return errorKind;
  }
  if (error !== undefined) {
    return classifyError(error);
  }
  return ERROR_KINDS.ERROR;
}

export function detectUnobservableReturn(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  if (typeof value.pipe === 'function' || typeof value.getReader === 'function') {
    return UNOBSERVABLE_KINDS.STREAM;
  }
  if (typeof value[Symbol.asyncIterator] === 'function') {
    return UNOBSERVABLE_KINDS.ASYNC_ITERABLE;
  }
  if (typeof value.next === 'function' && typeof value[Symbol.iterator] === 'function' && !Array.isArray(value)) {
    return UNOBSERVABLE_KINDS.SYNC_GENERATOR;
  }
  return null;
}
