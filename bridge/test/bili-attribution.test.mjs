import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { Control } from '../src/control.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { reportBiliOutbound, buildBiliOutboundMessageId } from '../../tools/bili/lib/bridge-outbound.mjs';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';

async function startTestBridge(dbFile, nowRef) {
  const prevPilot = process.env.WHALE_PILOT_CHAT;
  const prevOwners = process.env.WHALE_OWNER_QQ;
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_PILOT_CHAT = `private:${OWNER_QQ}`;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';

  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: dbFile, participationContext: true, todayMaxBytes: 2000, contextMaxBytes: 4800 },
    logging: { dir: path.dirname(dbFile), console: false, audit: false },
    behavior: {
      dryRun: true,
      botQQ: BOT_QQ,
      botNick: '洄',
      adminUsers: [OWNER_QQ],
      groups: ['200000001'],
      mood: { enabled: false },
      privateWindow: { enabled: false, mode: 'off' },
    },
  });
  const bridge = new WhaleBridge(cfg, { now: () => nowRef.ms });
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
    cleanupEnv() {
      if (prevPilot === undefined) delete process.env.WHALE_PILOT_CHAT; else process.env.WHALE_PILOT_CHAT = prevPilot;
      if (prevOwners === undefined) delete process.env.WHALE_OWNER_QQ; else process.env.WHALE_OWNER_QQ = prevOwners;
      if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
    },
  };
}

test('P0-2: resolveOutboundAttribution rejects known trace chat/sid conflicts and handles unknown proactive trace separately', () => {
  const now = 1_700_000_000_000;
  const known = {
    trace: 'bili:owner/m-known',
    chat: 'bili:owner',
    sid: 'bili-whale-chat-w-known',
    at: now - 1000,
    ended: false,
  };
  const otherActive = {
    trace: 'bili:peer:999/m-peer',
    chat: 'bili:peer:999',
    sid: 'bili-whale-peer-999-active',
    at: now - 500,
    ended: false,
  };
  const fakeControl = {
    recent: new Map([
      [known.trace, known],
      [otherActive.trace, otherActive],
    ]),
    running: new Map([
      ['bili:owner', known.trace],
      ['bili:peer:999', otherActive.trace],
    ]),
    db: null,
    findKnownTrace: Control.prototype.findKnownTrace,
    getActiveTurn: () => null,
  };

  // Swap ONLY chat (even though bili:peer:999 has an active turn)
  const chatMismatch = Control.prototype.resolveOutboundAttribution.call(fakeControl, 'bili:peer:999', {
    traceId: known.trace,
    sid: known.sid,
    now,
  });
  assert.deepEqual(chatMismatch, { trace: null, sid: '', conflict: true, reason: 'trace_chat_mismatch' });

  // Swap ONLY sid (even on matching chat)
  const sidMismatch = Control.prototype.resolveOutboundAttribution.call(fakeControl, 'bili:owner', {
    traceId: known.trace,
    sid: 'bili-whale-chat-w-DIFFERENT',
    now,
  });
  assert.deepEqual(sidMismatch, { trace: null, sid: '', conflict: true, reason: 'trace_sid_mismatch' });

  // Exact match succeeds
  const exact = Control.prototype.resolveOutboundAttribution.call(fakeControl, 'bili:owner', {
    traceId: known.trace,
    sid: known.sid,
    now,
  });
  assert.deepEqual(exact, { trace: known.trace, sid: known.sid, conflict: false, reason: '' });

  // Unknown proactive trace with matching channel prefix & valid sid is allowed
  const unknownOk = Control.prototype.resolveOutboundAttribution.call(fakeControl, 'bili:owner', {
    traceId: 'bili:owner/proactive-99',
    sid: 'bili-whale-chat-w-proactive',
    now,
  });
  assert.deepEqual(unknownOk, { trace: 'bili:owner/proactive-99', sid: 'bili-whale-chat-w-proactive', conflict: false, reason: '' });

  // Unknown trace with conflicting chat prefix MUST be rejected
  const prefixMismatch = Control.prototype.resolveOutboundAttribution.call(fakeControl, 'bili:owner', {
    traceId: 'bili:peer:999/foreign-turn',
    sid: 'bili-whale-chat-w-proactive',
    now,
  });
  assert.deepEqual(prefixMismatch, { trace: null, sid: '', conflict: true, reason: 'trace_prefix_mismatch' });
});

