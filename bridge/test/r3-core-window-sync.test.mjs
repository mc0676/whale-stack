import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { composeTurn } from '../src/turn-context.mjs';
import { SYNC_HEADER } from '../src/window-sync.mjs';

const OWNER_QQ = '111222333';
const BOT_QQ = '999888777';
const OWNER_CHAT = `private:${OWNER_QQ}`;
const WIN_A = `onebot-private-${OWNER_QQ}-A`;
const WIN_B = `onebot-private-${OWNER_QQ}-B`;

const PROFILES = {
  LEGACY_1946B: {
    enabled: false, baseBudgetBytes: 2000, maxBudgetBytes: 2000, maxContextBytes: 4800, digestReserveBytes: 0, clockSkewGraceSec: 5,
  },
  CAP_4K_FIXED_CTX: {
    enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 4096, maxContextBytes: 4800, digestReserveBytes: 900, clockSkewGraceSec: 5,
  },
  CAP_4K: {
    enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 4096, maxContextBytes: 8192, digestReserveBytes: 900, clockSkewGraceSec: 5,
  },
  CAP_6K: {
    enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 6144, maxContextBytes: 10240, digestReserveBytes: 1000, clockSkewGraceSec: 5,
  },
  CAP_8K: {
    enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 8192, maxContextBytes: 12288, digestReserveBytes: 1200, clockSkewGraceSec: 5,
  },
};

