import {
  ANOMALIES,
  CONFIDENCE,
  DEFAULTS,
  DELIVERY_STATES,
  EVIDENCE,
  OUTCOMES,
  REASONS,
  RECEIPT_STATUSES,
  STATUS_RANK,
  TERMINAL_TURN_STATES,
  TURN_STATES,
  UNEXPECTED_DELIVERY_TURN_STATES,
} from './constants.mjs';
import { parseSnapshot, serializeSnapshot } from './snapshot.mjs';
import {
  assertPlainObject,
  fail,
  hasConflictingScopePrefix,
  optionalId,
  optionalTime,
  scopeKey,
  validateId,
  validateOptions,
  validatePlatform,
  validateReceiptStatus,
  validateScope,
  validateTime,
  validateTurnState,
} from './validate.mjs';

const RECONCILABLE_REASONS = new Set([
  REASONS.UNKNOWN_TURN_ID,
  REASONS.UNKNOWN_DISPATCH_ID,
  REASONS.DISPATCH_TURN_UNLOADED,
  REASONS.UNKNOWN_REPLY_TO,
  REASONS.SESSION_NO_MATCHING_TURN,
]);

const GRACE_ELIGIBLE_STATES = new Set([
  TURN_STATES.COMPLETED,
  TURN_STATES.FAILED,
]);

function accountCompatible(a, b) {
  return !a.accountId || !b.accountId || a.accountId === b.accountId;
}

function sameScope(a, b) {
  return a.platform === b.platform
    && a.conversationId === b.conversationId
    && accountCompatible(a, b);
}

function buildReceiptKey(r) {
  const s = scopeKey(r);
  if (r.receiptId) return `rid:${s}:${r.receiptId}`;
  if (r.messageId) return `mid:${s}:${r.messageId}`;
  if (r.dispatchId) return `did:${r.dispatchId}`;
  if (r.idempotencyKey) return `idk:${r.idempotencyKey}`;
  return `anon:${s}:${r.observedAt}:${r.turnId || ''}:${r.sessionId || ''}:${r.replyToEventId || ''}:${r.status}`;
}

function bump(map, key) {
  if (!key) return;
  map[key] = (map[key] ?? 0) + 1;
}

function makeTurnView(t) {
  return Object.freeze({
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
    confirmedCount: t.receiptKeys.size,
    failedCount: t.failedReceiptKeys.size,
    receiptIds: Object.freeze([...t.receiptKeys]),
    originRestartId: t.originRestartId,
  });
}

function makeDispatchView(d) {
  return Object.freeze({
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
  });
}

/**
 * Platform-agnostic, strictly scalar receipt attribution engine.
 *
 * Prioritizes explicit turn/dispatch/reply/session correlation over heuristic
 * time windows, handles out-of-order arrivals, duplicates, process restarts,
 * and next-turn-started races, and fails closed to `needs_review` or `conflict`
 * when evidence is insufficient or contradictory.
 */
