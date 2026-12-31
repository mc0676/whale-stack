import { DELIVERY_STATES, RECEIPT_STATUSES, SCHEMA_VERSION, TURN_STATES } from './constants.mjs';
import {
  assertPlainObject,
  fail,
  optionalId,
  optionalTime,
  validateId,
  validatePlatform,
  validateReceiptStatus,
  validateTime,
  validateTurnState,
} from './validate.mjs';

const VALID_DELIVERY_STATES = new Set(Object.values(DELIVERY_STATES));

/**
 * Serializes attributor state into a strictly scalar, JSON-safe snapshot
 * suitable for persistence across process restarts.
 * Never includes chat text, user nicknames, or raw platform payloads.
 */
export function serializeSnapshot(state, now) {
  return {
    version: SCHEMA_VERSION,
    savedAt: validateTime(now, 'invalid_time'),
    restartId: state.restartId,
    nextOrdinal: state.nextOrdinal,
    turns: [...state.turns.values()].map((t) => ({
      turnId: t.turnId,
      platform: t.platform,
      conversationId: t.conversationId,
      accountId: t.accountId,
      sessionId: t.sessionId,
      inboundEventId: t.inboundEventId,
      startedAt: t.startedAt,
      adoptedAt: t.adoptedAt,
      endedAt: t.endedAt,
      state: t.state,
      deliveryStatus: t.deliveryStatus,
      confirmedAt: t.confirmedAt,
      firstDispatchedAt: t.firstDispatchedAt,
      receiptIds: [...t.receiptKeys],
      failedReceiptIds: [...t.failedReceiptKeys],
      ordinal: t.ordinal,
      originRestartId: t.originRestartId,
    })),
    dispatches: [...state.dispatches.values()].map((d) => ({
      dispatchId: d.dispatchId,
      idempotencyKey: d.idempotencyKey,
      turnId: d.turnId,
      platform: d.platform,
      conversationId: d.conversationId,
      accountId: d.accountId,
      sessionId: d.sessionId,
      replyToEventId: d.replyToEventId,
      dispatchedAt: d.dispatchedAt,
      status: d.status,
      messageId: d.messageId,
      originRestartId: d.originRestartId,
    })),
    receipts: [...state.receipts.values()].map((r) => ({
      key: r.key,
      receiptId: r.receiptId,
      messageId: r.messageId,
      dispatchId: r.dispatchId,
      idempotencyKey: r.idempotencyKey,
      platform: r.platform,
      conversationId: r.conversationId,
      accountId: r.accountId,
      sessionId: r.sessionId,
      turnId: r.turnId,
      status: r.status,
      outcome: r.outcome,
      evidence: r.evidence,
      reason: r.reason,
      observedAt: r.observedAt,
    })),
    pendingReview: [...state.pendingReview.values()].map((p) => ({
      key: p.key,
      receipt: { ...p.receipt },
      reason: p.reason,
      candidates: [...p.candidates],
      queuedAt: p.queuedAt,
    })),
  };
}

/**
 * Validates a deserialized snapshot before hydrating into an attributor instance.
 * Returns normalized shallow copies so callers cannot mutate internal state.
 */