function withOwnerEnv(fn) {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = OWNER_QQ;
  try {
    return fn();
  } finally {
    if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
    if (prevTrusted === undefined) delete process.env.WHALE_TRUSTED_QQS; else process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
}

async function createBridgeHarness(windowSyncCfg, startMs) {
  const prevPilot = process.env.WHALE_PILOT_CHAT;
  const prevOwners = process.env.WHALE_OWNER_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_PILOT_CHAT = OWNER_CHAT;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_TRUSTED_QQS = OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-ws-'));
  const nowRef = { ms: startMs };
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: {
      dbPath: path.join(tmpDir, 'gw.db'),
      participationContext: true,
      todayMaxBytes: 2000,
      contextMaxBytes: 4800,
      windowSync: windowSyncCfg,
    },
    logging: { dir: tmpDir, console: false, audit: false },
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
  const bridge = new WhaleBridge(cfg, { now: () => nowRef.ms });
  await bridge.startServer();
  const port = bridge.httpServer.address().port;
  const base = `http://127.0.0.1:${port}/bridge`;
  const get = (p) => fetch(base + p).then((r) => r.json());
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

  function addMsg(mid, text, { isBot = false, chatId = OWNER_CHAT, userId = isBot ? BOT_QQ : OWNER_QQ, sid = '', traceId = '', confirmed = true, reply = '', tsOffset = 0 } = {}) {
    const ts = Math.floor(nowRef.ms / 1000) + tsOffset;
    const rec = bridge.storage.recordMessage({
      chatType: chatId.startsWith('bili:') ? 'bili' : chatId.startsWith('group:') ? 'group' : 'private',
      chatId, userId, nick: isBot ? 'Bot' : 'Owner', isAdmin: !isBot && userId === OWNER_QQ, isBot, triggered: !isBot,
      messageId: mid, ts, textSummary: text.slice(0, 200), rawText: text,
    });
    const row = bridge.storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
    bridge.conversationDay.note(BOT_QQ, row, { reply, targets: [] }, isBot ? confirmed : false, { ownerQQs: [OWNER_QQ], sid, traceId });
    if (isBot && confirmed && sid) {
      bridge.conversationDay.markSeen(BOT_QQ, chatId, sid, rec.seq, ts, { ownerQQs: [OWNER_QQ] });
    }
    if (reply) {
      bridge.storage.saveAnnotation({
        chatId, messageId: mid, traceId: `${chatId}/${mid}`, flags: [], triggerReason: 'private',
        meta: { relation: { targets: [], reply } },
      }, nowRef.ms);
    }
    return row;
  }

  async function turn(mid, sid, { ack = true, chatId = OWNER_CHAT } = {}) {
    const tc = await get(`/turn-context?chatId=${encodeURIComponent(chatId)}&mid=${encodeURIComponent(mid)}&format=2&sessionId=${encodeURIComponent(sid)}`);
    if (ack) {
      await post('/turn-ack', { chatId, sessionId: sid, mid, seq: tc.nextSeq, traceId: tc.traceId });
    }
    return tc;
  }

  return {
    bridge, nowRef, addMsg, turn,
    async close() {
      await bridge.stop();
      if (prevPilot === undefined) delete process.env.WHALE_PILOT_CHAT; else process.env.WHALE_PILOT_CHAT = prevPilot;
      if (prevOwners === undefined) delete process.env.WHALE_OWNER_QQ; else process.env.WHALE_OWNER_QQ = prevOwners;
      if (prevTrusted === undefined) delete process.env.WHALE_TRUSTED_QQS; else process.env.WHALE_TRUSTED_QQS = prevTrusted;
      if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('P0-4 pass: configured budget vs actual allocatable capBytes strictly separated across 1946B / 4K-fixed / 4K / 6K / 8K', async () => {
  const headerBytes = Buffer.byteLength(SYNC_HEADER + '\n') + 1;
  assert.equal(headerBytes, 54);
  const caps = {};
  for (const [name, p] of Object.entries(PROFILES)) {
    const h = await createBridgeHarness(p, Date.parse('2026-12-29T18:00:00+08:00'));
    try {
      h.addMsg('u-1', 'PAYLOAD_U_1', { sid: WIN_A });
      const tc = await h.turn('u-1', WIN_A);
      const ws = tc.sections.diagnostics.windowSync;
      caps[name] = ws.capBytes;
      assert.ok(ws.capBytes < p.maxBudgetBytes, `${name}: expected capBytes < configured maxBudgetBytes`);
      assert.equal(ws.effectiveBudgetBytes, ws.capBytes);
    } finally {
      await h.close();
    }
  }
  assert.equal(caps.LEGACY_1946B, 1946);
  assert.ok(caps.CAP_4K_FIXED_CTX < 4096 - headerBytes, `expected 4K-fixed (${caps.CAP_4K_FIXED_CTX}) < ${4096 - headerBytes}`);
  assert.ok(caps.LEGACY_1946B < caps.CAP_4K && caps.CAP_4K < caps.CAP_6K && caps.CAP_6K < caps.CAP_8K, JSON.stringify(caps));
});

test('P0-4 pass: direct quote pressure preserves verbatim quote and shrinks allocatable sync cap without overBudget', async () => {
  const h = await createBridgeHarness(PROFILES.CAP_4K_FIXED_CTX, Date.parse('2026-12-29T18:00:00+08:00'));
  try {
    h.addMsg('q-base', 'BASE_Q', { sid: WIN_A });
    await h.turn('q-base', WIN_A);
    const quoteBody = 'QUOTE_HEAD_' + 'Q'.repeat(860) + '_QUOTE_TAIL';
    h.addMsg('q-target', quoteBody, { sid: WIN_B });
    h.addMsg('q-target-b', 'REPLY_TO_TARGET', { isBot: true, sid: WIN_B, traceId: 'tr-qb', tsOffset: 1 });

    h.nowRef.ms += 10_000;
    h.addMsg('q-ask-plain', 'ASK_PLAIN', { sid: WIN_A });
    const tcPlain = await h.turn('q-ask-plain', WIN_A, { ack: false });

    h.nowRef.ms += 10_000;
    h.addMsg('q-ask-quote', 'ASK_WITH_QUOTE', { sid: WIN_A, reply: 'q-target' });
    const tcQuote = await h.turn('q-ask-quote', WIN_A);

    assert.ok(tcQuote.sections.direct.includes(quoteBody), 'direct quote must remain verbatim');
    assert.ok(
      tcQuote.sections.diagnostics.windowSync.capBytes < tcPlain.sections.diagnostics.windowSync.capBytes,
      `expected quote cap (${tcQuote.sections.diagnostics.windowSync.capBytes}) < plain cap (${tcPlain.sections.diagnostics.windowSync.capBytes})`,
    );
    assert.equal(tcQuote.sections.diagnostics.overBudget, false);
  } finally {
    await h.close();
  }
});

test('P0-4 pass: A->B->A 1/3/5 cadence, 04:00 rollover formatting, unacked retry, and concurrent out-of-order ack', async () => {
  for (const k of [1, 3, 5]) {
    const h = await createBridgeHarness(PROFILES.CAP_8K, Date.parse('2026-12-29T03:55:00+08:00'));
    try {
      // Bootstrap both windows
      h.addMsg(`i-a-${k}`, `INIT_A_${k}`, { sid: WIN_A });
      await h.turn(`i-a-${k}`, WIN_A);
      h.addMsg(`i-ab-${k}`, `INIT_AB_${k}`, { isBot: true, sid: WIN_A, traceId: `tr-ia-${k}`, tsOffset: 1 });
      h.nowRef.ms += 10_000;
      h.addMsg(`i-b-${k}`, `INIT_B_${k}`, { sid: WIN_B });
      await h.turn(`i-b-${k}`, WIN_B);
      h.addMsg(`i-bb-${k}`, `INIT_BB_${k}`, { isBot: true, sid: WIN_B, traceId: `tr-ib-${k}`, tsOffset: 1 });

      // Write k pairs in B crossing 04:00 CST boundary
      const marks = [];
      for (let i = 1; i <= k; i++) {
        h.nowRef.ms = Date.parse('2026-12-29T03:58:00+08:00') + i * 60_000;
        const uMark = `C${k}_U${i}`;
        const bMark = `C${k}_B${i}`;
        h.addMsg(`u-${k}-${i}`, uMark, { sid: WIN_B });
        await h.turn(`u-${k}-${i}`, WIN_B);
        h.addMsg(`b-${k}-${i}`, bMark, { isBot: true, sid: WIN_B, traceId: `tr-${k}-${i}`, tsOffset: 1 });
        marks.push([uMark, bMark]);
      }

      // First return to A is unacked (simulates dropped request) -> next turn MUST still deliver all k pairs
      h.nowRef.ms += 60_000;
      h.addMsg(`ret-unack-${k}`, `RET_UNACK_${k}`, { sid: WIN_A });
      const tcUnack = await h.turn(`ret-unack-${k}`, WIN_A, { ack: false });
      const tcAck = await h.turn(`ret-unack-${k}`, WIN_A, { ack: true });
      assert.equal(tcUnack.sections.dayText, tcAck.sections.dayText);
      let pos = -1;
      for (const [uMark, bMark] of marks) {
        const up = tcAck.sections.dayText.indexOf(uMark);
        const bp = tcAck.sections.dayText.indexOf(bMark);
        assert.ok(up > pos && bp > up, `k=${k} missing or out-of-order ${uMark}/${bMark}`);
        pos = bp;
      }

      // Cross-day date prefix [12-29 HH:MM] vs HH:MM: check 03:59 CST marker after rollover
      if (k === 1) {
        assert.match(tcAck.sections.dayText, /\[03:59 |\[12-29 03:59 /);
      }

      // Continuing same window adds 0 sync bytes
      h.nowRef.ms += 10_000;
      h.addMsg(`cont-${k}`, `CONT_${k}`, { sid: WIN_A });
      const tcCont = await h.turn(`cont-${k}`, WIN_A);
      assert.equal(tcCont.sections.diagnostics.windowSync.mode, 'continue_window');
      assert.equal(tcCont.sections.diagnostics.windowSync.usedBytes, 0);
    } finally {
      await h.close();
    }
  }
});

// ── Real Defect Reproductions (baseline 0e730f99c8) ─────────────────────────

test('[DEFECT D10] P0-4 defect: production default config must not pre-expand windowSync budget/context ceiling before verification', () => {
  const ws = DEFAULT_CONFIG.storage.windowSync;
  const safeDefault = ws.enabled === false || (
    ws.maxBudgetBytes <= DEFAULT_CONFIG.storage.todayMaxBytes
    && ws.maxContextBytes <= DEFAULT_CONFIG.storage.contextMaxBytes
  );
  assert.equal(
    safeDefault,
    true,
    `expected unexpanded default windowSync, got: ${JSON.stringify(ws)}`,
  );
});

test('[DEFECT D11] P0-4 defect: new_window with no_complete_exchange_fits (ackable=false) must not advance created_seq and hide omitted exchanges', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      let ts = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);
      const add = (mid, text, isBot = false) => {
        const rec = storage.recordMessage({
          chatType: 'private', chatId: OWNER_CHAT, userId: isBot ? BOT_QQ : OWNER_QQ,
          nick: isBot ? 'Bot' : 'Owner', isAdmin: !isBot, isBot, triggered: !isBot,
          messageId: mid, ts: ts++, textSummary: text.slice(0, 120), rawText: text,
        });
        const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
        conv.note(BOT_QQ, row, {}, isBot, { ownerQQs: [OWNER_QQ], sid: WIN_B, traceId: 'tr-big' });
        return row;
      };

      add('big-u', 'E_BIG_U_' + 'X'.repeat(500), false);
      add('big-b', 'E_BIG_B_' + 'Y'.repeat(500), true);

      // Open new window A with tiny cap -> no_complete_exchange_fits (0 ackable items)
      const a0 = add('a0-d11', 'A0_D11', false);
      const p0 = conv.prepare({ current: a0, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 180 });
      assert.equal(p0.windowSync.degradeReason, 'no_complete_exchange_fits');
      conv.stage('tr-a0-d11', BOT_QQ, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo, windowSync: p0.windowSync });
      conv.ack('tr-a0-d11', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      // Retry next turn in A with full 8192 budget -> E_BIG_U/B MUST be recovered!
      const a1 = add('a1-d11', 'A1_D11', false);
      const p1 = conv.prepare({ current: a1, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 8192 });
      const text = p1.today.map((x) => x.text).join('\n');
      assert.ok(text.includes('E_BIG_U_'), `oversized unacked exchange was permanently hidden by created_seq floor`);
    } finally {
      storage.close();
    }
  });
});

test('[DEFECT D12] P0-4 defect: same-day revokeMessage and recalled group message must not leak via whale_participation', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      let ts = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);
      const add = ({ chatType = 'private', chatId = OWNER_CHAT, userId = OWNER_QQ, mid, text, targets = [] }) => {
        const rec = storage.recordMessage({
          chatType, chatId, userId, nick: 'U', isAdmin: userId === OWNER_QQ, isBot: false, triggered: true,
          messageId: mid, ts: ts++, textSummary: text, rawText: text,
        });
        const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
        conv.note(BOT_QQ, row, { targets }, false, { ownerQQs: [OWNER_QQ], sid: WIN_A });
        return row;
      };

      // Case A: same-day private message revoked via revokeMessage (without revokeEvidence)
      add({ mid: 'mid-d12', text: 'TO_REVOKE_D12' });
      conv.revokeMessage(OWNER_CHAT, 'mid-d12');

      // Case B: group message recalled via both revokeEvidence and revokeMessage
      add({ chatType: 'group', chatId: 'group:200000001', userId: OWNER_QQ, mid: 'g-d12', text: '群里聊到 GROUP_RECALLED_D12 细节', targets: [BOT_QQ] });
      storage.revokeEvidence('group:200000001', 'g-d12');
      conv.revokeMessage('group:200000001', 'g-d12');

      const ask = add({ mid: 'ask-d12', text: '群里刚才 GROUP_RECALLED_D12 说了啥' });
      const prep = conv.prepare({ current: ask, bot: BOT_QQ, sid: WIN_B, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 4096 });
      const joined = prep.today.map((x) => x.text).join('\n');
      assert.equal(joined.includes('TO_REVOKE_D12'), false, 'same-day revoked private message leaked via whale_participation');
      assert.equal(joined.includes('GROUP_RECALLED_D12'), false, 'recalled group message leaked into owner private via whale_participation');
    } finally {
      storage.close();
    }
  });
});

