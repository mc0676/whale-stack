import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DM_CODES,
  createBiliDmEngine,
  createDisabledDmService,
  createMemoryDmStore,
  createMockDmService,
  createReplyRouter,
  createSqliteDmStore,
  normalizeInbound,
  sanitizeDmSegments,
} from '../index.mjs';

const ACCOUNT_MID = '900001';
const OWNER_MID = '500100';
const PEER_A = '500201';
const PEER_B = '500202';

test('E2E 1: 14-char 0-tool owner DM auto-delivers once, confirms receipt, and syncs memory (QQ parity)', async () => {
  const confirmedMemory = [];
  const service = createMockDmService({
    sendText: async ({ accountMid, targetMid, text }) => ({
      status: 'confirmed',
      msgKey: `mk-1459-${accountMid}-${targetMid}-${text.length}`,
    }),
  });
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
    hooks: {
      onConfirmed: (rec) => confirmedMemory.push(rec),
    },
  });

  const recv = await engine.receiveInbound({
    senderMid: OWNER_MID,
    senderLabel: 'Owner',
    text: '在吗',
    msgKey: 'mk-in-1459',
    seqno: 1,
    ts: 1735600001,
  });
  assert.equal(recv.ok, true);
  assert.equal(recv.event.conversation.id, 'bili:owner');

  const binding = engine.bindTurn({ turnId: 'turn-1459', event: recv.event, sessionId: recv.sessionId });
  assert.equal(binding.enabled, true);

  // Zero tool calls — model directly emits 14-char visible reply.
  const session = { id: recv.sessionId };
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 1,
    data: {
      turnId: 'turn-1459',
      step: 0,
      segmentIndex: 0,
      message: { id: 'm1', content: [{ type: 'text', text: 'R6_OK_14CHARS!' }] },
    },
  });
  engine.collector.onSessionEvent(session, {
    type: 'turn/end',
    seq: 2,
    data: { turnId: 'turn-1459', reason: { kind: 'completed' } },
  });
  await engine.collector.flush();

  assert.equal(service.sent.length, 1);
  assert.equal(service.sent[0].accountMid, ACCOUNT_MID);
  assert.equal(service.sent[0].targetMid, OWNER_MID);
  assert.equal(service.sent[0].text, 'R6_OK_14CHARS!');
  assert.equal(confirmedMemory.length, 1);
  assert.equal(confirmedMemory[0].conversationId, 'bili:owner');
  assert.equal(confirmedMemory[0].text, 'R6_OK_14CHARS!');
  assert.equal(engine.status().counters.confirmed, 1);

  engine.dispose();
});

test('E2E 2: URL and newline preservation, out-of-order segments, duplicate events, and pre-tool chatter filtering', async () => {
  const service = createMockDmService();
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
  });

  const recv = await engine.receiveInbound({
    senderMid: OWNER_MID,
    text: '推荐个视频',
    msgKey: 'mk-in-url',
    seqno: 2,
    ts: 1735600010,
  });
  const binding = engine.bindTurn({ turnId: 'turn-url', event: recv.event, sessionId: recv.sessionId });
  assert.equal(binding.enabled, true);

  const session = { id: recv.sessionId };
  // Pre-tool chatter (must NOT be sent!)
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 10,
    data: {
      turnId: 'turn-url',
      step: 0,
      segmentIndex: 0,
      message: {
        id: 'pre-tool',
        content: [
          { type: 'text', text: 'Let me check history first...' },
          { type: 'tool-call', name: 'bili.dm_history' },
        ],
      },
    },
  });
  engine.collector.onSessionEvent(session, { type: 'tool/call', seq: 11, data: { turnId: 'turn-url', step: 0 } });
  engine.collector.onSessionEvent(session, { type: 'tool/result', seq: 12, data: { turnId: 'turn-url', step: 0 } });

  // Interrupted segment (must NOT be sent!)
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 13,
    data: {
      turnId: 'turn-url',
      step: 1,
      segmentIndex: 0,
      interrupted: true,
      message: { id: 'interrupted-1', content: [{ type: 'text', text: 'INTERRUPTED_DRAFT' }] },
    },
  });

  // Final reply arriving OUT OF ORDER (segment 1 before segment 0) + duplicate seq!
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 15,
    data: {
      turnId: 'turn-url',
      step: 1,
      segmentIndex: 1,
      message: {
        id: 'final-seg-1',
        content: [{ type: 'text', text: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2\n\n\n\n第二段说明' }],
      },
    },
  });
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 14,
    data: {
      turnId: 'turn-url',
      step: 1,
      segmentIndex: 0,
      message: { id: 'final-seg-0', content: [{ type: 'text', text: '给你找到这个：' }] },
    },
  });
  // Duplicate seq=14 and duplicate msgId='final-seg-1'
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 14,
    data: {
      turnId: 'turn-url',
      step: 1,
      segmentIndex: 0,
      message: { id: 'final-seg-0-dup', content: [{ type: 'text', text: 'DUPLICATE_SEQ' }] },
    },
  });
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 16,
    data: {
      turnId: 'turn-url',
      step: 1,
      segmentIndex: 1,
      message: { id: 'final-seg-1', content: [{ type: 'text', text: 'DUPLICATE_MSG_ID' }] },
    },
  });
  engine.collector.onSessionEvent(session, {
    type: 'turn/end',
    seq: 17,
    data: { turnId: 'turn-url', reason: { kind: 'completed' } },
  });
  await engine.collector.flush();

  assert.equal(service.sent.length, 1);
  assert.equal(
    service.sent[0].text,
    '给你找到这个：\nhttps://www.bilibili.com/video/BV1xx411c7mD?p=2\n\n第二段说明',
  );

  // Aborted / error turns must never send.
  const recv2 = await engine.receiveInbound({
    senderMid: OWNER_MID,
    text: '再发一条',
    msgKey: 'mk-in-abort',
    seqno: 3,
    ts: 1735600020,
  });
  engine.bindTurn({ turnId: 'turn-abort', event: recv2.event, sessionId: recv2.sessionId });
  engine.collector.onSessionEvent(session, {
    type: 'assistant/message',
    seq: 20,
    data: { turnId: 'turn-abort', step: 0, message: { id: 'abort-m', content: [{ type: 'text', text: 'SHOULD_NOT_SEND' }] } },
  });
  engine.collector.onSessionEvent(session, {
    type: 'turn/end',
    seq: 21,
    data: { turnId: 'turn-abort', reason: { kind: 'aborted' } },
  });
  await engine.collector.flush();
  assert.equal(service.sent.length, 1);

  engine.dispose();
});

