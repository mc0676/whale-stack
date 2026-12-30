import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay, SYNC_HEADER } from '../src/conversation-day.mjs';
import { DayDigest } from '../src/day-digest.mjs';
import { composeTurn } from '../src/turn-context.mjs';
import { InboundQueue } from '../src/queue.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { WhaleBridge } from '../src/bridge.mjs';
import {
  DEFAULT_WINDOW_SYNC_MAX_BYTES,
  sanitizeSyncText,
  resolveOwnerIdentity,
} from '../src/window-sync.mjs';
import { apply as applyAdapter } from '../adapters/dsh-bridge-context/index.js';

const BOT = '100000002';
const OWNER = '100000001';
const ADMIN2 = '100000009';
const STRANGER = '999888777';
const GROUP_ID = '200000001';

const OWNER_CHAT = `private:${OWNER}`;
const BILI_OWNER_CHAT = 'bili:owner';
const WIN_A = `onebot-private-${OWNER}-winA`;
const WIN_B = `onebot-private-${OWNER}-winB`;
const WIN_BILI = 'bili-whale-chat-win1';

const BASE_SEC = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000); // 18:00 CST

function withOwnerEnv(fn) {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = OWNER;
  try {
    return fn();
  } finally {
    process.env.WHALE_ALL_QQ = prevAll;
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
}

async function withOwnerEnvAsync(fn) {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = OWNER;
  try {
    return await fn();
  } finally {
    process.env.WHALE_ALL_QQ = prevAll;
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
}

function insertMsg(storage, {
  chatType = 'private',
  chatId = OWNER_CHAT,
  userId = OWNER,
  nick = 'U',
  isAdmin = true,
  isBot = false,
  mid,
  ts,
  text,
}) {
  const rec = storage.recordMessage({
    chatType,
    chatId,
    userId,
    nick,
    title: '',
    isAdmin,
    isBot,
    triggered: !isBot,
    messageId: mid,
    ts,
    textSummary: text.slice(0, 240),
    rawText: text,
  });
  return storage.db.prepare('SELECT * FROM messages WHERE seq = ?').get(rec.seq);
}

function runTurn({
  conv,
  storage,
  sid,
  currentRow,
  nowSec,
  maxBytes = DEFAULT_WINDOW_SYNC_MAX_BYTES,
  contextMaxBytes = 12288,
  ownerQQs = [OWNER],
  traceId,
  ack = true,
  replyText = null,
  replyMid = null,
  replyTs = null,
  windowGen = null,
  compacted = false,
  mergedSeqs = [],
  digestText = '',
  digestAvailable = false,
}) {
  const prep = conv.prepare({
    current: currentRow,
    bot: BOT,
    sid,
    fresh: null,
    reply: '',
    approved: [],
    now: nowSec * 1000,
    maxBytes,
    delta: [],
    ownerQQs,
    windowGen,
    compacted,
    mergedSeqs,
    digestAvailable,
  });
  const sections = composeTurn(
    { chatId: currentRow.chat_id, mid: currentRow.message_id, deltaMessages: [] },
    {
      current: currentRow,
      today: prep.today,
      digestText,
      todayHeader: prep.syncHeader || '',
      botQQ: BOT,
      maxBytes: contextMaxBytes,
    }
  );
  const tid = traceId || `tr-${sid}-${currentRow.seq}`;
  conv.stage(tid, BOT, currentRow, sid, sections.usedDaySeqs, prep.today, {
    windowInfo: prep.windowInfo,
    mergedSeqs,
    windowSync: prep.windowSync,
  });
  let ackRes = null;
  if (ack) {
    ackRes = conv.ack(tid, { chatId: currentRow.chat_id, sid, seq: currentRow.seq, windowGen });
  }
  let botRow = null;
  if (replyText !== null) {
    botRow = insertMsg(storage, {
      chatType: currentRow.chat_type,
      chatId: currentRow.chat_id,
      userId: BOT,
      nick: 'B',
      isAdmin: false,
      isBot: true,
      mid: replyMid || `r-${currentRow.message_id}`,
      ts: replyTs ?? nowSec + 1,
      text: replyText,
    });
    conv.note(BOT, botRow, {}, true, { ownerQQs, sid, traceId: tid });
  }
  return { prep, sections, traceId: tid, ackRes, botRow };
}

test('1. Default budgets remain unchanged; A<->B bidirectional sync preserves 100% verbatim pairs at 1/3/5 cadence under isolated 8KiB', () => {
  assert.equal(DEFAULT_CONFIG.storage.todayMaxBytes, 2000);
  assert.equal(DEFAULT_CONFIG.storage.contextMaxBytes, 4800);
  assert.equal(DEFAULT_WINDOW_SYNC_MAX_BYTES, 8192);

  withOwnerEnv(() => {
    for (const cadence of [1, 3, 5]) {
      const storage = new GatewayStorage(':memory:');
      const conv = new ConversationDay(storage);
      let ts = BASE_SEC;
      let idx = 0;

      // Bootstrap A and B once so both are established windows
      const initA = insertMsg(storage, { mid: `initA-${cadence}`, ts: ts++, text: `Q_INIT_A_${cadence}` });
      conv.note(BOT, initA, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv, storage, sid: WIN_A, currentRow: initA, nowSec: ts, replyText: `A_INIT_A_${cadence}` });
      ts += 2;

      const initB = insertMsg(storage, { mid: `initB-${cadence}`, ts: ts++, text: `Q_INIT_B_${cadence}` });
      conv.note(BOT, initB, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv, storage, sid: WIN_B, currentRow: initB, nowSec: ts, replyText: `A_INIT_B_${cadence}` });
      ts += 2;

      let active = WIN_A;
      let other = WIN_B;
      const pendingFor = { [WIN_A]: [], [WIN_B]: [] };
      const allInjected = { [WIN_A]: [], [WIN_B]: [] };

      for (let round = 0; round < 6; round++) {
        // Switching to `active`: it must receive every pair created in `other` while away, in chronological order, zero duplicates
        const expected = pendingFor[active].slice();
        const switchMsg = insertMsg(storage, { mid: `sw-${cadence}-${round}`, ts: ts++, text: `Q_SW_${cadence}_${round}` });
        conv.note(BOT, switchMsg, {}, false, { ownerQQs: [OWNER] });
        const { prep, sections } = runTurn({
          conv, storage, sid: active, currentRow: switchMsg, nowSec: ts,
          maxBytes: 8192, contextMaxBytes: 12288,
          replyText: `A_SW_${cadence}_${round}`,
        });
        ts += 2;
        assert.equal(sections.diagnostics.overBudget, false);
        assert.ok(prep.windowSync.usedBytes <= 8192);
        const dayText = sections.dayText;

        let lastPos = -1;
        for (const pair of expected) {
          const qp = dayText.indexOf(pair.q);
          const ap = dayText.indexOf(pair.a);
          assert.ok(qp >= 0, `cadence=${cadence} round=${round} missing Q ${pair.q}`);
          assert.ok(ap > qp, `cadence=${cadence} round=${round} A before Q for ${pair.a}`);
          assert.ok(qp > lastPos, `cadence=${cadence} round=${round} non-chronological order`);
          lastPos = ap;
          // Current window's own previous injected pairs must not repeat
          assert.equal(allInjected[active].includes(pair.q), false, `duplicate Q ${pair.q}`);
          allInjected[active].push(pair.q, pair.a);
        }
        // Must not echo current message itself
        assert.equal(dayText.includes(`Q_SW_${cadence}_${round}`), false);
        pendingFor[other].push({ q: `Q_SW_${cadence}_${round}`, a: `A_SW_${cadence}_${round}` });
        pendingFor[active] = [];

        // Produce remaining (cadence - 1) pairs in `active`
        for (let k = 1; k < cadence; k++) {
          idx++;
          const q = `Q_${cadence}_${round}_${k}`;
          const a = `A_${cadence}_${round}_${k}`;
          const uRow = insertMsg(storage, { mid: `m-${cadence}-${idx}`, ts: ts++, text: q });
          conv.note(BOT, uRow, {}, false, { ownerQQs: [OWNER] });
          const inner = runTurn({
            conv, storage, sid: active, currentRow: uRow, nowSec: ts,
            maxBytes: 8192, contextMaxBytes: 12288, replyText: a,
          });
          ts += 2;
          // Continuing same window must not re-inject anything already synced
          assert.equal(inner.prep.windowSync.selectedMessages, 0);
          pendingFor[other].push({ q, a });
        }

        [active, other] = [other, active];
      }

      storage.close();
    }
  });
});

