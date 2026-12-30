import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { DayDigest, dayKeyOf } from '../src/day-digest.mjs';
import { composeTurn } from '../src/turn-context.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { DEFAULT_WINDOW_SYNC_MAX_BYTES } from '../src/window-sync.mjs';

const BOT = '100000002';
const OWNER = '100000001';
const OWNER_CHAT = `private:${OWNER}`;
const WIN_A = `onebot-private-${OWNER}-winA`;
const WIN_B = `onebot-private-${OWNER}-winB`;
const WIN_C = `onebot-private-${OWNER}-winC`;
const BASE_SEC = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);

function withOwnerEnv(fn) {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  const prevOwner = process.env.WHALE_OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = OWNER;
  process.env.WHALE_OWNER_QQ = OWNER;
  try {
    return fn();
  } finally {
    if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
    if (prevTrusted === undefined) delete process.env.WHALE_TRUSTED_QQS; else process.env.WHALE_TRUSTED_QQS = prevTrusted;
    if (prevOwner === undefined) delete process.env.WHALE_OWNER_QQ; else process.env.WHALE_OWNER_QQ = prevOwner;
  }
}

function makeHelper(storage, conv, startSec = BASE_SEC) {
  let ts = startSec;
  const addMsg = ({ mid, text, isBot = false, sid = '', traceId = '', confirmed = true, chatType = 'private', chatId = OWNER_CHAT, userId = isBot ? BOT : OWNER }) => {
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
      ts: ts++,
      textSummary: text.slice(0, 160),
      rawText: text,
    });
    const row = storage.db.prepare('SELECT * FROM messages WHERE seq = ?').get(rec.seq);
    conv.note(BOT, row, {}, isBot ? confirmed : false, { ownerQQs: [OWNER], sid, traceId });
    return row;
  };
  const addPair = (label, sid, padLen = 160, botPadLen = padLen) => {
    const tid = `pair-${label}`;
    const u = addMsg({ mid: `${label}-u`, text: `${label}_U_${'X'.repeat(padLen)}`, isBot: false, sid, traceId: tid });
    const b = addMsg({ mid: `${label}-b`, text: `${label}_B_${'Y'.repeat(botPadLen)}`, isBot: true, sid, traceId: tid, confirmed: true });
    return { u, b };
  };
  const runTurn = ({
    sid,
    currentRow,
    maxBytes = DEFAULT_WINDOW_SYNC_MAX_BYTES,
    contextMaxBytes = 12288,
    ack = true,
    compacted = false,
    windowGen = null,
    reply = '',
    quote = null,
    digestText = '',
    digestAvailable = false,
    traceId = '',
  }) => {
    const nowSec = ts++;
    const prep = conv.prepare({
      current: currentRow,
      bot: BOT,
      sid,
      fresh: null,
      reply,
      approved: [],
      now: nowSec * 1000,
      maxBytes,
      delta: [],
      ownerQQs: [OWNER],
      windowGen,
      compacted,
      mergedSeqs: [],
      digestAvailable,
    });
    const sections = composeTurn(
      { chatId: currentRow.chat_id, mid: currentRow.message_id, deltaMessages: [], annotations: { meta: { relation: { targets: [], reply } } } },
      { current: currentRow, quote, today: prep.today, digestText, todayHeader: prep.syncHeader || '', botQQ: BOT, maxBytes: contextMaxBytes },
    );
    const tid = traceId || `tr-${sid}-${currentRow.seq}`;
    conv.stage(tid, BOT, currentRow, sid, sections.usedDaySeqs, prep.today, {
      windowInfo: prep.windowInfo,
      windowSync: prep.windowSync,
      quoteClipped: sections.diagnostics.quoteClipped,
      quoteMissing: sections.diagnostics.quoteMissing,
    });
    const ackRes = ack ? conv.ack(tid, { chatId: currentRow.chat_id, sid, seq: currentRow.seq, windowGen }) : null;
    const state = storage.db.prepare('SELECT generation, created_seq, last_ack_seq, pending_compact FROM whale_window_state WHERE sid = ?').get(sid) || null;
    return { prep, sections, ackRes, state, traceId: tid, dayText: sections.dayText || '' };
  };
  return { addMsg, addPair, runTurn, nowSec: () => ts, setTs: (v) => { ts = v; } };
}

test('R5: default budgets stay unchanged and explicit 8 KiB config still works', () => {
  assert.equal(DEFAULT_CONFIG.storage.todayMaxBytes, 2000);
  assert.equal(DEFAULT_CONFIG.storage.contextMaxBytes, 4800);
  assert.equal(DEFAULT_CONFIG.storage.windowSync.enabled, false);
  assert.equal(DEFAULT_WINDOW_SYNC_MAX_BYTES, 8192);
});

