import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';

async function startTestBridge(dbFile, nowRef, { adminUsers = [OWNER_QQ], trustedQQs = OWNER_QQ } = {}) {
  const prevPilot = process.env.WHALE_PILOT_CHAT;
  const prevOwners = process.env.WHALE_OWNER_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_PILOT_CHAT = `private:${OWNER_QQ}`;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_TRUSTED_QQS = trustedQQs;
  process.env.WHALE_ALL_QQ = '1';

  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: dbFile, participationContext: true, todayMaxBytes: 2000, contextMaxBytes: 4800 },
    logging: { dir: path.dirname(dbFile), console: false, audit: false },
    behavior: {
      dryRun: true,
      botQQ: BOT_QQ,
      botNick: 'Bot',
      adminUsers,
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
    async close() {
      await bridge.stop();
      if (prevPilot === undefined) delete process.env.WHALE_PILOT_CHAT; else process.env.WHALE_PILOT_CHAT = prevPilot;
      if (prevOwners === undefined) delete process.env.WHALE_OWNER_QQ; else process.env.WHALE_OWNER_QQ = prevOwners;
      if (prevTrusted === undefined) delete process.env.WHALE_TRUSTED_QQS; else process.env.WHALE_TRUSTED_QQS = prevTrusted;
      if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
    },
  };
}

async function setupPassiveBiliTurn(h, nowRef, sid, mid) {
  await h.post('/channel/inbound', {
    chatId: 'bili:owner',
    userId: '500100',
    nick: 'Owner',
    text: `TOKEN_IN_${mid}`,
    messageId: mid,
    sessionId: sid,
    isAdmin: true,
    ts: Math.floor(nowRef.ms / 1000),
  });
  const tc = await h.get(`/turn-context?chatId=bili:owner&mid=${encodeURIComponent(mid)}&format=2&sessionId=${encodeURIComponent(sid)}`);
  assert.equal(tc.status, 200);
  const ack = await h.post('/turn-ack', {
    chatId: 'bili:owner',
    sessionId: sid,
    mid,
    seq: tc.json.nextSeq,
    traceId: tc.json.traceId,
  });
  assert.equal(ack.status, 200);
  return tc.json.traceId;
}