test('2. Multi-message bursts, segmented replies, and filtering of introspect/think/tool/commands/unconfirmed', async () => {
  await withOwnerEnvAsync(async () => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    let ts = BASE_SEC;

    // Bootstrap A
    const a0 = insertMsg(storage, { mid: 'a0', ts: ts++, text: 'BOOT_A' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: ts, replyText: 'BOOT_A_R' });

    // Simulate InboundQueue merging 2 burst messages in B
    const delivered = [];
    const queue = new InboundQueue({
      initialDelayMs: 5,
      extendMs: 5,
      capMs: 10,
      maxWaitMs: 30,
      onDeliver: (item) => delivered.push(item),
    });
    const b1 = insertMsg(storage, { mid: 'b1', ts: ts++, text: 'BURST_1' });
    const b2 = insertMsg(storage, { mid: 'b2', ts: ts++, text: 'BURST_2' });
    conv.note(BOT, b1, {}, false, { ownerQQs: [OWNER] });
    conv.note(BOT, b2, {}, false, { ownerQQs: [OWNER] });
    const p1 = queue.push(OWNER_CHAT, { event: { user_id: OWNER, message_id: 'b1', message: [{ type: 'text', data: { text: 'BURST_1' } }], raw_message: 'BURST_1' }, meta: { triggered: true, triggerReason: 'private', flags: [] } });
    const p2 = queue.push(OWNER_CHAT, { event: { user_id: OWNER, message_id: 'b2', message: [{ type: 'text', data: { text: 'BURST_2' } }], raw_message: 'BURST_2' }, meta: { triggered: true, triggerReason: 'private', flags: [] } });
    await Promise.all([p1, p2]);
    queue.stop();
    assert.deepEqual(delivered[0].meta.mergedMessageIds, ['b1', 'b2']);

    // Turn B with mergedSeqs + segmented confirmed reply containing private tags to strip
    const resB = runTurn({
      conv, storage, sid: WIN_B, currentRow: b2, nowSec: ts,
      mergedSeqs: [b1.seq],
      replyText: 'SEG_1 <内省>SECRET_INNER</内省><think>SECRET_THINK</think><tool_result>SECRET_TOOL</tool_result>',
      replyMid: 'rb1',
      replyTs: ts + 1,
    });
    const seg2 = insertMsg(storage, {
      userId: BOT, nick: 'B', isAdmin: false, isBot: true,
      mid: 'rb2', ts: ts + 2, text: 'SEG_2_PUBLIC',
    });
    conv.note(BOT, seg2, {}, true, { ownerQQs: [OWNER], sid: WIN_B, traceId: resB.traceId });

    // Unconfirmed bot reply & control commands must be filtered out
    const unconf = insertMsg(storage, { userId: BOT, nick: 'B', isAdmin: false, isBot: true, mid: 'ru1', ts: ts + 3, text: 'UNCONFIRMED_DROP' });
    conv.note(BOT, unconf, {}, false, { ownerQQs: [OWNER], sid: WIN_B, traceId: resB.traceId });
    for (const [i, cmdText] of ['/new', '/compact', '鲸 重置'].entries()) {
      const cr = insertMsg(storage, { mid: `cmd-${i}`, ts: ts + 4 + i, text: cmdText });
      conv.note(BOT, cr, {}, false, { ownerQQs: [OWNER] });
    }
    // Pure introspect reply
    const onlyIntro = insertMsg(storage, { userId: BOT, nick: 'B', isAdmin: false, isBot: true, mid: 'ri1', ts: ts + 8, text: '<内省>ONLY_PRIVATE</内省>' });
    conv.note(BOT, onlyIntro, {}, true, { ownerQQs: [OWNER], sid: WIN_B });

    // Return to A: gets BURST_1, BURST_2, SEG_1, SEG_2_PUBLIC verbatim, zero private/unconfirmed/commands
    const a1 = insertMsg(storage, { mid: 'a1', ts: ts + 10, text: 'RET_A' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    const ret = runTurn({ conv, storage, sid: WIN_A, currentRow: a1, nowSec: ts + 10 });
    const txt = ret.sections.dayText;
    assert.match(txt, /BURST_1/);
    assert.match(txt, /BURST_2/);
    assert.match(txt, /SEG_1/);
    assert.match(txt, /SEG_2_PUBLIC/);
    assert.doesNotMatch(txt, /SECRET_INNER|SECRET_THINK|SECRET_TOOL|UNCONFIRMED_DROP|ONLY_PRIVATE|\/new|\/compact|鲸 重置/);
    assert.equal(sanitizeSyncText('<内省>broken'), '');
    assert.equal(sanitizeSyncText('<system-reminder>sys</system-reminder>'), '');
    storage.close();
  });
});

test('3. Disk SQLite restart preserves sync state and unacked in-flight turns remain retryable', () => {
  withOwnerEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ws-restart-'));
    const dbFile = path.join(dir, 'gw.db');
    let s1 = null;
    let s2 = null;
    try {
      s1 = new GatewayStorage(dbFile);
      const c1 = new ConversationDay(s1);
      let ts = BASE_SEC;
      const a0 = insertMsg(s1, { mid: 'ra0', ts: ts++, text: 'R_A0' });
      c1.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv: c1, storage: s1, sid: WIN_A, currentRow: a0, nowSec: ts, replyText: 'R_A0_OUT' });
      ts += 2;

      const b0 = insertMsg(s1, { mid: 'rb0', ts: ts++, text: 'R_B0' });
      c1.note(BOT, b0, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv: c1, storage: s1, sid: WIN_B, currentRow: b0, nowSec: ts, replyText: 'R_B0_OUT' });
      ts += 2;

      // Simulate restart before A acknowledges return message
      const a1 = insertMsg(s1, { mid: 'ra1', ts: ts++, text: 'R_A1' });
      c1.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv: c1, storage: s1, sid: WIN_A, currentRow: a1, nowSec: ts, ack: false });
      s1.close();
      s1 = null;

      // Reopen
      s2 = new GatewayStorage(dbFile);
      const c2 = new ConversationDay(s2);
      const retry = runTurn({ conv: c2, storage: s2, sid: WIN_A, currentRow: a1, nowSec: ts + 2, ack: true });
      assert.equal(retry.prep.windowSync.mode, 'return_window');
      assert.match(retry.sections.dayText, /R_B0/);
      assert.match(retry.sections.dayText, /R_B0_OUT/);
      s2.close();
      s2 = null;
    } finally {
      s1?.close();
      s2?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('4. 04:00 CST cross-day rollover survives whale_seen and whale_participation daily wipe', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);

    const t0350 = Math.floor(Date.UTC(2026, 11, 28, 19, 50, 0) / 1000); // 03:50 CST
    const t0355 = Math.floor(Date.UTC(2026, 11, 28, 19, 55, 0) / 1000); // 03:55 CST
    const t035959 = Math.floor(Date.UTC(2026, 11, 28, 19, 59, 59) / 1000); // 03:59:59 CST
    const t040001 = Math.floor(Date.UTC(2026, 11, 28, 20, 0, 1) / 1000); // 04:00:01 CST
    const t0405 = Math.floor(Date.UTC(2026, 11, 28, 20, 5, 0) / 1000); // 04:05 CST

    const a0 = insertMsg(storage, { mid: 'd-a0', ts: t0350, text: 'DAY_A0' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: t0350, replyText: 'DAY_A0_R' });

    const b0 = insertMsg(storage, { mid: 'd-b0', ts: t0355, text: 'DAY_B0' });
    conv.note(BOT, b0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b0, nowSec: t0355, replyText: 'DAY_B0_R' });

    const b1 = insertMsg(storage, { mid: 'd-b1', ts: t035959, text: 'DAY_B1_EDGE' });
    conv.note(BOT, b1, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b1, nowSec: t035959, replyText: 'DAY_B1_EDGE_R' });

    // Trigger 04:00 CST cleanup in ConversationDay.note()
    const a1 = insertMsg(storage, { mid: 'd-a1', ts: t040001, text: 'DAY_A1' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    // Old whale_seen and whale_participation rows from before 04:00 CST are wiped!
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM whale_participation WHERE stamp < ?').get(t040001 - 1).n, 0);

    // Return to A at 04:05 CST -> must STILL get B0 and B1_EDGE verbatim, and NOT repeat A0!
    const ret = runTurn({ conv, storage, sid: WIN_A, currentRow: a1, nowSec: t0405 });
    assert.equal(ret.prep.windowSync.mode, 'return_window');
    assert.match(ret.sections.dayText, /DAY_B0/);
    assert.match(ret.sections.dayText, /DAY_B0_R/);
    assert.match(ret.sections.dayText, /DAY_B1_EDGE/);
    assert.match(ret.sections.dayText, /DAY_B1_EDGE_R/);
    assert.doesNotMatch(ret.sections.dayText, /DAY_A0/);
    storage.close();
  });
});

