import { RECEIPT_STATUSES, TURN_STATES } from './constants.mjs';

const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;
// Allows platform-core tokens as well as legacy trace/chat identifiers (e.g. "bili:owner/m-1#abc").
const OPAQUE_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.:/#-]{0,191}$/;
const KNOWN_LEGACY_PREFIX_RE = /^([a-z][a-z0-9_-]{0,31}):([^\s/]+)$/;

export function fail(code, detail = '') {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  throw err;
}

export function assertPlainObject(value, code = 'invalid_input') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(code);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail(code);
  }
}

export function validatePlatform(value) {
  if (typeof value !== 'string' || !PLATFORM_RE.test(value)) {
    fail('invalid_platform');
  }
  return value;
}

export function validateId(value, code = 'invalid_id') {
  if (typeof value !== 'string' || !OPAQUE_ID_RE.test(value)) {
    fail(code);
  }
  return value;
}

export function optionalId(value, code = 'invalid_id') {
  if (value === undefined || value === null || value === '') return '';
  return validateId(value, code);
}

export function validateTime(value, code = 'invalid_time') {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(code);
  }
  return value;
}

export function optionalTime(value, code = 'invalid_time') {
  if (value === undefined || value === null) return null;
  return validateTime(value, code);
}

export function validateTurnState(value, fallback = TURN_STATES.PREPARED) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !Object.values(TURN_STATES).includes(value)) {
    fail('invalid_turn_state');
  }
  return value;
}

export function validateReceiptStatus(value) {
  if (typeof value !== 'string' || !Object.values(RECEIPT_STATUSES).includes(value)) {
    fail('invalid_receipt_status');
  }
  return value;
}

/**
 * Normalizes transport-specific receipt status labels into the canonical enum.
 * Only inspects scalar status/ok/confirmed booleans; never inspects message text.
 */
export function normalizeReceiptStatus({ status, ok, success, confirmed } = {}) {
  const raw = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (
    ok === false
    || success === false
    || ['failed', 'fail', 'error', 'rejected', 'aborted', 'cancelled', 'canceled', 'timeout', 'dropped', 'denied'].includes(raw)
  ) {
    return RECEIPT_STATUSES.FAILED;
  }
  if (['pending', 'sending', 'in_flight', 'queued'].includes(raw)) {
    return RECEIPT_STATUSES.PENDING;
  }
  if (['unknown', 'unconfirmed', 'uncertain'].includes(raw) || confirmed === false) {
    return RECEIPT_STATUSES.UNKNOWN;
  }
  if (
    confirmed === true
    || ['ok', 'sent', 'confirmed', 'delivered', 'success', 'succeeded'].includes(raw)
    || (raw === '' && ok === true)
  ) {
    return RECEIPT_STATUSES.CONFIRMED;
  }
  return RECEIPT_STATUSES.UNKNOWN;
}

export function scopeKey({ platform, conversationId, accountId = '' }) {
  return JSON.stringify([platform, conversationId, accountId || '']);
}

export function validateScope(input) {
  assertPlainObject(input, 'invalid_scope');
  const platform = validatePlatform(input.platform);
  const conversationId = validateId(input.conversationId, 'invalid_conversation_id');
  const accountId = optionalId(input.accountId, 'invalid_account_id');
  return Object.freeze({ platform, conversationId, accountId });
}

/**
 * Detects whether an unknown turnId carries an explicit scope prefix that
 * contradicts the target scope (for legacy "<conversationId>/<mid>" or
 * "<platform>:<conv>/<mid>" style trace IDs).
 */
export function hasConflictingScopePrefix(turnId, scope) {
  if (!turnId || typeof turnId !== 'string') return false;
  const slash = turnId.indexOf('/');
  if (slash <= 0) return false;
  const prefix = turnId.slice(0, slash);
  const m = KNOWN_LEGACY_PREFIX_RE.exec(prefix);
  if (!m) return false;
  const [, head] = m;
  // If prefix looks like "<conversationId>/..." where conversationId itself is "<head>:<rest>"
  if (prefix === scope.conversationId) return false;
  if (head === 'group' || head === 'private') {
    // Legacy QQ style chatId prefix
    return scope.platform !== 'qq' || prefix !== scope.conversationId;
  }
  if (head === scope.platform) {
    // Same platform prefix, e.g. "bili:peer:999/..." vs "bili:owner"
    return prefix !== scope.conversationId && m[2] !== scope.conversationId;
  }
  // Known legacy channel prefix belonging to a different platform
  if (['bili', 'qq', 'discord', 'telegram', 'slack', 'feishu', 'web'].includes(head)) {
    return head !== scope.platform;
  }
  return false;
}