test('R5: compaction preserves initial floorSeq (no ancient resurrection) and never overwrites floorSeq on overflow', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      // 1) Established window A (created_seq = 0): compaction overflow must NOT set created_seq
      const a0 = h.addMsg({ mid: 'a0', text: `BOOT_A_${'A'.repeat(120)}`, sid: WIN_A });
      h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
      const e1 = h.addPair('E1', WIN_B, 160);
      const e2 = h.addPair('E2', WIN_B, 160);
      h.addPair('E3', WIN_B, 160);

      const a1 = h.addMsg({ mid: 'a1', text: 'CMP_OVERFLOW', sid: WIN_A });
      const t1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 560, contextMaxBytes: 4096, compacted: true, ack: true });
      assert.equal(t1.prep.windowSync.mode, 'compacted_window');
      assert.equal(Number(t1.state.created_seq), 0, 'compaction overflow must never advance created_seq');
      assert.match(t1.dayText, /E3_U_/);
      assert.doesNotMatch(t1.dayText, /E1_U_|E2_U_/);

      // Unread gaps E1 and E2 MUST recover on next turn
      const a2 = h.addMsg({ mid: 'a2', text: 'AFTER_CMP', sid: WIN_A });
      const t2 = h.runTurn({ sid: WIN_A, currentRow: a2, maxBytes: 8192 });
      assert.match(t2.dayText, /E1_U_.*E1_B_/s);
      assert.match(t2.dayText, /E2_U_.*E2_B_/s);
      assert.doesNotMatch(t2.dayText, /E3_U_/);
      assert.ok(e1.u.seq < e2.u.seq);

      // 2) Brand-new window C bootstrapped with partial selection sets created_seq once;
      //    subsequent compaction respects that initial boundary and does NOT resurrect ANC1..ANC3
      const storageC = new GatewayStorage(':memory:');
      try {
        const convC = new ConversationDay(storageC);
        const hC = makeHelper(storageC, convC);
        const anc1 = hC.addPair('ANC1', WIN_B, 160);
        hC.addPair('ANC2', WIN_B, 160);
        hC.addPair('ANC3', WIN_B, 160);
        const anc4 = hC.addPair('ANC4', WIN_B, 160);
        const c0 = hC.addMsg({ mid: 'c0', text: 'WIN_C_OPEN', sid: WIN_C });
        const tc0 = hC.runTurn({ sid: WIN_C, currentRow: c0, maxBytes: 560, contextMaxBytes: 4096 });
        assert.equal(tc0.prep.windowSync.mode, 'new_window');
        assert.equal(Number(tc0.state.created_seq), anc4.u.seq);
        assert.ok(anc1.u.seq < anc4.u.seq);

        const c1 = hC.addMsg({ mid: 'c1', text: 'WIN_C_CMP', sid: WIN_C });
        const tc1 = hC.runTurn({ sid: WIN_C, currentRow: c1, maxBytes: 8192, compacted: true });
        assert.equal(tc1.prep.windowSync.mode, 'compacted_window');
        assert.match(tc1.dayText, /ANC4_U_/);
        assert.doesNotMatch(tc1.dayText, /ANC1_U_|ANC2_U_|ANC3_U_/);
        assert.equal(Number(tc1.state.created_seq), anc4.u.seq);
      } finally {
        storageC.close();
      }
    } finally {
      storage.close();
    }
  });
});