test('E2E 3: Inbound coalescing, dedup, recall-in-buffer, self-echo drop, and owner mismatch fail-closed', async () => {
  const batches = [];
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service: createMockDmService(),
    config: { coalesce: { initialDelayMs: 60, extendMs: 30, capMs: 120, maxWaitMs: 300 } },
    hooks: {
      onInboundBatch: (b) => batches.push(b),
    },
  });

  // Self-sent echo dropped
  const selfRes = await engine.receiveInbound({ senderMid: ACCOUNT_MID, text: 'echo', msgKey: 'mk-self', seqno: 1 });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.errorCode, DM_CODES.SELF_MESSAGE_IGNORED);

  // Claiming owner for a non-owner mid fails closed
  const mismatchRes = await engine.receiveInbound({ senderMid: PEER_A, isOwner: true, text: 'impostor', msgKey: 'mk-imp', seqno: 1 });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.errorCode, DM_CODES.OWNER_MISMATCH);

  // Burst from Owner + concurrent message from Peer A: Owner messages coalesce, Peer A stays isolated!
  const p1 = engine.receiveInbound({ senderMid: OWNER_MID, text: '第一句', msgKey: 'mk-o-1', seqno: 10, ts: 1735600100 });
  const p2 = engine.receiveInbound({ senderMid: PEER_A, text: '旁人消息', msgKey: 'mk-p-1', seqno: 1, ts: 1735600101 });
  const p3 = engine.receiveInbound({ senderMid: OWNER_MID, text: '第二句', msgKey: 'mk-o-2', seqno: 11, ts: 1735600102 });
  // Duplicate of mk-o-1 must be ignored
  const dup = await engine.receiveInbound({ senderMid: OWNER_MID, text: '第一句', msgKey: 'mk-o-1', seqno: 10, ts: 1735600100 });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.code, DM_CODES.DUPLICATE_INBOUND);

  // Message then recalled while still in coalescer buffer!
  const pRecTarget = engine.receiveInbound({ senderMid: PEER_B, text: '发错了', msgKey: 'mk-pb-1', seqno: 1, ts: 1735600103 });
  const recRes = await engine.receiveInbound({ senderMid: PEER_B, type: 'message.recalled', msgKey: 'mk-pb-1', seqno: 2, ts: 1735600104 });
  assert.equal(recRes.recalledInBuffer, true);
  assert.equal(await pRecTarget, null);

  await Promise.all([p1, p2, p3]);
  assert.equal(batches.length, 2);

  const ownerBatch = batches.find((b) => b.event.conversation.id === 'bili:owner');
  const peerBatch = batches.find((b) => b.event.conversation.id === `bili:peer:${PEER_A}`);
  assert.ok(ownerBatch);
  assert.ok(peerBatch);
  assert.equal(ownerBatch.event.content[0].text, '第一句\n第二句');
  assert.equal(ownerBatch.meta.mergedCount, 2);
  assert.equal(peerBatch.event.content[0].text, '旁人消息');
  assert.notEqual(ownerBatch.sessionId, peerBatch.sessionId);

  // Newest-first poll batch (`receiveInboundBatch`) sorts chronologically and skips already-seen seqnos.
  const pollBatch = await engine.receiveInboundBatch([
    { senderMid: OWNER_MID, text: '后发', msgKey: 'mk-o-4', seqno: 13, ts: 1735600120 },
    { senderMid: OWNER_MID, text: '先发', msgKey: 'mk-o-3', seqno: 12, ts: 1735600110 },
    { senderMid: OWNER_MID, text: '旧消息', msgKey: 'mk-o-old', seqno: 9, ts: 1735600090 },
  ]);
  assert.equal(pollBatch.results.length, 1);
  assert.equal(pollBatch.results[0].event.content[0].text, '先发\n后发');

  engine.dispose();
});