/**
 * Adapter helper: converts a legacy bridge chatId (e.g. "group:100", "private:200",
 * "bili:owner", "discord:chan-1") into a platform-agnostic scope object.
 */
export function parseLegacyChatId(chatId, { accountId = '' } = {}) {
  if (typeof chatId !== 'string' || !chatId.trim()) {
    fail('invalid_conversation_id');
  }
  const clean = chatId.trim();
  const idx = clean.indexOf(':');
  if (idx <= 0) {
    fail('invalid_conversation_id');
  }
  const head = clean.slice(0, idx).toLowerCase();
  const platform = (head === 'group' || head === 'private') ? 'qq' : validatePlatform(head);
  return validateScope({ platform, conversationId: clean, accountId });
}

/**
 * Adapter helper: builds a registerTurn() input from a modules/platform-core event().
 * Reads only scalar identifiers and timestamps; ignores event.content text.
 */
export function fromPlatformEvent(ev, { turnId, sessionId = '', accountId = '', startedAt } = {}) {
  if (!ev || typeof ev !== 'object') fail('invalid_event');
  const scope = validateScope({
    platform: ev.platform,
    conversationId: ev.conversation?.id,
    accountId,
  });
  return {
    turnId: validateId(turnId, 'invalid_turn_id'),
    platform: scope.platform,
    conversationId: scope.conversationId,
    accountId: scope.accountId,
    sessionId: optionalId(sessionId, 'invalid_session_id'),
    inboundEventId: validateId(ev.id, 'invalid_inbound_event_id'),
    startedAt: validateTime(startedAt ?? ev.at, 'invalid_time'),
    state: TURN_STATES.ACTIVE,
  };
}

/**
 * Adapter helper: builds a registerDispatch() input from a modules/platform-core action()
 * and its originating turn/event metadata. Reads only action.id; never inspects action.args text.
 */
export function fromPlatformAction(act, {
  turnId,
  platform,
  conversationId,
  accountId = '',
  sessionId = '',
  replyToEventId = '',
  idempotencyKey = '',
  dispatchedAt,
  platformEvent = null,
} = {}) {
  if (!act || typeof act !== 'object') fail('invalid_action');
  const resolvedPlatform = platform ?? platformEvent?.platform;
  const resolvedConv = conversationId ?? platformEvent?.conversation?.id;
  const resolvedReplyTo = replyToEventId || (platformEvent?.id ?? '');
  const scope = validateScope({
    platform: resolvedPlatform,
    conversationId: resolvedConv,
    accountId,
  });
  return {
    dispatchId: validateId(act.id, 'invalid_dispatch_id'),
    idempotencyKey: optionalId(idempotencyKey, 'invalid_idempotency_key'),
    turnId: optionalId(turnId, 'invalid_turn_id'),
    platform: scope.platform,
    conversationId: scope.conversationId,
    accountId: scope.accountId,
    sessionId: optionalId(sessionId, 'invalid_session_id'),
    replyToEventId: optionalId(resolvedReplyTo, 'invalid_reply_to_event_id'),
    dispatchedAt: validateTime(dispatchedAt, 'invalid_time'),
  };
}

export function validateOptions(raw = {}) {
  assertPlainObject(raw, 'invalid_options');
  const num = (key, def, min = 0) => {
    if (raw[key] === undefined) return def;
    if (!Number.isSafeInteger(raw[key]) || raw[key] < min) fail('invalid_option', key);
    return raw[key];
  };
  const now = raw.now === undefined ? () => Date.now() : raw.now;
  if (typeof now !== 'function') fail('invalid_option', 'now');
  const restartId = raw.restartId === undefined ? 'boot-0' : validateId(raw.restartId, 'invalid_restart_id');
  const autoReconcile = raw.autoReconcile === undefined ? true : Boolean(raw.autoReconcile);

  return {
    now,
    restartId,
    autoReconcile,
    num,
  };
}
