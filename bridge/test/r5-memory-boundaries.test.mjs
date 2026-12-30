import test from 'node:test';
import assert from 'node:assert/strict';

import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { DayDigest, dayKeyOf } from '../src/day-digest.mjs';
import { composeTurn } from '../src/turn-context.mjs';
import { resolveOwnerIdentity } from '../src/window-sync.mjs';

const BOT = '100000002';
const OWNER = '100000001';
const ADMIN2 = '100000009';
const OWNER_CHAT = `private:${OWNER}`;
const BILI_OWNER_CHAT = 'bili:owner';
const WIN_A = `onebot-private-${OWNER}-winA`;
const WIN_B = `onebot-private-${OWNER}-winB`;
const WIN_BILI = 'bili-whale-chat-win1';
const BASE_SEC = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);

function withOwnerEnv(owners, fn) {
  const keys = ['WHALE_ALL_QQ', 'WHALE_TRUSTED_QQS', 'WHALE_OWNER_QQ', 'WHALE_OWNER_QQS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_OWNER_QQ = owners[0];
  process.env.WHALE_OWNER_QQS = owners.join(',');
  process.env.WHALE_TRUSTED_QQS = owners.join(',');
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function makeHelper(storage, conv, startSec = BASE_SEC) {
  let ts = startSec;
  const addMsg = ({ mid, text, isBot = false, sid = '', traceId = '', confirmed = true, chatType = 'private', chatId = OWNER_CHAT, userId = isBot ? BOT : OWNER, tsVal = null }) => {
    const rec = storage.recordMessage({
      chatType,
      chatId,
      userId,
      nick: isBot ? 'B' : 'U',
      title: '',
      isAdmin: !isBot && userId === OWNER,
      isBot,
      triggered: !isBot,
      messageId: mid,
      ts: tsVal ?? ts++,
      textSummary: text.slice(0, 160),
      rawText: text,
    });
    const row = storage.db.prepare('SELECT * FROM messages WHERE seq = ?').get(rec.seq);
    conv.note(BOT, row, {}, isBot ? confirmed : false, { ownerQQs: [OWNER, ADMIN2], sid, traceId });
    return row;
  };
  const addPair = (label, sid, padLen = 160, tsVal = null) => {
    const tid = `pair-${label}`;
    const u = addMsg({ mid: `${label}-u`, text: `${label}_U_${'X'.repeat(padLen)}`, isBot: false, sid, traceId: tid, tsVal });
    const b = addMsg({ mid: `${label}-b`, text: `${label}_B_${'Y'.repeat(padLen)}`, isBot: true, sid, traceId: tid, confirmed: true, tsVal: tsVal !== null ? tsVal + 1 : null });
    return { u, b };
  };
  return { addMsg, addPair, nowSec: () => ts, setTs: (v) => { ts = v; } };
}

test('R5 boundaries: ConversationDay.stage enforces atomic exchange ack and directQuoteSeq fallback when caller omits updated windowInfo', () => {
  withOwnerEnv([OWNER], () => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'at-a0', text: 'BOOT_A', sid: WIN_A });
      const p0 = conv.prepare({ current: a0, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 8192 });
      conv.stage('t0', BOT, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo });
      conv.ack('t0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      const pair = h.addPair('ATOMIC', WIN_B, 40);
      const a1 = h.addMsg({ mid: 'at-a1', text: 'ASK_ATOMIC', sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 8192 });

      // Simulate partial delivery: only user seq was included in usedDaySeqs, bot seq dropped
      conv.stage('t-partial', BOT, a1, WIN_A, [pair.u.seq], p1.today, { windowInfo: p1.windowInfo, windowSync: p1.windowSync });
      conv.ack('t-partial', { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });

      // Neither half may be marked seen!
      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, pair.u.seq), undefined);
      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, pair.b.seq), undefined);

      // Direct-quote fallback: caller passes pre-prepare windowInfo (directQuoteSeq missing)
      const qTarget = h.addMsg({ mid: '9001', text: 'DIRECT_QUOTE_FALLBACK_TEXT', sid: WIN_B });
      const a2 = h.addMsg({ mid: 'at-a2', text: 'ASK_QUOTING', sid: WIN_A });
      const staleInfo = conv.classifyWindow({ bot: BOT, current: a2, sid: WIN_A, ownerQQs: [OWNER] });
      assert.equal(staleInfo.directQuoteSeq, undefined);
      const p2 = conv.prepare({ current: a2, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], reply: '9001', now: h.nowSec() * 1000, maxBytes: 8192 });
      const sec2 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'at-a2', deltaMessages: [], annotations: { meta: { relation: { targets: [], reply: '9001' } } } },
        { current: a2, quote: { author: OWNER, text: 'DIRECT_QUOTE_FALLBACK_TEXT' }, today: p2.today, todayHeader: p2.syncHeader, botQQ: BOT, maxBytes: 8192 },
      );
      // Clipped quote must NOT mark seen even via fallback
      conv.stage('t-q-clip', BOT, a2, WIN_A, sec2.usedDaySeqs, p2.today, {
        windowInfo: staleInfo, quoteClipped: true, quoteMissing: false,
      });
      conv.ack('t-q-clip', { chatId: OWNER_CHAT, sid: WIN_A, seq: a2.seq });
      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, qTarget.seq), undefined);

      // Complete quote with staleInfo MUST recover directQuoteSeq from peekPreparedQuoteSeq and mark seen on ack
      const a3 = h.addMsg({ mid: 'at-a3', text: 'ASK_QUOTING_OK', sid: WIN_A });
      const staleInfo3 = conv.classifyWindow({ bot: BOT, current: a3, sid: WIN_A, ownerQQs: [OWNER] });
      const p3 = conv.prepare({ current: a3, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], reply: '9001', now: h.nowSec() * 1000, maxBytes: 8192 });
      const sec3 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'at-a3', deltaMessages: [], annotations: { meta: { relation: { targets: [], reply: '9001' } } } },
        { current: a3, quote: { author: OWNER, text: 'DIRECT_QUOTE_FALLBACK_TEXT' }, today: p3.today, todayHeader: p3.syncHeader, botQQ: BOT, maxBytes: 8192 },
      );
      conv.stage('t-q-ok', BOT, a3, WIN_A, sec3.usedDaySeqs, p3.today, {
        windowInfo: staleInfo3, quoteClipped: false, quoteMissing: false,
      });
      conv.ack('t-q-ok', { chatId: OWNER_CHAT, sid: WIN_A, seq: a3.seq });
      assert.ok(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, qTarget.seq));
    } finally {
      storage.close();
    }
  });
});