test('5 & 6. Retry/idempotent ack, concurrent/out-of-order ack, mismatch 409, and overflow gap protection', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    let ts = BASE_SEC;

    const a0 = insertMsg(storage, { mid: 'g-a0', ts: ts++, text: 'G_A0' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: ts, replyText: 'G_A0_R' });
    ts += 2;

    // B produces 3 pairs while A is away
    const big = 'X'.repeat(180);
    for (let i = 1; i <= 3; i++) {
      const m = insertMsg(storage, { mid: `g-b${i}`, ts: ts++, text: `G_B${i}_${big}` });
      conv.note(BOT, m, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv, storage, sid: WIN_B, currentRow: m, nowSec: ts, replyText: `G_B${i}_R_${big}` });
      ts += 2;
    }

    // A returns with tight budget that fits only the newest 1 pair (omits older 2)
    const a1 = insertMsg(storage, { mid: 'g-a1', ts: ts++, text: 'G_A1' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    const t1 = runTurn({ conv, storage, sid: WIN_A, currentRow: a1, nowSec: ts, maxBytes: 560, contextMaxBytes: 4096, ack: false });
    assert.equal(t1.prep.windowSync.selectedComplete, 1);
    assert.equal(t1.prep.windowSync.omittedExchanges, 2);
    assert.match(t1.sections.dayText, /G_B3_/);
    assert.doesNotMatch(t1.sections.dayText, /G_B1_|G_B2_/);
    assert.match(t1.sections.dayText, /另有 2 组较早未同步问答/);

    // Mismatched sid or seq must be rejected without committing
    const badSid = conv.ack(t1.traceId, { chatId: OWNER_CHAT, sid: WIN_B, seq: a1.seq });
    assert.equal(badSid.mismatch, true);
    const badSeq = conv.ack(t1.traceId, { chatId: OWNER_CHAT, sid: WIN_A, seq: 999999 });
    assert.equal(badSeq.mismatch, true);

    // Acking valid trace commits ONLY G_B3; duplicate ack is idempotent
    const ok1 = conv.ack(t1.traceId, { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });
    assert.equal(ok1.ok, true);
    const ok2 = conv.ack(t1.traceId, { chatId: OWNER_CHAT, sid: WIN_A, seq: a1.seq });
    assert.equal(ok2.ok, true);
    assert.equal(ok2.idempotent, true);

    // Next turn in A with full budget MUST still see omitted older pairs G_B1 and G_B2 (never skipped!)
    const a2 = insertMsg(storage, { mid: 'g-a2', ts: ts++, text: 'G_A2' });
    conv.note(BOT, a2, {}, false, { ownerQQs: [OWNER] });
    const t2 = runTurn({ conv, storage, sid: WIN_A, currentRow: a2, nowSec: ts, maxBytes: 8192, contextMaxBytes: 12288 });
    assert.match(t2.sections.dayText, /G_B1_/);
    assert.match(t2.sections.dayText, /G_B2_/);
    assert.doesNotMatch(t2.sections.dayText, /G_B3_/);

    // Out-of-order concurrent ack on tOld vs tNew
    const b4 = insertMsg(storage, { mid: 'g-b4', ts: ts++, text: 'OO_B4' });
    conv.note(BOT, b4, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b4, nowSec: ts, replyText: 'OO_B4_R' });
    ts += 2;
    const a3 = insertMsg(storage, { mid: 'g-a3', ts: ts++, text: 'OO_A3' });
    conv.note(BOT, a3, {}, false, { ownerQQs: [OWNER] });
    const tOld = runTurn({ conv, storage, sid: WIN_A, currentRow: a3, nowSec: ts, ack: false });
    ts += 2;

    const b5 = insertMsg(storage, { mid: 'g-b5', ts: ts++, text: 'OO_B5' });
    conv.note(BOT, b5, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b5, nowSec: ts, replyText: 'OO_B5_R' });
    ts += 2;
    const a4 = insertMsg(storage, { mid: 'g-a4', ts: ts++, text: 'OO_A4' });
    conv.note(BOT, a4, {}, false, { ownerQQs: [OWNER] });
    const tNew = runTurn({ conv, storage, sid: WIN_A, currentRow: a4, nowSec: ts, ack: true });
    assert.match(tNew.sections.dayText, /OO_B4/);
    assert.match(tNew.sections.dayText, /OO_B5/);
    const lateOld = conv.ack(tOld.traceId, { chatId: OWNER_CHAT, sid: WIN_A, seq: a3.seq });
    assert.equal(lateOld.ok, true);
    storage.close();
  });
});