test('D5: legacy omitted fields default to confirmed=1, explicit success matrix confirms, and all fail-closed variants stay unconfirmed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r4-d5-matrix-'));
  const nowRef = { ms: Date.parse('2026-12-30T10:00:00+08:00') };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const db = h.bridge.storage.db;
    const sid = 'bili-whale-chat-w-d5mat';
    const traceId = await setupPassiveBiliTurn(h, nowRef, sid, 'dm-mat-1');

    // Legacy omitted confirmed & status + explicit success variants
    const successCases = [
      { key: 'leg-omit', extra: {} },
      { key: 'ok-true', extra: { confirmed: true } },
      { key: 'st-ok', extra: { status: 'ok' } },
      { key: 'st-sent', extra: { status: 'sent' } },
      { key: 'st-deliv', extra: { status: 'delivered' } },
      { key: 'st-conf', extra: { status: 'confirmed' } },
    ];
    for (const c of successCases) {
      nowRef.ms += 1_000;
      const out = await h.post('/channel/outbound', {
        chatId: 'bili:owner',
        text: `SYNC_OK_${c.key}`,
        botId: '900001',
        msgKey: c.key,
        ...c.extra,
      });
      assert.equal(out.json.confirmed, true, c.key);
      assert.equal(out.json.duplicate, false, c.key);
      const wt = db.prepare('SELECT confirmed, source_sid, turn_id FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', out.json.seq);
      assert.deepEqual({ ...wt }, { confirmed: 1, source_sid: sid, turn_id: traceId }, c.key);
      const part = db.prepare('SELECT sent FROM whale_participation WHERE chat=? AND seq=?').get('bili:owner', out.json.seq);
      assert.equal(part.sent, 1, c.key);

      // Duplicate retry of legacy/confirmed case stays deduplicated
      const dup = await h.post('/channel/outbound', {
        chatId: 'bili:owner',
        text: `SYNC_OK_${c.key}`,
        botId: '900001',
        msgKey: c.key,
        ...c.extra,
      });
      assert.equal(dup.json.duplicate, true, c.key);
      assert.equal(dup.json.confirmed, true, c.key);
      assert.equal(dup.json.seq, out.json.seq, c.key);
    }
    assert.equal(h.bridge.control.recent.get(traceId)?.status, '已回复');

    // Fresh turn to verify status transitions on failure/unconfirmed without prior confirmed reply
    const sid2 = 'bili-whale-chat-w-d5fail';
    const trace2 = await setupPassiveBiliTurn(h, nowRef, sid2, 'dm-mat-2');

    const nonFailUnconfirmedCases = [
      { key: 'cf-only', extra: { confirmed: false } },
      { key: 'st-pend', extra: { status: 'pending' } },
      { key: 'st-unconf', extra: { status: 'unconfirmed' } },
      { key: 'st-partial', extra: { status: 'partial' } },
      { key: 'cf-false-st-ok', extra: { confirmed: false, status: 'ok' } },
    ];
    for (const c of nonFailUnconfirmedCases) {
      nowRef.ms += 1_000;
      const out = await h.post('/channel/outbound', {
        chatId: 'bili:owner',
        text: `NO_SYNC_${c.key}`,
        botId: '900001',
        msgKey: c.key,
        ...c.extra,
      });
      assert.equal(out.json.confirmed, false, c.key);
      assert.equal(out.json.duplicate, false, c.key);
      assert.equal(db.prepare('SELECT confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', out.json.seq).confirmed, 0, c.key);
      assert.equal(db.prepare('SELECT sent FROM whale_participation WHERE chat=? AND seq=?').get('bili:owner', out.json.seq).sent, 0, c.key);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whale_window_seen WHERE seq=?').get(out.json.seq).n, 0, c.key);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', `bili-${c.key}`).n, 0, c.key);
      assert.notEqual(h.bridge.control.recent.get(trace2)?.status, '已回复', c.key);
      assert.notEqual(h.bridge.control.recent.get(trace2)?.status, '发送失败', c.key);
    }

    const explicitFailCases = [
      { key: 'cf-false-fail', extra: { confirmed: false, status: 'failed' } },
      { key: 'st-fail', extra: { status: 'failed' } },
      { key: 'st-timeout', extra: { status: 'timeout' } },
      { key: 'ok-false', extra: { ok: false } },
      { key: 'cf-true-fail', extra: { confirmed: true, status: 'failed' } },
    ];
    for (const c of explicitFailCases) {
      nowRef.ms += 1_000;
      const out = await h.post('/channel/outbound', {
        chatId: 'bili:owner',
        text: `NO_SYNC_${c.key}`,
        botId: '900001',
        msgKey: c.key,
        ...c.extra,
      });
      assert.equal(out.json.confirmed, false, c.key);
      assert.equal(db.prepare('SELECT confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', out.json.seq).confirmed, 0, c.key);
      assert.equal(db.prepare('SELECT sent FROM whale_participation WHERE chat=? AND seq=?').get('bili:owner', out.json.seq).sent, 0, c.key);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whale_window_seen WHERE seq=?').get(out.json.seq).n, 0, c.key);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', `bili-${c.key}`).n, 0, c.key);
      assert.equal(h.bridge.control.recent.get(trace2)?.status, '发送失败', c.key);
    }

    // Owner QQ sees confirmed legacy/success rows and NONE of the failed/unconfirmed rows
    const qqRec = h.bridge.storage.recordMessage({
      chatType: 'private',
      chatId: `private:${OWNER_QQ}`,
      userId: OWNER_QQ,
      nick: 'Owner',
      isAdmin: true,
      isBot: false,
      triggered: true,
      messageId: 'qq-d5-mat',
      ts: Math.floor(nowRef.ms / 1000) + 5,
      textSummary: 'CHECK_MAT',
      rawText: 'CHECK_MAT',
    });
    assert.ok(qqRec.seq > 0);
    const qqCtx = await h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-d5-mat&format=2&sessionId=onebot-private-${OWNER_QQ}-mat`);
    const dayText = qqCtx.json.sections.dayText || '';
    assert.equal(dayText.includes('SYNC_OK_leg-omit'), true);
    assert.equal(dayText.includes('SYNC_OK_st-conf'), true);
    assert.equal(dayText.includes('NO_SYNC_'), false);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D5: retry, segmented delivery, out-of-order receipts, and attribution conflict keep dedup keys and confirmed state intact', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r4-d5-flow-'));
  const nowRef = { ms: Date.parse('2026-12-30T10:15:00+08:00') };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const db = h.bridge.storage.db;
    const sid = 'bili-whale-chat-w-d5flow';
    const traceId = await setupPassiveBiliTurn(h, nowRef, sid, 'dm-flow-1');

    // Retry flow: failed -> failed -> confirmed -> duplicate confirmed across msgKey / dedupKey / explicit messageId
    for (const [idField, idVal, storedMid] of [
      ['msgKey', 'retry-mk-1', 'bili-retry-mk-1'],
      ['dedupKey', 'retry-dk-1', 'dedup-retry-dk-1'],
      ['messageId', 'retry-mid-1', 'retry-mid-1'],
    ]) {
      const f1 = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, confirmed: false, status: 'failed',
      });
      const f2 = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, status: 'pending',
      });
      assert.equal(f1.json.confirmed, false);
      assert.equal(f2.json.confirmed, false);
      assert.notEqual(f1.json.seq, f2.json.seq);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', storedMid).n, 0);

      const ok = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, confirmed: true, status: 'sent',
      });
      assert.equal(ok.json.confirmed, true);
      assert.equal(ok.json.duplicate, false);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', storedMid).n, 1);

      const dup = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, confirmed: true, status: 'sent',
      });
      assert.equal(dup.json.duplicate, true);
      assert.equal(dup.json.confirmed, true);
      assert.equal(dup.json.seq, ok.json.seq);

      // Out-of-order late failed & unconfirmed receipts MUST NOT downgrade or add rows
      const countBefore = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=?').get('bili:owner').n;
      const lateFail = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, confirmed: false, status: 'failed',
      });
      const lateUnconf = await h.post('/channel/outbound', {
        chatId: 'bili:owner', text: `RETRY_${idVal}`, botId: '900001', [idField]: idVal, status: 'unconfirmed',
      });
      assert.equal(lateFail.json.duplicate, true);
      assert.equal(lateFail.json.confirmed, true);
      assert.equal(lateFail.json.seq, ok.json.seq);
      assert.equal(lateUnconf.json.duplicate, true);
      assert.equal(lateUnconf.json.confirmed, true);
      assert.equal(lateUnconf.json.seq, ok.json.seq);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=?').get('bili:owner').n, countBefore);
      assert.equal(db.prepare('SELECT confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', ok.json.seq).confirmed, 1);
      assert.equal(h.bridge.control.recent.get(traceId)?.status, '已回复');
    }

    // Segmented delivery: seg1 confirmed, seg2 failed, seg3 confirmed, seg2 retry confirmed
    const seg1 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'FLOW_SEG_1', botId: '900001', msgKey: 'seg-1', status: 'sent' });
    const seg2f = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'FLOW_SEG_2', botId: '900001', msgKey: 'seg-2', confirmed: false, status: 'failed' });
    assert.equal(seg2f.json.confirmed, false);
    assert.equal(h.bridge.control.recent.get(traceId)?.status, '已回复', 'seg2 failure must not overwrite confirmed status from seg1');
    const seg3 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'FLOW_SEG_3', botId: '900001', msgKey: 'seg-3', status: 'sent' });
    const seg2ok = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'FLOW_SEG_2', botId: '900001', msgKey: 'seg-2', status: 'sent' });
    for (const s of [seg1, seg3, seg2ok]) {
      assert.equal(s.json.confirmed, true);
      assert.equal(s.json.sourceSid, sid);
      assert.equal(s.json.turnId, traceId);
    }

    // Failed receipt with conflicting traceId / invalid sid: rejected, zero DB attribution, dedup key unconsumed
    const sidConflict = 'bili-whale-chat-w-d5conf';
    const traceConflict = await setupPassiveBiliTurn(h, nowRef, sidConflict, 'dm-flow-2');
    const badTraceFail = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: 'CONFLICT_FAIL_TOKEN',
      botId: '900001',
      msgKey: 'cf-fail-1',
      sessionId: 'bili-whale-chat-w-WRONG',
      traceId: traceConflict,
      confirmed: false,
      status: 'failed',
    });
    assert.equal(badTraceFail.json.attributionRejected, true);
    assert.equal(badTraceFail.json.confirmed, false);
    assert.equal(badTraceFail.json.sourceSid, '');
    assert.equal(badTraceFail.json.turnId, '');
    assert.deepEqual(
      { ...db.prepare('SELECT source_sid, turn_id, confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', badTraceFail.json.seq) },
      { source_sid: '', turn_id: '', confirmed: 0 },
    );
    assert.notEqual(h.bridge.control.recent.get(traceConflict)?.status, '发送失败');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', 'bili-cf-fail-1').n, 0);

    const badSidUnconf = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: 'CONFLICT_SID_TOKEN',
      botId: '900001',
      msgKey: 'cf-sid-1',
      sessionId: 'onebot-group-200000001-bad',
      status: 'pending',
    });
    assert.equal(badSidUnconf.json.attributionRejected, true);
    assert.equal(badSidUnconf.json.rejectReason, 'invalid_session_id');
    assert.equal(badSidUnconf.json.confirmed, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND message_id=?').get('bili:owner', 'bili-cf-sid-1').n, 0);

    // Verify QQ sees all confirmed segments
    const qqRec = h.bridge.storage.recordMessage({
      chatType: 'private',
      chatId: `private:${OWNER_QQ}`,
      userId: OWNER_QQ,
      nick: 'Owner',
      isAdmin: true,
      isBot: false,
      triggered: true,
      messageId: 'qq-d5-flow',
      ts: Math.floor(nowRef.ms / 1000) + 10,
      textSummary: 'CHECK_FLOW',
      rawText: 'CHECK_FLOW',
    });
    assert.ok(qqRec.seq > 0);
    const qqCtx = await h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-d5-flow&format=2&sessionId=onebot-private-${OWNER_QQ}-flow`);
    const dayText = qqCtx.json.sections.dayText || '';
    assert.equal(dayText.includes('FLOW_SEG_1'), true);
    assert.equal(dayText.includes('FLOW_SEG_2'), true);
    assert.equal(dayText.includes('FLOW_SEG_3'), true);
    assert.equal(dayText.includes('CONFLICT_FAIL_TOKEN'), false);
    assert.equal(dayText.includes('CONFLICT_SID_TOKEN'), false);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D7: restart TTL boundaries and console_turns retention respect future- and past-shifted injected clocks', async () => {
  for (const [label, offsetMs] of [
    ['future+3h', 3 * 3600_000],
    ['past-10d', -10 * 86400_000],
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wg-r4-d7-${label}-`));
    const dbFile = path.join(tmpDir, 'gw.db');
    const baseMs = Date.now() + offsetMs;
    const nowRef = { ms: baseMs };
    const sid = `bili-whale-chat-w-clk-${label.replace(/[^a-z0-9]/gi, '')}`;
    let traceId = '';
    try {
      const h1 = await startTestBridge(dbFile, nowRef);
      try {
        traceId = await setupPassiveBiliTurn(h1, nowRef, sid, 'dm-clk-1');
      } finally {
        await h1.close();
      }

      // Active turn exact boundary: 600_000ms succeeds, 600_001ms fails closed
      nowRef.ms = baseMs + 600_000;
      const h2 = await startTestBridge(dbFile, nowRef);
      try {
        const atLimit = await h2.post('/channel/outbound', {
          chatId: 'bili:owner', text: `TTL_600000_${label}`, botId: '900001', msgKey: 'mk-600000',
        });
        assert.equal(atLimit.json.sourceSid, sid, label);
        assert.equal(atLimit.json.turnId, traceId, label);

        // Future-skewed persisted started_at (+60_000ms ahead of injected clock) fails closed
        h2.bridge.storage.db.prepare("UPDATE whale_active_turns SET started_at=?, ended_at=0 WHERE chat_id='bili:owner'")
          .run(nowRef.ms + 60_000);
        const skewed = await h2.post('/channel/outbound', {
          chatId: 'bili:owner', text: `TTL_SKEW_${label}`, botId: '900001', msgKey: 'mk-skew',
        });
        assert.equal(skewed.json.sourceSid, '', label);
        assert.equal(skewed.json.turnId, '', label);

        // Over exact TTL: 600_001ms fails closed
        h2.bridge.storage.db.prepare("UPDATE whale_active_turns SET started_at=?, ended_at=0 WHERE chat_id='bili:owner'")
          .run(baseMs);
        nowRef.ms = baseMs + 600_001;
        const pastLimit = await h2.post('/channel/outbound', {
          chatId: 'bili:owner', text: `TTL_600001_${label}`, botId: '900001', msgKey: 'mk-600001',
        });
        assert.equal(pastLimit.json.sourceSid, '', label);
        assert.equal(pastLimit.json.turnId, '', label);

        // Ended turn exact boundary: 60_000ms succeeds, 60_001ms fails closed
        const endedAt = nowRef.ms;
        h2.bridge.storage.db.prepare("UPDATE whale_active_turns SET started_at=?, ended_at=? WHERE chat_id='bili:owner'")
          .run(baseMs, endedAt);
        nowRef.ms = endedAt + 60_000;
        const endOk = await h2.post('/channel/outbound', {
          chatId: 'bili:owner', text: `END_60000_${label}`, botId: '900001', msgKey: 'mk-end-ok',
        });
        assert.equal(endOk.json.sourceSid, sid, label);
        assert.equal(endOk.json.turnId, traceId, label);

        nowRef.ms = endedAt + 60_001;
        const endOver = await h2.post('/channel/outbound', {
          chatId: 'bili:owner', text: `END_60001_${label}`, botId: '900001', msgKey: 'mk-end-over',
        });
        assert.equal(endOver.json.sourceSid, '', label);
        assert.equal(endOver.json.turnId, '', label);
      } finally {
        await h2.close();
      }

      // Overwrite whale_active_turns with a newer turn, then restart under same shifted clock:
      // console_turns must still retain traceId so D6 rejects cross-sid reuse.
      nowRef.ms = baseMs + 700_000;
      const h3 = await startTestBridge(dbFile, nowRef);
      try {
        assert.ok(h3.bridge.control.recent.has(traceId), `console_turns lost ${traceId} under ${label}`);
        await setupPassiveBiliTurn(h3, nowRef, 'bili-whale-chat-w-newer', 'dm-clk-2');
        const badReuse = await h3.post('/channel/outbound', {
          chatId: 'bili:owner',
          text: `D6_REUSE_${label}`,
          botId: '900001',
          msgKey: 'mk-d6-reuse',
          sessionId: 'bili-whale-chat-w-OTHER',
          traceId,
        });
        assert.equal(badReuse.json.attributionRejected, true, label);
        assert.equal(badReuse.json.rejectReason, 'trace_sid_mismatch', label);
      } finally {
        await h3.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('D8: cold proactive bili:owner turn establishes unique virtual context, syncs QQ, restarts cleanly, refuses guessing, and preserves D6', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r4-d8-cold-'));
  const dbFile = path.join(tmpDir, 'gw.db');
  const nowRef = { ms: Date.parse('2026-12-30T11:00:00+08:00') };
  const h1 = await startTestBridge(dbFile, nowRef);
  try {
    const db = h1.bridge.storage.db;

    // Missing, foreign, and subagent sessionIds MUST fail closed without minting traceId or writing active turn
    for (const badSid of [
      '',
      'onebot-group-200000001-s1',
      `onebot-private-${OWNER_QQ}-s1`,
      'bili-whale-peer-500100-w-1',
      'bili-whale-chat-subagent-1',
    ]) {
      const qs = new URLSearchParams({ chatId: 'bili:owner', format: '2' });
      if (badSid) qs.set('sessionId', badSid);
      const res = await h1.get(`/turn-context?${qs.toString()}`);
      assert.equal(res.status, 200);
      assert.equal(Boolean(res.json.traceId), false, `must not mint traceId for sid=${badSid}`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whale_active_turns').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);

    // Explicit unknown mid still returns 404; format=1 stays v1
    assert.equal((await h1.get('/turn-context?chatId=bili:owner&mid=missing-1&format=2&sessionId=bili-whale-chat-w-pro0')).status, 404);
    const v1 = await h1.get('/turn-context?chatId=bili:owner&format=1&sessionId=bili-whale-chat-w-pro0');
    assert.equal(v1.status, 200);
    assert.equal(v1.json.traceId, undefined);

    // Two cold proactive calls at the exact same injected clock ms mint distinct unique traceIds and insert 0 fake messages
    const sid = 'bili-whale-chat-w-pro1';
    const tc1 = await h1.get(`/turn-context?chatId=bili:owner&format=2&sessionId=${sid}`);
    const tc2 = await h1.get(`/turn-context?chatId=bili:owner&format=2&sessionId=${sid}`);
    assert.equal(tc1.status, 200);
    assert.equal(tc2.status, 200);
    assert.equal(tc1.json.sections.version, 2);
    assert.ok(tc1.json.traceId.startsWith('bili:owner/proactive-'));
    assert.ok(tc2.json.traceId.startsWith('bili:owner/proactive-'));
    assert.notEqual(tc1.json.traceId, tc2.json.traceId);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);

    // Segmented outbound replies bind to the latest cold proactive turn (tc2)
    const liveSeg = await h1.post('/channel/outbound', {
      chatId: 'bili:owner', text: 'COLD_PRO_SEG_1', botId: '900001', msgKey: 'cold-seg-1',
    });
    assert.equal(liveSeg.json.confirmed, true);
    assert.equal(liveSeg.json.sourceSid, sid);
    assert.equal(liveSeg.json.turnId, tc2.json.traceId);

    // D6 preserved: cross-chat & cross-sid reuse of cold proactive traceId are rejected
    const badChat = await h1.post('/channel/outbound', {
      chatId: 'bili:peer:888',
      text: 'D6_COLD_CHAT',
      botId: '900001',
      msgKey: 'd6-cold-chat',
      sessionId: 'bili-whale-peer-888-s1',
      traceId: tc2.json.traceId,
    });
    assert.equal(badChat.json.attributionRejected, true);
    assert.equal(badChat.json.rejectReason, 'trace_chat_mismatch');

    const badSid = await h1.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: 'D6_COLD_SID',
      botId: '900001',
      msgKey: 'd6-cold-sid',
      sessionId: 'bili-whale-chat-w-other',
      traceId: tc2.json.traceId,
    });
    assert.equal(badSid.json.attributionRejected, true);
    assert.equal(badSid.json.rejectReason, 'trace_sid_mismatch');

    // Cross-chat group trace with valid bili sid stays rejected
    h1.bridge.control.start('group:200000001', 'g-d6-cold', 'group:200000001/g-d6-cold', {
      sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '',
    }, 'onebot-group-200000001-s1', 'at', OTHER_QQ);
    const badGrp = await h1.post('/channel/outbound', {
      chatId: 'bili:owner',
      sessionId: sid,
      traceId: 'group:200000001/g-d6-cold',
      text: 'D6_GRP_TRACE',
      botId: '900001',
      msgKey: 'd6-grp-trace',
    });
    assert.equal(badGrp.json.attributionRejected, true);
    assert.equal(badGrp.json.rejectReason, 'trace_chat_mismatch');

    // Restart recovery for cold proactive turn within TTL
    const coldTrace = tc2.json.traceId;
    await h1.close();

    nowRef.ms += 10_000;
    const h2 = await startTestBridge(dbFile, nowRef);
    try {
      const segAfter = await h2.post('/channel/outbound', {
        chatId: 'bili:owner', text: 'COLD_PRO_SEG_2', botId: '900001', msgKey: 'cold-seg-2',
      });
      assert.equal(segAfter.json.confirmed, true);
      assert.equal(segAfter.json.sourceSid, sid);
      assert.equal(segAfter.json.turnId, coldTrace);

      // D6 still rejects cross-sid reuse after restart
      const badSidAfter = await h2.post('/channel/outbound', {
        chatId: 'bili:owner',
        text: 'D6_COLD_SID_RST',
        botId: '900001',
        msgKey: 'd6-cold-sid-rst',
        sessionId: 'bili-whale-chat-w-other',
        traceId: coldTrace,
      });
      assert.equal(badSidAfter.json.attributionRejected, true);
      assert.equal(badSidAfter.json.rejectReason, 'trace_sid_mismatch');

      // Owner QQ private exchange syncs into a subsequent cold bili:owner turn AND receives COLD_PRO_SEG_1/2
      const qqRec = h2.bridge.storage.recordMessage({
        chatType: 'private',
        chatId: `private:${OWNER_QQ}`,
        userId: OWNER_QQ,
        nick: 'Owner',
        isAdmin: true,
        isBot: false,
        triggered: true,
        messageId: 'qq-cold-1',
        ts: Math.floor(nowRef.ms / 1000) + 1,
        textSummary: 'QQ_TO_COLD_BILI_TOKEN',
        rawText: 'QQ_TO_COLD_BILI_TOKEN',
      });
      assert.ok(qqRec.seq > 0);
      const qqRow = h2.bridge.storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(qqRec.seq);
      h2.bridge.conversationDay.note(BOT_QQ, qqRow, { targets: [], reply: '' }, false, {
        ownerQQs: [OWNER_QQ], sid: `onebot-private-${OWNER_QQ}-cold`, traceId: `private:${OWNER_QQ}/qq-cold-1`,
      });
      const qqCtx = await h2.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-cold-1&format=2&sessionId=onebot-private-${OWNER_QQ}-cold`);
      assert.equal((qqCtx.json.sections.dayText || '').includes('COLD_PRO_SEG_1'), true);
      assert.equal((qqCtx.json.sections.dayText || '').includes('COLD_PRO_SEG_2'), true);

      const tcWithQQ = await h2.get('/turn-context?chatId=bili:owner&format=2&sessionId=bili-whale-chat-w-pro2');
      assert.equal(tcWithQQ.status, 200);
      assert.ok(tcWithQQ.json.traceId.startsWith('bili:owner/proactive-'));
      assert.equal((tcWithQQ.json.sections.dayText || '').includes('QQ_TO_COLD_BILI_TOKEN'), true);
    } finally {
      await h2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