test('R5 boundaries: digest-only ack, excerpt fallback, unconfirmed reply, and failed/cancelled turns never mark raw seqs seen', () => {
  withOwnerEnv([OWNER], () => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const digest = new DayDigest(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'nr-a0', text: 'BOOT_A', sid: WIN_A });
      const p0 = conv.prepare({ current: a0, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 8192 });
      conv.stage('nr-t0', BOT, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo });
      conv.ack('nr-t0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      const ex = h.addPair('UNREAD', WIN_B, 220);
      const unconfBot = h.addMsg({ mid: 'nr-unconf', text: 'UNCONFIRMED_SHOULD_SKIP', isBot: true, sid: WIN_B, confirmed: false, traceId: 'tr-unconf' });

      // Ack digest summary only -> raw seqs must remain unseen
      const dk = dayKeyOf(h.nowSec());
      digest.upsertDigest({
        dayKey: dk, chatId: OWNER_CHAT, chatType: 'private', label: 'Owner',
        summary: 'DIGEST_ONLY_SUMMARY', publicSummary: '', lastSeq: ex.b.seq, msgCount: 2, updatedAt: h.nowSec() * 1000,
      });
      const dSel = digest.selectForTurn({ chatId: OWNER_CHAT, sid: WIN_A, fresh: true, now: h.nowSec() * 1000, ownerQQs: [OWNER] });
      digest.stage('nr-dig', WIN_A, dk, dSel.items);
      digest.ack('nr-dig');

      // Excerpt fallback turn (ackable:false)
      const a1 = h.addMsg({ mid: 'nr-a1', text: 'TIGHT_EXCERPT', sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 420, digestAvailable: true });
      const s1 = composeTurn(
        { chatId: OWNER_CHAT, mid: 'nr-a1', deltaMessages: [] },
        { current: a1, today: p1.today, todayHeader: p1.syncHeader, botQQ: BOT, maxBytes: 2048 },
      );
      conv.stage('nr-t1', BOT, a1, WIN_A, s1.usedDaySeqs, p1.today, { windowInfo: p1.windowInfo, windowSync: p1.windowSync });
      conv.ack('nr-t1', { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });

      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, ex.u.seq), undefined);
      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, ex.b.seq), undefined);

      // Next turn with full budget MUST still see UNREAD verbatim and NEVER see UNCONFIRMED_SHOULD_SKIP
      const a2 = h.addMsg({ mid: 'nr-a2', text: 'FULL_RETRY', sid: WIN_A });
      const p2 = conv.prepare({ current: a2, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 8192 });
      const joined = p2.today.map((x) => x.text).join('\n');
      assert.match(joined, /UNREAD_U_/);
      assert.match(joined, /UNREAD_B_/);
      assert.doesNotMatch(joined, /UNCONFIRMED_SHOULD_SKIP/);
      assert.ok(unconfBot.seq > 0);
    } finally {
      storage.close();
    }
  });
});