test('7. Identity & authorization isolation; verified primary owner QQ <-> bili:owner only', () => {
  assert.equal(resolveOwnerIdentity({ chatId: `group:${GROUP_ID}`, userId: OWNER, chatType: 'group', sid: `onebot-group-${GROUP_ID}-s1`, ownerQQs: [OWNER] }), null);
  assert.equal(resolveOwnerIdentity({ chatId: `private:${STRANGER}`, userId: STRANGER, chatType: 'private', sid: `onebot-private-${STRANGER}-s1`, ownerQQs: [OWNER] }), null);
  assert.equal(resolveOwnerIdentity({ chatId: 'bili:peer:77777', userId: '77777', chatType: 'bili', sid: 'bili-whale-peer-77777', ownerQQs: [OWNER] }), null);
  assert.equal(resolveOwnerIdentity({ chatId: OWNER_CHAT, userId: OWNER, chatType: 'private', sid: `onebot-private-${OWNER}-subagent-1`, ownerQQs: [OWNER] }), null);
  assert.equal(resolveOwnerIdentity({ chatId: OWNER_CHAT, userId: OWNER, chatType: 'private', sid: `onebot-private-${STRANGER}-s1`, ownerQQs: [OWNER] }), null);
  assert.equal(resolveOwnerIdentity({ chatId: OWNER_CHAT, userId: OWNER, chatType: 'private', sid: WIN_BILI, ownerQQs: [OWNER] }), null);

  // Secondary admin must NOT get bili:owner scope
  const admin2Id = resolveOwnerIdentity({ chatId: `private:${ADMIN2}`, userId: ADMIN2, chatType: 'private', sid: `onebot-private-${ADMIN2}-s1`, ownerQQs: [OWNER, ADMIN2] });
  assert.ok(admin2Id);
  assert.deepEqual(admin2Id.scopeChats, [`private:${ADMIN2}`]);

  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    let ts = BASE_SEC;
    const biliMsg = insertMsg(storage, { chatType: 'bili', chatId: BILI_OWNER_CHAT, userId: '90000001', nick: 'O', mid: 'bili-m1', ts: ts++, text: 'BILI_SECRET_MSG' });
    conv.note(BOT, biliMsg, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_BILI, currentRow: biliMsg, nowSec: ts, replyText: 'BILI_SECRET_REPLY' });
    ts += 2;

    const qqMsg = insertMsg(storage, { mid: 'qq-m1', ts: ts++, text: 'QQ_ASK' });
    conv.note(BOT, qqMsg, {}, false, { ownerQQs: [OWNER] });
    const qqRet = runTurn({ conv, storage, sid: WIN_A, currentRow: qqMsg, nowSec: ts });
    assert.match(qqRet.sections.dayText, /\[B站私信\].*BILI_SECRET_MSG/);
    assert.match(qqRet.sections.dayText, /BILI_SECRET_REPLY/);

    // Revoked owner QQ fails closed
    const revokedOwner = conv.prepare({ current: qqMsg, bot: BOT, sid: WIN_A, ownerQQs: [], now: ts * 1000 });
    assert.equal(revokedOwner.today.length, 0);
    storage.close();
  });
});