test('[DEFECT D13] P0-4 defect: message already delivered verbatim via direct quote must not re-inject on the next turn of same window', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      let ts = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);
      const add = (mid, text, sid) => {
        const rec = storage.recordMessage({
          chatType: 'private', chatId: OWNER_CHAT, userId: OWNER_QQ, nick: 'Owner',
          isAdmin: true, isBot: false, triggered: true, messageId: mid, ts: ts++, textSummary: text, rawText: text,
        });
        const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
        conv.note(BOT_QQ, row, {}, false, { ownerQQs: [OWNER_QQ], sid });
        return row;
      };

      const a0 = add('d13-a0', 'BOOT_A', WIN_A);
      const p0 = conv.prepare({ current: a0, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 4096 });
      conv.stage('tr-d13-a0', BOT_QQ, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo });
      conv.ack('tr-d13-a0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      add('q-d13', 'QUOTED_ONCE_D13', WIN_B);

      // Return to A quoting q-d13 directly
      const a1 = add('d13-a1', 'ASK_QUOTING', WIN_A);
      const p1 = conv.prepare({ current: a1, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], reply: 'q-d13', now: ts * 1000, maxBytes: 4096 });
      const s1 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'd13-a1', deltaMessages: [], annotations: { meta: { relation: { targets: [], reply: 'q-d13' } } } },
        { current: a1, quote: { author: OWNER_QQ, text: 'QUOTED_ONCE_D13' }, today: p1.today, todayHeader: p1.syncHeader, botQQ: BOT_QQ, maxBytes: 8192 },
      );
      assert.ok(s1.direct.includes('QUOTED_ONCE_D13'));
      conv.stage('tr-d13-a1', BOT_QQ, a1, WIN_A, s1.usedDaySeqs, p1.today, { windowInfo: p1.windowInfo });
      conv.ack('tr-d13-a1', { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });

      // Next turn in A without quote -> QUOTED_ONCE_D13 must NOT be re-injected
      const a2 = add('d13-a2', 'FOLLOWUP_NO_QUOTE', WIN_A);
      const p2 = conv.prepare({ current: a2, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 4096 });
      assert.equal(
        p2.today.some((x) => x.text.includes('QUOTED_ONCE_D13')),
        false,
        'message already delivered verbatim in sections.direct re-injected on next turn',
      );
    } finally {
      storage.close();
    }
  });
});