test('E2E 4: Cross-user isolation, peer default-off, window rotation, stale/subagent/proactive/TTL rejection', async () => {
  let clock = 1_735_600_000_000;
  const service = createMockDmService();
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
    config: { bindingTtlMs: 10_000, sessionIdleMs: 60_000 },
    now: () => clock,
  });

  // Peer auto-send is OFF by default.
  const peerIn = await engine.receiveInbound({ senderMid: PEER_A, text: 'hi', msgKey: 'mk-p-off', seqno: 1, ts: 1735600001 });
  const peerBind = engine.bindTurn({ turnId: 'turn-peer-off', event: peerIn.event, sessionId: peerIn.sessionId });
  assert.equal(peerBind.enabled, false);
  assert.equal(peerBind.reason, DM_CODES.PEER_AUTO_SEND_DISABLED);

  // Proactive / cold-start / synthetic turn is NOT auto-sent.
  const proBind = engine.bindTurn({
    turnId: 'turn-proactive',
    conversationId: 'bili:owner',
    inboundMessageId: '',
    syntheticAnchor: true,
  });
  assert.equal(proBind.enabled, false);
  assert.equal(proBind.reason, DM_CODES.PROACTIVE_NOT_AUTO_SENT);

  // Missing sessionId rejected with INVALID_SESSION.
  const noSidBind = engine.bindTurn({
    turnId: 'turn-no-sid',
    conversationId: 'bili:owner',
    inboundMessageId: 'non-existent-mid',
  });
  assert.equal(noSidBind.enabled, false);
  assert.equal(noSidBind.reason, DM_CODES.INVALID_SESSION);

  // Unbound inboundMessageId (even with valid sessionId format) rejected with INBOUND_BINDING_MISSING.
  const missingBind = engine.bindTurn({
    turnId: 'turn-missing',
    conversationId: 'bili:owner',
    inboundMessageId: 'non-existent-mid',
    sessionId: 'bili-whale-chat-w-00000000000000000000000000000001',
  });
  assert.equal(missingBind.enabled, false);
  assert.equal(missingBind.reason, DM_CODES.INBOUND_BINDING_MISSING);

  // Owner inbound + subagent sid rejected.
  const ownerIn = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'hello', msgKey: 'mk-o-rot', seqno: 1, ts: 1735600002 });
  const subBind = engine.bindTurn({ turnId: 'turn-sub', event: ownerIn.event, sessionId: 'bili-whale-chat-subagent-1' });
  assert.equal(subBind.enabled, false);
  assert.equal(subBind.reason, DM_CODES.INVALID_SESSION);

  // Valid bind, then tampering targetMid on delivery fails with BINDING_MISMATCH.
  const validBind = engine.bindTurn({ turnId: 'turn-tamper', event: ownerIn.event, sessionId: ownerIn.sessionId });
  assert.equal(validBind.enabled, true);
  const tampered = await engine.deliverTurnReply({ ...validBind, targetMid: PEER_A, text: 'hijack' });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.errorCode, DM_CODES.BINDING_MISMATCH);
  assert.equal(service.sent.length, 0);

  // Window rotation archives old session; delivering on rotated old session is rejected (SESSION_STALE)!
  const rot = engine.rotateSession('bili:owner');
  assert.equal(rot.ok, true);
  assert.notEqual(rot.sessionId, ownerIn.sessionId);
  const staleDeliver = await engine.deliverTurnReply({ ...validBind, text: 'late from old window' });
  assert.equal(staleDeliver.ok, false);
  assert.equal(staleDeliver.errorCode, DM_CODES.SESSION_STALE);
  assert.equal(service.sent.length, 0);

  // Binding TTL expiration rejected.
  const ownerIn2 = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'ttl test', msgKey: 'mk-o-ttl', seqno: 2, ts: 1735600003 });
  assert.equal(ownerIn2.sessionId, rot.sessionId);
  const ttlBind = engine.bindTurn({ turnId: 'turn-ttl', event: ownerIn2.event, sessionId: ownerIn2.sessionId });
  assert.equal(ttlBind.enabled, true);
  clock += 15_000; // exceed 10_000ms bindingTtlMs
  const expired = await engine.deliverTurnReply({ ...ttlBind, text: 'too late' });
  assert.equal(expired.ok, false);
  assert.equal(expired.errorCode, DM_CODES.BINDING_EXPIRED);
  assert.equal(service.sent.length, 0);

  engine.dispose();
});