test('8. friend_recall revocation & storage.prune() expiry cannot be restored or leaked', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    let ts = BASE_SEC;

    const a0 = insertMsg(storage, { mid: '101', ts: ts++, text: 'REC_A0' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: ts, replyText: 'REC_A0_R' });
    ts += 2;

    const oldRow = insertMsg(storage, { mid: '102', ts: ts - 15 * 86400, text: 'EXPIRED_OLD_MSG' });
    conv.note(BOT, oldRow, {}, false, { ownerQQs: [OWNER] });

    const b0 = insertMsg(storage, { mid: '103', ts: ts++, text: 'TO_BE_RECALLED' });
    conv.note(BOT, b0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b0, nowSec: ts, replyText: 'REC_B0_R', replyMid: '104' });
    ts += 2;

    storage.revokeEvidence(OWNER_CHAT, '103');
    storage.prune(ts * 1000);

    const a1 = insertMsg(storage, { mid: '105', ts: ts++, text: 'AFTER_RECALL' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    const ret = runTurn({ conv, storage, sid: WIN_A, currentRow: a1, nowSec: ts });
    assert.doesNotMatch(ret.sections.dayText, /TO_BE_RECALLED|EXPIRED_OLD_MSG/);
    assert.match(ret.sections.dayText, /REC_B0_R/);
    storage.close();
  });
});

