import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { DayDigest, dayKeyOf } from '../src/day-digest.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { reportBiliOutbound, buildBiliOutboundMessageId } from '../../tools/bili/lib/bridge-outbound.mjs';

const OWNER_QQ = '111222333';
const ADMIN2_QQ = '222333444';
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

test('P0-2 pass: passive bili:owner DM binds 3-segment reply, deduplicates retries by msgKey & dedupKey, and isolates peers/groups/strangers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-pass-'));
  const nowRef = { ms: Date.now() };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const sid = 'bili-whale-chat-w-pass1';
    const tsSec = Math.floor(nowRef.ms / 1000);
    await h.post('/channel/inbound', {
      chatId: 'bili:owner',
      userId: '500100',
      nick: 'Owner',
      text: 'PASSIVE_BILI_Q',
      messageId: 'dm-pass-1',
      sessionId: sid,
      isAdmin: true,
      ts: tsSec,
    });
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=dm-pass-1&format=2&sessionId=${sid}`);
    assert.equal(tc.status, 200);
    await h.post('/turn-ack', {
      chatId: 'bili:owner',
      sessionId: sid,
      mid: 'dm-pass-1',
      seq: tc.json.nextSeq,
      traceId: tc.json.traceId,
    });

    nowRef.ms += 2_000;
    const s1 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'BILI_SEG_1', botId: '900001', msgKey: 'mk-p1' });
    nowRef.ms += 2_000;
    const s2 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'BILI_SEG_2', botId: '900001', msgKey: 'mk-p2' });
    nowRef.ms += 2_000;
    const s3 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'BILI_SEG_3', botId: '900001', dedupKey: 'dk-p3' });

    for (const s of [s1, s2, s3]) {
      assert.equal(s.json.sourceSid, sid);
      assert.equal(s.json.turnId, tc.json.traceId);
      const row = h.bridge.storage.db.prepare('SELECT source_sid, turn_id, confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', s.json.seq);
      assert.deepEqual({ ...row }, { source_sid: sid, turn_id: tc.json.traceId, confirmed: 1 });
    }

    // Retry msgKey and dedupKey -> single DB rows
    const r2 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'BILI_SEG_2', botId: '900001', msgKey: 'mk-p2' });
    const r3 = await h.post('/channel/outbound', { chatId: 'bili:owner', text: 'BILI_SEG_3', botId: '900001', dedupKey: 'dk-p3' });
    assert.equal(r2.json.duplicate, true);
    assert.equal(r2.json.seq, s2.json.seq);
    assert.equal(r3.json.duplicate, true);
    assert.equal(r3.json.seq, s3.json.seq);
    assert.equal(h.bridge.storage.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id='bili:owner' AND message_id='dedup-dk-p3'").get().n, 1);

    // Isolation check across peer, group, and stranger private
    for (const [chatId, userId, foreignSid] of [
      ['bili:peer:77777', '77777', 'bili-whale-peer-77777-w-1'],
      ['group:200000001', OTHER_QQ, 'onebot-group-200000001-s1'],
      [`private:${OTHER_QQ}`, OTHER_QQ, `onebot-private-${OTHER_QQ}-s1`],
    ]) {
      const m = h.bridge.storage.recordMessage({
        chatType: chatId.startsWith('bili:') ? 'bili' : chatId.startsWith('group:') ? 'group' : 'private',
        chatId, userId, nick: 'Peer', isAdmin: false, isBot: false, triggered: true,
        messageId: `iso-${userId}`, ts: Math.floor(nowRef.ms / 1000) + 10, textSummary: 'PROBE', rawText: 'PROBE',
      });
      assert.ok(m.seq > 0);
      const ctx = await h.get(`/turn-context?chatId=${encodeURIComponent(chatId)}&mid=iso-${userId}&format=2&sessionId=${foreignSid}`);
      assert.equal((ctx.json.sections.dayText || '').includes('BILI_SEG_1'), false, `${chatId} leaked bili:owner`);
    }
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2 pass: orphan receipt, foreign sid, and subagent sid fail closed without guessing attribution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-orphan-'));
  const nowRef = { ms: Date.now() };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const cases = [
      { msgKey: 'orph-none', sessionId: undefined },
      { msgKey: 'orph-sub', sessionId: 'bili-whale-chat-subagent-1' },
      { msgKey: 'orph-peer', sessionId: 'bili-whale-peer-500100-w-1' },
      { msgKey: 'orph-qq', sessionId: `onebot-private-${OWNER_QQ}-s1` },
    ];
    for (const c of cases) {
      const body = { chatId: 'bili:owner', text: `ORPHAN_${c.msgKey}`, botId: '900001', msgKey: c.msgKey };
      if (c.sessionId) body.sessionId = c.sessionId;
      const res = await h.post('/channel/outbound', body);
      assert.equal(res.json.sourceSid, '', `expected empty sourceSid for ${c.msgKey}`);
      assert.equal(res.json.turnId, '', `expected empty turnId for ${c.msgKey}`);
    }
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2 pass: buildBiliOutboundMessageId precedence and reportBiliOutbound stops retrying on 4xx client error', async () => {
  const ts = 1_700_000_000;
  assert.equal(
    buildBiliOutboundMessageId({ messageId: 'exp-1', msgKey: 'k1', dedupKey: 'd1', chatId: 'bili:owner', text: 'x', ts }),
    'exp-1',
  );
  assert.equal(
    buildBiliOutboundMessageId({ msgKey: 'k1', dedupKey: 'd1', chatId: 'bili:owner', text: 'x', ts }),
    'bili-k1',
  );
  assert.equal(
    buildBiliOutboundMessageId({ dedupKey: 'd1', chatId: 'bili:owner', text: 'x', ts }),
    'dedup-d1',
  );
  const auto1 = buildBiliOutboundMessageId({ chatId: 'bili:owner', text: 'x', ts });
  const auto2 = buildBiliOutboundMessageId({ chatId: 'bili:owner', text: 'x', ts: ts + 5 });
  assert.equal(auto1, auto2);
  assert.match(auto1, /^bili-auto-[a-f0-9]{16}$/);

  let calls = 0;
  const res = await reportBiliOutbound({
    chatId: 'bili:owner',
    text: 'CLIENT_ERR_TEST',
    msgKey: 'mk-400',
    bridgeUrl: 'http://127.0.0.1:1/bridge',
    token: 'tok-test',
    retries: 3,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 400, json: async () => ({ error: 'bad' }) };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(calls, 1);
  assert.equal(res.error, 'HTTP 400');
});

// ── Real Defect Reproductions (baseline 0e730f99c8) ─────────────────────────

test('[DEFECT D5] P0-2 defect: failed/unconfirmed /channel/outbound delivery must not mark confirmed=1 or sync to owner QQ', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-d5-'));
  const nowRef = { ms: Date.now() };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const sid = 'bili-whale-chat-w-d5';
    await h.post('/channel/inbound', {
      chatId: 'bili:owner', userId: '500100', nick: 'Owner', text: 'ASK_D5',
      messageId: 'dm-d5', sessionId: sid, isAdmin: true, ts: Math.floor(nowRef.ms / 1000),
    });
    const tc = await h.get(`/turn-context?chatId=bili:owner&mid=dm-d5&format=2&sessionId=${sid}`);
    await h.post('/turn-ack', { chatId: 'bili:owner', sessionId: sid, mid: 'dm-d5', seq: tc.json.nextSeq, traceId: tc.json.traceId });

    const out = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: 'FAILED_DELIVERY_D5',
      botId: '900001',
      msgKey: 'mk-fail-d5',
      confirmed: false,
      status: 'failed',
    });
    const row = h.bridge.storage.db.prepare('SELECT confirmed FROM whale_window_turns WHERE chat_id=? AND seq=?').get('bili:owner', out.json.seq);
    assert.equal(row.confirmed, 0, 'failed outbound delivery must not be stored with confirmed=1');
    assert.notEqual(h.bridge.control.recent.get(tc.json.traceId)?.status, '已回复');

    const qqRec = h.bridge.storage.recordMessage({
      chatType: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ, nick: 'Owner',
      isAdmin: true, isBot: false, triggered: true, messageId: 'qq-d5',
      ts: Math.floor(nowRef.ms / 1000) + 5, textSummary: 'CHECK_D5', rawText: 'CHECK_D5',
    });
    assert.ok(qqRec.seq > 0);
    const qqCtx = await h.get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-d5&format=2&sessionId=onebot-private-${OWNER_QQ}-d5`);
    assert.equal((qqCtx.json.sections.dayText || '').includes('FAILED_DELIVERY_D5'), false, 'failed bili outbound synced to owner QQ');
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[DEFECT D6] P0-2 defect: /channel/outbound must reject cross-chat traceId even when a valid bili sessionId is provided', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-d6-'));
  const nowRef = { ms: Date.now() };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const foreignTrace = 'group:200000001/g-d6';
    h.bridge.control.start('group:200000001', 'g-d6', foreignTrace, {
      sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '',
    }, 'onebot-group-200000001-s1', 'at', OTHER_QQ);

    const out = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      sessionId: 'bili-whale-chat-w-valid1',
      traceId: foreignTrace,
      text: 'CROSS_TRACE_D6',
      botId: '900001',
      msgKey: 'mk-d6',
    });
    assert.notEqual(out.json.turnId, foreignTrace, `cross-chat traceId ${foreignTrace} was accepted for bili:owner`);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[DEFECT D7] P0-2 defect: restart recovery and active-turn TTL must respect injected bridge clock instead of raw Date.now()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-d7-'));
  const dbFile = path.join(tmpDir, 'gw.db');
  const nowRef = { ms: Date.now() + 2 * 3600_000 };
  const h1 = await startTestBridge(dbFile, nowRef);
  const sid = 'bili-whale-chat-w-d7';
  let expectedTrace = '';
  try {
    await h1.post('/channel/inbound', {
      chatId: 'bili:owner', userId: '500100', nick: 'Owner', text: 'CLOCK_D7',
      messageId: 'dm-d7', sessionId: sid, isAdmin: true, ts: Math.floor(nowRef.ms / 1000),
    });
    const tc = await h1.get(`/turn-context?chatId=bili:owner&mid=dm-d7&format=2&sessionId=${sid}`);
    expectedTrace = tc.json.traceId;
    await h1.post('/turn-ack', { chatId: 'bili:owner', sessionId: sid, mid: 'dm-d7', seq: tc.json.nextSeq, traceId: expectedTrace });
  } finally {
    await h1.close();
  }

  nowRef.ms += 15_000;
  const h2 = await startTestBridge(dbFile, nowRef);
  try {
    const recovered = await h2.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: 'AFTER_RESTART_D7',
      botId: '900001',
      msgKey: 'mk-d7',
    });
    assert.equal(recovered.json.sourceSid, sid, 'expected restart recovery using injected bridge clock');
    assert.equal(recovered.json.turnId, expectedTrace, 'expected recovered traceId using injected bridge clock');
  } finally {
    await h2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[DEFECT D8] P0-2 defect: proactive bili:owner turn with no historical user DM must still establish turn context and attribution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-d8-'));
  const nowRef = { ms: Date.now() };
  const h = await startTestBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const tc = await h.get('/turn-context?chatId=bili:owner&format=2&sessionId=bili-whale-chat-w-pro0');
    assert.equal(tc.status, 200);
    assert.ok(tc.json.traceId, `expected non-empty traceId for cold proactive bili:owner turn, got: ${JSON.stringify(tc.json)}`);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[DEFECT D9] P0-2 defect: secondary admin QQ must not receive primary owner bili:owner digests and open_loops', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const digest = new DayDigest(storage);
    const now = Date.parse('2026-12-29T18:00:00+08:00');
    const dk = dayKeyOf(Math.floor(now / 1000));
    digest.upsertDigest({
      dayKey: dk,
      chatId: 'bili:owner',
      chatType: 'bili',
      label: 'PrimaryOwnerDM',
      summary: 'BILI_OWNER_SECRET_D9',
      publicSummary: '',
      lastSeq: 1,
      msgCount: 1,
      updatedAt: now,
    });
    digest.applyLoops('bili:owner', { newLoops: ['BILI_OWNER_LOOP_D9'] }, now);

    const res = digest.selectForTurn({
      chatId: `private:${ADMIN2_QQ}`,
      sid: `onebot-private-${ADMIN2_QQ}-s1`,
      fresh: true,
      now,
      ownerQQs: [OWNER_QQ, ADMIN2_QQ],
      maxBytes: 1200,
    });
    assert.equal(res.text.includes('BILI_OWNER_SECRET_D9'), false, 'secondary admin leaked primary owner bili:owner digest');
    assert.equal(res.text.includes('BILI_OWNER_LOOP_D9'), false, 'secondary admin leaked primary owner bili:owner open_loop');
  } finally {
    storage.close();
  }
});
