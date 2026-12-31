import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANOMALIES,
  CONFIDENCE,
  DELIVERY_STATES,
  EVIDENCE,
  OUTCOMES,
  REASONS,
  RECEIPT_STATUSES,
  TURN_STATES,
  createReceiptAttributor,
  normalizeReceiptStatus,
  parseLegacyChatId,
} from '../index.mjs';

const T0 = 1_700_000_000_000;

test('explicit evidence hierarchy attributes +9s late receipts without extending heuristic window', () => {
  let now = T0;
  const attr = createReceiptAttributor({ now: () => now, restartId: 'boot-1' });

  // Turn 1: dispatch recorded before turn end, receipt arrives +9s after turn end
  attr.registerTurn({
    turnId: 'turn-1',
    platform: 'plat-a',
    conversationId: 'conv-1',
    sessionId: 'sess-1',
    inboundEventId: 'ev-1',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'disp-1',
    idempotencyKey: 'idem-1',
    turnId: 'turn-1',
    platform: 'plat-a',
    conversationId: 'conv-1',
    sessionId: 'sess-1',
    dispatchedAt: T0 + 4_000,
  });
  attr.endTurn('turn-1', { endedAt: T0 + 5_000, state: TURN_STATES.COMPLETED });

  now = T0 + 14_000; // +9s after turn-1 ended
  const byDisp = attr.recordReceipt({
    receiptId: 'rcpt-1',
    messageId: 'msg-1',
    dispatchId: 'disp-1',
    platform: 'plat-a',
    conversationId: 'conv-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: now,
  });
  assert.equal(byDisp.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byDisp.turnId, 'turn-1');
  assert.equal(byDisp.evidence, EVIDENCE.EXPLICIT_DISPATCH);
  assert.equal(byDisp.confidence, CONFIDENCE.HIGH);
  assert.equal(byDisp.lateMs, 9_000);
  assert.ok(byDisp.anomalies.includes(ANOMALIES.LATE_RECEIPT));
  assert.equal(attr.getTurn('turn-1').deliveryStatus, DELIVERY_STATES.CONFIRMED);
  assert.equal(attr.getTurn('turn-1').confirmedCount, 1);

  // Turn 2: explicit turnId + dispatchId together -> EXPLICIT_TURN_AND_DISPATCH
  attr.registerTurn({
    turnId: 'turn-2',
    platform: 'plat-a',
    conversationId: 'conv-2',
    sessionId: 'sess-2',
    inboundEventId: 'ev-2',
    startedAt: T0 + 20_000,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'disp-2',
    turnId: 'turn-2',
    platform: 'plat-a',
    conversationId: 'conv-2',
    dispatchedAt: T0 + 21_000,
  });
  attr.endTurn('turn-2', { endedAt: T0 + 22_000, state: TURN_STATES.COMPLETED });
  const both = attr.recordReceipt({
    messageId: 'msg-2',
    dispatchId: 'disp-2',
    turnId: 'turn-2',
    platform: 'plat-a',
    conversationId: 'conv-2',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 35_000,
  });
  assert.equal(both.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(both.evidence, EVIDENCE.EXPLICIT_TURN_AND_DISPATCH);
  assert.equal(both.lateMs, 13_000);

  // Turn 3: NO explicit turn/dispatch/replyTo/session/dispatchedAt at +9s -> MUST mark needs_review
  attr.registerTurn({
    turnId: 'turn-3',
    platform: 'plat-a',
    conversationId: 'conv-3',
    sessionId: 'sess-3',
    inboundEventId: 'ev-3',
    startedAt: T0 + 40_000,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('turn-3', { endedAt: T0 + 45_000, state: TURN_STATES.COMPLETED });
  const bareLate = attr.recordReceipt({
    messageId: 'msg-3',
    platform: 'plat-a',
    conversationId: 'conv-3',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 54_000, // +9s > 3s fallbackGraceMs
  });
  assert.equal(bareLate.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(bareLate.reason, REASONS.INSUFFICIENT_EVIDENCE_AFTER_TURN_END);
  assert.deepEqual(bareLate.candidates, ['turn-3']);
  assert.equal(attr.getTurn('turn-3').deliveryStatus, DELIVERY_STATES.NONE);
});

test('narrow 3s grace fallback works only when unambiguous and same-restart', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1', fallbackGraceMs: 3_000 });
  attr.registerTurn({
    turnId: 't-grace',
    platform: 'plat-a',
    conversationId: 'conv-g',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('t-grace', { endedAt: T0 + 2_000, state: TURN_STATES.COMPLETED });

  const withinGrace = attr.recordReceipt({
    messageId: 'm-grace',
    platform: 'plat-a',
    conversationId: 'conv-g',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 4_500, // +2.5s <= 3s
  });
  assert.equal(withinGrace.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(withinGrace.evidence, EVIDENCE.CONVERSATION_GRACE_FALLBACK);
  assert.equal(withinGrace.confidence, CONFIDENCE.LOW);

  // Two rapid unconfirmed ended turns -> even within 3s must mark needs_review
  attr.registerTurn({
    turnId: 't-amb-1',
    platform: 'plat-a',
    conversationId: 'conv-amb',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('t-amb-1', { endedAt: T0 + 1_000, state: TURN_STATES.COMPLETED });
  attr.registerTurn({
    turnId: 't-amb-2',
    platform: 'plat-a',
    conversationId: 'conv-amb',
    startedAt: T0 + 2_000,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('t-amb-2', { endedAt: T0 + 3_000, state: TURN_STATES.COMPLETED });

  const amb = attr.recordReceipt({
    messageId: 'm-amb',
    platform: 'plat-a',
    conversationId: 'conv-amb',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 4_000,
  });
  assert.equal(amb.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(amb.reason, REASONS.AMBIGUOUS_RECENT_TURNS);
  assert.deepEqual(amb.candidates, ['t-amb-2', 't-amb-1']);
});

test('next-turn-started: explicit replyTo/dispatch/turn/session/dispatchedAt bind T1; untagged receipt is needs_review, never stolen by T2', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });

  // T1 starts and ends unconfirmed; T2 starts in same conversation
  attr.registerTurn({
    turnId: 't1',
    platform: 'plat-a',
    conversationId: 'conv-race',
    sessionId: 'sess-1',
    inboundEventId: 'in-1',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'd1',
    turnId: 't1',
    platform: 'plat-a',
    conversationId: 'conv-race',
    sessionId: 'sess-1',
    dispatchedAt: T0 + 4_000,
  });
  attr.endTurn('t1', { endedAt: T0 + 5_000, state: TURN_STATES.COMPLETED });

  // T2 starts in rotated session sess-2 at T0 + 8s
  attr.registerTurn({
    turnId: 't2',
    platform: 'plat-a',
    conversationId: 'conv-race',
    sessionId: 'sess-2',
    inboundEventId: 'in-2',
    startedAt: T0 + 8_000,
    state: TURN_STATES.ACTIVE,
  });

  // 1. Untagged receipt at T0 + 14s -> MUST be needs_review (NOT stolen by T2!)
  const untagged = attr.recordReceipt({
    messageId: 'm-untagged',
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_000,
  });
  assert.equal(untagged.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(untagged.reason, REASONS.AMBIGUOUS_NEXT_TURN_STARTED);
  assert.deepEqual(untagged.candidates, ['t1', 't2']);
  assert.equal(attr.getTurn('t2').deliveryStatus, DELIVERY_STATES.NONE);

  // 2. Receipt with replyToEventId='in-1' -> binds T1 (beats active T2!)
  const byReply = attr.recordReceipt({
    messageId: 'm-reply',
    replyToEventId: 'in-1',
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_100,
  });
  assert.equal(byReply.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byReply.turnId, 't1');
  assert.equal(byReply.evidence, EVIDENCE.EXPLICIT_REPLY_TO);

  // 3. Receipt with dispatchId='d1' -> binds T1
  const byDispatch = attr.recordReceipt({
    messageId: 'm-disp',
    dispatchId: 'd1',
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_200,
  });
  assert.equal(byDispatch.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byDispatch.turnId, 't1');
  assert.equal(byDispatch.evidence, EVIDENCE.EXPLICIT_DISPATCH);

  // 4. Receipt with rotated sessionId='sess-1' -> binds T1 (unique turn in sess-1)
  const byOldSession = attr.recordReceipt({
    messageId: 'm-old-sess',
    sessionId: 'sess-1',
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_300,
  });
  assert.equal(byOldSession.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byOldSession.turnId, 't1');
  assert.equal(byOldSession.evidence, EVIDENCE.SESSION_UNIQUE_RECENT_TURN);

  // 5. Receipt with dispatchedAt inside T1 [T0, T0+5000] -> binds T1
  const byTime = attr.recordReceipt({
    messageId: 'm-dispatched-at',
    dispatchedAt: T0 + 3_500,
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_400,
  });
  assert.equal(byTime.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byTime.turnId, 't1');
  assert.equal(byTime.evidence, EVIDENCE.CONVERSATION_DISPATCH_TIMESTAMP);

  // 6. Now T1 is confirmed with 0 pending dispatches -> T2's own receipt binds T2 cleanly
  const forT2 = attr.recordReceipt({
    messageId: 'm-for-t2',
    sessionId: 'sess-2',
    platform: 'plat-a',
    conversationId: 'conv-race',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 15_000,
  });
  assert.equal(forT2.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(forT2.turnId, 't2');
  assert.equal(forT2.evidence, EVIDENCE.SESSION_ACTIVE_TURN);
});

test('next-turn-started in SAME session without turn/dispatch/reply/dispatchedAt is needs_review', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });
  attr.registerTurn({
    turnId: 's-t1',
    platform: 'plat-a',
    conversationId: 'conv-s',
    sessionId: 'same-sess',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('s-t1', { endedAt: T0 + 4_000, state: TURN_STATES.COMPLETED });
  attr.registerTurn({
    turnId: 's-t2',
    platform: 'plat-a',
    conversationId: 'conv-s',
    sessionId: 'same-sess',
    startedAt: T0 + 6_000,
    state: TURN_STATES.ACTIVE,
  });

  const ambiguous = attr.recordReceipt({
    messageId: 'm-same-sess-amb',
    sessionId: 'same-sess',
    platform: 'plat-a',
    conversationId: 'conv-s',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 13_000,
  });
  assert.equal(ambiguous.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(ambiguous.reason, REASONS.AMBIGUOUS_NEXT_TURN_STARTED);
  assert.deepEqual(ambiguous.candidates, ['s-t1', 's-t2']);

  // With dispatchedAt pinned inside s-t1 -> resolves cleanly to s-t1
  const pinned = attr.recordReceipt({
    messageId: 'm-same-sess-pin',
    sessionId: 'same-sess',
    dispatchedAt: T0 + 3_000,
    platform: 'plat-a',
    conversationId: 'conv-s',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 13_100,
  });
  assert.equal(pinned.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(pinned.turnId, 's-t1');
  assert.equal(pinned.evidence, EVIDENCE.SESSION_DISPATCH_TIMESTAMP);
});

test('out-of-order arrivals: receipt before turn/dispatch auto-reconciles; status is monotonic; multi-segment preserves all', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });

  // 1. Receipt arrives BEFORE turn is registered
  const earlyTurnReceipt = attr.recordReceipt({
    receiptId: 'r-early-t',
    messageId: 'm-early-t',
    turnId: 't-late-reg',
    platform: 'plat-b',
    conversationId: 'room-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 2_000,
  });
  assert.equal(earlyTurnReceipt.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(earlyTurnReceipt.reason, REASONS.UNKNOWN_TURN_ID);
  assert.equal(attr.listPendingReviews().length, 1);

  const reg = attr.registerTurn({
    turnId: 't-late-reg',
    platform: 'plat-b',
    conversationId: 'room-1',
    sessionId: 'sb-1',
    startedAt: T0 + 1_000,
    state: TURN_STATES.ACTIVE,
  });
  assert.equal(reg.reconciled.length, 1);
  assert.equal(reg.reconciled[0].outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(reg.reconciled[0].turnId, 't-late-reg');
  assert.ok(reg.reconciled[0].anomalies.includes(ANOMALIES.RECONCILED_OUT_OF_ORDER));
  assert.equal(attr.listPendingReviews().length, 0);
  assert.equal(attr.getTurn('t-late-reg').deliveryStatus, DELIVERY_STATES.CONFIRMED);

  // 2. Receipt arrives BEFORE dispatch is registered
  const earlyDispReceipt = attr.recordReceipt({
    receiptId: 'r-early-d',
    messageId: 'm-early-d',
    dispatchId: 'd-late-reg',
    platform: 'plat-b',
    conversationId: 'room-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 3_000,
  });
  assert.equal(earlyDispReceipt.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(earlyDispReceipt.reason, REASONS.UNKNOWN_DISPATCH_ID);

  const dispReg = attr.registerDispatch({
    dispatchId: 'd-late-reg',
    turnId: 't-late-reg',
    platform: 'plat-b',
    conversationId: 'room-1',
    dispatchedAt: T0 + 1_500,
  });
  assert.equal(dispReg.reconciled.length, 1);
  assert.equal(dispReg.reconciled[0].turnId, 't-late-reg');
  assert.equal(attr.getTurn('t-late-reg').confirmedCount, 2);

  // 3. Monotonicity: failed -> confirmed upgrades; confirmed -> failed/unknown is ignored
  attr.registerTurn({
    turnId: 't-mono',
    platform: 'plat-b',
    conversationId: 'room-2',
    startedAt: T0 + 10_000,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'd-mono',
    turnId: 't-mono',
    platform: 'plat-b',
    conversationId: 'room-2',
    dispatchedAt: T0 + 11_000,
  });
  attr.endTurn('t-mono', { endedAt: T0 + 12_000, state: TURN_STATES.COMPLETED });

  const failFirst = attr.recordReceipt({
    dispatchId: 'd-mono',
    platform: 'plat-b',
    conversationId: 'room-2',
    status: RECEIPT_STATUSES.FAILED,
    observedAt: T0 + 13_000,
  });
  assert.equal(failFirst.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(attr.getTurn('t-mono').deliveryStatus, DELIVERY_STATES.FAILED);

  const lateConfirm = attr.recordReceipt({
    dispatchId: 'd-mono',
    messageId: 'm-mono-ok',
    platform: 'plat-b',
    conversationId: 'room-2',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 21_000, // +9s after end
  });
  assert.equal(lateConfirm.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(lateConfirm.upgradedFrom, RECEIPT_STATUSES.FAILED);
  assert.ok(lateConfirm.anomalies.includes(ANOMALIES.UPGRADED_FROM_FAILED));
  assert.equal(attr.getTurn('t-mono').deliveryStatus, DELIVERY_STATES.CONFIRMED);

  const staleFail = attr.recordReceipt({
    dispatchId: 'd-mono',
    messageId: 'm-mono-ok',
    platform: 'plat-b',
    conversationId: 'room-2',
    status: RECEIPT_STATUSES.FAILED,
    observedAt: T0 + 22_000,
  });
  assert.equal(staleFail.outcome, OUTCOMES.DUPLICATE);
  assert.equal(staleFail.downgradeIgnored, true);
  assert.equal(staleFail.status, RECEIPT_STATUSES.CONFIRMED);
  assert.equal(attr.getTurn('t-mono').deliveryStatus, DELIVERY_STATES.CONFIRMED);

  const staleUnknown = attr.recordReceipt({
    dispatchId: 'd-mono',
    platform: 'plat-b',
    conversationId: 'room-2',
    status: RECEIPT_STATUSES.UNKNOWN,
    observedAt: T0 + 23_000,
  });
  assert.equal(staleUnknown.outcome, OUTCOMES.DUPLICATE);
  assert.equal(staleUnknown.downgradeIgnored, true);
});

test('enriched re-submission of a needs_review receipt promotes it cleanly without duplication', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });
  attr.registerTurn({
    turnId: 't-enrich',
    platform: 'plat-a',
    conversationId: 'conv-e',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('t-enrich', { endedAt: T0 + 2_000, state: TURN_STATES.COMPLETED });

  // First arrival at +9s without explicit correlation -> needs_review
  const r1 = attr.recordReceipt({
    messageId: 'm-enrich',
    platform: 'plat-a',
    conversationId: 'conv-e',
    status: RECEIPT_STATUSES.UNKNOWN,
    observedAt: T0 + 11_000,
  });
  assert.equal(r1.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(attr.listPendingReviews().length, 1);

  // Exact duplicate without new info -> duplicate, still 1 pending review
  const r1Dup = attr.recordReceipt({
    messageId: 'm-enrich',
    platform: 'plat-a',
    conversationId: 'conv-e',
    status: RECEIPT_STATUSES.UNKNOWN,
    observedAt: T0 + 11_500,
  });
  assert.equal(r1Dup.outcome, OUTCOMES.DUPLICATE);
  assert.equal(attr.listPendingReviews().length, 1);

  // Enriched arrival supplies explicit turnId + confirmed status -> promoted!
  const r2 = attr.recordReceipt({
    messageId: 'm-enrich',
    turnId: 't-enrich',
    platform: 'plat-a',
    conversationId: 'conv-e',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 12_000,
  });
  assert.equal(r2.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(r2.turnId, 't-enrich');
  assert.equal(r2.upgradedFrom, RECEIPT_STATUSES.UNKNOWN);
  assert.equal(attr.listPendingReviews().length, 0);
  assert.equal(attr.getTurn('t-enrich').confirmedCount, 1);
});

test('conflicts and duplicate mismatches fail closed without mutating existing state', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });
  attr.registerTurn({
    turnId: 'group:100/m1',
    platform: 'qq',
    conversationId: 'group:100',
    sessionId: 'sess-a',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerTurn({
    turnId: 'group:200/m2',
    platform: 'qq',
    conversationId: 'group:200',
    sessionId: 'sess-b',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'd-100',
    idempotencyKey: 'ik-100',
    turnId: 'group:100/m1',
    platform: 'qq',
    conversationId: 'group:100',
    sessionId: 'sess-a',
    dispatchedAt: T0 + 500,
  });

  // Turn scope mismatch
  const c1 = attr.recordReceipt({
    messageId: 'm-c1',
    turnId: 'group:100/m1',
    platform: 'qq',
    conversationId: 'group:200',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(c1.outcome, OUTCOMES.CONFLICT);
  assert.equal(c1.reason, REASONS.TURN_SCOPE_MISMATCH);

  // Turn session mismatch
  const c2 = attr.recordReceipt({
    messageId: 'm-c2',
    turnId: 'group:100/m1',
    sessionId: 'sess-wrong',
    platform: 'qq',
    conversationId: 'group:100',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(c2.outcome, OUTCOMES.CONFLICT);
  assert.equal(c2.reason, REASONS.TURN_SESSION_MISMATCH);

  // Dispatch scope mismatch
  const c3 = attr.recordReceipt({
    messageId: 'm-c3',
    dispatchId: 'd-100',
    platform: 'qq',
    conversationId: 'group:200',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(c3.outcome, OUTCOMES.CONFLICT);
  assert.equal(c3.reason, REASONS.DISPATCH_SCOPE_MISMATCH);

  // Dispatch turn mismatch
  const c4 = attr.recordReceipt({
    messageId: 'm-c4',
    dispatchId: 'd-100',
    turnId: 'group:200/m2',
    platform: 'qq',
    conversationId: 'group:100',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(c4.outcome, OUTCOMES.CONFLICT);
  assert.equal(c4.reason, REASONS.DISPATCH_TURN_MISMATCH);

  // Unknown turn with conflicting legacy prefix
  const c5 = attr.recordReceipt({
    messageId: 'm-c5',
    turnId: 'bili:peer:999/foreign',
    platform: 'bili',
    conversationId: 'bili:owner',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(c5.outcome, OUTCOMES.CONFLICT);
  assert.equal(c5.reason, REASONS.TURN_SCOPE_PREFIX_MISMATCH);

  // Valid attribution first, then conflicting duplicate with different turnId
  const ok = attr.recordReceipt({
    messageId: 'm-real',
    dispatchId: 'd-100',
    turnId: 'group:100/m1',
    platform: 'qq',
    conversationId: 'group:100',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_500,
  });
  assert.equal(ok.outcome, OUTCOMES.ATTRIBUTED);

  const dupConflict = attr.recordReceipt({
    messageId: 'm-real',
    turnId: 'group:200/m2',
    platform: 'qq',
    conversationId: 'group:100',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_600,
  });
  assert.equal(dupConflict.outcome, OUTCOMES.CONFLICT);
  assert.equal(dupConflict.reason, REASONS.DUPLICATE_TURN_MISMATCH);

  // Original turn preserved, group:200 untouched
  assert.equal(attr.getTurn('group:100/m1').confirmedCount, 1);
  assert.equal(attr.getTurn('group:200/m2').confirmedCount, 0);
});

test('restart persistence preserves explicit attribution, duplicates, and conflicts while blocking blind heuristic guessing', () => {
  const before = createReceiptAttributor({ now: () => T0, restartId: 'boot-A' });
  before.registerTurn({
    turnId: 't-rst-1',
    platform: 'plat-x',
    conversationId: 'c-1',
    sessionId: 'sx-1',
    inboundEventId: 'ev-rst-1',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  before.registerDispatch({
    dispatchId: 'd-rst-1',
    turnId: 't-rst-1',
    platform: 'plat-x',
    conversationId: 'c-1',
    sessionId: 'sx-1',
    dispatchedAt: T0 + 3_000,
  });
  before.endTurn('t-rst-1', { endedAt: T0 + 5_000, state: TURN_STATES.COMPLETED });
  before.recordReceipt({
    messageId: 'm-pre-rst',
    turnId: 't-rst-1',
    platform: 'plat-x',
    conversationId: 'c-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 4_500,
  });

  // Serialize to pure JSON across restart boundary
  const wire = JSON.stringify(before.exportSnapshot(T0 + 6_000));
  const after = createReceiptAttributor({
    now: () => T0 + 14_000,
    restartId: 'boot-B',
    snapshot: JSON.parse(wire),
  });

  // 1. Untagged receipt after restart (even within 3s of end!) -> blocked by restart barrier
  const untagged = after.recordReceipt({
    messageId: 'm-post-untagged',
    platform: 'plat-x',
    conversationId: 'c-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 6_500,
  });
  assert.equal(untagged.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(untagged.reason, REASONS.RESTART_BARRIER_WITHOUT_EXPLICIT_EVIDENCE);

  // 2. Late +9s receipt with persisted dispatchId -> attributed across restart!
  const byDisp = after.recordReceipt({
    messageId: 'm-post-disp',
    dispatchId: 'd-rst-1',
    platform: 'plat-x',
    conversationId: 'c-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_000,
  });
  assert.equal(byDisp.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byDisp.turnId, 't-rst-1');
  assert.equal(byDisp.evidence, EVIDENCE.EXPLICIT_DISPATCH);
  assert.ok(byDisp.anomalies.includes(ANOMALIES.CROSS_RESTART_ATTRIBUTED));
  assert.ok(byDisp.anomalies.includes(ANOMALIES.LATE_RECEIPT));

  // 3. Duplicate of pre-restart receipt -> still deduplicated
  const preDup = after.recordReceipt({
    messageId: 'm-pre-rst',
    turnId: 't-rst-1',
    platform: 'plat-x',
    conversationId: 'c-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 14_500,
  });
  assert.equal(preDup.outcome, OUTCOMES.DUPLICATE);

  // 4. Persisted trace conflict after restart -> still rejected
  const postConflict = after.recordReceipt({
    messageId: 'm-post-conflict',
    turnId: 't-rst-1',
    sessionId: 'wrong-session',
    platform: 'plat-x',
    conversationId: 'c-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 15_000,
  });
  assert.equal(postConflict.outcome, OUTCOMES.CONFLICT);
  assert.equal(postConflict.reason, REASONS.TURN_SESSION_MISMATCH);
});

test('multi-platform and multi-account scopes are strictly isolated with zero cross-contamination', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });

  for (const platform of ['qq', 'bili', 'discord', 'feishu', 'matrix']) {
    attr.registerTurn({
      turnId: `${platform}-turn-1`,
      platform,
      conversationId: 'shared-room-id',
      sessionId: 'shared-sess',
      inboundEventId: 'shared-in',
      startedAt: T0,
      state: TURN_STATES.ACTIVE,
    });
  }

  for (const platform of ['qq', 'bili', 'discord', 'feishu', 'matrix']) {
    const r = attr.recordReceipt({
      messageId: 'same-msg-id-1',
      replyToEventId: 'shared-in',
      platform,
      conversationId: 'shared-room-id',
      status: RECEIPT_STATUSES.CONFIRMED,
      observedAt: T0 + 1_000,
    });
    assert.equal(r.outcome, OUTCOMES.ATTRIBUTED);
    assert.equal(r.turnId, `${platform}-turn-1`);
  }

  // Multi-account on same platform + conversation
  attr.registerTurn({
    turnId: 'multi-acc-1',
    platform: 'telegram',
    conversationId: 'chat-9',
    accountId: 'bot-alpha',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerTurn({
    turnId: 'multi-acc-2',
    platform: 'telegram',
    conversationId: 'chat-9',
    accountId: 'bot-beta',
    startedAt: T0 + 100,
    state: TURN_STATES.ACTIVE,
  });

  // Omitted accountId when two accounts are active -> ambiguous needs_review
  const noAcc = attr.recordReceipt({
    messageId: 'tg-m1',
    platform: 'telegram',
    conversationId: 'chat-9',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_000,
  });
  assert.equal(noAcc.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(noAcc.reason, REASONS.AMBIGUOUS_OVERLAPPING_TURNS);

  // Explicit accountId -> attributes cleanly to bot-beta
  const withAcc = attr.recordReceipt({
    messageId: 'tg-m2',
    platform: 'telegram',
    conversationId: 'chat-9',
    accountId: 'bot-beta',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 1_100,
  });
  assert.equal(withAcc.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(withAcc.turnId, 'multi-acc-2');
});

test('terminal/silent turn anomalies, bounds, sweep, privacy, and scalar helpers', () => {
  const attr = createReceiptAttributor({
    now: () => T0,
    restartId: 'boot-1',
    maxTurns: 3,
    pendingReviewTtlMs: 10_000,
  });

  // Receipt for a silent turn via explicit turnId -> attributed + anomaly flagged
  attr.registerTurn({
    turnId: 't-silent',
    platform: 'plat-a',
    conversationId: 'c-silent',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
    // Extra non-schema text fields must be ignored (privacy)
    rawText: 'SECRET_SHOULD_NOT_BE_STORED',
  });
  attr.endTurn('t-silent', { endedAt: T0 + 1_000, state: TURN_STATES.SILENT });

  const silentRcpt = attr.recordReceipt({
    messageId: 'm-silent',
    turnId: 't-silent',
    platform: 'plat-a',
    conversationId: 'c-silent',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 10_000,
    text: 'SECRET_REPLY_TEXT',
  });
  assert.equal(silentRcpt.outcome, OUTCOMES.ATTRIBUTED);
  assert.ok(silentRcpt.anomalies.includes(ANOMALIES.RECEIPT_FOR_SILENT_TURN));

  // Verify zero secret text leaked into snapshot or stats
  const snapJson = JSON.stringify(attr.exportSnapshot(T0 + 10_000));
  assert.equal(snapJson.includes('SECRET_'), false);

  // Pending review sweep expires stale items
  attr.recordReceipt({
    messageId: 'm-stale-review',
    turnId: 't-never-arrives',
    platform: 'plat-a',
    conversationId: 'c-silent',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 10_000,
  });
  assert.equal(attr.listPendingReviews().length, 1);
  const swept = attr.sweep(T0 + 25_000);
  assert.equal(swept.expiredReviews, 1);
  assert.equal(attr.listPendingReviews().length, 0);

  // Bounded turn eviction (maxTurns: 3)
  for (let i = 1; i <= 4; i += 1) {
    attr.registerTurn({
      turnId: `t-cap-${i}`,
      platform: 'plat-a',
      conversationId: `c-${i}`,
      startedAt: T0 + i * 1_000,
    });
  }
  assert.equal(attr.stats().stored.turns, 3);
  assert.equal(attr.stats().counters.evictedTurns, 2);

  // Helper checks
  assert.deepEqual(parseLegacyChatId('group:100'), { platform: 'qq', conversationId: 'group:100', accountId: '' });
  assert.deepEqual(parseLegacyChatId('private:200'), { platform: 'qq', conversationId: 'private:200', accountId: '' });
  assert.deepEqual(parseLegacyChatId('bili:owner'), { platform: 'bili', conversationId: 'bili:owner', accountId: '' });
  assert.deepEqual(parseLegacyChatId('discord:chan-7'), { platform: 'discord', conversationId: 'discord:chan-7', accountId: '' });

  assert.equal(normalizeReceiptStatus({ status: 'ok' }), RECEIPT_STATUSES.CONFIRMED);
  assert.equal(normalizeReceiptStatus({ confirmed: false }), RECEIPT_STATUSES.UNKNOWN);
  assert.equal(normalizeReceiptStatus({ ok: false }), RECEIPT_STATUSES.FAILED);
  assert.equal(normalizeReceiptStatus({ status: 'sending' }), RECEIPT_STATUSES.PENDING);
});

test('edge cases: ambiguous replyTo, unknown dispatchId fail-closed, unlinked dispatch pinning, pre-start timestamp, and bad snapshot', () => {
  const attr = createReceiptAttributor({ now: () => T0, restartId: 'boot-1' });

  // 1. Ambiguous replyToEventId across two turns sharing an anchor
  attr.registerTurn({
    turnId: 't-anchor-1',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    sessionId: 'sa-1',
    inboundEventId: 'ev-shared',
    startedAt: T0,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('t-anchor-1', { endedAt: T0 + 3_000, state: TURN_STATES.COMPLETED });
  attr.registerTurn({
    turnId: 't-anchor-2',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    sessionId: 'sa-2',
    inboundEventId: 'ev-shared',
    startedAt: T0 + 5_000,
    state: TURN_STATES.ACTIVE,
  });

  // Without sessionId or dispatchedAt -> ambiguous_reply_to
  const ambReply = attr.recordReceipt({
    messageId: 'm-amb-reply',
    replyToEventId: 'ev-shared',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 12_000,
  });
  assert.equal(ambReply.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(ambReply.reason, REASONS.AMBIGUOUS_REPLY_TO);
  assert.deepEqual(ambReply.candidates, ['t-anchor-2', 't-anchor-1']);

  // Narrowed by dispatchedAt -> resolves to t-anchor-1
  const pinnedReply = attr.recordReceipt({
    messageId: 'm-pin-reply',
    replyToEventId: 'ev-shared',
    dispatchedAt: T0 + 2_000,
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 12_100,
  });
  assert.equal(pinnedReply.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(pinnedReply.turnId, 't-anchor-1');

  // 2. Unknown dispatchId MUST NOT guess onto active turn t-anchor-2
  const unknownDisp = attr.recordReceipt({
    messageId: 'm-unk-disp',
    dispatchId: 'disp-never-seen',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 12_200,
  });
  assert.equal(unknownDisp.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(unknownDisp.reason, REASONS.UNKNOWN_DISPATCH_ID);

  // 3. Unlinked dispatch (turnId omitted at send time) still pins via persisted sessionId + dispatchedAt
  attr.registerDispatch({
    dispatchId: 'disp-unlinked',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    sessionId: 'sa-1',
    dispatchedAt: T0 + 2_500,
  });
  const viaUnlinked = attr.recordReceipt({
    messageId: 'm-via-unlinked',
    dispatchId: 'disp-unlinked',
    platform: 'plat-a',
    conversationId: 'conv-anchor',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 12_500, // +9.5s after t-anchor-1 ended
  });
  assert.equal(viaUnlinked.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(viaUnlinked.turnId, 't-anchor-1');
  assert.equal(viaUnlinked.evidence, EVIDENCE.SESSION_DISPATCH_TIMESTAMP);
  assert.equal(attr.getDispatch('disp-unlinked').turnId, 't-anchor-1');

  // 4. Out-of-order receipt whose turn later arrives with conflicting scope -> reconciles to conflict
  const earlyBad = attr.recordReceipt({
    messageId: 'm-early-bad',
    turnId: 't-wrong-conv',
    platform: 'plat-a',
    conversationId: 'conv-1',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 10_000,
  });
  assert.equal(earlyBad.outcome, OUTCOMES.NEEDS_REVIEW);
  const lateReg = attr.registerTurn({
    turnId: 't-wrong-conv',
    platform: 'plat-a',
    conversationId: 'conv-2',
    startedAt: T0 + 9_000,
  });
  assert.equal(lateReg.reconciled.length, 1);
  assert.equal(lateReg.reconciled[0].outcome, OUTCOMES.CONFLICT);
  assert.equal(lateReg.reconciled[0].reason, REASONS.TURN_SCOPE_MISMATCH);

  // 5. Receipt timestamp far before turn.startedAt -> needs_review
  attr.registerTurn({
    turnId: 't-future',
    platform: 'plat-a',
    conversationId: 'conv-time',
    startedAt: T0 + 50_000,
  });
  const tooEarly = attr.recordReceipt({
    messageId: 'm-too-early',
    turnId: 't-future',
    platform: 'plat-a',
    conversationId: 'conv-time',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: T0 + 30_000,
  });
  assert.equal(tooEarly.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(tooEarly.reason, REASONS.TIMESTAMP_BEFORE_TURN_START);

  // 6. Malformed snapshot throws structured error
  assert.throws(
    () => createReceiptAttributor({ snapshot: { version: 99 } }),
    (err) => err.code === 'unsupported_snapshot_version',
  );
});