test('9 & 10. Strict total budget, zero raw text in DB/stats, and no-complete-exchange-fits fallback', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    const digest = new DayDigest(storage);
    let ts = BASE_SEC;

    const a0 = insertMsg(storage, { mid: 'f-a0', ts: ts++, text: 'FALLBACK_A0' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: ts, replyText: 'FALLBACK_A0_R' });

    const huge = 'Z'.repeat(600);
    const b0 = insertMsg(storage, { mid: 'f-b0', ts: ts++, text: `HUGE_Q_${huge}` });
    conv.note(BOT, b0, {}, false, { ownerQQs: [OWNER] });
    runTurn({ conv, storage, sid: WIN_B, currentRow: b0, nowSec: ts, replyText: `HUGE_A_${huge}` });

    // Tight budget where no complete Q&A fits (and even user line exceeds cap)
    const a1 = insertMsg(storage, { mid: 'f-a1', ts: ts++, text: 'FALLBACK_A1' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    const res = runTurn({
      conv, storage, sid: WIN_A, currentRow: a1, nowSec: ts,
      maxBytes: 200, contextMaxBytes: 1024, digestAvailable: true,
    });
    assert.equal(res.prep.windowSync.selectedExchanges, 0);
    assert.equal(res.prep.windowSync.degradeReason, 'no_complete_exchange_fits');
    assert.equal(res.sections.diagnostics.overBudget, false);
    assert.match(res.sections.dayText, /另有 1 组较早未同步问答/);
    assert.doesNotMatch(res.sections.dayText, /HUGE_Q_|HUGE_A_/);
    // Zero seqs from omitted exchange marked seen!
    const seenB0 = storage.db.prepare('SELECT 1 FROM whale_window_seen WHERE sid = ? AND seq = ?').get(WIN_A, b0.seq);
    assert.equal(seenB0, undefined);

    // Zero raw text stored in new tables or stats JSON
    const statsJson = JSON.stringify(res.prep.windowSync);
    assert.doesNotMatch(statsJson, /HUGE_Q_|HUGE_A_|FALLBACK_A0/);
    for (const tbl of ['whale_window_turns', 'whale_window_state', 'whale_window_seen']) {
      const dump = JSON.stringify(storage.db.prepare(`SELECT * FROM ${tbl}`).all());
      assert.doesNotMatch(dump, /HUGE_Q_|HUGE_A_|FALLBACK_A0/);
    }
    void digest;
    storage.close();
  });
});

