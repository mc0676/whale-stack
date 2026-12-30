import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { composeTurn } from '../src/turn-context.mjs';

const OWNER_QQ = '111222333';
const BOT_QQ = '999888777';
const OWNER_CHAT = `private:${OWNER_QQ}`;
const WIN_A = `onebot-private-${OWNER_QQ}-A`;
const WIN_B = `onebot-private-${OWNER_QQ}-B`;

function withOwnerEnv(fn) {
  const keys = ['WHALE_OWNER_QQ', 'WHALE_OWNER_QQS', 'WHALE_TRUSTED_QQS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_OWNER_QQS = OWNER_QQ;
  process.env.WHALE_TRUSTED_QQS = OWNER_QQ;
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function makeAdd(storage, conv, tsRef) {
  return (mid, text, { isBot = false, sid = WIN_B, traceId = '' } = {}) => {
    const rec = storage.recordMessage({
      chatType: 'private',
      chatId: OWNER_CHAT,
      userId: isBot ? BOT_QQ : OWNER_QQ,
      nick: isBot ? 'Bot' : 'Owner',
      isAdmin: !isBot,
      isBot,
      triggered: !isBot,
      messageId: mid,
      ts: tsRef.sec++,
      textSummary: text.slice(0, 120),
      rawText: text,
    });
    const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
    conv.note(BOT_QQ, row, {}, isBot, { ownerQQs: [OWNER_QQ], sid, traceId });
    return row;
  };
}

test('D11: no_complete_exchange_fits keeps created_seq=0, unacked retry recovers, partial selection still advances floor', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const tsRef = { sec: Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) };
      const add = makeAdd(storage, conv, tsRef);

      add('big-u', 'R4_BIG_U_' + 'X'.repeat(500), { sid: WIN_B });
      add('big-b', 'R4_BIG_B_' + 'Y'.repeat(500), { isBot: true, sid: WIN_B, traceId: 'tr-b1' });

      const a0 = add('a0', 'R4_A0', { sid: WIN_A });
      const p0 = conv.prepare({ current: a0, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 180 });
      assert.equal(p0.windowSync.selectedExchanges, 0);
      assert.equal(p0.windowSync.degradeReason, 'no_complete_exchange_fits');
      conv.stage('tr-a0', BOT_QQ, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo, windowSync: p0.windowSync });
      conv.ack('tr-a0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      const state0 = storage.db.prepare('SELECT created_seq FROM whale_window_state WHERE sid=?').get(WIN_A);
      assert.equal(Number(state0.created_seq), 0, 'created_seq must stay 0 when 0 exchanges selected');

      // Retry turn with full budget but DO NOT ack -> must remain visible next turn
      const a1 = add('a1', 'R4_A1', { sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 8192 });
      assert.ok(p1.today.some((x) => x.text.includes('R4_BIG_U_')), 'retry should recover oversized exchange');
      conv.stage('tr-a1-fail', BOT_QQ, a1, WIN_A, p1.today.filter((x) => x.ackable).map((x) => x.seq), p1.today, {
        windowInfo: p1.windowInfo, windowSync: p1.windowSync,
      });

      // Next turn after unacked retry -> STILL visible
      const a2 = add('a2', 'R4_A2', { sid: WIN_A });
      const p2 = conv.prepare({ current: a2, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 8192 });
      assert.ok(p2.today.some((x) => x.text.includes('R4_BIG_U_')), 'unacked exchange must still retry on next turn');

      // Separate DB for partial-selection floor check so prior tiny turns do not share budget
      const storageC = new GatewayStorage(':memory:');
      try {
        const convC = new ConversationDay(storageC);
        const addC = makeAdd(storageC, convC, tsRef);
        const WIN_C = `onebot-private-${OWNER_QQ}-C`;
        const pad = 'P'.repeat(160);
        addC('p1-u', `PAIR1_U_${pad}`, { sid: WIN_B });
        addC('p1-b', `PAIR1_B_${pad}`, { isBot: true, sid: WIN_B, traceId: 'tr-p1' });
        const p2u = addC('p2-u', `PAIR2_U_${pad}`, { sid: WIN_B });
        addC('p2-b', `PAIR2_B_${pad}`, { isBot: true, sid: WIN_B, traceId: 'tr-p2' });

        const c0 = addC('c0', 'R4_C0', { sid: WIN_C });
        const pc0 = convC.prepare({ current: c0, bot: BOT_QQ, sid: WIN_C, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 560 });
        assert.ok(pc0.windowSync.selectedExchanges >= 1, 'should select newest exchange');
        assert.ok(pc0.windowSync.omittedExchanges >= 1, 'should omit older exchanges');
        const ackSeqsC = pc0.today.filter((x) => x.sync && x.ackable !== false && x.seq !== null).map((x) => x.seq);
        const expectedFloor = Math.min(...ackSeqsC);
        assert.equal(expectedFloor, p2u.seq, 'newest complete exchange starts at p2u');
        convC.stage('tr-c0', BOT_QQ, c0, WIN_C, ackSeqsC, pc0.today, { windowInfo: pc0.windowInfo, windowSync: pc0.windowSync });
        convC.ack('tr-c0', { chatId: OWNER_CHAT, sid: WIN_C, seq: c0.seq });

        const stateC = storageC.db.prepare('SELECT created_seq FROM whale_window_state WHERE sid=?').get(WIN_C);
        assert.equal(Number(stateC.created_seq), expectedFloor, 'partial selection must advance created_seq to earliestSelectedSeq');
      } finally {
        storageC.close();
      }
    } finally {
      storage.close();
    }
  });
});