test('E2E 5: QQ-parity outbound sanitization (introspect, think, boundary leak, placeholders)', () => {
  // Split <内省> across segments + visible text preserved
  const r1 = sanitizeDmSegments([
    { text: '好的，我看看<内', msgIndex: 0 },
    { text: '省>先记录一下心情</内省>明天见', msgIndex: 0 },
  ]);
  assert.equal(r1.drop, false);
  assert.equal(r1.text, '好的，我看看明天见');
  assert.equal(r1.introspect, '先记录一下心情');

  // Pure full-width ＜内省＞ dropped silently
  const r2 = sanitizeDmSegments('＜内省＞今天不想打扰他＜／内省＞');
  assert.equal(r2.drop, true);
  assert.equal(r2.dropReason, 'silent_introspect');
  assert.equal(r2.introspect, '今天不想打扰他');

  // Unclosed <内省> hides trailing text
  const r3 = sanitizeDmSegments('你好呀<内省>未闭合内心戏');
  assert.equal(r3.drop, false);
  assert.equal(r3.text, '你好呀');

  // Split <think> pure drop
  const r4 = sanitizeDmSegments([{ text: '<thi', msgIndex: 0 }, { text: 'nk>secret reasoning</think>', msgIndex: 0 }]);
  assert.equal(r4.drop, true);
  assert.equal(r4.dropReason, 'empty_after_think_strip');

  // Boundary leakage stripped while preserving normal URL
  const r5 = sanitizeDmSegments(
    'Time sampled while preparing turn: 2026-12-31\n<user_message channel="bili">leaked prompt</user_message>\n正常回复 https://www.bilibili.com/video/BV1xx411c7mD',
  );
  assert.equal(r5.drop, false);
  assert.equal(r5.text, '正常回复 https://www.bilibili.com/video/BV1xx411c7mD');

  // Tool placeholder '...' and recall tombstone dropped
  assert.equal(sanitizeDmSegments('...').dropReason, 'tool_placeholder');
  assert.equal(sanitizeDmSegments('[the message was recalled by the sender]').dropReason, 'recall_placeholder');
});