test('11. New window bootstrap floorSeq avoids ancient spam; compaction recovery advances windowGen and rejects stale ack', () => {
  withOwnerEnv(() => {
    const storage = new GatewayStorage(':memory:');
    const conv = new ConversationDay(storage);
    let ts = BASE_SEC;

    // 4 older pairs before new window opens
    const pad = 'M'.repeat(160);
    for (let i = 1; i <= 4; i++) {
      const m = insertMsg(storage, { mid: `anc-${i}`, ts: ts++, text: `ANC_${i}_${pad}` });
      conv.note(BOT, m, {}, false, { ownerQQs: [OWNER] });
      runTurn({ conv, storage, sid: WIN_B, currentRow: m, nowSec: ts, replyText: `ANC_R_${i}_${pad}` });
    }

    // New window A opens with tight budget fitting only newest 1 pair
    const a0 = insertMsg(storage, { mid: 'nw-a0', ts: ts++, text: 'NW_A0' });
    conv.note(BOT, a0, {}, false, { ownerQQs: [OWNER] });
    const t0 = runTurn({ conv, storage, sid: WIN_A, currentRow: a0, nowSec: ts, maxBytes: 560, contextMaxBytes: 4096 });
    assert.equal(t0.prep.windowSync.mode, 'new_window');
    assert.equal(t0.prep.windowSync.selectedComplete, 1);
    assert.equal(t0.prep.windowSync.omittedExchanges, 3);

    // Turn 2 on A with full budget: floorSeq prevents re-injecting ancient pre-bootstrap backlog
    const a1 = insertMsg(storage, { mid: 'nw-a1', ts: ts++, text: 'NW_A1' });
    conv.note(BOT, a1, {}, false, { ownerQQs: [OWNER] });
    const t1 = runTurn({ conv, storage, sid: WIN_A, currentRow: a1, nowSec: ts, maxBytes: 8192, contextMaxBytes: 12288 });
    assert.equal(t1.prep.windowSync.mode, 'continue_window');
    assert.doesNotMatch(t1.sections.dayText, /ANC_1_|ANC_2_|ANC_3_/);

    // Mark A compacted -> next turn enters compacted_window and advances generation
    assert.equal(conv.markCompacted({ bot: BOT, chatId: OWNER_CHAT, userId: OWNER, sid: WIN_A, ownerQQs: [OWNER], nowSec: ts }), true);
    const a2 = insertMsg(storage, { mid: 'nw-a2', ts: ts++, text: 'NW_A2' });
    conv.note(BOT, a2, {}, false, { ownerQQs: [OWNER] });
    const tc = runTurn({ conv, storage, sid: WIN_A, currentRow: a2, nowSec: ts, maxBytes: 8192, contextMaxBytes: 12288 });
    assert.equal(tc.prep.windowSync.mode, 'compacted_window');
    assert.equal(tc.prep.windowSync.generation, 1);
    assert.match(tc.sections.dayText, /ANC_4_/);

    // Stale generation ack is ignored cleanly
    const a3 = insertMsg(storage, { mid: 'nw-a3', ts: ts++, text: 'NW_A3' });
    conv.note(BOT, a3, {}, false, { ownerQQs: [OWNER] });
    const tsGen = runTurn({ conv, storage, sid: WIN_A, currentRow: a3, nowSec: ts, ack: false });
    const staleRes = conv.ack(tsGen.traceId, { chatId: OWNER_CHAT, sid: WIN_A, seq: a3.seq, windowGen: 0 });
    assert.equal(staleRes.staleGeneration, true);
    storage.close();
  });
});