test('P0-2: /channel/outbound rejects known trace conflicts end-to-end with zero DB/seen/cursor/replies pollution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-bili-conflict-'));
  const dbFile = path.join(tmpDir, 'gateway.db');
  const nowRef = { ms: Date.parse('2026-12-30T00:05:00+08:00') };
  const h = await startTestBridge(dbFile, nowRef);
  try {
    const ownerSid = 'bili-whale-chat-w-ownerA';
    const wrongOwnerSid = 'bili-whale-chat-w-ownerB';
    await h.post('/channel/inbound', {
      chatId: 'bili:owner',
      userId: '500100',
      nick: '主人',
      text: '主人回合',
      messageId: 'mid-owner-a',
      sessionId: ownerSid,
      isAdmin: true,
      ts: Math.floor(nowRef.ms / 1000),
    });
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=mid-owner-a&format=2&sessionId=${ownerSid}`);
    await h.post('/turn-ack', { chatId: 'bili:owner', sessionId: ownerSid, mid: 'mid-owner-a', seq: tc.json.nextSeq, traceId: tc.json.traceId });
    const knownTrace = tc.json.traceId;
    const repliesBefore = [...(h.bridge.control.recent.get(knownTrace)?.replies || [])];

    // Attack 1: known owner trace sent with WRONG chatId (bili:peer:888)
    const rChat = await h.post('/channel/outbound', {
      chatId: 'bili:peer:888',
      text: '跨会话冲突消息-chat',
      botId: '900001',
      msgKey: 'mk-conflict-chat',
      sessionId: 'bili-whale-peer-888-s1',
      traceId: knownTrace,
    });
    assert.equal(rChat.json.attributionRejected, true);
    assert.equal(rChat.json.rejectReason, 'trace_chat_mismatch');
    assert.equal(rChat.json.sourceSid, '');
    assert.equal(rChat.json.turnId, '');

    // Attack 2: known owner trace sent with WRONG sid on SAME chatId
    const rSid = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '跨窗口冲突消息-sid',
      botId: '900001',
      msgKey: 'mk-conflict-sid',
      sessionId: wrongOwnerSid,
      traceId: knownTrace,
    });
    assert.equal(rSid.json.attributionRejected, true);
    assert.equal(rSid.json.rejectReason, 'trace_sid_mismatch');
    assert.equal(rSid.json.sourceSid, '');
    assert.equal(rSid.json.turnId, '');

    // Verify DB rows, seen cursors, and control.replies are ALL untouched
    const db = h.bridge.storage.db;
    const rowSid = db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', rSid.json.seq);
    assert.deepEqual({ ...rowSid }, { source_sid: '', turn_id: '' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whale_window_seen WHERE seq IN (?, ?)').get(rChat.json.seq, rSid.json.seq).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whale_seen WHERE seq IN (?, ?)').get(rChat.json.seq, rSid.json.seq).n, 0);
    assert.deepEqual(h.bridge.control.recent.get(knownTrace)?.replies || [], repliesBefore);

    // Retry of the same conflicted message must ALSO stay rejected without mutating DB
    const rSidRetry = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '跨窗口冲突消息-sid',
      botId: '900001',
      msgKey: 'mk-conflict-sid',
      sessionId: wrongOwnerSid,
      traceId: knownTrace,
    });
    assert.equal(rSidRetry.json.duplicate, true);
    assert.equal(rSidRetry.json.attributionRejected, true);
    assert.deepEqual({ ...db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', rSid.json.seq) }, { source_sid: '', turn_id: '' });

    // Simulated dm.mjs & dm-reply.mjs wiring via reportBiliOutbound against real local bridge
    const dmRes = await reportBiliOutbound({
      chatId: 'bili:owner',
      text: '模拟dm.mjs分享文本',
      botId: '900001',
      msgKey: 'dm-wire-1',
      ts: Math.floor(nowRef.ms / 1000),
      sessionId: ownerSid,
      traceId: knownTrace,
      bridgeUrl: h.base,
    });
    const peerRes = await reportBiliOutbound({
      chatId: 'bili:peer:777',
      text: '模拟dm-reply.mjs访客回复',
      botId: '900001',
      msgKey: 'peer-wire-1',
      ts: Math.floor(nowRef.ms / 1000),
      sessionId: 'bili-whale-peer-777-s1',
      traceId: 'bili:peer:777/in-1',
      bridgeUrl: h.base,
    });
    assert.equal(dmRes.ok, true);
    assert.equal(dmRes.response.sourceSid, ownerSid);
    assert.equal(peerRes.ok, true);
    assert.equal(peerRes.response.sourceSid, 'bili-whale-peer-777-s1');
    // Confirm peer message does NOT leak into owner QQ private
    const qqAsk = h.bridge.storage.recordMessage({
      chatType: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ, nick: '主人', isAdmin: true, isBot: false, triggered: true,
      messageId: 'qq-chk-peer', ts: Math.floor(nowRef.ms / 1000) + 2, textSummary: '看看', rawText: '看看',
    });
    assert.ok(qqAsk.seq > 0);
    const qqCtx = await h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-chk-peer&format=2&sessionId=onebot-private-${OWNER_QQ}-s1`);
    assert.equal((qqCtx.json.sections.dayText || '').includes('模拟dm-reply.mjs访客回复'), false);
    assert.equal((qqCtx.json.sections.dayText || '').includes('模拟dm.mjs分享文本'), true);
  } finally {
    await h.bridge.stop();
    h.cleanupEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2: bili:owner proactive turn mints unique traceId, preserves historical anchor, and binds segmented replies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-bili-attr-'));
  const dbFile = path.join(tmpDir, 'gateway.db');
  const nowRef = { ms: Date.parse('2026-12-29T23:00:00+08:00') };
  const h = await startTestBridge(dbFile, nowRef);
  try {
    const oldTs = Math.floor(Date.parse('2026-12-24T23:20:27+08:00') / 1000);
    nowRef.ms = oldTs * 1000;
    const in1 = await h.post('/channel/inbound', {
      chatId: 'bili:owner',
      userId: '500100',
      nick: '主人',
      text: '历史私信锚点',
      messageId: 'hist-mid-1',
      sessionId: 'bili-whale-chat-w-old001',
      isAdmin: true,
      ts: oldTs,
    });
    assert.equal(in1.status, 200);
    const histSeq = in1.json.seq;
    const beforeHist = h.bridge.storage.db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', histSeq);
    assert.equal(beforeHist.source_sid, 'bili-whale-chat-w-old001');

    nowRef.ms = Date.parse('2026-12-29T23:08:00+08:00');
    const newSid = 'bili-whale-chat-w-new002';
    const tc = await h.get(`/turn-context?chatId=bili:owner&format=2&sessionId=${encodeURIComponent(newSid)}`);
    assert.equal(tc.status, 200);
    assert.ok(tc.json.traceId.startsWith('bili:owner/hist-mid-1#'));

    await h.post('/turn-ack', {
      chatId: 'bili:owner',
      sessionId: newSid,
      mid: tc.json.mid,
      seq: tc.json.nextSeq,
      traceId: tc.json.traceId,
    });

    const afterHist = h.bridge.storage.db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', histSeq);
    assert.equal(afterHist.source_sid, 'bili-whale-chat-w-old001');

    nowRef.ms += 30_000;
    const seg1 = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '第一段分享内容',
      botId: '900001',
      msgKey: 'mk-seg-1',
    });
    nowRef.ms += 6_000;
    const seg2 = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '第二段补充内容',
      botId: '900001',
      msgKey: 'mk-seg-2',
    });
    assert.equal(seg1.json.sourceSid, newSid);
    assert.equal(seg1.json.turnId, tc.json.traceId);
    assert.equal(seg2.json.sourceSid, newSid);
    assert.equal(seg2.json.turnId, tc.json.traceId);

    const row1 = h.bridge.storage.db.prepare('SELECT source_sid, turn_id, confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', seg1.json.seq);
    const row2 = h.bridge.storage.db.prepare('SELECT source_sid, turn_id, confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', seg2.json.seq);
    assert.deepEqual({ ...row1 }, { source_sid: newSid, turn_id: tc.json.traceId, confirmed: 1 });
    assert.deepEqual({ ...row2 }, { source_sid: newSid, turn_id: tc.json.traceId, confirmed: 1 });

    // Retry seg2 with same msgKey -> deduplicated, single DB row
    const seg2Retry = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '第二段补充内容',
      botId: '900001',
      msgKey: 'mk-seg-2',
    });
    assert.equal(seg2Retry.json.duplicate, true);
    assert.equal(seg2Retry.json.seq, seg2.json.seq);
    assert.equal(h.bridge.storage.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id='bili:owner' AND message_id='bili-mk-seg-2'").get().n, 1);

    // Owner QQ private receives both segmented replies
    nowRef.ms += 5_000;
    const qqRec = h.bridge.storage.recordMessage({
      chatType: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ, nick: '主人', isAdmin: true, isBot: false, triggered: true,
      messageId: 'qq-ask-1', ts: Math.floor(nowRef.ms / 1000), textSummary: '你刚才B站发了啥', rawText: '你刚才B站发了啥',
    });
    const qqCtx = await h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-ask-1&format=2&sessionId=onebot-private-${OWNER_QQ}-s1`);
    assert.ok(qqCtx.json.sections.dayText.includes('第一段分享内容'));
    assert.ok(qqCtx.json.sections.dayText.includes('第二段补充内容'));
    assert.ok(qqRec.seq > 0);

    // Group isolation
    const grpRec = h.bridge.storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: OTHER_QQ, nick: '路人', isAdmin: false, isBot: false, triggered: true,
      messageId: 'g-ask-1', ts: Math.floor(nowRef.ms / 1000), textSummary: '刚才聊啥了', rawText: '刚才聊啥了',
    });
    assert.ok(grpRec.seq > 0);
    const grpCtx = await h.get('/turn-context?chatId=group:200000001&mid=g-ask-1&format=2&sessionId=onebot-group-200000001-s1');
    assert.equal(grpCtx.json.sections.dayText.includes('第一段分享内容'), false);
    assert.equal(grpCtx.json.sections.dayText.includes('第二段补充内容'), false);

    // Foreign sessionId passed explicitly -> fail-closed
    const foreignOut = await h.post('/channel/outbound', {
      chatId: 'bili:owner', text: '无归属孤儿消息', botId: '900001', msgKey: 'mk-orphan', sessionId: 'onebot-group-200000001-hack',
    });
    assert.equal(foreignOut.json.sourceSid, '');
    assert.equal(foreignOut.json.turnId, '');
    assert.equal(foreignOut.json.attributionRejected, true);
    assert.deepEqual({ ...h.bridge.storage.db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', foreignOut.json.seq) }, { source_sid: '', turn_id: '' });

    // Stale turn (> 10 min old) with NO explicit sessionId MUST NOT guess attribution
    const prevTurn = h.bridge.control.recent.get(tc.json.traceId);
    if (prevTurn) { prevTurn.at = nowRef.ms - 700_000; prevTurn.ended = true; prevTurn.endedAt = nowRef.ms - 120_000; }
    h.bridge.control.running.delete('bili:owner');
    h.bridge.storage.db.prepare("UPDATE whale_active_turns SET started_at=?, ended_at=? WHERE chat_id='bili:owner'")
      .run(nowRef.ms - 700_000, nowRef.ms - 120_000);
    const staleOut = await h.post('/channel/outbound', { chatId: 'bili:owner', text: '超时无归属消息', botId: '900001', msgKey: 'mk-stale' });
    assert.equal(staleOut.json.sourceSid, '');
    assert.equal(staleOut.json.turnId, '');
  } finally {
    await h.bridge.stop();
    h.cleanupEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2: restart recovery preserves active turn attribution AND rejects persisted trace conflicts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-bili-restart-'));
  const dbFile = path.join(tmpDir, 'gateway.db');
  const nowRef = { ms: Date.parse('2026-12-29T23:30:00+08:00') };
  const h1 = await startTestBridge(dbFile, nowRef);
  try {
    const sid = 'bili-whale-chat-w-restart1';
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: '500100', nick: '主人', text: '重启前问一句', messageId: 'mid-rst-1', sessionId: sid, isAdmin: true, ts: Math.floor(nowRef.ms / 1000),
    });
    const tc = await h1.get(`/turn-context?chatId=bili:owner&mid=mid-rst-1&format=2&sessionId=${sid}`);
    await h1.post('/turn-ack', { chatId: 'bili:owner', sessionId: sid, mid: 'mid-rst-1', seq: tc.json.nextSeq, traceId: tc.json.traceId });

    const histRec = h1.bridge.storage.recordMessage({
      chatType: 'bili', chatId: 'bili:owner', userId: '900001', nick: '洄', isAdmin: false, isBot: true, triggered: false,
      messageId: 'legacy-empty-1', ts: Math.floor(nowRef.ms / 1000) - 600, textSummary: '历史空归属', rawText: '历史空归属',
    });
    h1.bridge.storage.db.prepare(
      "INSERT INTO whale_window_turns (bot, identity, chat_id, seq, role, source_sid, turn_id, stamp, confirmed) VALUES (?, ?, 'bili:owner', ?, 'assistant', '', '', ?, 1)"
    ).run(BOT_QQ, `owner:${OWNER_QQ}`, histRec.seq, Math.floor(nowRef.ms / 1000) - 600);

    await h1.bridge.stop();

    nowRef.ms += 15_000;
    const h2 = await startTestBridge(dbFile, nowRef);
    try {
      // Valid restart recovery
      const recovered = await h2.post('/channel/outbound', { chatId: 'bili:owner', text: '重启后补发回复', botId: '900001', msgKey: 'mk-after-restart' });
      assert.equal(recovered.json.sourceSid, sid);
      assert.equal(recovered.json.turnId, tc.json.traceId);

      // Persisted known trace with WRONG sid MUST still be rejected after restart!
      const badAfterRestart = await h2.post('/channel/outbound', {
        chatId: 'bili:owner', text: '重启后错误sid', botId: '900001', msgKey: 'mk-bad-after-restart',
        sessionId: 'bili-whale-chat-w-WRONG', traceId: tc.json.traceId,
      });
      assert.equal(badAfterRestart.json.attributionRejected, true);
      assert.equal(badAfterRestart.json.sourceSid, '');
      assert.equal(h2.bridge.storage.db.prepare('SELECT COUNT(*) AS n FROM whale_window_seen WHERE seq=?').get(badAfterRestart.json.seq).n, 0);

      // Historical empty row MUST remain untouched
      const legacyAfter = h2.bridge.storage.db.prepare('SELECT source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', histRec.seq);
      assert.deepEqual({ ...legacyAfter }, { source_sid: '', turn_id: '' });
    } finally {
      await h2.bridge.stop();
      h2.cleanupEnv();
    }
  } finally {
    h1.cleanupEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2: reportBiliOutbound retries transient errors with deterministic msgKey messageId', async () => {
  const seenBodies = [];
  let calls = 0;
  const fakeFetch = async (_url, opts) => {
    calls += 1;
    seenBodies.push(JSON.parse(opts.body));
    if (calls === 1) throw new Error('network reset');
    return { ok: true, status: 200, json: async () => ({ ok: true, messageId: seenBodies[0].messageId }) };
  };
  const res = await reportBiliOutbound({
    chatId: 'bili:owner', text: '重试投递测试', msgKey: '1234567890', sessionId: 'bili-whale-chat-w-cli', traceId: 'bili:owner/m1',
    bridgeUrl: 'http://127.0.0.1:3010/bridge', token: 'tok-test', retries: 2, fetchImpl: fakeFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(res.messageId, buildBiliOutboundMessageId({ msgKey: '1234567890' }));
  assert.equal(seenBodies[0].messageId, seenBodies[1].messageId);
  assert.equal(seenBodies[1].sessionId, 'bili-whale-chat-w-cli');
  assert.equal(seenBodies[1].traceId, 'bili:owner/m1');
});