test('E2E 6: Cross-restart SQLite persistence, idempotency, unknown verify-before-resend, delayed receipt, and reconcile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r6-dm-'));
  const dbPath = path.join(tmpDir, 'dm.sqlite');

  try {
    let mode = 'confirm';
    let verifyMode = 'miss';
    let externalConfirmed = false;
    const confirmedRecords = [];
    const logs = [];
    const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };

    const makeService = () => createMockDmService({
      sendText: async ({ idempotencyKey }) => {
        if (mode === 'confirm') return { status: 'confirmed', msgKey: `mk-ok-${idempotencyKey.slice(0, 8)}` };
        if (mode === 'timeout') return { status: 'unknown', errorCode: DM_CODES.TRANSPORT_TIMEOUT };
        if (mode === 'fail') return { status: 'failed', errorCode: DM_CODES.RATE_LIMITED };
        return { status: 'unknown', errorCode: DM_CODES.TRANSPORT_NETWORK_UNCERTAIN };
      },
      verifyReceipt: async ({ idempotencyKey }) => {
        if (verifyMode === 'hit') return { status: 'confirmed', msgKey: `mk-verified-${idempotencyKey.slice(0, 8)}` };
        if (verifyMode === 'not_found') return { status: 'not_found' };
        return { status: 'unknown', errorCode: DM_CODES.VERIFY_ERROR };
      },
    });

    // --- Boot 1 ---
    const store1 = createSqliteDmStore(dbPath);
    const service1 = makeService();
    const engine1 = createBiliDmEngine({
      accountMid: ACCOUNT_MID,
      ownerMid: OWNER_MID,
      store: store1,
      service: service1,
      logger,
      hooks: {
        onConfirmed: (r) => confirmedRecords.push(r),
        hasExternalConfirmedOutbound: () => externalConfirmed,
      },
    });

    // 1. Confirmed delivery + duplicate call
    const in1 = await engine1.receiveInbound({ senderMid: OWNER_MID, text: 'CANARY_SECRET_IN_1', msgKey: 'mk-r-1', seqno: 1, ts: 1735601001 });
    const b1 = engine1.bindTurn({ turnId: 'turn-r-1', event: in1.event, sessionId: in1.sessionId });
    const d1 = await engine1.deliverTurnReply({ ...b1, text: 'CANARY_SECRET_OUT_1' });
    assert.equal(d1.ok, true);
    assert.equal(d1.status, 'confirmed');
    assert.equal(d1.sendCount, 1);
    assert.equal(confirmedRecords.length, 1);

    const d1Dup = await engine1.deliverTurnReply({ ...b1, text: 'CANARY_SECRET_OUT_1' });
    assert.equal(d1Dup.duplicate, true);
    assert.equal(d1Dup.sendCount, 0);
    assert.equal(confirmedRecords.length, 1);

    // Late failed receipt MUST NOT downgrade confirmed delivery!
    const downgrade = await engine1.confirmReceipt({ idempotencyKey: d1.idempotencyKey, status: 'failed', errorCode: DM_CODES.API_REJECTED });
    assert.equal(downgrade.status, 'confirmed');
    assert.equal(downgrade.duplicate, true);

    // 2. Timeout -> immediate verify hit -> confirmed without resend
    mode = 'timeout';
    verifyMode = 'hit';
    const in2 = await engine1.receiveInbound({ senderMid: OWNER_MID, text: 'msg2', msgKey: 'mk-r-2', seqno: 2, ts: 1735601002 });
    const b2 = engine1.bindTurn({ turnId: 'turn-r-2', event: in2.event, sessionId: in2.sessionId });
    const d2 = await engine1.deliverTurnReply({ ...b2, text: 'timeout but landed' });
    assert.equal(d2.ok, true);
    assert.equal(d2.reconciled, true);
    assert.equal(d2.status, 'confirmed');
    assert.equal(d2.sendCount, 1);
    assert.equal(confirmedRecords.length, 2);

    // 3. Timeout -> verify miss -> stays unknown, NO memory sync, NO blind resend on retry
    mode = 'timeout';
    verifyMode = 'miss';
    const in3 = await engine1.receiveInbound({ senderMid: OWNER_MID, text: 'msg3', msgKey: 'mk-r-3', seqno: 3, ts: 1735601003 });
    const b3 = engine1.bindTurn({ turnId: 'turn-r-3', event: in3.event, sessionId: in3.sessionId });
    const d3 = await engine1.deliverTurnReply({ ...b3, text: 'unknown pending text' });
    assert.equal(d3.ok, false);
    assert.equal(d3.status, 'unknown');
    assert.equal(d3.sendCount, 1);
    assert.equal(confirmedRecords.length, 2);

    const d3Retry = await engine1.deliverTurnReply({ ...b3, text: 'unknown pending text' });
    assert.equal(d3Retry.ok, false);
    assert.equal(d3Retry.duplicate, true);
    assert.equal(d3Retry.status, 'unknown');
    assert.equal(d3Retry.sendCount, 0); // NEVER blindly resends!

    // Mutual exclusion check: active unknown delivery blocks manual send via hasActiveOrConfirmedDelivery
    assert.ok(engine1.hasActiveOrConfirmedDelivery('turn-r-3'));

    // External confirmed send blocks auto-send
    externalConfirmed = true;
    mode = 'confirm';
    const in4 = await engine1.receiveInbound({ senderMid: OWNER_MID, text: 'msg4', msgKey: 'mk-r-4', seqno: 4, ts: 1735601004 });
    const b4 = engine1.bindTurn({ turnId: 'turn-r-4', event: in4.event, sessionId: in4.sessionId });
    const d4 = await engine1.deliverTurnReply({ ...b4, text: 'blocked by manual' });
    assert.equal(d4.ok, false);
    assert.equal(d4.errorCode, DM_CODES.PARALLEL_MANUAL_SEND_BLOCKED);
    assert.equal(d4.sendCount, 0);
    externalConfirmed = false;

    // 4. Delayed receipt promotion on another unknown row
    mode = 'timeout';
    verifyMode = 'miss';
    const in5 = await engine1.receiveInbound({ senderMid: OWNER_MID, text: 'msg5', msgKey: 'mk-r-5', seqno: 5, ts: 1735601005 });
    const b5 = engine1.bindTurn({ turnId: 'turn-r-5', event: in5.event, sessionId: in5.sessionId });
    const d5 = await engine1.deliverTurnReply({ ...b5, text: 'delayed receipt reply' });
    assert.equal(d5.status, 'unknown');
    const promo = await engine1.confirmReceipt({
      turnId: 'turn-r-5',
      conversationId: 'bili:owner',
      status: 'confirmed',
      msgKey: 'mk-late-5',
      text: 'delayed receipt reply',
    });
    assert.equal(promo.ok, true);
    assert.equal(promo.status, 'confirmed');
    assert.equal(confirmedRecords.length, 3);

    // Ensure logs and status NEVER contain raw canary message text!
    const statusJson = JSON.stringify(engine1.status());
    const allLogs = logs.join('\n');
    assert.equal(statusJson.includes('CANARY_SECRET'), false);
    assert.equal(allLogs.includes('CANARY_SECRET'), false);

    engine1.dispose();
    store1.close();

    // --- Boot 2 (Process Restart on same SQLite DB!) ---
    verifyMode = 'hit';
    const store2 = createSqliteDmStore(dbPath);
    const service2 = makeService();
    const engine2 = createBiliDmEngine({
      accountMid: ACCOUNT_MID,
      ownerMid: OWNER_MID,
      store: store2,
      service: service2,
      hooks: {
        onConfirmed: (r) => confirmedRecords.push(r),
      },
    });

    // Inbound dedup survives restart!
    const dupAfterRestart = await engine2.receiveInbound({ senderMid: OWNER_MID, text: 'CANARY_SECRET_IN_1', msgKey: 'mk-r-1', seqno: 1, ts: 1735601001 });
    assert.equal(dupAfterRestart.duplicate, true);
    assert.equal(dupAfterRestart.code, DM_CODES.DUPLICATE_INBOUND);

    // Delivery idempotency survives restart (0 sends)!
    const dupDelivAfterRestart = await engine2.deliverTurnReply({ ...b1, text: 'CANARY_SECRET_OUT_1' });
    assert.equal(dupDelivAfterRestart.ok, true);
    assert.equal(dupDelivAfterRestart.duplicate, true);
    assert.equal(dupDelivAfterRestart.sendCount, 0);
    assert.equal(service2.sent.length, 0);

    // Pending unknown row (turn-r-3) reconciles cleanly after restart without resending!
    const recSummary = await engine2.reconcilePending([
      { idempotencyKey: d3.idempotencyKey, text: 'unknown pending text' },
    ]);
    assert.equal(recSummary.checked, 1);
    assert.equal(recSummary.confirmed, 1);
    assert.equal(recSummary.stillUnknown, 0);
    assert.equal(service2.sent.length, 0);
    assert.equal(confirmedRecords.length, 4);

    engine2.dispose();
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('E2E 7: In-flight concurrent dedup and stop-send kill switch', async () => {
  let releaseSend;
  const service = createMockDmService({
    sendText: () => new Promise((resolve) => {
      releaseSend = () => resolve({ status: 'confirmed', msgKey: 'mk-inflight-1' });
    }),
  });
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    store: createMemoryDmStore(),
    service,
  });

  const recv = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'ping', msgKey: 'mk-if-1', seqno: 1, ts: 1735602001 });
  const bind = engine.bindTurn({ turnId: 'turn-if-1', event: recv.event, sessionId: recv.sessionId });

  // Concurrent duplicate call while first send is in-flight -> second returns in_flight with sendCount 0.
  const firstCall = engine.deliverTurnReply({ ...bind, text: 'pong' });
  const secondCall = await engine.deliverTurnReply({ ...bind, text: 'pong' });
  assert.equal(secondCall.duplicate, true);
  assert.equal(secondCall.status, 'in_flight');
  assert.equal(secondCall.sendCount, 0);

  releaseSend();
  const firstRes = await firstCall;
  assert.equal(firstRes.status, 'confirmed');
  assert.equal(service.sent.length, 1);

  // Stop-send kill switch disables auto-send immediately with zero sends.
  engine.setAutoSend(false);
  assert.equal(engine.status().mode, 'stopped');
  const recv2 = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'ping2', msgKey: 'mk-if-2', seqno: 2, ts: 1735602002 });
  const stoppedBind = engine.bindTurn({ turnId: 'turn-if-2', event: recv2.event, sessionId: recv2.sessionId });
  assert.equal(stoppedBind.enabled, false);
  assert.equal(stoppedBind.mode, 'stopped');
  assert.equal(stoppedBind.reason, DM_CODES.AUTO_SEND_DISABLED);

  // Disabled service also enforces stopped mode.
  const disabledEngine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service: createDisabledDmService(),
  });
  assert.equal(disabledEngine.status().mode, 'stopped');
  disabledEngine.dispose();
  engine.dispose();
});