test('12. End-to-end HTTP bridge + dsh-bridge-context adapter simulated transport (incl. compaction event & abort)', async () => {
  await withOwnerEnvAsync(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ws-e2e-'));
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.upstream.url = '';
    cfg.downstream.listen = '127.0.0.1:0';
    cfg.downstream.httpPrefix = '/bridge';
    cfg.storage.dbPath = path.join(dir, 'gw.db');
    cfg.storage.participationContext = true;
    cfg.storage.todayMaxBytes = 8192;
    cfg.storage.contextMaxBytes = 12288;
    cfg.behavior.botQQ = BOT;
    cfg.behavior.adminUsers = [OWNER];
    cfg.behavior.mood.enabled = false;
    cfg.logging.console = false;
    cfg.logging.audit = false;
    cfg.logging.dir = path.join(dir, 'logs');

    let clockMs = (BASE_SEC + 1) * 1000;
    const bridge = new WhaleBridge(cfg, {
      logger: { info() {}, warn() {}, error() {}, audit() {}, close() {} },
      now: () => clockMs,
    });
    await bridge.start();
    const port = bridge.httpServer.address().port;
    const base = `http://127.0.0.1:${port}/bridge`;

    const handlers = {};
    const mockCtx = {
      on(evt, fn) { handlers[evt] = fn; return () => {}; },
      systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
    };
    applyAdapter(mockCtx, { bridgeUrl: base, timeoutMs: 1500, contextTimeoutMs: 1500 });

    const runAdapterTurn = async (sid, mid, text, aborted = false) => {
      clockMs += 2000;
      const msgTs = Math.floor(clockMs / 1000);
      const row = insertMsg(bridge.storage, { mid, ts: msgTs, text });
      bridge.conversationDay.note(BOT, row, {}, false, { ownerQQs: [OWNER] });
      bridge.storage.saveAnnotation({
        chatId: OWNER_CHAT, messageId: mid, traceId: `e2e-${mid}`, flags: [], triggerReason: 'private',
        meta: { relation: { targets: [], reply: '' }, turnTrace: `e2e-${mid}` },
      }, clockMs);
      const userMsg = {
        role: 'user',
        source: { kind: 'plugin:dsh-onebot' },
        content: [{ type: 'text', text: `<user_message qq="${OWNER}" mid="${mid}">${text}</user_message>` }],
      };
      const out = await handlers['agent/pre-step'](
        { agent: { session: { id: sid } }, signal: { aborted }, turn: Number(mid) },
        async () => ({ kind: 'enter', messages: [userMsg] })
      );
      await new Promise((r) => setTimeout(r, 60));
      return { row, out };
    };

    try {
      // Turn 1 in A + confirmed bot reply
      await runAdapterTurn(WIN_A, '1', 'E2E_A1');
      bridge.control.recent.set('e2e-1', { trace: 'e2e-1', chat: OWNER_CHAT, sid: WIN_A, mid: '1', at: clockMs, replies: [] });
      clockMs += 1000;
      bridge.recordBotReply({ chatType: 'private', chatId: OWNER_CHAT, full: 'E2E_A1_R', summary: 'E2E_A1_R', messageId: 'r1', confirmed: true, trace: 'e2e-1' });

      // Turn 2 in B + confirmed bot reply
      await runAdapterTurn(WIN_B, '2', 'E2E_B1');
      bridge.control.recent.set('e2e-2', { trace: 'e2e-2', chat: OWNER_CHAT, sid: WIN_B, mid: '2', at: clockMs, replies: [] });
      clockMs += 1000;
      bridge.recordBotReply({ chatType: 'private', chatId: OWNER_CHAT, full: 'E2E_B1_R', summary: 'E2E_B1_R', messageId: 'r2', confirmed: true, trace: 'e2e-2' });

      // Aborted turn in A must NOT splice or ack E2E_B1
      const abortedRes = await runAdapterTurn(WIN_A, '3', 'E2E_A_ABORT', true);
      assert.equal(abortedRes.out.messages.length, 1);

      // Next real turn in A MUST still receive E2E_B1 + E2E_B1_R verbatim
      const retA = await runAdapterTurn(WIN_A, '4', 'E2E_A_RET');
      assert.equal(retA.out.messages.length, 2);
      const injected = retA.out.messages[0].content[0].text;
      assert.match(injected, new RegExp(SYNC_HEADER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(injected, /E2E_B1/);
      assert.match(injected, /E2E_B1_R/);

      // Adapter emits compaction event -> next turn in A sends windowGen=1 & compacted=1
      handlers['session/event']({ id: WIN_A }, { type: 'compaction/complete' });
      const postCompact = await runAdapterTurn(WIN_A, '5', 'E2E_AFTER_COMPACT');
      assert.equal(postCompact.out.messages.length, 2);
      assert.match(postCompact.out.messages[0].content[0].text, /E2E_A1/);
      const stA = bridge.storage.db.prepare('SELECT generation, pending_compact FROM whale_window_state WHERE sid = ?').get(WIN_A);
      assert.equal(stA.generation, 1);
      assert.equal(stA.pending_compact, 0);

      // HTTP /turn-ack rejects mismatched sessionId with 409
      clockMs += 2000;
      const row6 = insertMsg(bridge.storage, { mid: '6', ts: Math.floor(clockMs / 1000), text: 'E2E_BAD_ACK' });
      bridge.conversationDay.note(BOT, row6, {}, false, { ownerQQs: [OWNER] });
      bridge.storage.saveAnnotation({
        chatId: OWNER_CHAT, messageId: '6', traceId: 'e2e-6', flags: [], triggerReason: 'private',
        meta: { relation: { targets: [], reply: '' }, turnTrace: 'e2e-6' },
      }, clockMs);
      await fetch(`${base}/turn-context?chatId=${encodeURIComponent(OWNER_CHAT)}&mid=6&sessionId=${encodeURIComponent(WIN_A)}&format=2`);
      const badResp = await fetch(`${base}/turn-ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: OWNER_CHAT, sessionId: WIN_B, mid: '6', seq: row6.seq, traceId: 'e2e-6' }),
      });
      assert.equal(badResp.status, 409);

      // 13. Studio POST action=day-full returns complete digests, openLoops, windowStates, and today messages (excluding revoked)
      const nowSec = Math.floor(clockMs / 1000);
      const dk = Math.floor((nowSec + 14400) / 86400);
      bridge.dayDigest.upsertDigest({
        dayKey: dk, chatId: OWNER_CHAT, chatType: 'private', label: 'Owner',
        summary: 'FULL_DAY_DIGEST_TEXT', publicSummary: '', lastSeq: row6.seq, msgCount: 6, updatedAt: clockMs,
      });
      bridge.dayDigest.applyLoops(OWNER_CHAT, { newLoops: ['FULL_DAY_LOOP'] }, clockMs);
      const revokedRow = insertMsg(bridge.storage, { mid: '999', ts: nowSec, text: 'MUST_NOT_SHOW_REVOKED' });
      bridge.storage.revokeEvidence(OWNER_CHAT, '999');
      void revokedRow;

      const fullResp = await fetch(`${base}/studio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'day-full', chat: OWNER_CHAT }),
      });
      assert.equal(fullResp.status, 200);
      const fullData = await fullResp.json();
      assert.equal(fullData.chatId, OWNER_CHAT);
      assert.ok(fullData.digests.some((d) => d.summary === 'FULL_DAY_DIGEST_TEXT'));
      assert.ok(fullData.openLoops.some((lp) => lp.topic === 'FULL_DAY_LOOP'));
      assert.ok(fullData.windowStates.length >= 2);
      assert.ok(fullData.messages.some((m) => m.text === 'E2E_A1'));
      assert.ok(fullData.messages.some((m) => m.text === 'E2E_B1_R'));
      assert.equal(fullData.messages.some((m) => m.text === 'MUST_NOT_SHOW_REVOKED'), false);

      const badChatResp = await fetch(`${base}/studio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'day-full', chat: 'invalid' }),
      });
      assert.equal(badChatResp.status, 400);
    } finally {
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

void http;