export function parseSnapshot(raw) {
  assertPlainObject(raw, 'invalid_snapshot');
  if (raw.version !== SCHEMA_VERSION) fail('unsupported_snapshot_version');
  const savedAt = validateTime(raw.savedAt, 'invalid_time');
  const restartId = validateId(raw.restartId, 'invalid_restart_id');
  const nextOrdinal = Number.isSafeInteger(raw.nextOrdinal) && raw.nextOrdinal >= 0
    ? raw.nextOrdinal
    : fail('invalid_snapshot');

  if (!Array.isArray(raw.turns) || !Array.isArray(raw.dispatches) || !Array.isArray(raw.receipts)) {
    fail('invalid_snapshot');
  }
  const pendingRaw = raw.pendingReview === undefined ? [] : raw.pendingReview;
  if (!Array.isArray(pendingRaw)) fail('invalid_snapshot');

  const turns = raw.turns.map((t) => {
    assertPlainObject(t, 'invalid_snapshot');
    const deliveryStatus = typeof t.deliveryStatus === 'string' && VALID_DELIVERY_STATES.has(t.deliveryStatus)
      ? t.deliveryStatus
      : fail('invalid_snapshot');
    return {
      turnId: validateId(t.turnId, 'invalid_turn_id'),
      platform: validatePlatform(t.platform),
      conversationId: validateId(t.conversationId, 'invalid_conversation_id'),
      accountId: optionalId(t.accountId, 'invalid_account_id'),
      sessionId: optionalId(t.sessionId, 'invalid_session_id'),
      inboundEventId: optionalId(t.inboundEventId, 'invalid_inbound_event_id'),
      startedAt: validateTime(t.startedAt, 'invalid_time'),
      adoptedAt: optionalTime(t.adoptedAt, 'invalid_time'),
      endedAt: optionalTime(t.endedAt, 'invalid_time'),
      state: validateTurnState(t.state, TURN_STATES.PREPARED),
      deliveryStatus,
      confirmedAt: optionalTime(t.confirmedAt, 'invalid_time'),
      firstDispatchedAt: optionalTime(t.firstDispatchedAt, 'invalid_time'),
      receiptKeys: new Set(Array.isArray(t.receiptIds) ? t.receiptIds.map((x) => validateId(x, 'invalid_id')) : []),
      failedReceiptKeys: new Set(
        Array.isArray(t.failedReceiptIds) ? t.failedReceiptIds.map((x) => validateId(x, 'invalid_id')) : [],
      ),
      ordinal: validateTime(t.ordinal, 'invalid_snapshot'),
      originRestartId: optionalId(t.originRestartId, 'invalid_restart_id') || restartId,
    };
  });

  const dispatches = raw.dispatches.map((d) => {
    assertPlainObject(d, 'invalid_snapshot');
    const status = validateReceiptStatus(d.status ?? RECEIPT_STATUSES.PENDING);
    return {
      dispatchId: validateId(d.dispatchId, 'invalid_dispatch_id'),
      idempotencyKey: optionalId(d.idempotencyKey, 'invalid_idempotency_key'),
      turnId: optionalId(d.turnId, 'invalid_turn_id'),
      platform: validatePlatform(d.platform),
      conversationId: validateId(d.conversationId, 'invalid_conversation_id'),
      accountId: optionalId(d.accountId, 'invalid_account_id'),
      sessionId: optionalId(d.sessionId, 'invalid_session_id'),
      replyToEventId: optionalId(d.replyToEventId, 'invalid_reply_to_event_id'),
      dispatchedAt: validateTime(d.dispatchedAt, 'invalid_time'),
      status,
      messageId: optionalId(d.messageId, 'invalid_message_id'),
      originRestartId: optionalId(d.originRestartId, 'invalid_restart_id') || restartId,
    };
  });

  const receipts = raw.receipts.map((r) => {
    assertPlainObject(r, 'invalid_snapshot');
    return {
      key: typeof r.key === 'string' && r.key ? r.key : fail('invalid_snapshot'),
      receiptId: optionalId(r.receiptId, 'invalid_receipt_id'),
      messageId: optionalId(r.messageId, 'invalid_message_id'),
      dispatchId: optionalId(r.dispatchId, 'invalid_dispatch_id'),
      idempotencyKey: optionalId(r.idempotencyKey, 'invalid_idempotency_key'),
      platform: validatePlatform(r.platform),
      conversationId: validateId(r.conversationId, 'invalid_conversation_id'),
      accountId: optionalId(r.accountId, 'invalid_account_id'),
      sessionId: optionalId(r.sessionId, 'invalid_session_id'),
      turnId: optionalId(r.turnId, 'invalid_turn_id'),
      status: validateReceiptStatus(r.status),
      outcome: typeof r.outcome === 'string' && r.outcome ? r.outcome : fail('invalid_snapshot'),
      evidence: typeof r.evidence === 'string' ? r.evidence : '',
      reason: typeof r.reason === 'string' ? r.reason : '',
      observedAt: validateTime(r.observedAt, 'invalid_time'),
    };
  });

  const pendingReview = pendingRaw.map((p) => {
    assertPlainObject(p, 'invalid_snapshot');
    assertPlainObject(p.receipt, 'invalid_snapshot');
    return {
      key: typeof p.key === 'string' && p.key ? p.key : fail('invalid_snapshot'),
      receipt: {
        receiptId: optionalId(p.receipt.receiptId, 'invalid_receipt_id'),
        messageId: optionalId(p.receipt.messageId, 'invalid_message_id'),
        dispatchId: optionalId(p.receipt.dispatchId, 'invalid_dispatch_id'),
        idempotencyKey: optionalId(p.receipt.idempotencyKey, 'invalid_idempotency_key'),
        platform: validatePlatform(p.receipt.platform),
        conversationId: validateId(p.receipt.conversationId, 'invalid_conversation_id'),
        accountId: optionalId(p.receipt.accountId, 'invalid_account_id'),
        turnId: optionalId(p.receipt.turnId, 'invalid_turn_id'),
        sessionId: optionalId(p.receipt.sessionId, 'invalid_session_id'),
        replyToEventId: optionalId(p.receipt.replyToEventId, 'invalid_reply_to_event_id'),
        status: validateReceiptStatus(p.receipt.status),
        dispatchedAt: optionalTime(p.receipt.dispatchedAt, 'invalid_time'),
        observedAt: validateTime(p.receipt.observedAt, 'invalid_time'),
      },
      reason: typeof p.reason === 'string' ? p.reason : '',
      candidates: Array.isArray(p.candidates) ? p.candidates.map((x) => validateId(x, 'invalid_turn_id')) : [],
      queuedAt: validateTime(p.queuedAt, 'invalid_time'),
    };
  });

  return { savedAt, restartId, nextOrdinal, turns, dispatches, receipts, pendingReview };
}