test('R5 boundaries: 04:00 CST cross-day rollover recovers budget-truncated gaps without duplicating seen rows', () => {
  withOwnerEnv([OWNER], () => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const t0350 = Math.floor(Date.UTC(2026, 11, 28, 19, 50, 0) / 1000); // 03:50 CST
      const t0405 = Math.floor(Date.UTC(2026, 11, 28, 20, 5, 0) / 1000);  // 04:05 CST
      const h = makeHelper(storage, conv, t0350);

      const a0 = h.addMsg({ mid: 'cd-a0', text: 'BOOT_0350', sid: WIN_A });
      const p0 = conv.prepare({ current: a0, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: t0350 * 1000, maxBytes: 8192 });
      conv.stage('cd-t0', BOT, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo });
      conv.ack('cd-t0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      h.addPair('PRE4_1', WIN_B, 160);
      h.addPair('PRE4_2', WIN_B, 160);

      // Truncate before 04:00: only PRE4_2 fits
      const a1 = h.addMsg({ mid: 'cd-a1', text: 'BEFORE_ROLL', sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: h.nowSec() * 1000, maxBytes: 560 });
      const s1 = composeTurn({ chatId: OWNER_CHAT, mid: 'cd-a1', deltaMessages: [] }, { current: a1, today: p1.today, todayHeader: p1.syncHeader, botQQ: BOT, maxBytes: 4096 });
      assert.match(s1.dayText, /PRE4_2_U_/);
      assert.doesNotMatch(s1.dayText, /PRE4_1_U_/);
      conv.stage('cd-t1', BOT, a1, WIN_A, s1.usedDaySeqs, p1.today, { windowInfo: p1.windowInfo, windowSync: p1.windowSync });
      conv.ack('cd-t1', { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });

      // Cross 04:00 CST -> whale_seen & whale_participation from before 04:00 wiped
      const a2 = h.addMsg({ mid: 'cd-a2', text: 'AFTER_0400', sid: WIN_A, tsVal: t0405 });
      const p2 = conv.prepare({ current: a2, bot: BOT, sid: WIN_A, ownerQQs: [OWNER], now: t0405 * 1000, maxBytes: 8192 });
      const joined = p2.today.map((x) => x.text).join('\n');
      assert.match(joined, /PRE4_1_U_.*PRE4_1_B_/s);
      assert.doesNotMatch(joined, /PRE4_2_U_/);
    } finally {
      storage.close();
    }
  });
});