test('R5: single-slot fairness prioritizes newest and alternates oldest unread gap, survives SQLite restart', () => {
  withOwnerEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r5-fair-'));
    const dbPath = path.join(dir, 'gw.db');
    let storage = new GatewayStorage(dbPath);
    try {
      let conv = new ConversationDay(storage);
      let h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'f-a0', text: 'BOOT_A', sid: WIN_A });
      h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
      h.addPair('E1', WIN_B, 160);
      h.addPair('E2', WIN_B, 160);
      h.addPair('E3', WIN_B, 160);

      // Round 1: serves newest (E3), acks
      const a1 = h.addMsg({ mid: 'f-a1', text: 'R1', sid: WIN_A });
      const r1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 560, contextMaxBytes: 4096, ack: true });
      assert.match(r1.dayText, /E3_U_/);
      assert.equal(r1.prep.windowSync.fairGapPromoted, false);

      // Unacked attempt in between must NOT advance fairness state or mark E1 seen
      h.addPair('E4', WIN_B, 160);
      const a2u = h.addMsg({ mid: 'f-a2u', text: 'R2_UNACK', sid: WIN_A });
      const r2u = h.runTurn({ sid: WIN_A, currentRow: a2u, maxBytes: 560, contextMaxBytes: 4096, ack: false });
      assert.match(r2u.dayText, /E1_U_/);

      // Simulate restart before next turn -> SQLite fallback MUST still promote E1!
      const savedTs = h.nowSec();
      storage.close();
      storage = new GatewayStorage(dbPath);
      conv = new ConversationDay(storage);
      h = makeHelper(storage, conv, savedTs + 2);

      const a2 = h.addMsg({ mid: 'f-a2', text: 'R2_AFTER_RESTART', sid: WIN_A });
      const r2 = h.runTurn({ sid: WIN_A, currentRow: a2, maxBytes: 560, contextMaxBytes: 4096, ack: true });
      assert.match(r2.dayText, /E1_U_/);
      assert.equal(r2.prep.windowSync.fairGapPromoted, true);

      // Round 3: after gap turn, serves newest (E5)
      h.addPair('E5', WIN_B, 160);
      const a3 = h.addMsg({ mid: 'f-a3', text: 'R3', sid: WIN_A });
      const r3 = h.runTurn({ sid: WIN_A, currentRow: a3, maxBytes: 560, contextMaxBytes: 4096, ack: true });
      assert.match(r3.dayText, /E5_U_/);

      // Round 4: alternates back to oldest gap (E2)
      h.addPair('E6', WIN_B, 160);
      const a4 = h.addMsg({ mid: 'f-a4', text: 'R4', sid: WIN_A });
      const r4 = h.runTurn({ sid: WIN_A, currentRow: a4, maxBytes: 560, contextMaxBytes: 4096, ack: true });
      assert.match(r4.dayText, /E2_U_/);
    } finally {
      storage.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('R5: multi-slot continuous growth drains oldest gaps FIFO while keeping newest slot priority', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'm-a0', text: 'BOOT_A', sid: WIN_A });
      h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
      for (let i = 1; i <= 4; i++) h.addPair(`M${i}`, WIN_B, 160);

      const expected = [
        ['M1', 'M4'],
        ['M2', 'M6'],
        ['M3', 'M8'],
        ['M5', 'M10'],
      ];
      let nextIdx = 5;
      const seen = new Map();
      for (let r = 0; r < expected.length; r++) {
        if (r > 0) {
          h.addPair(`M${nextIdx++}`, WIN_B, 160);
          h.addPair(`M${nextIdx++}`, WIN_B, 160);
        }
        const a = h.addMsg({ mid: `m-a${r + 1}`, text: `MR_${r + 1}`, sid: WIN_A });
        const res = h.runTurn({ sid: WIN_A, currentRow: a, maxBytes: 960, contextMaxBytes: 4096, ack: true });
        for (const label of expected[r]) {
          assert.match(res.dayText, new RegExp(`${label}_U_`));
          seen.set(label, (seen.get(label) || 0) + 1);
        }
        assert.ok(res.prep.windowSync.usedBytes <= 960);
      }
      assert.equal(seen.get('M1'), 1);
      assert.equal(seen.get('M2'), 1);
      for (const count of seen.values()) assert.equal(count, 1, 'zero duplicate deliveries allowed');
    } finally {
      storage.close();
    }
  });
});

test('R5: zero-fit oversized exchange suppresses infinite notice spam after ack, retries unacked, does not starve small pairs, and recovers on cap increase', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'o-a0', text: 'BOOT_A', sid: WIN_A });
      h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
      h.addPair('HUGE', WIN_B, 520);

      // Unacked turn emits notice and does NOT suppress the next turn
      const a1u = h.addMsg({ mid: 'o-a1u', text: 'UNACK_TIGHT', sid: WIN_A });
      const r1u = h.runTurn({ sid: WIN_A, currentRow: a1u, maxBytes: 180, contextMaxBytes: 1024, ack: false });
      assert.match(r1u.dayText, /\[跨窗口提示\]/);
      assert.equal(r1u.prep.windowSync.noticeSuppressed, false);

      // First acked turn emits notice and records suppression
      const a1 = h.addMsg({ mid: 'o-a1', text: 'ACK_TIGHT', sid: WIN_A });
      const r1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 180, contextMaxBytes: 1024, ack: true });
      assert.match(r1.dayText, /\[跨窗口提示\]/);
      assert.equal(Number(r1.state.created_seq), 0);

      // Repeated turns at same cap suppress notice spam
      for (let i = 2; i <= 4; i++) {
        const ai = h.addMsg({ mid: `o-a${i}`, text: `REPEAT_${i}`, sid: WIN_A });
        const ri = h.runTurn({ sid: WIN_A, currentRow: ai, maxBytes: 180, contextMaxBytes: 1024, ack: true });
        assert.doesNotMatch(ri.dayText, /\[跨窗口提示\]/);
        assert.equal(ri.prep.windowSync.degradeReason, 'oversized_notified');
        assert.equal(ri.prep.windowSync.noticeSuppressed, true);
        assert.equal(ri.prep.windowSync.usedBytes, 0);
      }

      // A new small fittable pair arrives while HUGE is still waiting -> SMALL must NOT be starved by notice reserve
      h.addPair('SMALL', WIN_B, 200);
      const a5 = h.addMsg({ mid: 'o-a5', text: 'SMALL_CHECK', sid: WIN_A });
      const r5 = h.runTurn({ sid: WIN_A, currentRow: a5, maxBytes: 500, contextMaxBytes: 4096, ack: true });
      assert.match(r5.dayText, /SMALL_U_/);
      assert.match(r5.dayText, /SMALL_B_/);

      // Expanding budget recovers HUGE verbatim (never marked seen!)
      const a6 = h.addMsg({ mid: 'o-a6', text: 'EXPAND', sid: WIN_A });
      const r6 = h.runTurn({ sid: WIN_A, currentRow: a6, maxBytes: 8192, contextMaxBytes: 12288, ack: true });
      assert.match(r6.dayText, /HUGE_U_/);
      assert.match(r6.dayText, /HUGE_B_/);
    } finally {
      storage.close();
    }
  });
});

