/**
 * Offline end-to-end proof table generator for Round 5 Bilibili native DM.
 * Uses ONLY abstract scalar tokens and mock transport (zero real sends/creds).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WhaleBridge } from '../../bridge/src/bridge.mjs';
import { normalizeConfig } from '../../bridge/src/config.mjs';
import { apply as applyAdapter } from '../../bridge/adapters/dsh-bridge-context/index.js';
import { createMockDmTransport, createDisabledDmTransport } from '../../tools/bili/lib/dm-transport.mjs';

const OWNER_QQ = '111222333';
const BOT_QQ = '999888777';
const ACCOUNT_MID = '900001';
const OWNER_MID = '500100';

async function waitFor(fn, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
}

async function runCase({ name, mode = 'ok', allowPeer = false, segments, reason = 'completed', chatId = 'bili:owner', targetMid = OWNER_MID, isOwner = true }) {
  const prev = {
    WHALE_PILOT_CHAT: process.env.WHALE_PILOT_CHAT,
    WHALE_OWNER_QQ: process.env.WHALE_OWNER_QQ,
    WHALE_TRUSTED_QQS: process.env.WHALE_TRUSTED_QQS,
    WHALE_ALL_QQ: process.env.WHALE_ALL_QQ,
  };
  process.env.WHALE_PILOT_CHAT = `private:${OWNER_QQ}`;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_TRUSTED_QQS = OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r5-bili-'));
  const nowRef = { ms: Date.parse('2026-12-30T14:59:00+08:00') };
  const sent = [];
  const transport = mode === 'stopped'
    ? createDisabledDmTransport()
    : createMockDmTransport({
      sendText: async (req) => {
        sent.push(req);
        if (mode === 'timeout_found') return { status: 'unknown', errorCode: 'TRANSPORT_TIMEOUT' };
        if (mode === 'timeout_missing') return { status: 'unknown', errorCode: 'TRANSPORT_TIMEOUT' };
        if (mode === 'fail') return { status: 'failed', errorCode: 'BILI_RATE_LIMITED' };
        return { status: 'confirmed', msgKey: `mock-key-${sent.length}` };
      },
      verifyReceipt: async () => (
        mode === 'timeout_found' ? { status: 'confirmed', msgKey: 'mock-verified-key' } : { status: 'not_found' }
      ),
    });

  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: path.join(tmpDir, 'gw.db'), participationContext: true, todayMaxBytes: 2000, contextMaxBytes: 4800 },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: { dryRun: true, botQQ: BOT_QQ, botNick: 'Bot', adminUsers: [OWNER_QQ], groups: ['200000001'], mood: { enabled: false }, privateWindow: { enabled: false, mode: 'off' } },
  });
  const bridge = new WhaleBridge(cfg, {
    now: () => nowRef.ms,
    biliTransport: transport,
    biliDeliveryConfig: { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID, allowPeerAutoSend: allowPeer },
  });
  await bridge.startServer();
  const base = `http://127.0.0.1:${bridge.httpServer.address().port}/bridge`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
  const get = (p) => fetch(base + p).then((r) => r.json());

  const handlers = {};
  const ctx = {
    on: (e, fn) => { (handlers[e] = handlers[e] || []).push(fn); return () => {}; },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: () => {},
  };
  applyAdapter(ctx, { bridgeUrl: base, timeoutMs: 1500, contextTimeoutMs: 1500, budgetMode: 'off' });

  try {
    const sid = isOwner ? 'bili-whale-chat-w-proof' : `bili-whale-peer-${targetMid}-w-proof`;
    const mid = 'proof-mid-1';
    await post('/channel/inbound', {
      chatId, userId: targetMid, text: 'IN_PROOF', messageId: mid, sessionId: sid,
      isOwner, isAdmin: isOwner, source: 'bili_dm_plugin', accountMid: ACCOUNT_MID, targetMid,
      ts: Math.floor(nowRef.ms / 1000),
    });
    const agent = { session: { id: sid } };
    const msg = { role: 'user', source: { kind: 'plugin:bili-dm' }, content: [{ type: 'text', text: `<user_message channel="bili" mid="${mid}">\nIN_PROOF\n</user_message>` }] };
    for (const fn of handlers['agent/pre-step'] || []) await fn({ agent, signal: { aborted: false }, turn: 1 }, async () => ({ kind: 'enter', messages: [msg] }));
    for (let i = 0; i < segments.length; i += 1) {
      for (const fn of handlers['session/event'] || []) fn(agent.session, segments[i]);
    }
    for (const fn of handlers['session/event'] || []) fn(agent.session, { type: 'turn/end', seq: 99, data: { turn: 1, reason: { kind: reason } } });
    if (['ok', 'timeout_found', 'timeout_missing', 'fail'].includes(mode) && reason === 'completed') {
      await waitFor(() => sent.length > 0 || bridge.biliDelivery.counters.suppressed > 0 || bridge.biliDelivery.counters.rejected > 0, 500).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 60));

    const status = await get('/channel/bili/status');
    const row = bridge.storage.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND is_bot=1').get(chatId);
    const qqCheck = bridge.storage.recordMessage({
      chatType: 'private', chatId: `private:${OWNER_QQ}`, userId: OWNER_QQ, nick: 'Owner', isAdmin: true, isBot: false,
      triggered: true, messageId: 'qq-proof', ts: Math.floor(nowRef.ms / 1000) + 5, textSummary: 'CHK', rawText: 'CHK',
    });
    const qqCtx = qqCheck.seq ? await get(`/turn-context?chatId=private:${OWNER_QQ}&mid=qq-proof&format=2&sessionId=onebot-private-${OWNER_QQ}-p`) : {};
    const token = sent[0]?.text?.split('\n')[0] || '';
    const synced = Boolean(token && (qqCtx.sections?.dayText || '').includes(token));
    return {
      name,
      sendCount: sent.length,
      receipt: status.counters.confirmed > 0 ? 'confirmed' : status.counters.unknown > 0 ? 'unknown' : status.counters.failed > 0 ? 'failed' : status.counters.suppressed > 0 ? 'suppressed' : 'blocked/none',
      dbBotRows: row.n,
      qqSynced: synced,
      transportKind: status.transportKind,
    };
  } finally {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const cases = [
  { name: 'normal-14char-0tool', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'text', text: 'R5_OK_14CHARS!' }] } } }] },
  { name: 'url-and-newline', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a2', content: [{ type: 'text', text: 'LINK_OK\nhttps://www.bilibili.com/video/BV1xx411c7mD?p=2' }] } } }] },
  { name: 'out-of-order-and-tool', segments: [
    { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'p1', content: [{ type: 'text', text: 'PRE_TOOL' }, { type: 'tool-call', id: 'tc', name: 'x' }] } } },
    { type: 'assistant/message', seq: 4, data: { turn: 1, step: 2, segmentIndex: 1, message: { id: 'p2b', content: [{ type: 'text', text: 'PART_2' }] } } },
    { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, segmentIndex: 0, message: { id: 'p2a', content: [{ type: 'text', text: 'PART_1' }] } } },
  ] },
  { name: 'timeout-verify-hit', mode: 'timeout_found', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a3', content: [{ type: 'text', text: 'VERIFY_HIT_TOK' }] } } }] },
  { name: 'timeout-verify-miss', mode: 'timeout_missing', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a4', content: [{ type: 'text', text: 'VERIFY_MISS_TOK' }] } } }] },
  { name: 'transport-failed', mode: 'fail', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a5', content: [{ type: 'text', text: 'FAIL_TOK' }] } } }] },
  { name: 'pure-introspect-drop', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a6', content: [{ type: 'text', text: '<内省>静默</内省>' }] } } }] },
  { name: 'aborted-turn-drop', reason: 'aborted', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a7', content: [{ type: 'text', text: 'ABORT_TOK' }] } } }] },
  { name: 'peer-default-off', chatId: 'bili:peer:600201', targetMid: '600201', isOwner: false, allowPeer: false, segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a8', content: [{ type: 'text', text: 'PEER_TOK' }] } } }] },
  { name: 'stop-send-mode', mode: 'stopped', segments: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { id: 'a9', content: [{ type: 'text', text: 'STOP_TOK' }] } } }] },
];

const results = [];
for (const c of cases) results.push(await runCase(c));
console.log('| 场景 | 传输 | 发送次数 | 回执状态 | 出站入库条数 | 主人QQ记忆同步 |');
console.log('| --- | --- | ---: | --- | ---: | --- |');
for (const r of results) {
  console.log(`| ${r.name} | ${r.transportKind} | ${r.sendCount} | ${r.receipt} | ${r.dbBotRows} | ${r.qqSynced ? '是' : '否'} |`);
}
