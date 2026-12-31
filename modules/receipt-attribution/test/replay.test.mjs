import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANOMALIES,
  DELIVERY_STATES,
  EVIDENCE,
  OUTCOMES,
  REASONS,
  RECEIPT_STATUSES,
  TURN_STATES,
  createReceiptAttributor,
  fromPlatformAction,
  fromPlatformEvent,
  runOfflineSimulation,
} from '../index.mjs';
import { action, capability, event } from '../../platform-core/index.mjs';
import { auditDeliveryRecords } from '../../../bridge/src/delivery-audit.mjs';

test('offline replay: reproduces +9s late receipt across dispatch, next turn, and process restart', () => {
  const sim = runOfflineSimulation([
    // t=0: T1 starts
    {
      atOffsetMs: 0,
      label: 't1_start',
      kind: 'turn.start',
      payload: {
        turnId: 'turn-alpha',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        sessionId: 'sess-alpha',
        inboundEventId: 'in-alpha',
        state: TURN_STATES.ACTIVE,
      },
    },
    // t=3.8s: Outbound send dispatched during T1
    {
      atOffsetMs: 3_800,
      label: 't1_dispatch',
      kind: 'dispatch',
      payload: {
        dispatchId: 'echo-alpha-1',
        idempotencyKey: 'idem-alpha-1',
        turnId: 'turn-alpha',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        sessionId: 'sess-alpha',
      },
    },
    // t=5s: Host stops T1 before receipt comes back
    {
      atOffsetMs: 5_000,
      label: 't1_end',
      kind: 'turn.end',
      turnId: 'turn-alpha',
      payload: { state: TURN_STATES.COMPLETED },
    },
    // t=8s: Next turn T2 starts on the SAME conversation
    {
      atOffsetMs: 8_000,
      label: 't2_start',
      kind: 'turn.start',
      payload: {
        turnId: 'turn-beta',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        sessionId: 'sess-alpha',
        inboundEventId: 'in-beta',
        state: TURN_STATES.ACTIVE,
      },
    },
    // t=10s: Gateway process restarts mid-flight
    {
      atOffsetMs: 10_000,
      label: 'gateway_restart',
      kind: 'restart',
      restartId: 'sim-boot-recovered',
    },
    // t=14s (+9s after T1 ended!): Delayed receipt arrives carrying dispatchId (no turnId)
    {
      atOffsetMs: 14_000,
      label: 't1_late_9s_receipt',
      kind: 'receipt',
      payload: {
        receiptId: 'rcpt-9s',
        messageId: 'msg-alpha-1',
        dispatchId: 'echo-alpha-1',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        status: RECEIPT_STATUSES.CONFIRMED,
      },
    },
    // t=14.5s: Duplicate webhook re-delivery of the same receipt
    {
      atOffsetMs: 14_500,
      label: 't1_duplicate_webhook',
      kind: 'receipt',
      payload: {
        receiptId: 'rcpt-9s-dup',
        messageId: 'msg-alpha-1',
        dispatchId: 'echo-alpha-1',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        status: RECEIPT_STATUSES.CONFIRMED,
      },
    },
    // t=15s: Out-of-order stale failed status from an earlier timeout check -> ignored
    {
      atOffsetMs: 15_000,
      label: 't1_stale_failed',
      kind: 'receipt',
      payload: {
        dispatchId: 'echo-alpha-1',
        platform: 'sim-plat',
        conversationId: 'conv-main',
        status: RECEIPT_STATUSES.FAILED,
      },
    },
  ]);

  const byLabel = Object.fromEntries(sim.trace.map((x) => [x.label, x.result]));
  assert.equal(byLabel.t1_late_9s_receipt.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(byLabel.t1_late_9s_receipt.turnId, 'turn-alpha');
  assert.equal(byLabel.t1_late_9s_receipt.evidence, EVIDENCE.EXPLICIT_DISPATCH);
  assert.equal(byLabel.t1_late_9s_receipt.lateMs, 9_000);
  assert.ok(byLabel.t1_late_9s_receipt.anomalies.includes(ANOMALIES.LATE_RECEIPT));
  assert.ok(byLabel.t1_late_9s_receipt.anomalies.includes(ANOMALIES.CROSS_RESTART_ATTRIBUTED));

  assert.equal(byLabel.t1_duplicate_webhook.outcome, OUTCOMES.DUPLICATE);
  assert.equal(byLabel.t1_stale_failed.outcome, OUTCOMES.DUPLICATE);
  assert.equal(byLabel.t1_stale_failed.downgradeIgnored, true);

  assert.equal(sim.attributor.getTurn('turn-alpha').deliveryStatus, DELIVERY_STATES.CONFIRMED);
  assert.equal(sim.attributor.getTurn('turn-alpha').confirmedCount, 1);
  // T2 MUST NOT be contaminated by T1's late receipt
  assert.equal(sim.attributor.getTurn('turn-beta').deliveryStatus, DELIVERY_STATES.NONE);
  assert.equal(sim.pendingReviews.length, 0);
});

test('offline replay: +9s receipt WITHOUT correlation evidence stays needs_review instead of extending window', () => {
  const sim = runOfflineSimulation([
    {
      atOffsetMs: 0,
      kind: 'turn.start',
      payload: {
        turnId: 'turn-bare',
        platform: 'sim-plat',
        conversationId: 'conv-bare',
        state: TURN_STATES.ACTIVE,
      },
    },
    {
      atOffsetMs: 5_000,
      kind: 'turn.end',
      turnId: 'turn-bare',
      payload: { state: TURN_STATES.COMPLETED },
    },
    // Receipt arrives +9s after turn end with zero turn/dispatch/replyTo/session/dispatchedAt evidence
    {
      atOffsetMs: 14_000,
      label: 'bare_9s_receipt',
      kind: 'receipt',
      payload: {
        messageId: 'msg-bare-9s',
        platform: 'sim-plat',
        conversationId: 'conv-bare',
        status: RECEIPT_STATUSES.CONFIRMED,
      },
    },
  ]);

  const res = sim.trace.find((x) => x.label === 'bare_9s_receipt').result;
  assert.equal(res.outcome, OUTCOMES.NEEDS_REVIEW);
  assert.equal(res.reason, REASONS.INSUFFICIENT_EVIDENCE_AFTER_TURN_END);
  assert.deepEqual(res.candidates, ['turn-bare']);
  assert.equal(sim.attributor.getTurn('turn-bare').deliveryStatus, DELIVERY_STATES.NONE);
  assert.equal(sim.pendingReviews.length, 1);
});

test('offline replay: multi-segment out-of-order delivery across +9s boundary', () => {
  const sim = runOfflineSimulation([
    {
      atOffsetMs: 0,
      kind: 'turn.start',
      payload: {
        turnId: 'turn-seg',
        platform: 'sim-plat',
        conversationId: 'conv-seg',
        sessionId: 'sess-seg',
        state: TURN_STATES.ACTIVE,
      },
    },
    {
      atOffsetMs: 1_000,
      kind: 'dispatch',
      payload: {
        dispatchId: 'seg-1',
        turnId: 'turn-seg',
        platform: 'sim-plat',
        conversationId: 'conv-seg',
      },
    },
    {
      atOffsetMs: 1_200,
      kind: 'dispatch',
      payload: {
        dispatchId: 'seg-2',
        turnId: 'turn-seg',
        platform: 'sim-plat',
        conversationId: 'conv-seg',
      },
    },
    // Segment 2 receipt arrives BEFORE segment 1 and before turn end
    {
      atOffsetMs: 2_000,
      label: 'rcpt_seg_2',
      kind: 'receipt',
      payload: {
        messageId: 'm-seg-2',
        dispatchId: 'seg-2',
        platform: 'sim-plat',
        conversationId: 'conv-seg',
        status: RECEIPT_STATUSES.CONFIRMED,
      },
    },
    {
      atOffsetMs: 3_000,
      kind: 'turn.end',
      turnId: 'turn-seg',
      payload: { state: TURN_STATES.COMPLETED },
    },
    // Segment 1 receipt arrives +9s after turn end (out of order)
    {
      atOffsetMs: 12_000,
      label: 'rcpt_seg_1',
      kind: 'receipt',
      payload: {
        messageId: 'm-seg-1',
        dispatchId: 'seg-1',
        platform: 'sim-plat',
        conversationId: 'conv-seg',
        status: RECEIPT_STATUSES.CONFIRMED,
      },
    },
  ]);

  const turn = sim.attributor.getTurn('turn-seg');
  assert.equal(turn.deliveryStatus, DELIVERY_STATES.CONFIRMED);
  assert.equal(turn.confirmedCount, 2);
  assert.deepEqual([...turn.receiptIds].sort(), ['m-seg-1', 'm-seg-2']);
});

test('compatibility: integrates directly with modules/platform-core event() and action()', () => {
  const startAt = 1_700_000_000_000;
  const ev = event({
    version: 1,
    id: 'evt-100',
    platform: 'matrix',
    type: 'message.received',
    conversation: { id: 'room-42', kind: 'group' },
    sender: { id: 'actor-1', label: 'A' },
    at: startAt,
    content: [{ type: 'text', text: 'x' }],
  });
  const cap = capability({
    name: 'matrix.reply',
    description: 'reply',
    scenes: ['group'],
    effect: 'reply',
    params: { body: 'text' },
  });
  const act = action({
    version: 1,
    id: 'act-200',
    name: 'matrix.reply',
    args: { body: 'ok' },
  }, cap);

  const attr = createReceiptAttributor({ now: () => startAt, restartId: 'core-boot-1' });
  attr.registerTurn(fromPlatformEvent(ev, { turnId: 'turn-m-1', sessionId: 'sess-m-1', startedAt: startAt }));
  attr.registerDispatch(fromPlatformAction(act, {
    turnId: 'turn-m-1',
    platformEvent: ev,
    sessionId: 'sess-m-1',
    dispatchedAt: startAt + 1_000,
  }));
  attr.endTurn('turn-m-1', { endedAt: startAt + 2_000, state: TURN_STATES.COMPLETED });

  // Receipt arrives +9s later using platform-core action.id as dispatchId
  const res = attr.recordReceipt({
    dispatchId: act.id,
    messageId: 'mx-msg-1',
    platform: ev.platform,
    conversationId: ev.conversation.id,
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: startAt + 11_000,
  });
  assert.equal(res.outcome, OUTCOMES.ATTRIBUTED);
  assert.equal(res.turnId, 'turn-m-1');
  assert.equal(res.evidence, EVIDENCE.EXPLICIT_DISPATCH);
  assert.equal(res.lateMs, 9_000);
});

test('compatibility: toDeliveryAuditInput feeds bridge/src/delivery-audit.mjs cleanly with zero unattributed drift', () => {
  const startAt = 1_700_000_000_000;
  const attr = createReceiptAttributor({ now: () => startAt, restartId: 'audit-boot-1' });

  // Turn 1: +9s late confirmed via dispatch -> confirmed in audit
  attr.registerTurn({
    turnId: 'turn-audit-1',
    platform: 'bili',
    conversationId: 'bili:owner',
    sessionId: 'sb-1',
    startedAt: startAt,
    state: TURN_STATES.ACTIVE,
  });
  attr.registerDispatch({
    dispatchId: 'd-audit-1',
    turnId: 'turn-audit-1',
    platform: 'bili',
    conversationId: 'bili:owner',
    dispatchedAt: startAt + 1_000,
  });
  attr.endTurn('turn-audit-1', { endedAt: startAt + 2_000, state: TURN_STATES.COMPLETED });
  attr.recordReceipt({
    dispatchId: 'd-audit-1',
    messageId: 'm-audit-1',
    platform: 'bili',
    conversationId: 'bili:owner',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: startAt + 11_000,
  });

  // Turn 2: unlinked bare +9s receipt -> remains needs_review, visible as anomaly in audit
  attr.registerTurn({
    turnId: 'turn-audit-2',
    platform: 'qq',
    conversationId: 'group:100',
    startedAt: startAt + 20_000,
    state: TURN_STATES.ACTIVE,
  });
  attr.endTurn('turn-audit-2', { endedAt: startAt + 22_000, state: TURN_STATES.COMPLETED });
  attr.recordReceipt({
    messageId: 'm-audit-2',
    platform: 'qq',
    conversationId: 'group:100',
    status: RECEIPT_STATUSES.CONFIRMED,
    observedAt: startAt + 31_000,
  });

  const auditInput = attr.toDeliveryAuditInput();
  const report = auditDeliveryRecords(auditInput);
  assert.equal(report.operatorMatrix.channelConfirmed, 1);
  assert.equal(report.operatorMatrix.generatedNotDelivered, 1);
  assert.equal(report.deliveryAnomalies.sentUnattributed, 1);
  assert.equal(report.deliveryAnomalies.duplicateConfirmations, 0);
});