test('R5: zero exchanges case emits empty sync with zero overhead', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);
      const a0 = h.addMsg({ mid: 'z-a0', text: 'ONLY_MSG', sid: WIN_A });
      const r0 = h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 560, contextMaxBytes: 4096 });
      assert.equal(r0.prep.windowSync.candidateExchanges, 0);
      assert.equal(r0.prep.windowSync.selectedExchanges, 0);
      assert.equal(r0.prep.windowSync.omittedExchanges, 0);
      assert.equal(r0.prep.windowSync.usedBytes, 0);
      assert.equal(r0.dayText, '');
    } finally {
      storage.close();
    }
  });
});

test('R5: compaction prioritizes never-seen-in-any-gen gaps over pre-compaction messages', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      const h = makeHelper(storage, conv);

      const a0 = h.addMsg({ mid: 'pg-a0', text: `BOOT_A_${'A'.repeat(120)}`, sid: WIN_A });
      h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
      h.addPair('OLD_SEEN', WIN_B, 160);
      const a1 = h.addMsg({ mid: 'pg-a1', text: 'SYNC_OLD', sid: WIN_A });
      const r1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 8192 });
      assert.match(r1.dayText, /OLD_SEEN_U_/);

      // Now add NEVER_SEEN_GAP (never seen in gen 0) and NEWEST
      h.addPair('NEVER_SEEN', WIN_B, 160);
      h.addPair('NEWEST', WIN_B, 160);

      // Compact with 2 slots: must pick NEWEST + NEVER_SEEN (NOT OLD_SEEN from gen 0!)
      const a2 = h.addMsg({ mid: 'pg-a2', text: 'CMP_2SLOT', sid: WIN_A });
      const r2 = h.runTurn({ sid: WIN_A, currentRow: a2, maxBytes: 960, contextMaxBytes: 4096, compacted: true, ack: true });
      assert.equal(r2.prep.windowSync.mode, 'compacted_window');
      assert.match(r2.dayText, /NEWEST_U_/);
      assert.match(r2.dayText, /NEVER_SEEN_U_/);
      assert.doesNotMatch(r2.dayText, /OLD_SEEN_U_/);
    } finally {
      storage.close();
    }
  });
});

test('R5: DayDigest allowUpdatedOwnSummary flag stays opt-in while preserving default behavior', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const digest = new DayDigest(storage);
    const now = Date.parse('2026-12-29T18:00:00+08:00');
    const dk = dayKeyOf(Math.floor(now / 1000));
    digest.upsertDigest({
      dayKey: dk, chatId: OWNER_CHAT, chatType: 'private', label: 'Owner',
      summary: 'SUMMARY_V1', publicSummary: '', lastSeq: 1, msgCount: 2, updatedAt: now,
    });
    const first = digest.selectForTurn({ chatId: OWNER_CHAT, sid: WIN_A, fresh: true, now, ownerQQs: [OWNER] });
    digest.stage('d-tr-1', WIN_A, dk, first.items);
    digest.ack('d-tr-1');

    digest.upsertDigest({
      dayKey: dk, chatId: OWNER_CHAT, chatType: 'private', label: 'Owner',
      summary: 'SUMMARY_V2_UPDATED', publicSummary: '', lastSeq: 3, msgCount: 4, updatedAt: now + 5000,
    });

    const defRes = digest.selectForTurn({ chatId: OWNER_CHAT, sid: WIN_A, fresh: false, now: now + 6000, ownerQQs: [OWNER] });
    assert.equal(defRes.text, '', 'default must keep skipping seen own-chat digest');

    const allowedRes = digest.selectForTurn({
      chatId: OWNER_CHAT, sid: WIN_A, fresh: false, now: now + 6000, ownerQQs: [OWNER], allowUpdatedOwnSummary: true,
    });
    assert.match(allowedRes.text, /SUMMARY_V2_UPDATED/);
  } finally {
    storage.close();
  }
});