export function createReceiptAttributor(rawOptions = {}) {
  const { now, restartId, autoReconcile, num } = validateOptions(rawOptions);
  const cfg = Object.freeze({
    fallbackGraceMs: num('fallbackGraceMs', DEFAULTS.fallbackGraceMs, 0),
    nextTurnGuardMs: num('nextTurnGuardMs', DEFAULTS.nextTurnGuardMs, 0),
    sessionPostEndMaxMs: num('sessionPostEndMaxMs', DEFAULTS.sessionPostEndMaxMs, 0),
    dispatchedAtMaxLagMs: num('dispatchedAtMaxLagMs', DEFAULTS.dispatchedAtMaxLagMs, 0),
    activeTurnTtlMs: num('activeTurnTtlMs', DEFAULTS.activeTurnTtlMs, 1),
    clockSkewMs: num('clockSkewMs', DEFAULTS.clockSkewMs, 0),
    pendingReviewTtlMs: num('pendingReviewTtlMs', DEFAULTS.pendingReviewTtlMs, 0),
    maxTurns: num('maxTurns', DEFAULTS.maxTurns, 1),
    maxDispatches: num('maxDispatches', DEFAULTS.maxDispatches, 1),
    maxReceipts: num('maxReceipts', DEFAULTS.maxReceipts, 1),
    maxPendingReview: num('maxPendingReview', DEFAULTS.maxPendingReview, 1),
    restartId,
    autoReconcile,
  });

  const turns = new Map();             // turnId -> Turn
  const dispatches = new Map();        // dispatchId -> Dispatch
  const dispatchByIdem = new Map();    // idempotencyKey -> dispatchId
  const receipts = new Map();          // receiptKey -> StoredReceipt
  const receiptByRid = new Map();      // scope\0receiptId -> receiptKey
  const receiptByMid = new Map();      // scope\0messageId -> receiptKey
  const receiptByDid = new Map();      // dispatchId -> receiptKey
  const receiptByIdem = new Map();     // idempotencyKey -> receiptKey
  const pendingReview = new Map();     // receiptKey -> PendingReviewEntry

  let nextOrdinal = 1;

  const counters = {
    turnsRegistered: 0,
    dispatchesRegistered: 0,
    receiptsProcessed: 0,
    attributed: 0,
    lateAttributed: 0,
    duplicates: 0,
    downgradesIgnored: 0,
    upgradesApplied: 0,
    conflicts: 0,
    needsReview: 0,
    reconciled: 0,
    evictedTurns: 0,
    evictedDispatches: 0,
    evictedReceipts: 0,
    evictedPendingReview: 0,
    byEvidence: {},
    byReason: {},
  };

  function currentTime(override) {
    return override === undefined || override === null
      ? validateTime(now(), 'invalid_time')
      : validateTime(override, 'invalid_time');
  }

  function evictTurnsIfNeeded() {
    while (turns.size > cfg.maxTurns) {
      const oldestKey = turns.keys().next().value;
      turns.delete(oldestKey);
      counters.evictedTurns += 1;
    }
  }

  function evictDispatchesIfNeeded() {
    while (dispatches.size > cfg.maxDispatches) {
      const oldestKey = dispatches.keys().next().value;
      const old = dispatches.get(oldestKey);
      dispatches.delete(oldestKey);
      if (old?.idempotencyKey && dispatchByIdem.get(old.idempotencyKey) === oldestKey) {
        dispatchByIdem.delete(old.idempotencyKey);
      }
      counters.evictedDispatches += 1;
    }
  }

  function removeReceiptIndices(rec) {
    if (!rec) return;
    const s = scopeKey(rec);
    if (rec.receiptId && receiptByRid.get(`${s}\0${rec.receiptId}`) === rec.key) {
      receiptByRid.delete(`${s}\0${rec.receiptId}`);
    }
    if (rec.messageId && receiptByMid.get(`${s}\0${rec.messageId}`) === rec.key) {
      receiptByMid.delete(`${s}\0${rec.messageId}`);
    }
    if (rec.dispatchId && receiptByDid.get(rec.dispatchId) === rec.key) {
      receiptByDid.delete(rec.dispatchId);
    }
    if (rec.idempotencyKey && receiptByIdem.get(rec.idempotencyKey) === rec.key) {
      receiptByIdem.delete(rec.idempotencyKey);
    }
  }

  function indexReceipt(rec) {
    const s = scopeKey(rec);
    if (rec.receiptId) receiptByRid.set(`${s}\0${rec.receiptId}`, rec.key);
    if (rec.messageId) receiptByMid.set(`${s}\0${rec.messageId}`, rec.key);
    if (rec.dispatchId) receiptByDid.set(rec.dispatchId, rec.key);
    if (rec.idempotencyKey) receiptByIdem.set(rec.idempotencyKey, rec.key);
  }

  function evictReceiptsIfNeeded() {
    while (receipts.size > cfg.maxReceipts) {
      const oldestKey = receipts.keys().next().value;
      const old = receipts.get(oldestKey);
      receipts.delete(oldestKey);
      removeReceiptIndices(old);
      counters.evictedReceipts += 1;
    }
  }

  function evictPendingReviewIfNeeded() {
    while (pendingReview.size > cfg.maxPendingReview) {
      const oldestKey = pendingReview.keys().next().value;
      pendingReview.delete(oldestKey);
      counters.evictedPendingReview += 1;
    }
  }

  function hasPendingDispatchForTurn(turnId) {
    for (const d of dispatches.values()) {
      if (d.turnId === turnId && (d.status === RECEIPT_STATUSES.PENDING || d.status === RECEIPT_STATUSES.UNKNOWN)) {
        return true;
      }
    }
    return false;
  }

  function lookupDispatch(dispatchId, idempotencyKey) {
    const byDid = dispatchId ? (dispatches.get(dispatchId) ?? null) : null;
    const idemDid = idempotencyKey ? dispatchByIdem.get(idempotencyKey) : null;
    const byIdem = idemDid ? (dispatches.get(idemDid) ?? null) : null;
    if (byDid && byIdem && byDid.dispatchId !== byIdem.dispatchId) {
      return { conflict: true, reason: REASONS.DISPATCH_KEY_MISMATCH, dispatch: null };
    }
    return { conflict: false, reason: '', dispatch: byDid || byIdem || null };
  }

  function findExistingReceipt(r) {
    const s = scopeKey(r);
    const hits = new Map();
    const addHit = (key) => {
      if (!key) return;
      const rec = receipts.get(key);
      if (rec) hits.set(rec.key, rec);
    };
    if (r.receiptId) addHit(receiptByRid.get(`${s}\0${r.receiptId}`));
    if (r.messageId) addHit(receiptByMid.get(`${s}\0${r.messageId}`));
    if (r.dispatchId) addHit(receiptByDid.get(r.dispatchId));
    if (r.idempotencyKey) addHit(receiptByIdem.get(r.idempotencyKey));
    if (hits.size > 1) {
      return { conflict: true, reason: REASONS.DUPLICATE_METADATA_MISMATCH, record: null };
    }
    if (hits.size === 1) {
      return { conflict: false, reason: '', record: hits.values().next().value };
    }
    return { conflict: false, reason: '', record: null };
  }

  function applyAttributionToTurn(turn, receipt, dispatch, receiptIdToken) {
    const anomalies = [];
    if (turn.endedAt !== null && receipt.observedAt > turn.endedAt) {
      anomalies.push(ANOMALIES.LATE_RECEIPT);
    }
    if (turn.originRestartId !== cfg.restartId) {
      anomalies.push(ANOMALIES.CROSS_RESTART_ATTRIBUTED);
    }
    if (turn.state === TURN_STATES.SILENT) {
      anomalies.push(ANOMALIES.RECEIPT_FOR_SILENT_TURN);
    } else if (UNEXPECTED_DELIVERY_TURN_STATES.has(turn.state)) {
      anomalies.push(ANOMALIES.RECEIPT_AFTER_TERMINAL_STATE);
    }

    if (dispatch) {
      if (STATUS_RANK[receipt.status] >= STATUS_RANK[dispatch.status]) {
        dispatch.status = receipt.status;
      }
      if (receipt.messageId && !dispatch.messageId) {
        dispatch.messageId = receipt.messageId;
      }
      if (!dispatch.turnId) {
        dispatch.turnId = turn.turnId;
      }
    }

    const tokenKey = receiptIdToken || receipt.messageId || receipt.receiptId || receipt.dispatchId || receipt.idempotencyKey;
    if (receipt.status === RECEIPT_STATUSES.CONFIRMED) {
      if (tokenKey) turn.receiptKeys.add(tokenKey);
      turn.deliveryStatus = DELIVERY_STATES.CONFIRMED;
      turn.confirmedAt = turn.confirmedAt === null
        ? receipt.observedAt
        : Math.min(turn.confirmedAt, receipt.observedAt);
    } else if (receipt.status === RECEIPT_STATUSES.FAILED) {
      if (tokenKey) turn.failedReceiptKeys.add(tokenKey);
      if (turn.deliveryStatus !== DELIVERY_STATES.CONFIRMED) {
        turn.deliveryStatus = DELIVERY_STATES.FAILED;
      }
    } else if (receipt.status === RECEIPT_STATUSES.UNKNOWN || receipt.status === RECEIPT_STATUSES.PENDING) {
      if (turn.deliveryStatus === DELIVERY_STATES.NONE) {
        turn.deliveryStatus = DELIVERY_STATES.UNKNOWN;
      }
    }

    return anomalies;
  }

  function evaluateReceipt(r) {
    // 1. Resolve explicit dispatch (dispatchId / idempotencyKey)
    const dispLookup = lookupDispatch(r.dispatchId, r.idempotencyKey);
    if (dispLookup.conflict) {
      return { outcome: OUTCOMES.CONFLICT, reason: dispLookup.reason, turn: null, dispatch: null, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
    }
    const disp = dispLookup.dispatch;

    // Cross-check dispatch against receipt scope/turn/session/messageId
    if (disp) {
      if (!sameScope(disp, r)) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.DISPATCH_SCOPE_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
      if (r.turnId && disp.turnId && r.turnId !== disp.turnId) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.DISPATCH_TURN_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
      if (r.sessionId && disp.sessionId && r.sessionId !== disp.sessionId) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.DISPATCH_SESSION_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
      if (r.messageId && disp.messageId && r.messageId !== disp.messageId) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.DISPATCH_MESSAGE_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
    }

    // 2. Explicit turnId check (fail-closed on conflict or unknown)
    const targetTurnId = r.turnId || disp?.turnId || '';
    if (targetTurnId) {
      const turn = turns.get(targetTurnId);
      if (!turn) {
        if (r.turnId && hasConflictingScopePrefix(r.turnId, r)) {
          return { outcome: OUTCOMES.CONFLICT, reason: REASONS.TURN_SCOPE_PREFIX_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
        }
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: disp && !r.turnId ? REASONS.DISPATCH_TURN_UNLOADED : REASONS.UNKNOWN_TURN_ID,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [targetTurnId],
        };
      }
      if (!sameScope(turn, r)) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.TURN_SCOPE_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
      const effectiveSid = r.sessionId || disp?.sessionId || '';
      if (effectiveSid && turn.sessionId && effectiveSid !== turn.sessionId) {
        return { outcome: OUTCOMES.CONFLICT, reason: REASONS.TURN_SESSION_MISMATCH, turn: null, dispatch: disp, evidence: '', confidence: CONFIDENCE.NONE, candidates: [] };
      }
      if (r.observedAt < turn.startedAt - cfg.clockSkewMs) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.TIMESTAMP_BEFORE_TURN_START,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [turn.turnId],
        };
      }
      const evidence = (r.turnId && disp)
        ? EVIDENCE.EXPLICIT_TURN_AND_DISPATCH
        : disp
          ? EVIDENCE.EXPLICIT_DISPATCH
          : EVIDENCE.EXPLICIT_TURN;
      return {
        outcome: OUTCOMES.ATTRIBUTED,
        reason: '',
        turn,
        dispatch: disp,
        evidence,
        confidence: CONFIDENCE.HIGH,
        candidates: [turn.turnId],
      };
    }

    // Explicit dispatchId provided, but not registered in dispatch table and no turnId -> do NOT guess!
    if (r.dispatchId && !disp) {
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.UNKNOWN_DISPATCH_ID,
        turn: null,
        dispatch: null,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: [],
      };
    }

    // Effective fields inherited from an unlinked dispatch (if dispatch existed without turnId)
    const effSid = r.sessionId || disp?.sessionId || '';
    const effReplyTo = r.replyToEventId || disp?.replyToEventId || '';
    const effDispatchedAt = r.dispatchedAt ?? disp?.dispatchedAt ?? null;
    const refTime = effDispatchedAt ?? r.observedAt;

    // All scope-compatible turns started on or before refTime (+ skew)
    const scopeTurns = [];
    for (const t of turns.values()) {
      if (sameScope(t, r) && t.startedAt <= refTime + cfg.clockSkewMs) {
        scopeTurns.push(t);
      }
    }
    scopeTurns.sort((a, b) => b.ordinal - a.ordinal);

    // 3. Explicit replyToEventId match (evaluated BEFORE running turn to prevent next-turn theft!)
    if (effReplyTo) {
      const replyMatches = scopeTurns.filter((t) =>
        t.inboundEventId === effReplyTo && (!effSid || !t.sessionId || t.sessionId === effSid),
      );
      if (replyMatches.length === 1) {
        const match = replyMatches[0];
        if (r.observedAt < match.startedAt - cfg.clockSkewMs) {
          return {
            outcome: OUTCOMES.NEEDS_REVIEW,
            reason: REASONS.TIMESTAMP_BEFORE_TURN_START,
            turn: null,
            dispatch: disp,
            evidence: '',
            confidence: CONFIDENCE.NONE,
            candidates: [match.turnId],
          };
        }
        return {
          outcome: OUTCOMES.ATTRIBUTED,
          reason: '',
          turn: match,
          dispatch: disp,
          evidence: EVIDENCE.EXPLICIT_REPLY_TO,
          confidence: CONFIDENCE.HIGH,
          candidates: [match.turnId],
        };
      }
      if (replyMatches.length > 1) {
        if (effDispatchedAt !== null) {
          const exactPinned = replyMatches.filter((t) =>
            effDispatchedAt >= t.startedAt
            && (t.endedAt === null || effDispatchedAt <= t.endedAt),
          );
          const timePinned = exactPinned.length > 0
            ? exactPinned
            : replyMatches.filter((t) =>
              effDispatchedAt >= t.startedAt - cfg.clockSkewMs
              && (t.endedAt === null || effDispatchedAt <= t.endedAt + cfg.clockSkewMs),
            );
          if (timePinned.length === 1) {
            return {
              outcome: OUTCOMES.ATTRIBUTED,
              reason: '',
              turn: timePinned[0],
              dispatch: disp,
              evidence: EVIDENCE.EXPLICIT_REPLY_TO,
              confidence: CONFIDENCE.HIGH,
              candidates: [timePinned[0].turnId],
            };
          }
        }
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.AMBIGUOUS_REPLY_TO,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: replyMatches.map((t) => t.turnId),
        };
      }
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.UNKNOWN_REPLY_TO,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: [],
      };
    }

    // Helper: identify ended predecessors that could plausibly own an untagged late receipt
    const findAmbiguousPredecessors = (pool, activeTurn) => pool.filter((t) => {
      if (t.endedAt === null || t.turnId === activeTurn.turnId) return false;
      if (hasPendingDispatchForTurn(t.turnId)) return true;
      const unconfirmed = t.deliveryStatus === DELIVERY_STATES.NONE || t.deliveryStatus === DELIVERY_STATES.DISPATCHED;
      const eligible = !UNEXPECTED_DELIVERY_TURN_STATES.has(t.state);
      const recentEnd = r.observedAt - t.endedAt >= -cfg.clockSkewMs && r.observedAt - t.endedAt <= cfg.nextTurnGuardMs;
      return unconfirmed && eligible && recentEnd;
    });

    // Helper: pin by dispatchedAt within a candidate pool (prefer exact containment before skew tolerance)
    const tryDispatchTimestampPin = (pool, evidenceKind) => {
      if (effDispatchedAt === null) return null;
      const exactCovering = pool.filter((t) =>
        effDispatchedAt >= t.startedAt
        && (t.endedAt === null || effDispatchedAt <= t.endedAt),
      );
      const covering = exactCovering.length > 0
        ? exactCovering
        : pool.filter((t) =>
          effDispatchedAt >= t.startedAt - cfg.clockSkewMs
          && (t.endedAt === null || effDispatchedAt <= t.endedAt + cfg.clockSkewMs),
        );
      if (covering.length > 1) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.AMBIGUOUS_OVERLAPPING_TURNS,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: covering.map((t) => t.turnId),
        };
      }
      if (covering.length === 1) {
        const candidate = covering[0];
        const lagOk = candidate.endedAt === null
          ? r.observedAt - candidate.startedAt <= cfg.activeTurnTtlMs
          : r.observedAt - candidate.endedAt <= cfg.dispatchedAtMaxLagMs;
        if (lagOk) {
          return {
            outcome: OUTCOMES.ATTRIBUTED,
            reason: '',
            turn: candidate,
            dispatch: disp,
            evidence: evidenceKind,
            confidence: CONFIDENCE.MEDIUM,
            candidates: [candidate.turnId],
          };
        }
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.DISPATCH_TIMESTAMP_OUT_OF_RANGE,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [candidate.turnId],
        };
      }
      return null;
    };

    // 4. Explicit sessionId scoped resolution
    if (effSid) {
      const sessionTurns = scopeTurns.filter((t) => t.sessionId === effSid);
      if (sessionTurns.length === 0) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.SESSION_NO_MATCHING_TURN,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [],
        };
      }

      const pinned = tryDispatchTimestampPin(sessionTurns, EVIDENCE.SESSION_DISPATCH_TIMESTAMP);
      if (pinned) return pinned;

      const activeInSession = sessionTurns.filter((t) => t.endedAt === null);
      if (activeInSession.length > 1) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.AMBIGUOUS_OVERLAPPING_TURNS,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: activeInSession.map((t) => t.turnId),
        };
      }
      if (activeInSession.length === 1) {
        const act = activeInSession[0];
        if (r.observedAt - act.startedAt > cfg.activeTurnTtlMs) {
          return {
            outcome: OUTCOMES.NEEDS_REVIEW,
            reason: REASONS.ACTIVE_TURN_EXPIRED,
            turn: null,
            dispatch: disp,
            evidence: '',
            confidence: CONFIDENCE.NONE,
            candidates: [act.turnId],
          };
        }
        const preds = findAmbiguousPredecessors(sessionTurns, act);
        if (preds.length > 0) {
          return {
            outcome: OUTCOMES.NEEDS_REVIEW,
            reason: REASONS.AMBIGUOUS_NEXT_TURN_STARTED,
            turn: null,
            dispatch: disp,
            evidence: '',
            confidence: CONFIDENCE.NONE,
            candidates: [...preds.map((p) => p.turnId), act.turnId],
          };
        }
        return {
          outcome: OUTCOMES.ATTRIBUTED,
          reason: '',
          turn: act,
          dispatch: disp,
          evidence: EVIDENCE.SESSION_ACTIVE_TURN,
          confidence: CONFIDENCE.MEDIUM,
          candidates: [act.turnId],
        };
      }

      // All turns in this session have ended -> check bounded post-end window
      const recentSessionEnded = sessionTurns.filter((t) =>
        t.endedAt !== null
        && r.observedAt - t.endedAt >= -cfg.clockSkewMs
        && r.observedAt - t.endedAt <= cfg.sessionPostEndMaxMs
        && (GRACE_ELIGIBLE_STATES.has(t.state) || t.deliveryStatus === DELIVERY_STATES.CONFIRMED || hasPendingDispatchForTurn(t.turnId)),
      );
      if (recentSessionEnded.length === 1) {
        return {
          outcome: OUTCOMES.ATTRIBUTED,
          reason: '',
          turn: recentSessionEnded[0],
          dispatch: disp,
          evidence: EVIDENCE.SESSION_UNIQUE_RECENT_TURN,
          confidence: CONFIDENCE.MEDIUM,
          candidates: [recentSessionEnded[0].turnId],
        };
      }
      if (recentSessionEnded.length > 1) {
        const unconfirmedOrPending = recentSessionEnded.filter((t) =>
          t.deliveryStatus === DELIVERY_STATES.NONE
          || t.deliveryStatus === DELIVERY_STATES.DISPATCHED
          || hasPendingDispatchForTurn(t.turnId),
        );
        if (unconfirmedOrPending.length === 1 && unconfirmedOrPending[0].turnId === recentSessionEnded[0].turnId) {
          return {
            outcome: OUTCOMES.ATTRIBUTED,
            reason: '',
            turn: unconfirmedOrPending[0],
            dispatch: disp,
            evidence: EVIDENCE.SESSION_UNIQUE_RECENT_TURN,
            confidence: CONFIDENCE.MEDIUM,
            candidates: [unconfirmedOrPending[0].turnId],
          };
        }
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.AMBIGUOUS_MULTIPLE_TURNS_IN_SESSION,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: recentSessionEnded.map((t) => t.turnId),
        };
      }

      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.SESSION_WINDOW_EXPIRED,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: sessionTurns.slice(0, 3).map((t) => t.turnId),
      };
    }

    // 5. Conversation-only fallback (no turnId, no dispatchId, no replyToEventId, no sessionId)
    if (scopeTurns.length === 0) {
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.NO_CANDIDATE_TURN,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: [],
      };
    }

    const convPinned = tryDispatchTimestampPin(scopeTurns, EVIDENCE.CONVERSATION_DISPATCH_TIMESTAMP);
    if (convPinned) return convPinned;

    // Without explicit evidence, refuse to blindly guess across a process restart boundary
    const sameRestartTurns = scopeTurns.filter((t) => t.originRestartId === cfg.restartId);
    if (sameRestartTurns.length === 0) {
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.RESTART_BARRIER_WITHOUT_EXPLICIT_EVIDENCE,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: scopeTurns.slice(0, 3).map((t) => t.turnId),
      };
    }

    const activeInScope = sameRestartTurns.filter((t) => t.endedAt === null);
    if (activeInScope.length > 1) {
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.AMBIGUOUS_OVERLAPPING_TURNS,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: activeInScope.map((t) => t.turnId),
      };
    }
    if (activeInScope.length === 1) {
      const act = activeInScope[0];
      if (r.observedAt - act.startedAt > cfg.activeTurnTtlMs) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.ACTIVE_TURN_EXPIRED,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [act.turnId],
        };
      }
      // Check predecessors across ALL scope turns (even pre-restart!) to avoid stealing a pre-restart unconfirmed turn's receipt
      const preds = findAmbiguousPredecessors(scopeTurns, act);
      if (preds.length > 0) {
        return {
          outcome: OUTCOMES.NEEDS_REVIEW,
          reason: REASONS.AMBIGUOUS_NEXT_TURN_STARTED,
          turn: null,
          dispatch: disp,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          candidates: [...preds.map((p) => p.turnId), act.turnId],
        };
      }
      return {
        outcome: OUTCOMES.ATTRIBUTED,
        reason: '',
        turn: act,
        dispatch: disp,
        evidence: EVIDENCE.CONVERSATION_ACTIVE_TURN,
        confidence: CONFIDENCE.MEDIUM,
        candidates: [act.turnId],
      };
    }

    // No active turn: strictly narrow grace window (default 3s), never blindly extended!
    const graceCandidates = sameRestartTurns.filter((t) =>
      t.endedAt !== null
      && r.observedAt - t.endedAt >= -cfg.clockSkewMs
      && r.observedAt - t.endedAt <= cfg.fallbackGraceMs
      && (GRACE_ELIGIBLE_STATES.has(t.state) || t.deliveryStatus === DELIVERY_STATES.CONFIRMED),
    );
    const competingUnconfirmed = scopeTurns.filter((t) =>
      t.endedAt !== null
      && (hasPendingDispatchForTurn(t.turnId)
        || ((t.deliveryStatus === DELIVERY_STATES.NONE || t.deliveryStatus === DELIVERY_STATES.DISPATCHED)
          && !UNEXPECTED_DELIVERY_TURN_STATES.has(t.state)
          && r.observedAt - t.endedAt >= -cfg.clockSkewMs
          && r.observedAt - t.endedAt <= cfg.nextTurnGuardMs)),
    );

    if (graceCandidates.length === 1) {
      const winner = graceCandidates[0];
      const others = competingUnconfirmed.filter((t) => t.turnId !== winner.turnId);
      if (others.length === 0) {
        return {
          outcome: OUTCOMES.ATTRIBUTED,
          reason: '',
          turn: winner,
          dispatch: disp,
          evidence: EVIDENCE.CONVERSATION_GRACE_FALLBACK,
          confidence: CONFIDENCE.LOW,
          candidates: [winner.turnId],
        };
      }
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.AMBIGUOUS_RECENT_TURNS,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: [winner.turnId, ...others.map((t) => t.turnId)],
      };
    }

    if (graceCandidates.length > 1) {
      return {
        outcome: OUTCOMES.NEEDS_REVIEW,
        reason: REASONS.AMBIGUOUS_RECENT_TURNS,
        turn: null,
        dispatch: disp,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        candidates: graceCandidates.map((t) => t.turnId),
      };
    }

    return {
      outcome: OUTCOMES.NEEDS_REVIEW,
      reason: REASONS.INSUFFICIENT_EVIDENCE_AFTER_TURN_END,
      turn: null,
      dispatch: disp,
      evidence: '',
      confidence: CONFIDENCE.NONE,
      candidates: scopeTurns.slice(0, 3).map((t) => t.turnId),
    };
  }

  function reconcile(atTime) {
    const ts = currentTime(atTime);
    const resolved = [];
    for (const [key, entry] of [...pendingReview.entries()]) {
      if (ts - entry.queuedAt > cfg.pendingReviewTtlMs) {
        pendingReview.delete(key);
        counters.evictedPendingReview += 1;
        continue;
      }
      if (!RECONCILABLE_REASONS.has(entry.reason)) continue;
      const evalRes = evaluateReceipt(entry.receipt);
      if (evalRes.outcome === OUTCOMES.ATTRIBUTED) {
        pendingReview.delete(key);
        const anomalies = applyAttributionToTurn(evalRes.turn, entry.receipt, evalRes.dispatch, entry.receipt.messageId || entry.receipt.receiptId || entry.receipt.dispatchId);
        anomalies.push(ANOMALIES.RECONCILED_OUT_OF_ORDER);
        const stored = receipts.get(key);
        if (stored) {
          stored.turnId = evalRes.turn.turnId;
          stored.sessionId = stored.sessionId || evalRes.turn.sessionId;
          if (evalRes.dispatch?.dispatchId && !stored.dispatchId) stored.dispatchId = evalRes.dispatch.dispatchId;
          if (evalRes.dispatch?.idempotencyKey && !stored.idempotencyKey) stored.idempotencyKey = evalRes.dispatch.idempotencyKey;
          stored.outcome = OUTCOMES.ATTRIBUTED;
          stored.evidence = evalRes.evidence;
          stored.reason = '';
          indexReceipt(stored);
        }
        counters.reconciled += 1;
        counters.attributed += 1;
        if (evalRes.turn.endedAt !== null && entry.receipt.observedAt > evalRes.turn.endedAt) {
          counters.lateAttributed += 1;
        }
        bump(counters.byEvidence, evalRes.evidence);
        const lateMs = evalRes.turn.endedAt !== null && entry.receipt.observedAt > evalRes.turn.endedAt
          ? entry.receipt.observedAt - evalRes.turn.endedAt
          : 0;
        resolved.push(Object.freeze({
          key,
          outcome: OUTCOMES.ATTRIBUTED,
          turnId: evalRes.turn.turnId,
          sessionId: evalRes.turn.sessionId || entry.receipt.sessionId,
          dispatchId: evalRes.dispatch?.dispatchId || entry.receipt.dispatchId,
          evidence: evalRes.evidence,
          confidence: evalRes.confidence,
          status: entry.receipt.status,
          lateMs,
          anomalies: Object.freeze(anomalies),
        }));
      } else if (evalRes.outcome === OUTCOMES.CONFLICT) {
        pendingReview.delete(key);
        const stored = receipts.get(key);
        if (stored) {
          stored.outcome = OUTCOMES.CONFLICT;
          stored.reason = evalRes.reason;
        }
        counters.conflicts += 1;
        bump(counters.byReason, evalRes.reason);
        resolved.push(Object.freeze({
          key,
          outcome: OUTCOMES.CONFLICT,
          turnId: null,
          sessionId: '',
          dispatchId: entry.receipt.dispatchId,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          reason: evalRes.reason,
          status: entry.receipt.status,
          lateMs: 0,
          anomalies: Object.freeze([ANOMALIES.RECONCILED_OUT_OF_ORDER]),
        }));
      }
    }
    return resolved;
  }

  function registerTurn(input) {
    assertPlainObject(input, 'invalid_turn');
    const scope = validateScope({
      platform: input.platform,
      conversationId: input.conversationId,
      accountId: input.accountId,
    });
    const turnId = validateId(input.turnId, 'invalid_turn_id');
    const sessionId = optionalId(input.sessionId, 'invalid_session_id');
    const inboundEventId = optionalId(input.inboundEventId, 'invalid_inbound_event_id');
    const startedAt = currentTime(input.startedAt);
    const adoptedAt = optionalTime(input.adoptedAt, 'invalid_time');
    const endedAt = optionalTime(input.endedAt, 'invalid_time');
    if (endedAt !== null && endedAt < startedAt) fail('invalid_time_range');
    const state = validateTurnState(
      input.state,
      endedAt !== null ? TURN_STATES.COMPLETED : adoptedAt !== null ? TURN_STATES.ACTIVE : TURN_STATES.PREPARED,
    );

    const existing = turns.get(turnId);
    if (existing) {
      if (!sameScope(existing, scope)) fail('turn_scope_conflict');
      if (sessionId && existing.sessionId && sessionId !== existing.sessionId) fail('turn_session_conflict');
      if (inboundEventId && existing.inboundEventId && inboundEventId !== existing.inboundEventId) fail('turn_event_conflict');
      if (sessionId && !existing.sessionId) existing.sessionId = sessionId;
      if (inboundEventId && !existing.inboundEventId) existing.inboundEventId = inboundEventId;
      if (adoptedAt !== null && existing.adoptedAt === null) existing.adoptedAt = adoptedAt;
      if (endedAt !== null && existing.endedAt === null) existing.endedAt = endedAt;
      if (state && existing.state === TURN_STATES.PREPARED) existing.state = state;
      const reconciled = cfg.autoReconcile ? reconcile(startedAt) : [];
      return Object.freeze({ ok: true, duplicate: true, turn: makeTurnView(existing), reconciled });
    }

    const turn = {
      turnId,
      platform: scope.platform,
      conversationId: scope.conversationId,
      accountId: scope.accountId,
      sessionId,
      inboundEventId,
      startedAt,
      adoptedAt,
      endedAt,
      state,
      deliveryStatus: DELIVERY_STATES.NONE,
      confirmedAt: null,
      firstDispatchedAt: null,
      receiptKeys: new Set(),
      failedReceiptKeys: new Set(),
      ordinal: nextOrdinal++,
      originRestartId: cfg.restartId,
    };
    turns.set(turnId, turn);
    counters.turnsRegistered += 1;
    evictTurnsIfNeeded();

    const reconciled = cfg.autoReconcile ? reconcile(startedAt) : [];
    return Object.freeze({ ok: true, duplicate: false, turn: makeTurnView(turn), reconciled });
  }

  function adoptTurn(turnId, { adoptedAt, sessionId = '' } = {}) {
    const id = validateId(turnId, 'invalid_turn_id');
    const turn = turns.get(id);
    if (!turn) return Object.freeze({ ok: false, reason: REASONS.UNKNOWN_TURN_ID, turn: null });
    const sid = optionalId(sessionId, 'invalid_session_id');
    if (sid && turn.sessionId && sid !== turn.sessionId) {
      return Object.freeze({ ok: false, reason: REASONS.TURN_SESSION_MISMATCH, turn: makeTurnView(turn) });
    }
    if (sid && !turn.sessionId) turn.sessionId = sid;
    if (turn.adoptedAt === null) turn.adoptedAt = currentTime(adoptedAt);
    if (turn.endedAt === null && turn.state === TURN_STATES.PREPARED) {
      turn.state = TURN_STATES.ACTIVE;
    }
    return Object.freeze({ ok: true, turn: makeTurnView(turn) });
  }

  function endTurn(turnId, { endedAt, state = TURN_STATES.COMPLETED } = {}) {
    const id = validateId(turnId, 'invalid_turn_id');
    const turn = turns.get(id);
    if (!turn) return Object.freeze({ ok: false, reason: REASONS.UNKNOWN_TURN_ID, turn: null });
    const nextState = validateTurnState(state, TURN_STATES.COMPLETED);
    if (!TERMINAL_TURN_STATES.has(nextState)) fail('invalid_terminal_turn_state');
    if (turn.endedAt !== null) {
      return Object.freeze({ ok: true, duplicate: true, turn: makeTurnView(turn) });
    }
    const nextEndedAt = currentTime(endedAt);
    if (nextEndedAt < turn.startedAt) fail('invalid_time_range');
    turn.endedAt = nextEndedAt;
    turn.state = nextState;
    return Object.freeze({ ok: true, duplicate: false, turn: makeTurnView(turn) });
  }

  function registerDispatch(input) {
    assertPlainObject(input, 'invalid_dispatch');
    const scope = validateScope({
      platform: input.platform,
      conversationId: input.conversationId,
      accountId: input.accountId,
    });
    const dispatchId = validateId(input.dispatchId, 'invalid_dispatch_id');
    const idempotencyKey = optionalId(input.idempotencyKey, 'invalid_idempotency_key');
    const turnId = optionalId(input.turnId, 'invalid_turn_id');
    const sessionId = optionalId(input.sessionId, 'invalid_session_id');
    const replyToEventId = optionalId(input.replyToEventId, 'invalid_reply_to_event_id');
    const dispatchedAt = currentTime(input.dispatchedAt);

    if (turnId) {
      const knownTurn = turns.get(turnId);
      if (knownTurn) {
        if (!sameScope(knownTurn, scope)) fail('dispatch_turn_scope_conflict');
        if (sessionId && knownTurn.sessionId && sessionId !== knownTurn.sessionId) fail('dispatch_turn_session_conflict');
      }
    }

    const existing = dispatches.get(dispatchId);
    if (existing) {
      if (!sameScope(existing, scope)) fail('dispatch_scope_conflict');
      if (turnId && existing.turnId && turnId !== existing.turnId) fail('dispatch_turn_conflict');
      if (idempotencyKey && existing.idempotencyKey && idempotencyKey !== existing.idempotencyKey) {
        fail('dispatch_idempotency_conflict');
      }
      const reconciled = cfg.autoReconcile ? reconcile(dispatchedAt) : [];
      return Object.freeze({ ok: true, duplicate: true, dispatch: makeDispatchView(existing), reconciled });
    }

    if (idempotencyKey && dispatchByIdem.has(idempotencyKey)) {
      const otherId = dispatchByIdem.get(idempotencyKey);
      if (otherId !== dispatchId) fail('dispatch_idempotency_conflict');
    }

    const knownTurn = turnId ? turns.get(turnId) : null;
    const resolvedSid = sessionId || knownTurn?.sessionId || '';

    const disp = {
      dispatchId,
      idempotencyKey,
      turnId,
      platform: scope.platform,
      conversationId: scope.conversationId,
      accountId: scope.accountId,
      sessionId: resolvedSid,
      replyToEventId,
      dispatchedAt,
      status: RECEIPT_STATUSES.PENDING,
      messageId: '',
      originRestartId: cfg.restartId,
    };

    dispatches.set(dispatchId, disp);
    if (idempotencyKey) dispatchByIdem.set(idempotencyKey, dispatchId);
    counters.dispatchesRegistered += 1;

    if (knownTurn) {
      if (knownTurn.firstDispatchedAt === null || dispatchedAt < knownTurn.firstDispatchedAt) {
        knownTurn.firstDispatchedAt = dispatchedAt;
      }
      if (knownTurn.deliveryStatus === DELIVERY_STATES.NONE) {
        knownTurn.deliveryStatus = DELIVERY_STATES.DISPATCHED;
      }
    }

    evictDispatchesIfNeeded();
    const reconciled = cfg.autoReconcile ? reconcile(dispatchedAt) : [];
    return Object.freeze({ ok: true, duplicate: false, dispatch: makeDispatchView(disp), reconciled });
  }

  function recordReceipt(input) {
    assertPlainObject(input, 'invalid_receipt');
    const scope = validateScope({
      platform: input.platform,
      conversationId: input.conversationId,
      accountId: input.accountId,
    });
    const receipt = {
      receiptId: optionalId(input.receiptId, 'invalid_receipt_id'),
      messageId: optionalId(input.messageId, 'invalid_message_id'),
      dispatchId: optionalId(input.dispatchId, 'invalid_dispatch_id'),
      idempotencyKey: optionalId(input.idempotencyKey, 'invalid_idempotency_key'),
      platform: scope.platform,
      conversationId: scope.conversationId,
      accountId: scope.accountId,
      turnId: optionalId(input.turnId, 'invalid_turn_id'),
      sessionId: optionalId(input.sessionId, 'invalid_session_id'),
      replyToEventId: optionalId(input.replyToEventId, 'invalid_reply_to_event_id'),
      status: validateReceiptStatus(input.status),
      dispatchedAt: optionalTime(input.dispatchedAt, 'invalid_time'),
      observedAt: currentTime(input.observedAt),
    };

    counters.receiptsProcessed += 1;

    // Step 0: Check existing receipt (idempotency, conflict, or monotonic upgrade)
    const dup = findExistingReceipt(receipt);
    if (dup.conflict) {
      counters.conflicts += 1;
      bump(counters.byReason, dup.reason);
      return Object.freeze({
        outcome: OUTCOMES.CONFLICT,
        duplicate: false,
        downgradeIgnored: false,
        turnId: null,
        sessionId: '',
        dispatchId: receipt.dispatchId,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        reason: dup.reason,
        status: receipt.status,
        lateMs: 0,
        candidates: Object.freeze([]),
        anomalies: Object.freeze([]),
      });
    }

    if (dup.record) {
      const prev = dup.record;
      // Verify scope & metadata consistency against previous stored receipt
      if (!sameScope(prev, receipt)) {
        counters.conflicts += 1;
        bump(counters.byReason, REASONS.DISPATCH_SCOPE_MISMATCH);
        return Object.freeze({
          outcome: OUTCOMES.CONFLICT,
          duplicate: false,
          downgradeIgnored: false,
          turnId: null,
          sessionId: '',
          dispatchId: receipt.dispatchId,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          reason: REASONS.DISPATCH_SCOPE_MISMATCH,
          status: receipt.status,
          lateMs: 0,
          candidates: Object.freeze([]),
          anomalies: Object.freeze([]),
        });
      }
      if (receipt.turnId && prev.turnId && receipt.turnId !== prev.turnId) {
        counters.conflicts += 1;
        bump(counters.byReason, REASONS.DUPLICATE_TURN_MISMATCH);
        return Object.freeze({
          outcome: OUTCOMES.CONFLICT,
          duplicate: false,
          downgradeIgnored: false,
          turnId: null,
          sessionId: '',
          dispatchId: receipt.dispatchId,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          reason: REASONS.DUPLICATE_TURN_MISMATCH,
          status: receipt.status,
          lateMs: 0,
          candidates: Object.freeze([]),
          anomalies: Object.freeze([]),
        });
      }
      if (
        (receipt.sessionId && prev.sessionId && receipt.sessionId !== prev.sessionId)
        || (receipt.dispatchId && prev.dispatchId && receipt.dispatchId !== prev.dispatchId)
        || (receipt.messageId && prev.messageId && receipt.messageId !== prev.messageId)
      ) {
        counters.conflicts += 1;
        bump(counters.byReason, REASONS.DUPLICATE_METADATA_MISMATCH);
        return Object.freeze({
          outcome: OUTCOMES.CONFLICT,
          duplicate: false,
          downgradeIgnored: false,
          turnId: null,
          sessionId: '',
          dispatchId: receipt.dispatchId,
          evidence: '',
          confidence: CONFIDENCE.NONE,
          reason: REASONS.DUPLICATE_METADATA_MISMATCH,
          status: receipt.status,
          lateMs: 0,
          candidates: Object.freeze([]),
          anomalies: Object.freeze([]),
        });
      }

      const prevRank = STATUS_RANK[prev.status];
      const nextRank = STATUS_RANK[receipt.status];

      // Out-of-order downgrade attempt (e.g. failed/unknown after confirmed) -> ignore safely
      if (nextRank < prevRank) {
        counters.duplicates += 1;
        counters.downgradesIgnored += 1;
        bump(counters.byReason, REASONS.DOWNGRADE_IGNORED);
        return Object.freeze({
          outcome: OUTCOMES.DUPLICATE,
          duplicate: true,
          downgradeIgnored: true,
          turnId: prev.turnId || null,
          sessionId: prev.sessionId,
          dispatchId: prev.dispatchId,
          evidence: prev.evidence,
          confidence: prev.turnId ? CONFIDENCE.HIGH : CONFIDENCE.NONE,
          reason: REASONS.DOWNGRADE_IGNORED,
          status: prev.status,
          resolvedOutcome: prev.outcome,
          lateMs: 0,
          candidates: Object.freeze(prev.turnId ? [prev.turnId] : []),
          anomalies: Object.freeze([]),
        });
      }

      // Monotonic status upgrade (e.g. pending/unknown/failed -> confirmed) on an attributed receipt
      if (nextRank > prevRank && prev.outcome === OUTCOMES.ATTRIBUTED && prev.turnId) {
        const turn = turns.get(prev.turnId);
        const disp = prev.dispatchId ? (dispatches.get(prev.dispatchId) ?? null) : null;
        const oldStatus = prev.status;
        prev.status = receipt.status;
        if (receipt.messageId && !prev.messageId) prev.messageId = receipt.messageId;
        if (receipt.receiptId && !prev.receiptId) prev.receiptId = receipt.receiptId;
        if (receipt.dispatchId && !prev.dispatchId) prev.dispatchId = receipt.dispatchId;
        if (receipt.idempotencyKey && !prev.idempotencyKey) prev.idempotencyKey = receipt.idempotencyKey;
        indexReceipt(prev);

        const anomalies = turn
          ? applyAttributionToTurn(turn, receipt, disp, prev.messageId || prev.receiptId || prev.dispatchId)
          : [];
        anomalies.push(oldStatus === RECEIPT_STATUSES.FAILED ? ANOMALIES.UPGRADED_FROM_FAILED : ANOMALIES.UPGRADED_FROM_UNKNOWN);
        counters.upgradesApplied += 1;
        const lateMs = turn && turn.endedAt !== null && receipt.observedAt > turn.endedAt
          ? receipt.observedAt - turn.endedAt
          : 0;
        return Object.freeze({
          outcome: OUTCOMES.ATTRIBUTED,
          duplicate: false,
          downgradeIgnored: false,
          upgradedFrom: oldStatus,
          turnId: prev.turnId,
          sessionId: prev.sessionId,
          dispatchId: prev.dispatchId,
          evidence: prev.evidence,
          confidence: CONFIDENCE.HIGH,
          reason: '',
          status: prev.status,
          lateMs,
          candidates: Object.freeze([prev.turnId]),
          anomalies: Object.freeze(anomalies),
        });
      }

      // Enriched re-submission of a previously needs_review receipt (e.g. webhook later supplies turnId/dispatchId or higher status)
      if (prev.outcome === OUTCOMES.NEEDS_REVIEW) {
        const pendingEntry = pendingReview.get(prev.key);
        const hasNewEvidence = Boolean(
          (receipt.turnId && !prev.turnId)
          || (receipt.dispatchId && !prev.dispatchId)
          || (receipt.idempotencyKey && !prev.idempotencyKey)
          || (receipt.sessionId && !prev.sessionId)
          || (receipt.replyToEventId && !(pendingEntry?.receipt?.replyToEventId))
          || (receipt.dispatchedAt !== null && pendingEntry?.receipt?.dispatchedAt === null)
          || nextRank > prevRank,
        );
        if (hasNewEvidence) {
          const merged = {
            receiptId: prev.receiptId || receipt.receiptId,
            messageId: prev.messageId || receipt.messageId,
            dispatchId: prev.dispatchId || receipt.dispatchId,
            idempotencyKey: prev.idempotencyKey || receipt.idempotencyKey,
            platform: prev.platform,
            conversationId: prev.conversationId,
            accountId: prev.accountId || receipt.accountId,
            turnId: prev.turnId || receipt.turnId,
            sessionId: prev.sessionId || receipt.sessionId,
            replyToEventId: (pendingEntry?.receipt?.replyToEventId) || receipt.replyToEventId,
            status: nextRank > prevRank ? receipt.status : prev.status,
            dispatchedAt: pendingEntry?.receipt?.dispatchedAt ?? receipt.dispatchedAt,
            observedAt: Math.max(prev.observedAt, receipt.observedAt),
          };
          const reEval = evaluateReceipt(merged);
          if (reEval.outcome === OUTCOMES.CONFLICT) {
            counters.conflicts += 1;
            bump(counters.byReason, reEval.reason);
            return Object.freeze({
              outcome: OUTCOMES.CONFLICT,
              duplicate: false,
              downgradeIgnored: false,
              turnId: null,
              sessionId: '',
              dispatchId: merged.dispatchId,
              evidence: '',
              confidence: CONFIDENCE.NONE,
              reason: reEval.reason,
              status: merged.status,
              lateMs: 0,
              candidates: Object.freeze(reEval.candidates),
              anomalies: Object.freeze([]),
            });
          }
          if (reEval.outcome === OUTCOMES.ATTRIBUTED) {
            pendingReview.delete(prev.key);
            const oldStatus = prev.status;
            prev.receiptId = merged.receiptId;
            prev.messageId = merged.messageId;
            prev.dispatchId = reEval.dispatch?.dispatchId || merged.dispatchId;
            prev.idempotencyKey = reEval.dispatch?.idempotencyKey || merged.idempotencyKey;
            prev.accountId = merged.accountId || reEval.turn.accountId;
            prev.sessionId = merged.sessionId || reEval.turn.sessionId;
            prev.turnId = reEval.turn.turnId;
            prev.status = merged.status;
            prev.outcome = OUTCOMES.ATTRIBUTED;
            prev.evidence = reEval.evidence;
            prev.reason = '';
            prev.observedAt = merged.observedAt;
            indexReceipt(prev);

            const anomalies = applyAttributionToTurn(
              reEval.turn,
              merged,
              reEval.dispatch,
              prev.messageId || prev.receiptId || prev.dispatchId || prev.idempotencyKey,
            );
            if (nextRank > prevRank) {
              anomalies.push(oldStatus === RECEIPT_STATUSES.FAILED ? ANOMALIES.UPGRADED_FROM_FAILED : ANOMALIES.UPGRADED_FROM_UNKNOWN);
              counters.upgradesApplied += 1;
            }
            counters.reconciled += 1;
            counters.attributed += 1;
            const lateMs = reEval.turn.endedAt !== null && merged.observedAt > reEval.turn.endedAt
              ? merged.observedAt - reEval.turn.endedAt
              : 0;
            if (lateMs > 0) counters.lateAttributed += 1;
            bump(counters.byEvidence, reEval.evidence);

            return Object.freeze({
              outcome: OUTCOMES.ATTRIBUTED,
              duplicate: false,
              downgradeIgnored: false,
              ...(nextRank > prevRank ? { upgradedFrom: oldStatus } : {}),
              turnId: reEval.turn.turnId,
              sessionId: prev.sessionId,
              dispatchId: prev.dispatchId,
              evidence: reEval.evidence,
              confidence: reEval.confidence,
              reason: '',
              status: prev.status,
              lateMs,
              candidates: Object.freeze([reEval.turn.turnId]),
              anomalies: Object.freeze(anomalies),
            });
          }
          // Still needs_review: update stored pending entry with merged metadata without creating a duplicate
          prev.status = merged.status;
          prev.reason = reEval.reason;
          if (merged.messageId && !prev.messageId) prev.messageId = merged.messageId;
          if (merged.dispatchId && !prev.dispatchId) prev.dispatchId = merged.dispatchId;
          if (merged.idempotencyKey && !prev.idempotencyKey) prev.idempotencyKey = merged.idempotencyKey;
          indexReceipt(prev);
          if (pendingEntry) {
            pendingEntry.receipt = merged;
            pendingEntry.reason = reEval.reason;
            pendingEntry.candidates = [...reEval.candidates];
          }
        }
      }

      // Pure idempotent duplicate
      counters.duplicates += 1;
      bump(counters.byReason, REASONS.DUPLICATE_RECEIPT);
      return Object.freeze({
        outcome: OUTCOMES.DUPLICATE,
        duplicate: true,
        downgradeIgnored: false,
        turnId: prev.turnId || null,
        sessionId: prev.sessionId,
        dispatchId: prev.dispatchId,
        evidence: prev.evidence,
        confidence: prev.turnId ? CONFIDENCE.HIGH : CONFIDENCE.NONE,
        reason: REASONS.DUPLICATE_RECEIPT,
        status: prev.status,
        resolvedOutcome: prev.outcome,
        lateMs: 0,
        candidates: Object.freeze(prev.turnId ? [prev.turnId] : []),
        anomalies: Object.freeze([]),
      });
    }

    // Step 1: Evaluate evidence hierarchy
    const evalRes = evaluateReceipt(receipt);
    const key = buildReceiptKey(receipt);

    if (evalRes.outcome === OUTCOMES.CONFLICT) {
      counters.conflicts += 1;
      bump(counters.byReason, evalRes.reason);
      return Object.freeze({
        outcome: OUTCOMES.CONFLICT,
        duplicate: false,
        downgradeIgnored: false,
        turnId: null,
        sessionId: '',
        dispatchId: evalRes.dispatch?.dispatchId || receipt.dispatchId,
        evidence: '',
        confidence: CONFIDENCE.NONE,
        reason: evalRes.reason,
        status: receipt.status,
        lateMs: 0,
        candidates: Object.freeze(evalRes.candidates),
        anomalies: Object.freeze([]),
      });
    }

    if (evalRes.outcome === OUTCOMES.ATTRIBUTED) {
      const anomalies = applyAttributionToTurn(
        evalRes.turn,
        receipt,
        evalRes.dispatch,
        receipt.messageId || receipt.receiptId || receipt.dispatchId || receipt.idempotencyKey,
      );
      const lateMs = evalRes.turn.endedAt !== null && receipt.observedAt > evalRes.turn.endedAt
        ? receipt.observedAt - evalRes.turn.endedAt
        : 0;
      const stored = {
        key,
        receiptId: receipt.receiptId,
        messageId: receipt.messageId,
        dispatchId: evalRes.dispatch?.dispatchId || receipt.dispatchId,
        idempotencyKey: evalRes.dispatch?.idempotencyKey || receipt.idempotencyKey,
        platform: receipt.platform,
        conversationId: receipt.conversationId,
        accountId: receipt.accountId || evalRes.turn.accountId,
        sessionId: receipt.sessionId || evalRes.turn.sessionId,
        turnId: evalRes.turn.turnId,
        status: receipt.status,
        outcome: OUTCOMES.ATTRIBUTED,
        evidence: evalRes.evidence,
        reason: '',
        observedAt: receipt.observedAt,
      };
      receipts.set(key, stored);
      indexReceipt(stored);
      evictReceiptsIfNeeded();

      counters.attributed += 1;
      if (lateMs > 0) counters.lateAttributed += 1;
      bump(counters.byEvidence, evalRes.evidence);

      return Object.freeze({
        outcome: OUTCOMES.ATTRIBUTED,
        duplicate: false,
        downgradeIgnored: false,
        turnId: evalRes.turn.turnId,
        sessionId: stored.sessionId,
        dispatchId: stored.dispatchId,
        evidence: evalRes.evidence,
        confidence: evalRes.confidence,
        reason: '',
        status: receipt.status,
        lateMs,
        candidates: Object.freeze([evalRes.turn.turnId]),
        anomalies: Object.freeze(anomalies),
      });
    }

    // NEEDS_REVIEW: fail-closed, never guess, store for review & optional out-of-order reconciliation
    const stored = {
      key,
      receiptId: receipt.receiptId,
      messageId: receipt.messageId,
      dispatchId: receipt.dispatchId,
      idempotencyKey: receipt.idempotencyKey,
      platform: receipt.platform,
      conversationId: receipt.conversationId,
      accountId: receipt.accountId,
      sessionId: receipt.sessionId,
      turnId: '',
      status: receipt.status,
      outcome: OUTCOMES.NEEDS_REVIEW,
      evidence: '',
      reason: evalRes.reason,
      observedAt: receipt.observedAt,
    };
    receipts.set(key, stored);
    indexReceipt(stored);
    evictReceiptsIfNeeded();

    pendingReview.set(key, {
      key,
      receipt,
      reason: evalRes.reason,
      candidates: [...evalRes.candidates],
      queuedAt: receipt.observedAt,
    });
    evictPendingReviewIfNeeded();

    counters.needsReview += 1;
    bump(counters.byReason, evalRes.reason);

    return Object.freeze({
      outcome: OUTCOMES.NEEDS_REVIEW,
      duplicate: false,
      downgradeIgnored: false,
      turnId: null,
      sessionId: receipt.sessionId,
      dispatchId: receipt.dispatchId,
      evidence: '',
      confidence: CONFIDENCE.NONE,
      reason: evalRes.reason,
      status: receipt.status,
      lateMs: 0,
      candidates: Object.freeze([...evalRes.candidates]),
      anomalies: Object.freeze([]),
    });
  }

  function sweep(atTime) {
    const ts = currentTime(atTime);
    let expiredReviews = 0;
    for (const [key, entry] of [...pendingReview.entries()]) {
      if (ts - entry.queuedAt > cfg.pendingReviewTtlMs) {
        pendingReview.delete(key);
        expiredReviews += 1;
        counters.evictedPendingReview += 1;
      }
    }
    return Object.freeze({ expiredReviews, pendingReviewCount: pendingReview.size });
  }

  function exportSnapshot(atTime) {
    return serializeSnapshot(
      { restartId: cfg.restartId, nextOrdinal, turns, dispatches, receipts, pendingReview },
      currentTime(atTime),
    );
  }

  function hydrateSnapshot(raw) {
    const parsed = parseSnapshot(raw);
    turns.clear();
    dispatches.clear();
    dispatchByIdem.clear();
    receipts.clear();
    receiptByRid.clear();
    receiptByMid.clear();
    receiptByDid.clear();
    receiptByIdem.clear();
    pendingReview.clear();

    nextOrdinal = Math.max(nextOrdinal, parsed.nextOrdinal);
    for (const t of parsed.turns) {
      turns.set(t.turnId, t);
    }
    evictTurnsIfNeeded();

    for (const d of parsed.dispatches) {
      dispatches.set(d.dispatchId, d);
      if (d.idempotencyKey) dispatchByIdem.set(d.idempotencyKey, d.dispatchId);
    }
    evictDispatchesIfNeeded();

    for (const r of parsed.receipts) {
      receipts.set(r.key, r);
      indexReceipt(r);
    }
    evictReceiptsIfNeeded();

    for (const p of parsed.pendingReview) {
      pendingReview.set(p.key, p);
    }
    evictPendingReviewIfNeeded();

    return Object.freeze({
      ok: true,
      turnsLoaded: turns.size,
      dispatchesLoaded: dispatches.size,
      receiptsLoaded: receipts.size,
      pendingReviewLoaded: pendingReview.size,
      previousRestartId: parsed.restartId,
      currentRestartId: cfg.restartId,
    });
  }

  function getTurn(turnId) {
    const t = turns.get(validateId(turnId, 'invalid_turn_id'));
    return t ? makeTurnView(t) : null;
  }

  function getDispatch(dispatchId) {
    const d = dispatches.get(validateId(dispatchId, 'invalid_dispatch_id'));
    return d ? makeDispatchView(d) : null;
  }

  function listPendingReviews() {
    return [...pendingReview.values()].map((p) => Object.freeze({
      key: p.key,
      platform: p.receipt.platform,
      conversationId: p.receipt.conversationId,
      accountId: p.receipt.accountId,
      receiptId: p.receipt.receiptId,
      messageId: p.receipt.messageId,
      dispatchId: p.receipt.dispatchId,
      turnId: p.receipt.turnId,
      sessionId: p.receipt.sessionId,
      status: p.receipt.status,
      reason: p.reason,
      candidates: Object.freeze([...p.candidates]),
      queuedAt: p.queuedAt,
    }));
  }

  /**
   * Projects current scalar state into records compatible with
   * bridge/src/delivery-audit.mjs `auditDeliveryRecords()` without text or secrets.
   */
  function toDeliveryAuditInput() {
    const statusLabel = (t) => {
      if (t.deliveryStatus === DELIVERY_STATES.CONFIRMED) return '已回复';
      if (t.deliveryStatus === DELIVERY_STATES.FAILED) return '发送失败';
      if (t.state === TURN_STATES.SILENT) return '主动沉默';
      if (t.state === TURN_STATES.TIMEOUT) return '等待超时';
      if (t.state === TURN_STATES.CANCELLED) return '已取消';
      if (t.state === TURN_STATES.SUPERSEDED) return '已被后续消息接替';
      if (t.state === TURN_STATES.BLOCKED) return '已拦截';
      if (t.state === TURN_STATES.FAILED) return '请求失败';
      if (t.endedAt !== null) return '结束 · 未关联出站';
      return t.state === TURN_STATES.ACTIVE ? '已采用' : '已准备';
    };
    const channelOf = (platform, conv) => {
      if (platform === 'bili') return 'bili';
      if (conv.startsWith('group:')) return 'group';
      if (conv.startsWith('private:')) return 'private';
      return 'other';
    };
    const outTurns = [...turns.values()].map((t) => ({
      traceKey: t.turnId,
      chat: `${t.platform}:${t.conversationId}`,
      channel: channelOf(t.platform, t.conversationId),
      at: t.startedAt,
      endedAt: t.endedAt,
      status: statusLabel(t),
      replyCount: t.receiptKeys.size,
      replyKeys: [...t.receiptKeys],
      confirmed: t.deliveryStatus === DELIVERY_STATES.CONFIRMED,
    }));
    const outMessages = [...receipts.values()].map((r) => {
      const base = r.messageId || r.receiptId || r.dispatchId || r.key;
      const midKey = r.status === RECEIPT_STATUSES.FAILED
        ? `${base}#failed-${r.observedAt}`
        : (r.status === RECEIPT_STATUSES.UNKNOWN || r.status === RECEIPT_STATUSES.PENDING)
          ? `${base}#unconfirmed-${r.observedAt}`
          : base;
      return {
        channel: channelOf(r.platform, r.conversationId),
        chat: `${r.platform}:${r.conversationId}`,
        midKey,
        ts: r.observedAt,
      };
    });
    return { turns: outTurns, messages: outMessages };
  }

  function stats() {
    return Object.freeze({
      restartId: cfg.restartId,
      stored: Object.freeze({
        turns: turns.size,
        dispatches: dispatches.size,
        receipts: receipts.size,
        pendingReview: pendingReview.size,
      }),
      counters: Object.freeze({
        ...counters,
        byEvidence: Object.freeze({ ...counters.byEvidence }),
        byReason: Object.freeze({ ...counters.byReason }),
      }),
    });
  }

  if (rawOptions.snapshot) {
    hydrateSnapshot(rawOptions.snapshot);
  }

  return Object.freeze({
    registerTurn,
    adoptTurn,
    endTurn,
    registerDispatch,
    recordReceipt,
    reconcile,
    sweep,
    exportSnapshot,
    hydrateSnapshot,
    getTurn,
    getDispatch,
    listPendingReviews,
    toDeliveryAuditInput,
    stats,
  });
}