test('D13: unacked quote retries, quoteClipped/quoteMissing do not mark seen, restart persists, and A->B->A is window-scoped', () => {
  withOwnerEnv(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r4-d13-'));
    const dbPath = path.join(tmpDir, 'gw.db');
    let storage = new GatewayStorage(dbPath);
    try {
      let conv = new ConversationDay(storage);
      const tsRef = { sec: Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) };
      let add = makeAdd(storage, conv, tsRef);

      // Bootstrap A and B
      const a0 = add('a0', 'BOOT_A', { sid: WIN_A });
      const pa0 = conv.prepare({ current: a0, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      conv.stage('tr-a0', BOT_QQ, a0, WIN_A, [], pa0.today, { windowInfo: pa0.windowInfo });
      conv.ack('tr-a0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      const b0 = add('b0', 'BOOT_B', { sid: WIN_B });
      const pb0 = conv.prepare({ current: b0, bot: BOT_QQ, sid: WIN_B, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      conv.stage('tr-b0', BOT_QQ, b0, WIN_B, [], pb0.today, { windowInfo: pb0.windowInfo });
      conv.ack('tr-b0', { chatId: OWNER_CHAT, sid: WIN_B, seq: b0.seq });

      const quoted = add('q-d13', 'R4_QUOTED_ONCE', { sid: WIN_B });

      // Case 1: unacked quote turn -> must NOT mark seen
      const a1 = add('a1', 'ASK_UNACKED', { sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], reply: 'q-d13', now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.equal(p1.windowInfo.directQuoteSeq, quoted.seq);
      const s1 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'a1', deltaMessages: [], annotations: { meta: { relation: { targets: [], reply: 'q-d13' } } } },
        { current: a1, quote: { author: OWNER_QQ, text: 'R4_QUOTED_ONCE' }, today: p1.today, todayHeader: p1.syncHeader, botQQ: BOT_QQ, maxBytes: 8192 },
      );
      conv.stage('tr-a1-unacked', BOT_QQ, a1, WIN_A, s1.usedDaySeqs, p1.today, { windowInfo: p1.windowInfo, quoteClipped: false, quoteMissing: false });
      // No ack here!

      // Case 2: quoteClipped:true with ack -> must NOT mark seen
      const a2 = add('a2', 'ASK_CLIPPED', { sid: WIN_A });
      const p2 = conv.prepare({ current: a2, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], reply: 'q-d13', now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.equal(p2.windowInfo.directQuoteSeq, quoted.seq);
      conv.stage('tr-a2-clipped', BOT_QQ, a2, WIN_A, [], p2.today, { windowInfo: p2.windowInfo, quoteClipped: true, quoteMissing: false });
      conv.ack('tr-a2-clipped', { chatId: OWNER_CHAT, sid: WIN_A, seq: a2.seq });

      // Verify still unseen after unacked + clipped
      const a3 = add('a3', 'CHECK_STILL_UNSEEN', { sid: WIN_A });
      const p3 = conv.prepare({ current: a3, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.ok(p3.today.some((x) => x.text.includes('R4_QUOTED_ONCE')), 'unacked or clipped quote must retry');

      // Case 3: quoteMissing:true with ack -> must NOT mark seen
      const a4 = add('a4', 'ASK_MISSING', { sid: WIN_A });
      const p4 = conv.prepare({ current: a4, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], reply: 'q-d13', now: tsRef.sec * 1000, maxBytes: 4096 });
      conv.stage('tr-a4-missing', BOT_QQ, a4, WIN_A, [], p4.today, { windowInfo: p4.windowInfo, quoteClipped: false, quoteMissing: true });
      conv.ack('tr-a4-missing', { chatId: OWNER_CHAT, sid: WIN_A, seq: a4.seq });

      const a5 = add('a5', 'CHECK_AFTER_MISSING', { sid: WIN_A });
      const p5 = conv.prepare({ current: a5, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.ok(p5.today.some((x) => x.text.includes('R4_QUOTED_ONCE')), 'missing quote must retry');

      // Case 4: complete direct quote delivered & acked in A
      const a6 = add('a6', 'ASK_FULL_QUOTE', { sid: WIN_A });
      const p6 = conv.prepare({ current: a6, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], reply: 'q-d13', now: tsRef.sec * 1000, maxBytes: 4096 });
      const s6 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'a6', deltaMessages: [], annotations: { meta: { relation: { targets: [], reply: 'q-d13' } } } },
        { current: a6, quote: { author: OWNER_QQ, text: 'R4_QUOTED_ONCE' }, today: p6.today, todayHeader: p6.syncHeader, botQQ: BOT_QQ, maxBytes: 8192 },
      );
      conv.stage('tr-a6-ok', BOT_QQ, a6, WIN_A, s6.usedDaySeqs, p6.today, {
        windowInfo: p6.windowInfo, quoteClipped: s6.quoteClipped, quoteMissing: s6.quoteMissing,
      });
      conv.ack('tr-a6-ok', { chatId: OWNER_CHAT, sid: WIN_A, seq: a6.seq });

      // Simulate restart before checking A and B
      storage.close();
      storage = new GatewayStorage(dbPath);
      conv = new ConversationDay(storage);
      add = makeAdd(storage, conv, tsRef);

      // A->B: seen in A must NOT suppress B (B sees A's messages that came after b0? Wait: q-d13 was created in B; check seen row is scoped to WIN_A only)
      const seenInA = storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid=? AND seq=?').get(WIN_A, quoted.seq);
      const seenInB = storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid=? AND seq=?').get(WIN_B, quoted.seq);
      assert.ok(seenInA, 'quote must be persisted as seen in WIN_A after restart');
      assert.equal(seenInB, undefined, 'quote delivered in WIN_A must not be marked seen in WIN_B');

      // Also check a fresh window C still receives q-d13 (not globally suppressed)
      const WIN_C = `onebot-private-${OWNER_QQ}-C`;
      const c1 = add('c1', 'CHECK_WIN_C', { sid: WIN_C });
      const pc1 = conv.prepare({ current: c1, bot: BOT_QQ, sid: WIN_C, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.ok(pc1.today.some((x) => x.text.includes('R4_QUOTED_ONCE')), 'quote seen in WIN_A must still show in WIN_C');

      // Return to A after B/C: q-d13 must NOT re-inject
      const a7 = add('a7', 'BACK_TO_A', { sid: WIN_A });
      const p7 = conv.prepare({ current: a7, bot: BOT_QQ, sid: WIN_A, ownerQQs: [OWNER_QQ], now: tsRef.sec * 1000, maxBytes: 4096 });
      assert.equal(p7.today.some((x) => x.text.includes('R4_QUOTED_ONCE')), false, 'quote must not re-inject in WIN_A after restart and A->B->A');
    } finally {
      storage.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