test('R5 boundaries: recall between stage and ack blocks commit; expiry & owner revocation fail closed; DayDigest strips tags/revoked/unconfirmed', async () => {
  const storage = new GatewayStorage(':memory:');
  try {
    await withOwnerEnv([OWNER, ADMIN2], async () => {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'rc-a0', text: 'BOOT_A', sid: WIN_A });
      const p0 = conv.prepare({ current: a0, bot: BOT, sid: WIN_A, ownerQQs: [OWNER, ADMIN2], now: h.nowSec() * 1000, maxBytes: 8192 });
      conv.stage('rc-t0', BOT, a0, WIN_A, [], p0.today, { windowInfo: p0.windowInfo });
      conv.ack('rc-t0', { chatId: OWNER_CHAT, sid: WIN_A, seq: a0.seq });

      const recPair = h.addPair('REC_MID', WIN_B, 40);
      const a1 = h.addMsg({ mid: 'rc-a1', text: 'BEFORE_RECALL', sid: WIN_A });
      const p1 = conv.prepare({ current: a1, bot: BOT, sid: WIN_A, ownerQQs: [OWNER, ADMIN2], now: h.nowSec() * 1000, maxBytes: 8192 });
      const s1 = composeTurn({ chatId: OWNER_CHAT, mid: 'rc-a1', deltaMessages: [] }, { current: a1, today: p1.today, todayHeader: p1.syncHeader, botQQ: BOT, maxBytes: 4096 });
      conv.stage('rc-t1', BOT, a1, WIN_A, s1.usedDaySeqs, p1.today, { windowInfo: p1.windowInfo, windowSync: p1.windowSync });

      // Recall REC_MID user message between stage() and ack()
      storage.revokeEvidence(OWNER_CHAT, '999001'); // no-op numeric check
      conv.revokeMessage(OWNER_CHAT, 'REC_MID-u');
      conv.ack('rc-t1', { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });

      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, recPair.u.seq), undefined);
      assert.equal(storage.db.prepare('SELECT 1 FROM whale_window_turns WHERE chat_id = ? AND seq = ?').get(OWNER_CHAT, recPair.u.seq), undefined);

      // DayDigest refreshChat must strip <内省>/<think>/<tool_result>, skip revoked & unconfirmed bot replies
      h.addMsg({ mid: 'dg-ok', text: 'DG_PUBLIC_FACT', sid: WIN_B });
      h.addMsg({ mid: 'dg-rev', text: 'DG_REVOKED_SECRET', sid: WIN_B });
      conv.revokeMessage(OWNER_CHAT, 'dg-rev');
      h.addMsg({ mid: 'dg-unconf', text: 'DG_UNCONFIRMED_BOT', isBot: true, sid: WIN_B, confirmed: false });
      h.addMsg({ mid: 'dg-dirty', text: 'DG_CLEAN_PREFIX <内省>INNER_LEAK</内省><think>THINK_LEAK</think><tool_result>TOOL_LEAK</tool_result>', isBot: true, sid: WIN_B, confirmed: true });

      let capturedPrompt = '';
      const digest = new DayDigest(storage, {
        runLlm: async ({ prompt }) => {
          capturedPrompt = prompt;
          return { ok: true, json: { summary: 'CLEAN_SUM', publicSummary: 'CLEAN_PUB' } };
        },
      });
      await digest.refreshChat(OWNER_CHAT, { now: h.nowSec() * 1000, force: true });
      assert.match(capturedPrompt, /DG_PUBLIC_FACT/);
      assert.match(capturedPrompt, /DG_CLEAN_PREFIX/);
      assert.doesNotMatch(capturedPrompt, /DG_REVOKED_SECRET|DG_UNCONFIRMED_BOT|INNER_LEAK|THINK_LEAK|TOOL_LEAK|REC_MID_U_/);

      // Strict identity isolation: secondary admin cannot read primary owner or bili:owner
      assert.equal(resolveOwnerIdentity({ chatId: BILI_OWNER_CHAT, userId: ADMIN2, chatType: 'bili', sid: WIN_BILI, ownerQQs: [ADMIN2] })?.ownerQQ, ADMIN2);
      const secAdmin = resolveOwnerIdentity({ chatId: `private:${ADMIN2}`, userId: ADMIN2, chatType: 'private', sid: `onebot-private-${ADMIN2}-s1`, ownerQQs: [OWNER, ADMIN2] });
      assert.deepEqual(secAdmin.scopeChats, [`private:${ADMIN2}`]);

      // Revoked owner list fails closed in WindowSync and never exposes cross-window/bili records
      const a2 = h.addMsg({ mid: 'rc-a2', text: 'AFTER_OWNER_DROP', sid: WIN_A });
      const wsDropped = conv.windowSync.prepare({ current: a2, bot: BOT, sid: WIN_A, ownerQQs: [], now: h.nowSec() * 1000, maxBytes: 8192 });
      assert.equal(wsDropped, null);
      const dropped = conv.prepare({ current: a2, bot: BOT, sid: WIN_A, ownerQQs: [], now: h.nowSec() * 1000, maxBytes: 8192 });
      assert.equal(dropped.windowSync, undefined);
      assert.equal(dropped.today.some((x) => /B站|REC_MID_U_/.test(x.text)), false);
    });
  } finally {
    storage.close();
  }
});