test('E2E 8: Concurrent multi-user isolation, oversized DM truncation, thrown transport, missing msgKey, and explicit retry', async () => {
  let behavior = 'ok';
  const service = createMockDmService({
    sendText: async ({ targetMid }) => {
      if (behavior === 'throw') throw new Error('ECONNRESET');
      if (behavior === 'empty_key') return { status: 'confirmed', msgKey: '' };
      if (behavior === 'fail_once') {
        behavior = 'ok';
        return { status: 'failed', errorCode: DM_CODES.RATE_LIMITED };
      }
      return { status: 'confirmed', msgKey: `mk-c-${targetMid}-${Date.now()}` };
    },
    verifyReceipt: async () => ({ status: 'not_found' }),
  });
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
    config: { allowPeerAutoSend: true },
  });

  // Oversized 25,000 Chinese-char DM + control-char label stays within protocol 64KB event limit.
  const hugeIn = await engine.receiveInbound({
    senderMid: OWNER_MID,
    senderLabel: 'Owner\x00\x1f' + 'X'.repeat(150),
    text: '字'.repeat(25_000),
    msgKey: 'mk-huge',
    seqno: 1,
    ts: 1735603001,
  });
  assert.equal(hugeIn.ok, true);
  assert.ok(hugeIn.event.sender.label.length <= 96);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeIn.event)) <= 65536);

  // Concurrent owner + peer A + peer B deliver strictly to their own targets.
  const [inO, inA, inB] = await Promise.all([
    engine.receiveInbound({ senderMid: OWNER_MID, text: 'from O', msgKey: 'mk-m-o', seqno: 2, ts: 1735603002 }),
    engine.receiveInbound({ senderMid: PEER_A, text: 'from A', msgKey: 'mk-m-a', seqno: 1, ts: 1735603002 }),
    engine.receiveInbound({ senderMid: PEER_B, text: 'from B', msgKey: 'mk-m-b', seqno: 1, ts: 1735603002 }),
  ]);
  const [bO, bA, bB] = [
    engine.bindTurn({ turnId: 'turn-m-o', event: inO.event, sessionId: inO.sessionId }),
    engine.bindTurn({ turnId: 'turn-m-a', event: inA.event, sessionId: inA.sessionId }),
    engine.bindTurn({ turnId: 'turn-m-b', event: inB.event, sessionId: inB.sessionId }),
  ];
  const [rO, rA, rB] = await Promise.all([
    engine.deliverTurnReply({ ...bO, text: 'reply O' }),
    engine.deliverTurnReply({ ...bA, text: 'reply A' }),
    engine.deliverTurnReply({ ...bB, text: 'reply B' }),
  ]);
  assert.equal(rO.status, 'confirmed');
  assert.equal(rA.status, 'confirmed');
  assert.equal(rB.status, 'confirmed');
  assert.equal(service.sent.find((s) => s.text === 'reply O')?.targetMid, OWNER_MID);
  assert.equal(service.sent.find((s) => s.text === 'reply A')?.targetMid, PEER_A);
  assert.equal(service.sent.find((s) => s.text === 'reply B')?.targetMid, PEER_B);

  // Thrown transport error -> unknown (never crashes).
  behavior = 'throw';
  const inThrow = await engine.receiveInbound({ senderMid: OWNER_MID, text: 't', msgKey: 'mk-th', seqno: 3, ts: 1735603003 });
  const bThrow = engine.bindTurn({ turnId: 'turn-th', event: inThrow.event, sessionId: inThrow.sessionId });
  const dThrow = await engine.deliverTurnReply({ ...bThrow, text: 'net err' });
  assert.equal(dThrow.status, 'unknown');
  assert.equal(dThrow.errorCode, DM_CODES.TRANSPORT_NETWORK_UNCERTAIN);

  // Confirmed response with missing msgKey -> downgraded to unknown (RECEIPT_KEY_MISSING).
  behavior = 'empty_key';
  const inEmptyKey = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'ek', msgKey: 'mk-ek', seqno: 4, ts: 1735603004 });
  const bEmptyKey = engine.bindTurn({ turnId: 'turn-ek', event: inEmptyKey.event, sessionId: inEmptyKey.sessionId });
  const dEmptyKey = await engine.deliverTurnReply({ ...bEmptyKey, text: 'no key' });
  assert.equal(dEmptyKey.status, 'unknown');
  assert.equal(dEmptyKey.errorCode, DM_CODES.RECEIPT_KEY_MISSING);

  // Definite failure does not auto-retry without retry:true, succeeds when retry:true is explicitly set.
  behavior = 'fail_once';
  const inFail = await engine.receiveInbound({ senderMid: OWNER_MID, text: 'fl', msgKey: 'mk-fl', seqno: 5, ts: 1735603005 });
  const bFail = engine.bindTurn({ turnId: 'turn-fl', event: inFail.event, sessionId: inFail.sessionId });
  const dFail1 = await engine.deliverTurnReply({ ...bFail, text: 'rate limited' });
  assert.equal(dFail1.status, 'failed');
  assert.equal(dFail1.errorCode, DM_CODES.RATE_LIMITED);
  const dFailDup = await engine.deliverTurnReply({ ...bFail, text: 'rate limited' });
  assert.equal(dFailDup.duplicate, true);
  assert.equal(dFailDup.sendCount, 0);
  const dRetry = await engine.deliverTurnReply({ ...bFail, text: 'rate limited', retry: true });
  assert.equal(dRetry.status, 'confirmed');
  assert.equal(dRetry.sendCount, 1);

  // Standalone recall event cannot bind a delivery turn.
  const recOnly = await engine.receiveInbound({ senderMid: OWNER_MID, type: 'message.recalled', msgKey: 'mk-gone', seqno: 6, ts: 1735603006 });
  assert.equal(recOnly.recalled, true);
  const recBind = engine.bindTurn({ turnId: 'turn-rec', event: recOnly.event, sessionId: inFail.sessionId });
  assert.equal(recBind.enabled, false);
  assert.equal(recBind.reason, DM_CODES.INBOUND_BINDING_MISSING);

  engine.dispose();
});

