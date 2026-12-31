/**
 * Frozen enums, error codes, and bounded defaults for platform-agnostic
 * message receipt attribution.
 *
 * Strictly scalar metadata only: no chat text, no raw platform payloads.
 */

export const SCHEMA_VERSION = 1;

export const TURN_STATES = Object.freeze({
  PREPARED: 'prepared',
  ACTIVE: 'active',
  COMPLETED: 'completed',
  SILENT: 'silent',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  SUPERSEDED: 'superseded',
  BLOCKED: 'blocked',
});

export const TERMINAL_TURN_STATES = Object.freeze(new Set([
  TURN_STATES.COMPLETED,
  TURN_STATES.SILENT,
  TURN_STATES.FAILED,
  TURN_STATES.TIMEOUT,
  TURN_STATES.CANCELLED,
  TURN_STATES.SUPERSEDED,
  TURN_STATES.BLOCKED,
]));

export const UNEXPECTED_DELIVERY_TURN_STATES = Object.freeze(new Set([
  TURN_STATES.SILENT,
  TURN_STATES.TIMEOUT,
  TURN_STATES.CANCELLED,
  TURN_STATES.SUPERSEDED,
  TURN_STATES.BLOCKED,
]));

export const RECEIPT_STATUSES = Object.freeze({
  PENDING: 'pending',
  UNKNOWN: 'unknown',
  FAILED: 'failed',
  CONFIRMED: 'confirmed',
});

export const STATUS_RANK = Object.freeze({
  [RECEIPT_STATUSES.PENDING]: 0,
  [RECEIPT_STATUSES.UNKNOWN]: 0,
  [RECEIPT_STATUSES.FAILED]: 1,
  [RECEIPT_STATUSES.CONFIRMED]: 2,
});

export const DELIVERY_STATES = Object.freeze({
  NONE: 'none',
  DISPATCHED: 'dispatched',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
});

export const OUTCOMES = Object.freeze({
  ATTRIBUTED: 'attributed',
  DUPLICATE: 'duplicate',
  CONFLICT: 'conflict',
  NEEDS_REVIEW: 'needs_review',
});

export const CONFIDENCE = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  NONE: 'none',
});

export const EVIDENCE = Object.freeze({
  EXPLICIT_TURN_AND_DISPATCH: 'explicit_turn_and_dispatch',
  EXPLICIT_DISPATCH: 'explicit_dispatch',
  EXPLICIT_TURN: 'explicit_turn',
  EXPLICIT_REPLY_TO: 'explicit_reply_to',
  SESSION_DISPATCH_TIMESTAMP: 'session_dispatch_timestamp',
  SESSION_ACTIVE_TURN: 'session_active_turn',
  SESSION_UNIQUE_RECENT_TURN: 'session_unique_recent_turn',
  CONVERSATION_DISPATCH_TIMESTAMP: 'conversation_dispatch_timestamp',
  CONVERSATION_ACTIVE_TURN: 'conversation_active_turn',
  CONVERSATION_GRACE_FALLBACK: 'conversation_grace_fallback',
});

export const REASONS = Object.freeze({
  // Conflict reasons
  DISPATCH_KEY_MISMATCH: 'dispatch_key_mismatch',
  DISPATCH_SCOPE_MISMATCH: 'dispatch_scope_mismatch',
  DISPATCH_TURN_MISMATCH: 'dispatch_turn_mismatch',
  DISPATCH_SESSION_MISMATCH: 'dispatch_session_mismatch',
  DISPATCH_MESSAGE_MISMATCH: 'dispatch_message_mismatch',
  TURN_SCOPE_MISMATCH: 'turn_scope_mismatch',
  TURN_SESSION_MISMATCH: 'turn_session_mismatch',
  TURN_SCOPE_PREFIX_MISMATCH: 'turn_scope_prefix_mismatch',
  DUPLICATE_TURN_MISMATCH: 'duplicate_turn_mismatch',
  DUPLICATE_METADATA_MISMATCH: 'duplicate_metadata_mismatch',

  // Needs-review reasons
  UNKNOWN_TURN_ID: 'unknown_turn_id',
  UNKNOWN_DISPATCH_ID: 'unknown_dispatch_id',
  DISPATCH_TURN_UNLOADED: 'dispatch_turn_unloaded',
  UNKNOWN_REPLY_TO: 'unknown_reply_to',
  AMBIGUOUS_REPLY_TO: 'ambiguous_reply_to',
  AMBIGUOUS_NEXT_TURN_STARTED: 'ambiguous_next_turn_started',
  AMBIGUOUS_OVERLAPPING_TURNS: 'ambiguous_overlapping_turns',
  AMBIGUOUS_MULTIPLE_TURNS_IN_SESSION: 'ambiguous_multiple_turns_in_session',
  AMBIGUOUS_RECENT_TURNS: 'ambiguous_recent_turns',
  SESSION_NO_MATCHING_TURN: 'session_no_matching_turn',
  SESSION_WINDOW_EXPIRED: 'session_window_expired',
  INSUFFICIENT_EVIDENCE_AFTER_TURN_END: 'insufficient_evidence_after_turn_end',
  NO_CANDIDATE_TURN: 'no_candidate_turn',
  RESTART_BARRIER_WITHOUT_EXPLICIT_EVIDENCE: 'restart_barrier_without_explicit_evidence',
  TIMESTAMP_BEFORE_TURN_START: 'timestamp_before_turn_start',
  ACTIVE_TURN_EXPIRED: 'active_turn_expired',
  DISPATCH_TIMESTAMP_OUT_OF_RANGE: 'dispatch_timestamp_out_of_range',

  // Duplicate / monotonic notes
  DUPLICATE_RECEIPT: 'duplicate_receipt',
  DOWNGRADE_IGNORED: 'downgrade_ignored',
});

export const ANOMALIES = Object.freeze({
  LATE_RECEIPT: 'late_receipt',
  RECEIPT_AFTER_TERMINAL_STATE: 'receipt_after_terminal_state',
  RECEIPT_FOR_SILENT_TURN: 'receipt_for_silent_turn',
  UPGRADED_FROM_FAILED: 'upgraded_from_failed',
  UPGRADED_FROM_UNKNOWN: 'upgraded_from_unknown',
  RECONCILED_OUT_OF_ORDER: 'reconciled_out_of_order',
  CROSS_RESTART_ATTRIBUTED: 'cross_restart_attributed',
});

export const DEFAULTS = Object.freeze({
  // Narrow heuristic fallback grace window when NO explicit evidence is present.
  // Never blindly extended to mask missing correlation evidence.
  fallbackGraceMs: 3_000,
  // Guard window for detecting an unconfirmed predecessor when a next turn starts.
  nextTurnGuardMs: 30_000,
  // Bounded window for sessionId-only attribution after a turn ends (no newer turn in that session).
  sessionPostEndMaxMs: 60_000,
  // Bounded max lag for dispatchedAt-based matching when no turn/dispatch ID is present.
  dispatchedAtMaxLagMs: 120_000,
  // Maximum age of an active turn eligible for non-explicit attribution.
  activeTurnTtlMs: 300_000,
  // Tolerance for small clock skew between producer and gateway.
  clockSkewMs: 5_000,
  // Retention for pending needs_review receipts waiting for out-of-order turn/dispatch arrival.
  pendingReviewTtlMs: 120_000,
  // Bounded store capacities.
  maxTurns: 512,
  maxDispatches: 1_024,
  maxReceipts: 2_048,
  maxPendingReview: 256,
});
