import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { BILI_DELIVERY_CODES, sanitizeBiliSegments } from '../src/bili-delivery.mjs';
import { apply as applyAdapter } from '../adapters/dsh-bridge-context/index.js';
import { createBiliReplyForwarder } from '../adapters/dsh-bridge-context/bili-reply.mjs';
import { createMockDmTransport, createDisabledDmTransport, BILI_ERROR_CODES } from '../../tools/bili/lib/dm-transport.mjs';
import { startScheduler } from '../../tools/bili/plugin/scheduler.js';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';
const ACCOUNT_MID = '900001';
const OWNER_MID = '500100';
const PEER_A_MID = '600201';
const PEER_B_MID = '600202';

async function startHarness(dbFile, nowRef, { transport, deliveryConfig = {}, logger = null } = {}) {
  const prev = {
    WHALE_PILOT_CHAT: process.env.WHALE_PILOT_CHAT,
    WHALE_OWNER_QQ: process.env.WHALE_OWNER_QQ,
    WHALE_TRUSTED_QQS: process.env.WHALE_TRUSTED_QQS,
    WHALE_ALL_QQ: process.env.WHALE_ALL_QQ,
    WHALE_BILI_AUTO_SEND: process.env.WHALE_BILI_AUTO_SEND,
  };
  process.env.WHALE_PILOT_CHAT = `private:${OWNER_QQ}`;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_TRUSTED_QQS = OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';
  delete process.env.WHALE_BILI_AUTO_SEND;

  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: dbFile, participationContext: true, todayMaxBytes: 2000, contextMaxBytes: 4800 },
    logging: { dir: path.dirname(dbFile), console: false, audit: false },
    behavior: {
      dryRun: true,
      botQQ: BOT_QQ,
      botNick: 'Bot',
      adminUsers: [OWNER_QQ],
      groups: ['200000001'],
      mood: { enabled: false },
      privateWindow: { enabled: false, mode: 'off' },
    },
  });

  const bridge = new WhaleBridge(cfg, {
    now: () => nowRef.ms,
    biliTransport: transport,
    biliDeliveryConfig: { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID, ...deliveryConfig },
    ...(logger ? { logger } : {}),
  });
  await bridge.startServer();
  const port = bridge.httpServer.address().port;
  const base = `http://127.0.0.1:${port}/bridge`;
  const post = (p, body) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, json: await r.json() }));

  return {
    bridge,
    base,
    post,
    get,
    async close() {
      await bridge.stop();
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

function mountMockAdapter(base, { deliverBiliReply = undefined } = {}) {
  const handlers = {};
  const disposers = [];
  const ctx = {
    on(evt, fn) {
      handlers[evt] = handlers[evt] || [];
      handlers[evt].push(fn);
      return () => {
        handlers[evt] = (handlers[evt] || []).filter((f) => f !== fn);
      };
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    effect: (fn) => {
      const clean = fn();
      if (typeof clean === 'function') disposers.push(clean);
    },
  };
  applyAdapter(ctx, {
    bridgeUrl: base,
    timeoutMs: 1500,
    contextTimeoutMs: 1500,
    budgetMode: 'off',
    ...(deliverBiliReply ? { deliverBiliReply } : {}),
  });
  return {
    async preStep(sessionId, turn, mid, text = 'IN_TEXT') {
      const agent = { session: { id: sessionId } };
      const msg = {
        role: 'user',
        source: { kind: 'plugin:bili-dm' },
        content: [{ type: 'text', text: `<user_message channel="bili" mid="${mid}">\n${text}\n</user_message>` }],
      };
      let out = { kind: 'enter', messages: [msg] };
      for (const fn of handlers['agent/pre-step'] || []) {
        out = await fn({ agent, signal: { aborted: false }, turn }, async () => out);
      }
      return { agent, out };
    },
    emitSessionEvent(sessionId, event) {
      const session = { id: sessionId };
      for (const fn of handlers['session/event'] || []) fn(session, event);
    },
    disposeAgent(agent) {
      for (const fn of handlers['agent/disposed'] || []) fn({ agent });
    },
    disposeAll() {
      for (const d of disposers) d();
    },
  };
}

async function waitFor(cond, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

function qqContextText(h, nowRef, mid) {
  h.bridge.storage.recordMessage({
    chatType: 'private',
    chatId: `private:${OWNER_QQ}`,
    userId: OWNER_QQ,
    nick: 'Owner',
    isAdmin: true,
    isBot: false,
    triggered: true,
    messageId: mid,
    ts: Math.floor(nowRef.ms / 1000) + 10,
    textSummary: 'CHECK_QQ',
    rawText: 'CHECK_QQ',
  });
  return h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=${mid}&format=2&sessionId=onebot-private-${OWNER_QQ}-${mid}`);
}

test('R5 E2E 1: 12/30 14:59 counterexample (14 chars, 0 tool calls) auto-delivers via adapter -> bridge -> mock transport and syncs owner QQ memory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e1-'));
  const nowRef = { ms: Date.parse('2026-12-30T14:59:00+08:00') };
  const sent = [];
  const transport = createMockDmTransport(async (req) => {
    sent.push(req);
    return { status: 'confirmed', msgKey: 'mk-1459-01' };
  });
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport });
  const adapter = mountMockAdapter(h.base);
  try {
    const sid = 'bili-whale-chat-w-1459';
    const mid = 'dm-1459';
    const inbound = await h.post('/channel/inbound', {
      chatId: 'bili:owner',
      userId: OWNER_MID,
      nick: 'Owner',
      text: 'IN_1459',
      messageId: mid,
      sessionId: sid,
      isAdmin: true,
      isOwner: true,
      source: 'bili_dm_plugin',
      accountMid: ACCOUNT_MID,
      targetMid: OWNER_MID,
      ts: Math.floor(nowRef.ms / 1000),
    });
    assert.equal(inbound.status, 200);
    assert.equal(inbound.json.biliBinding.ok, true);

    await adapter.preStep(sid, 1, mid, 'IN_1459');
    const fourteenChars = 'R5_OK_14CHARS!';
    assert.equal(fourteenChars.length, 14);
    adapter.emitSessionEvent(sid, {
      type: 'assistant/message',
      seq: 1,
      data: { turn: 1, step: 1, message: { id: 'am-1', content: [{ type: 'text', text: fourteenChars }] } },
    });
    adapter.emitSessionEvent(sid, {
      type: 'turn/end',
      seq: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    await waitFor(() => sent.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].accountMid, ACCOUNT_MID);
    assert.equal(sent[0].targetMid, OWNER_MID);
    assert.equal(sent[0].text, fourteenChars);

    const status = await h.get('/channel/bili/status');
    assert.equal(status.json.mode, 'auto');
    assert.equal(status.json.transportKind, 'mock');
    assert.equal(status.json.counters.confirmed, 1);

    const qqCtx = await qqContextText(h, nowRef, 'qq-chk-1459');
    assert.equal((qqCtx.json.sections.dayText || '').includes(fourteenChars), true);

    // Ensure owner message was confirmed in DB with exact msg_key messageId
    const row = h.bridge.storage.db.prepare("SELECT seq, is_bot FROM messages WHERE chat_id='bili:owner' AND message_id='bili-mk-1459-01'").get();
    assert.equal(row?.is_bot, 1);
    const wt = h.bridge.storage.db.prepare("SELECT confirmed, source_sid FROM whale_window_turns WHERE chat_id='bili:owner' AND seq=?").get(row.seq);
    assert.deepEqual({ ...wt }, { confirmed: 1, source_sid: sid });
  } finally {
    adapter.disposeAll();
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 2: preserves normal URLs and newlines, reorders out-of-order segments, and suppresses pre-tool narration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e2-'));
  const nowRef = { ms: Date.parse('2026-12-30T15:10:00+08:00') };
  const sent = [];
  const transport = createMockDmTransport(async (req) => {
    sent.push(req);
    return { status: 'confirmed', msgKey: `mk-seq-${sent.length}` };
  });
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport });
  const adapter = mountMockAdapter(h.base);
  try {
    const sid = 'bili-whale-chat-w-order';
    const mid = 'dm-order';
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_ORDER', messageId: mid, sessionId: sid,
      isAdmin: true, isOwner: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID,
      ts: Math.floor(nowRef.ms / 1000),
    });
    await adapter.preStep(sid, 1, mid, 'IN_ORDER');

    // Step 1 narration + tool call (MUST be suppressed)
    adapter.emitSessionEvent(sid, {
      type: 'assistant/message', seq: 10,
      data: { turn: 1, step: 1, message: { id: 'pre-tool', content: [{ type: 'text', text: 'PRE_TOOL_TEXT' }, { type: 'tool-call', id: 'tc1', name: 'whale_memory' }] } },
    });
    adapter.emitSessionEvent(sid, { type: 'tool/call', seq: 11, data: { turn: 1, step: 1, callId: 'tc1', name: 'whale_memory' } });
    adapter.emitSessionEvent(sid, { type: 'tool/result', seq: 12, data: { turn: 1, step: 1, message: { toolCallId: 'tc1' } } });

    // Step 2 out-of-order segments + reasoning block + normal URL & newline
    adapter.emitSessionEvent(sid, {
      type: 'assistant/message', seq: 21,
      data: { turn: 1, step: 2, segmentIndex: 1, message: { id: 's2-b', content: [{ type: 'text', text: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' }] } },
    });
    adapter.emitSessionEvent(sid, {
      type: 'assistant/message', seq: 20,
      data: { turn: 1, step: 2, segmentIndex: 0, message: { id: 's2-a', content: [{ type: 'reasoning', text: 'HIDDEN_REASON' }, { type: 'text', text: 'FINAL_LINE_1' }] } },
    });
    adapter.emitSessionEvent(sid, { type: 'turn/end', seq: 30, data: { turn: 1, reason: { kind: 'completed' } } });

    await waitFor(() => sent.length === 1);
    assert.equal(sent[0].text, 'FINAL_LINE_1\nhttps://www.bilibili.com/video/BV1xx411c7mD?p=2');
    assert.equal(sent[0].text.includes('PRE_TOOL_TEXT'), false);
    assert.equal(sent[0].text.includes('HIDDEN_REASON'), false);

    // Tool-only turn -> 0 sends
    const mid2 = 'dm-tool-only';
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_TOOL_ONLY', messageId: mid2, sessionId: sid,
      isAdmin: true, isOwner: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID,
      ts: Math.floor(nowRef.ms / 1000) + 5,
    });
    await adapter.preStep(sid, 2, mid2, 'IN_TOOL_ONLY');
    adapter.emitSessionEvent(sid, {
      type: 'assistant/message', seq: 40,
      data: { turn: 2, step: 1, message: { id: 'to-1', content: [{ type: 'text', text: 'ONLY_TOOL_STEP' }, { type: 'tool-call', id: 'tc2', name: 'x' }] } },
    });
    adapter.emitSessionEvent(sid, { type: 'turn/end', seq: 41, data: { turn: 2, reason: { kind: 'completed' } } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.length, 1);
  } finally {
    adapter.disposeAll();
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 3: concurrent cross-user isolation (owner, peers, QQ group, QQ private) and peer default-off gate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e3-'));
  const nowRef = { ms: Date.parse('2026-12-30T15:20:00+08:00') };
  const sent = [];
  const transport = createMockDmTransport(async (req) => {
    sent.push(req);
    return { status: 'confirmed', msgKey: `mk-iso-${sent.length}` };
  });

  // Default: allowPeerAutoSend is FALSE
  const hDefault = await startHarness(path.join(tmpDir, 'gw-def.db'), nowRef, { transport });
  try {
    await hDefault.post('/channel/inbound', {
      chatId: `bili:peer:${PEER_A_MID}`, userId: PEER_A_MID, text: 'PEER_IN', messageId: 'p-1',
      sessionId: `bili-whale-peer-${PEER_A_MID}-w-1`, isOwner: false, source: 'bili_dm_plugin',
      accountMid: ACCOUNT_MID, targetMid: PEER_A_MID, ts: Math.floor(nowRef.ms / 1000),
    });
    const peerTc = await hDefault.get(`/turn-context?chatId=bili:peer:${PEER_A_MID}&mid=p-1&format=2&sessionId=bili-whale-peer-${PEER_A_MID}-w-1`);
    assert.equal(peerTc.json.delivery.enabled, false);
    assert.equal(peerTc.json.delivery.reason, BILI_DELIVERY_CODES.PEER_AUTO_SEND_DISABLED);
  } finally {
    await hDefault.close();
  }

  // Opt-in peer auto-send: concurrent owner + peerA + peerB + QQ group + QQ private stay strictly isolated
  const h = await startHarness(path.join(tmpDir, 'gw-iso.db'), nowRef, {
    transport,
    deliveryConfig: { allowPeerAutoSend: true },
  });
  const adapter = mountMockAdapter(h.base);
  try {
    const ownerSid = 'bili-whale-chat-w-iso';
    const peerASid = `bili-whale-peer-${PEER_A_MID}-w-iso`;
    const peerBSid = `bili-whale-peer-${PEER_B_MID}-w-iso`;
    const ts = Math.floor(nowRef.ms / 1000);

    for (const [cid, uid, sid, mid, isOwner] of [
      ['bili:owner', OWNER_MID, ownerSid, 'm-owner', true],
      [`bili:peer:${PEER_A_MID}`, PEER_A_MID, peerASid, 'm-peera', false],
      [`bili:peer:${PEER_B_MID}`, PEER_B_MID, peerBSid, 'm-peerb', false],
    ]) {
      await h.post('/channel/inbound', {
        chatId: cid, userId: uid, text: `IN_${mid}`, messageId: mid, sessionId: sid,
        isOwner, isAdmin: isOwner, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: uid, ts,
      });
      await adapter.preStep(sid, 1, mid, `IN_${mid}`);
    }

    // QQ group & private sessions must NOT receive Bili auto-delivery
    h.bridge.storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: OTHER_QQ, nick: 'G', isBot: false, triggered: true,
      messageId: 'qq-g-1', ts, textSummary: 'G_IN', rawText: 'G_IN',
    });
    const grpTc = await h.get('/turn-context?chatId=group:200000001&mid=qq-g-1&format=2&sessionId=onebot-group-200000001-s1');
    assert.equal(grpTc.json.delivery, undefined);

    adapter.emitSessionEvent(peerASid, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'pa', content: [{ type: 'text', text: 'REPLY_PEER_A' }] } } });
    adapter.emitSessionEvent(ownerSid, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'ow', content: [{ type: 'text', text: 'REPLY_OWNER' }] } } });
    adapter.emitSessionEvent(peerBSid, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'pb', content: [{ type: 'text', text: 'REPLY_PEER_B' }] } } });
    adapter.emitSessionEvent(peerBSid, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } });
    adapter.emitSessionEvent(ownerSid, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } });
    adapter.emitSessionEvent(peerASid, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } });

    await waitFor(() => sent.length === 3);
    const byTarget = Object.fromEntries(sent.map((x) => [x.targetMid, x.text]));
    assert.deepEqual(byTarget, {
      [OWNER_MID]: 'REPLY_OWNER',
      [PEER_A_MID]: 'REPLY_PEER_A',
      [PEER_B_MID]: 'REPLY_PEER_B',
    });

    const qqCtx = await qqContextText(h, nowRef, 'qq-iso-check');
    const dayText = qqCtx.json.sections.dayText || '';
    assert.equal(dayText.includes('REPLY_OWNER'), true);
    assert.equal(dayText.includes('REPLY_PEER_A'), false);
    assert.equal(dayText.includes('REPLY_PEER_B'), false);
  } finally {
    adapter.disposeAll();
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 4: unknown receipt verifies before resend, delayed receipt promotes & syncs, failed send logs enums only, restart dedups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e4-'));
  const dbFile = path.join(tmpDir, 'gw.db');
  const nowRef = { ms: Date.parse('2026-12-30T15:30:00+08:00') };
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), audit: () => {} };

  let mode = 'timeout_found';
  let sendCalls = 0;
  let verifyCalls = 0;
  const transport = createMockDmTransport({
    sendText: async () => {
      sendCalls += 1;
      if (mode === 'timeout_found') return { status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_TIMEOUT };
      if (mode === 'timeout_missing') return { status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_TIMEOUT };
      if (mode === 'fail') return { status: 'failed', errorCode: BILI_ERROR_CODES.BILI_RATE_LIMITED };
      return { status: 'confirmed', msgKey: `mk-ok-${sendCalls}` };
    },
    verifyReceipt: async () => {
      verifyCalls += 1;
      if (mode === 'timeout_found') return { status: 'confirmed', msgKey: `mk-verified-${verifyCalls}` };
      return { status: 'not_found' };
    },
  });

  const h1 = await startHarness(dbFile, nowRef, { transport, logger });
  try {
    const sid = 'bili-whale-chat-w-rcpt';
    const ts = Math.floor(nowRef.ms / 1000);

    // Case A: timeout -> verifyReceipt finds message -> promoted to confirmed with 1 send only
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_A', messageId: 'm-a', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts,
    });
    const tcA = await h1.get(`/turn-context?chatId=bili:owner&mid=m-a&format=2&sessionId=${sid}`);
    const delA = await h1.post('/channel/bili/deliver', { ...tcA.json.delivery, segments: [{ text: 'SECRET_TOKEN_A', msgIndex: 0 }] });
    assert.equal(delA.json.ok, true);
    assert.equal(delA.json.status, 'confirmed');
    assert.equal(delA.json.reconciled, true);
    assert.equal(sendCalls, 1);
    assert.equal(verifyCalls, 1);

    // Case B: timeout -> verifyReceipt not found -> held as unknown; retry MUST NOT blindly resend
    mode = 'timeout_missing';
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_B', messageId: 'm-b', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: ts + 1,
    });
    const tcB = await h1.get(`/turn-context?chatId=bili:owner&mid=m-b&format=2&sessionId=${sid}`);
    const delB1 = await h1.post('/channel/bili/deliver', { ...tcB.json.delivery, segments: [{ text: 'SECRET_TOKEN_B', msgIndex: 0 }] });
    assert.equal(delB1.json.status, 'unknown');
    assert.equal(sendCalls, 2);
    const delB2 = await h1.post('/channel/bili/deliver', { ...tcB.json.delivery, segments: [{ text: 'SECRET_TOKEN_B', msgIndex: 0 }] });
    assert.equal(delB2.json.status, 'unknown');
    assert.equal(delB2.json.duplicate, true);
    assert.equal(sendCalls, 2);

    // Case C: explicit failure -> 0 memory writes, logs contain ONLY enums/counts (never raw text)
    mode = 'fail';
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_C', messageId: 'm-c', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: ts + 2,
    });
    const tcC = await h1.get(`/turn-context?chatId=bili:owner&mid=m-c&format=2&sessionId=${sid}`);
    const delC = await h1.post('/channel/bili/deliver', { ...tcC.json.delivery, segments: [{ text: 'SECRET_TOKEN_C', msgIndex: 0 }] });
    assert.equal(delC.json.ok, false);
    assert.equal(delC.json.status, 'failed');
    assert.equal(delC.json.errorCode, BILI_ERROR_CODES.BILI_RATE_LIMITED);
    assert.equal(logs.some((l) => l.includes('SECRET_TOKEN_')), false);

    // Case D: prepare turn BEFORE restart, restart bridge, then deliver + dedup + delayed receipt for B
    mode = 'ok';
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_D', messageId: 'm-d', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: ts + 3,
    });
    const tcD = await h1.get(`/turn-context?chatId=bili:owner&mid=m-d&format=2&sessionId=${sid}`);
    const idemB = delB1.json.idempotencyKey;
    const idemA = delA.json.idempotencyKey;
    await h1.close();

    const h2 = await startHarness(dbFile, nowRef, { transport, logger });
    try {
      // Restart dedup for already-confirmed A -> 0 extra sends
      const replayA = await h2.post('/channel/bili/deliver', { ...tcA.json.delivery, segments: [{ text: 'SECRET_TOKEN_A', msgIndex: 0 }] });
      assert.equal(replayA.json.duplicate, true);
      assert.equal(replayA.json.status, 'confirmed');
      assert.equal(sendCalls, 3);

      // Late failure receipt for confirmed A MUST NOT downgrade
      const lateFail = await h2.post('/channel/bili/receipt', { idempotencyKey: idemA, status: 'failed', errorCode: 'BILI_API_REJECTED' });
      assert.equal(lateFail.json.status, 'confirmed');
      assert.equal(lateFail.json.duplicate, true);

      // Restart delivery of bound-before-restart turn D succeeds once
      const delD = await h2.post('/channel/bili/deliver', { ...tcD.json.delivery, segments: [{ text: 'SECRET_TOKEN_D', msgIndex: 0 }] });
      assert.equal(delD.json.ok, true);
      assert.equal(delD.json.status, 'confirmed');
      assert.equal(sendCalls, 4);

      // Delayed receipt promotes unknown B -> confirmed and syncs memory
      const lateOk = await h2.post('/channel/bili/receipt', {
        idempotencyKey: idemB, status: 'confirmed', msgKey: 'mk-delayed-b', text: 'SECRET_TOKEN_B',
      });
      assert.equal(lateOk.json.status, 'confirmed');

      // Window rotation: new sid delivers cleanly while stale old sid fails closed against new turn
      nowRef.ms += 60_000;
      const rotatedSid = 'bili-whale-chat-w-rotated';
      await h2.post('/channel/inbound', {
        chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_ROTATED', messageId: 'm-rot', sessionId: rotatedSid,
        isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: Math.floor(nowRef.ms / 1000),
      });
      const staleTc = await h2.get(`/turn-context?chatId=bili:owner&mid=m-rot&format=2&sessionId=${sid}`);
      assert.equal(staleTc.json.delivery.enabled, false);
      assert.equal(staleTc.json.delivery.reason, BILI_DELIVERY_CODES.SESSION_MISMATCH);
      const rotTc = await h2.get(`/turn-context?chatId=bili:owner&mid=m-rot&format=2&sessionId=${rotatedSid}`);
      assert.equal(rotTc.json.delivery.enabled, true);
      const rotDel = await h2.post('/channel/bili/deliver', { ...rotTc.json.delivery, segments: [{ text: 'SECRET_TOKEN_ROT', msgIndex: 0 }] });
      assert.equal(rotDel.json.ok, true);
      assert.equal(rotDel.json.status, 'confirmed');

      // Cold restart reconcile of persisted unknown row promotes without resending
      nowRef.ms += 1_000;
      mode = 'timeout_missing';
      await h2.post('/channel/inbound', {
        chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_REC', messageId: 'm-rec', sessionId: rotatedSid,
        isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: Math.floor(nowRef.ms / 1000),
      });
      const recTc = await h2.get(`/turn-context?chatId=bili:owner&mid=m-rec&format=2&sessionId=${rotatedSid}`);
      const recDel = await h2.post('/channel/bili/deliver', { ...recTc.json.delivery, segments: [{ text: 'SECRET_TOKEN_REC', msgIndex: 0 }] });
      assert.equal(recDel.json.status, 'unknown');
      const sendsBeforeReconcile = sendCalls;
      mode = 'timeout_found';
      const reconciled = await h2.post('/channel/bili/reconcile', {
        entries: [{ idempotencyKey: recDel.json.idempotencyKey, text: 'SECRET_TOKEN_REC' }],
      });
      assert.equal(reconciled.json.ok, true);
      assert.equal(reconciled.json.confirmed, 1);
      assert.equal(sendCalls, sendsBeforeReconcile);

      nowRef.ms += 5_000;
      const qqCtx = await qqContextText(h2, nowRef, 'qq-chk-rst');
      const dayText = qqCtx.json.sections.dayText || '';
      assert.equal(dayText.includes('SECRET_TOKEN_A'), true);
      assert.equal(dayText.includes('SECRET_TOKEN_B'), true);
      assert.equal(dayText.includes('SECRET_TOKEN_C'), false);
      assert.equal(dayText.includes('SECRET_TOKEN_D'), true);
      assert.equal(dayText.includes('SECRET_TOKEN_ROT'), true);
      assert.equal(dayText.includes('SECRET_TOKEN_REC'), true);
    } finally {
      await h2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 5: split introspect/think tags, pure silent/placeholder drops, and non-sendable events (aborted/error/disposed/proactive/parallel manual)', async () => {
  assert.deepEqual(
    (() => {
      const r = sanitizeBiliSegments(
        [{ text: '可见<内', msgIndex: 0 }, { text: '省>隐藏</内省>继续', msgIndex: 0 }],
        {
          cleanOutboundMessage: (m) => ({ message: m, changed: false }),
          stripIntrospect: (m) => {
            const txt = m.map((s) => s.data.text).join('');
            const match = txt.match(/<内省>([\s\S]*?)<\/内省>/);
            if (!match) return { message: m, introspect: '', changed: false };
            return { message: [{ type: 'text', data: { text: txt.replace(match[0], '') } }], introspect: match[1], changed: true };
          },
          sanitizeOutboundLeak: (m) => ({ message: m, changed: false, drop: false }),
        },
      );
      return { text: r.text, introspect: r.introspect, drop: r.drop };
    })(),
    { text: '可见继续', introspect: '隐藏', drop: false },
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e5-'));
  const nowRef = { ms: Date.parse('2026-12-30T15:40:00+08:00') };
  const sent = [];
  const transport = createMockDmTransport(async (req) => {
    sent.push(req);
    return { status: 'confirmed', msgKey: `mk-e5-${sent.length}` };
  });
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport });
  const adapter = mountMockAdapter(h.base);
  try {
    const sid = 'bili-whale-chat-w-guard';
    const ts = Math.floor(nowRef.ms / 1000);

    // Cold proactive wake -> NOT auto-sent
    const cold = await h.get(`/turn-context?chatId=bili:owner&format=2&sessionId=${sid}`);
    assert.equal(cold.json.delivery.enabled, false);
    assert.equal(cold.json.delivery.reason, BILI_DELIVERY_CODES.PROACTIVE_NOT_AUTO_SENT);

    // Split <内省> + <think> tags -> stripped, only visible sent
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_SPLIT', messageId: 'm-split', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts,
    });
    const tcSplit = await h.get(`/turn-context?chatId=bili:owner&mid=m-split&format=2&sessionId=${sid}`);
    const resSplit = await h.post('/channel/bili/deliver', {
      ...tcSplit.json.delivery,
      segments: [
        { text: '头部<think>内部', msgIndex: 0 },
        { text: '思考</think>中间<内', msgIndex: 0 },
        { text: '省>私密心情</内省>尾部', msgIndex: 0 },
      ],
    });
    assert.equal(resSplit.json.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, '头部中间尾部');

    // Parallel manual /channel/outbound for same trace MUST be blocked (409)
    const manualConflict = await h.post('/channel/outbound', {
      chatId: 'bili:owner', text: 'DUP_MANUAL', botId: ACCOUNT_MID, msgKey: 'manual-dup-1',
      sessionId: sid, traceId: tcSplit.json.traceId,
    });
    assert.equal(manualConflict.status, 409);
    assert.equal(manualConflict.json.errorCode, BILI_DELIVERY_CODES.PARALLEL_AUTO_DELIVERY_ACTIVE);

    // Pure introspect & '...' placeholder -> 0 sends
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_SILENT', messageId: 'm-silent', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts: ts + 1,
    });
    const tcSilent = await h.get(`/turn-context?chatId=bili:owner&mid=m-silent&format=2&sessionId=${sid}`);
    const resSilent = await h.post('/channel/bili/deliver', {
      ...tcSilent.json.delivery,
      segments: [{ text: '<内省>只想静一静</内省>', msgIndex: 0 }],
    });
    assert.equal(resSilent.json.suppressed, true);
    assert.equal(resSilent.json.sendCount, 0);

    const resDots = await h.post('/channel/bili/deliver', {
      ...tcSilent.json.delivery,
      segments: [{ text: '...', msgIndex: 0 }],
    });
    assert.equal(resDots.json.suppressed, true);
    assert.equal(resDots.json.dropReason, 'tool_placeholder');

    // Unclosed introspect tag -> suppressed completely
    const resUnclosed = await h.post('/channel/bili/deliver', {
      ...tcSilent.json.delivery,
      segments: [{ text: '<内省>未闭合内容', msgIndex: 0 }],
    });
    assert.equal(resUnclosed.json.suppressed, true);
    assert.equal(sent.length, 1);

    // Adapter non-sendable events: aborted, error, disposed, interrupted, duplicate assistant/message & turn/end
    const forwarderSent = [];
    const fwd = createBiliReplyForwarder({
      base: h.base,
      deliverFn: async (p) => { forwarderSent.push(p); return { ok: true }; },
    });
    const binding = { enabled: true, traceId: 't1', chatId: 'bili:owner', sessionId: sid, mid: 'm1', accountMid: ACCOUNT_MID, targetMid: OWNER_MID };
    for (const badReason of ['aborted', 'error', 'blocked']) {
      fwd.bindTurn(sid, 1, binding);
      fwd.onSessionEvent({ id: sid }, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'x', content: [{ type: 'text', text: 'NO' }] } } });
      fwd.onSessionEvent({ id: sid }, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: badReason } } });
    }
    fwd.bindTurn(sid, 2, binding);
    fwd.onSessionEvent({ id: sid }, { type: 'assistant/message', seq: 1, data: { turn: 2, step: 1, interrupted: true, message: { id: 'i', content: [{ type: 'text', text: 'NO' }] } } });
    fwd.onSessionEvent({ id: sid }, { type: 'turn/end', seq: 2, data: { turn: 2, reason: { kind: 'completed' } } });

    fwd.bindTurn(sid, 3, binding);
    fwd.onSessionEvent({ id: sid }, { type: 'assistant/message', seq: 1, data: { turn: 3, step: 1, message: { id: 'd', content: [{ type: 'text', text: 'NO' }] } } });
    fwd.onAgentDisposed(sid);
    fwd.onSessionEvent({ id: sid }, { type: 'turn/end', seq: 2, data: { turn: 3, reason: { kind: 'completed' } } });

    // Duplicate assistant/message and duplicate turn/end -> delivered once
    fwd.bindTurn(sid, 4, binding);
    const dupEv = { type: 'assistant/message', seq: 5, data: { turn: 4, step: 1, message: { id: 'dup-id', content: [{ type: 'text', text: 'ONCE' }] } } };
    fwd.onSessionEvent({ id: sid }, dupEv);
    fwd.onSessionEvent({ id: sid }, dupEv);
    fwd.onSessionEvent({ id: sid }, { type: 'turn/end', seq: 6, data: { turn: 4, reason: { kind: 'completed' } } });
    fwd.onSessionEvent({ id: sid }, { type: 'turn/end', seq: 7, data: { turn: 4, reason: { kind: 'completed' } } });
    await fwd.flush();
    assert.equal(forwarderSent.length, 1);
    assert.deepEqual(forwarderSent[0].segments, [{ text: 'ONCE', msgIndex: 0 }]);
  } finally {
    adapter.disposeAll();
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 6: stop-send kill switch blocks delivery with 0 sends and scheduler emits zero manual CLI instructions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e6-'));
  const nowRef = { ms: Date.parse('2026-12-30T15:50:00+08:00') };
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport: createDisabledDmTransport() });
  try {
    const sid = 'bili-whale-chat-w-stop';
    const ts = Math.floor(nowRef.ms / 1000);
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_STOP', messageId: 'm-stop', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts,
    });
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=m-stop&format=2&sessionId=${sid}`);
    assert.equal(tc.json.delivery.enabled, false);
    assert.equal(tc.json.delivery.mode, 'stopped');
    assert.equal(tc.json.delivery.reason, BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
    const status = await h.get('/channel/bili/status');
    assert.equal(status.json.mode, 'stopped');

    // Window rotation: new sid works while stale old sid fails closed against new turn
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'bili-whale.config.json'), JSON.stringify({
      owner: { mid: OWNER_MID, name: 'Owner' },
      self: { mid: ACCOUNT_MID, name: 'Bot' },
      listen: { dm: true, dmAutoSend: true },
    }));
    const prompts = [];
    const sched = startScheduler({
      sessionController: {
        create: async () => {},
        prompt: async (req) => { prompts.push(req); return { ok: true }; },
      },
    }, {
      dshHome,
      cwd: dshHome,
      biliMjs: path.join(dshHome, 'bili.mjs'),
      execute: async () => ({
        ok: true,
        exitCode: 0,
        out: JSON.stringify({ hit: true, mid: OWNER_MID, ts, text: 'SCHED_IN', ownerMessages: [{ ts, seqno: 1, msgKey: 'sk1', text: 'SCHED_IN' }] }),
        err: '',
      }),
    });
    try {
      await sched.dmTick();
      assert.equal(prompts.length, 1);
      const promptText = prompts[0].content[0].text;
      assert.doesNotMatch(promptText, /dm --msg|--go/);
      assert.match(promptText, /<user_message channel="bili" mid="/);
      assert.match(promptText, /自动投递/);
    } finally {
      sched.stop();
    }
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 7: plugin dmAutoSend=false and gateway autoSend=false both fail-closed across combination matrix', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e7-'));
  const nowRef = { ms: Date.parse('2026-12-30T16:00:00+08:00') };
  const sent = [];
  const transport = createMockDmTransport({
    sendText: async (req) => {
      sent.push(req);
      return { status: 'confirmed', msgKey: 'mk-should-not-send', transportKind: 'mock' };
    },
  });
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport });
  try {
    const sid = 'bili-whale-chat-w-matrix-a';
    const ts = Math.floor(nowRef.ms / 1000);
    // Gateway enabled, plugin explicitly sends dmAutoSend=false -> fail-closed
    const inRes = await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_PLUGIN_STOP', messageId: 'm-pstop', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID,
      dmAutoSend: false, ts,
    });
    assert.equal(inRes.status, 200);
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=m-pstop&format=2&sessionId=${sid}`);
    assert.equal(tc.json.delivery.enabled, false);
    assert.equal(tc.json.delivery.mode, 'stopped');
    assert.equal(tc.json.delivery.reason, BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);

    // Defense in depth: even if a turn binding is forced into DB, deliverTurnReply still blocks on inbound auto_send_allowed=0
    const forcedTrace = 'bili:owner/m-pstop';
    h.bridge.storage.db.prepare(`
      INSERT INTO bili_turn_bindings (trace_id, chat_id, session_id, inbound_message_id, source, account_mid, target_mid, is_owner, mode, created_at, expires_at, status)
      VALUES (?, 'bili:owner', ?, 'm-pstop', 'bili_dm_plugin', ?, ?, 1, 'auto', ?, ?, 'bound')
    `).run(forcedTrace, sid, ACCOUNT_MID, OWNER_MID, nowRef.ms, nowRef.ms + 60000);
    const delRes = await h.post('/channel/bili/deliver', {
      traceId: forcedTrace, chatId: 'bili:owner', sessionId: sid, mid: 'm-pstop',
      accountMid: ACCOUNT_MID, targetMid: OWNER_MID, text: 'BLOCKED_TEXT',
    });
    assert.equal(delRes.json.status, 'stopped');
    assert.equal(delRes.json.errorCode, BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
    assert.equal(delRes.json.sendCount, 0);
    assert.equal(sent.length, 0);

    // Reverse combination: plugin dmAutoSend=true, gateway autoSend=false -> fail-closed
    const h2 = await startHarness(path.join(tmpDir, 'gw2.db'), nowRef, {
      transport,
      deliveryConfig: { autoSend: false },
    });
    try {
      const sid2 = 'bili-whale-chat-w-matrix-b';
      await h2.post('/channel/inbound', {
        chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_GW_STOP', messageId: 'm-gwstop', sessionId: sid2,
        isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID,
        dmAutoSend: true, ts,
      });
      const tc2 = await h2.get(`/turn-context?chatId=bili:owner&mid=m-gwstop&format=2&sessionId=${sid2}`);
      assert.equal(tc2.json.delivery.enabled, false);
      assert.equal(tc2.json.delivery.mode, 'stopped');
      assert.equal(tc2.json.delivery.reason, BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
      assert.equal(sent.length, 0);
    } finally {
      await h2.close();
    }
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 E2E 8: delayed receipt without text attributes turn without fabricating blank message row', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-e2e8-'));
  const nowRef = { ms: Date.parse('2026-12-30T16:05:00+08:00') };
  const transport = createMockDmTransport({
    sendText: async () => ({ status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind: 'mock' }),
    verifyReceipt: async () => ({ status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_ERROR, transportKind: 'mock' }),
  });
  const h = await startHarness(path.join(tmpDir, 'gw.db'), nowRef, { transport });
  try {
    const sid = 'bili-whale-chat-w-notext';
    const ts = Math.floor(nowRef.ms / 1000);
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: OWNER_MID, text: 'IN_DELAYED', messageId: 'm-notext', sessionId: sid,
      isOwner: true, isAdmin: true, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid: OWNER_MID, ts,
    });
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=m-notext&format=2&sessionId=${sid}`);
    assert.equal(tc.json.delivery.enabled, true);

    const delRes = await h.post('/channel/bili/deliver', {
      ...tc.json.delivery,
      segments: [{ text: 'DELAYED_REPLY', msgIndex: 0 }],
    });
    assert.equal(delRes.json.status, 'unknown');
    assert.ok(delRes.json.idempotencyKey);

    const receiptRes = await h.post('/channel/bili/receipt', {
      idempotencyKey: delRes.json.idempotencyKey,
      status: 'confirmed',
      msgKey: 'mk-delayed-notext',
    });
    assert.equal(receiptRes.status, 200);
    assert.equal(receiptRes.json.status, 'confirmed');
    assert.equal(receiptRes.json.messageId, 'bili-mk-delayed-notext');

    const tracked = h.bridge.control.recent.get(tc.json.delivery.traceId);
    assert.ok(tracked, 'turn should be tracked in control.recent');
    assert.ok(tracked.replies.includes('bili-mk-delayed-notext'), 'delayed receipt without text must still attribute turn');

    const blankRow = h.bridge.storage.db.prepare('SELECT * FROM messages WHERE message_id=?').get('bili-mk-delayed-notext');
    assert.equal(blankRow, undefined, 'must not fabricate empty-text message row when receipt has no text');
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