test('E2E 9: normalizeInbound and createReplyRouter compatibility exports (attribution, dedup, tamper guard)', async () => {
  // 1. Standalone normalizeInbound single message + batch + identity validation
  const normOwner = normalizeInbound(
    { senderMid: OWNER_MID, senderLabel: 'Owner', text: '看下 BV1xx411c7mD', msgKey: 'mk-n-1', seqno: 1, ts: 1735604001 },
    { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
  );
  assert.equal(normOwner.ok, true);
  assert.equal(normOwner.event.platform, 'bili');
  assert.equal(normOwner.event.conversation.id, 'bili:owner');
  assert.equal(normOwner.meta.isOwner, true);
  assert.equal(normOwner.dedupKey, 'k:mk-n-1');
  assert.equal(normOwner.event.content.some((c) => c.type === 'resource' && c.resource.kind === 'video'), true);

  // Batch burst merges chronologically and deduplicates identical msgKey
  const normBatch = normalizeInbound(
    [
      { senderMid: OWNER_MID, text: '第二句', msgKey: 'mk-nb-2', seqno: 2, ts: 1735604002 },
      { senderMid: OWNER_MID, text: '第一句', msgKey: 'mk-nb-1', seqno: 1, ts: 1735604001 },
      { senderMid: OWNER_MID, text: '第一句', msgKey: 'mk-nb-1', seqno: 1, ts: 1735604001 },
    ],
    { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
  );
  assert.equal(normBatch.ok, true);
  assert.equal(normBatch.meta.mergedCount, 2);
  assert.equal(normBatch.event.content[0].text, '第一句\n第二句');

  // Mixed senders, self-echo, and owner mismatch fail closed
  assert.equal(
    normalizeInbound(
      [
        { senderMid: OWNER_MID, text: 'a', msgKey: 'mk-x1', seqno: 1, ts: 1735604001 },
        { senderMid: PEER_A, text: 'b', msgKey: 'mk-x2', seqno: 1, ts: 1735604002 },
      ],
      { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
    ).errorCode,
    DM_CODES.ACTOR_MISMATCH,
  );
  assert.equal(
    normalizeInbound({ senderMid: ACCOUNT_MID, text: 'self' }, { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID }).errorCode,
    DM_CODES.SELF_MESSAGE_IGNORED,
  );
  assert.equal(
    normalizeInbound({ senderMid: PEER_A, isOwner: true, text: 'fake' }, { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID }).errorCode,
    DM_CODES.OWNER_MISMATCH,
  );

  // 2. Standalone createReplyRouter: auto-delivery, dedup, tamper rejection, unbound rejection
  const confirmed = [];
  const service = createMockDmService({
    sendText: async ({ targetMid }) => ({ status: 'confirmed', msgKey: `mk-router-${targetMid}` }),
  });
  const router = createReplyRouter({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
    hooks: { onConfirmed: (r) => confirmed.push(r) },
  });

  const inbound = await router.receiveInbound({
    senderMid: OWNER_MID,
    text: '在吗？',
    msgKey: 'mk-rt-in-1',
    seqno: 1,
    ts: 1735604100,
  });
  assert.equal(inbound.ok, true);
  const bound = router.bindTurn({ turnId: 'turn-rt-1', event: inbound.event, sessionId: inbound.sessionId });
  assert.equal(bound.enabled, true);

  // Route reply using only { turnId, text } -> resolves immutable turn binding automatically
  const sent1 = await router.routeReply({ turnId: 'turn-rt-1', text: '在的，刚看到！<内省>心情不错</内省>' });
  assert.equal(sent1.ok, true);
  assert.equal(sent1.status, 'confirmed');
  assert.equal(sent1.sendCount, 1);
  assert.equal(service.sent.length, 1);
  assert.equal(service.sent[0].targetMid, OWNER_MID);
  assert.equal(service.sent[0].text, '在的，刚看到！');
  assert.equal(confirmed.length, 1);

  // Duplicate routeReply does NOT resend
  const sentDup = await router.routeReply({ turnId: 'turn-rt-1', text: '在的，刚看到！' });
  assert.equal(sentDup.ok, true);
  assert.equal(sentDup.duplicate, true);
  assert.equal(sentDup.sendCount, 0);
  assert.equal(service.sent.length, 1);

  // Tampering targetMid fails closed with BINDING_MISMATCH
  const inbound2 = await router.receiveInbound({
    senderMid: OWNER_MID,
    text: '第二条',
    msgKey: 'mk-rt-in-2',
    seqno: 2,
    ts: 1735604101,
  });
  router.bindTurn({ turnId: 'turn-rt-2', event: inbound2.event, sessionId: inbound2.sessionId });
  const hijack = await router.routeReply({ turnId: 'turn-rt-2', targetMid: PEER_A, text: 'hijack' });
  assert.equal(hijack.ok, false);
  assert.equal(hijack.errorCode, DM_CODES.BINDING_MISMATCH);
  assert.equal(hijack.sendCount, 0);

  // Unbound turnId fails closed with BINDING_NOT_FOUND
  const unbound = await router.routeReply({ turnId: 'turn-rt-missing', text: 'orphan' });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.errorCode, DM_CODES.BINDING_NOT_FOUND);

  // Wrapping an existing engine shares state and deduplication
  const wrapped = createReplyRouter({ engine: router.engine });
  const sentViaWrapped = await wrapped.routeReply({ turnId: 'turn-rt-1', text: '在的，刚看到！' });
  assert.equal(sentViaWrapped.duplicate, true);
  assert.equal(sentViaWrapped.sendCount, 0);
  wrapped.dispose(); // does not dispose externally owned engine
  assert.equal(router.status().counters.confirmed, 1);

  router.dispose();
});

test('E2E 10: Static safety audit (zero shell, zero live network, zero credential paths, zero manual dm commands)', () => {
  const dmDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sourceFiles = fs.readdirSync(dmDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(sourceFiles.length >= 6);
  for (const file of sourceFiles) {
    const src = fs.readFileSync(path.join(dmDir, file), 'utf8');
    assert.equal(/\bchild_process\b|\bexecFile\b|\bspawn\b/.test(src), false, `${file} must not invoke shell`);
    assert.equal(/\bfetch\s*\(|node:http|node:https|api\.vc\.bilibili\.com/.test(src), false, `${file} must stay offline with injected services`);
    assert.equal(/\.bili-ai|credentials\.json|SESSDATA|bili_jct/.test(src), false, `${file} must not read credentials`);
    assert.equal(/dm\s+--msg|--go\b/.test(src), false, `${file} must not instruct manual dm commands`);
  }
});
