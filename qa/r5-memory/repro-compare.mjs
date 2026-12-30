import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GatewayStorage } from '../../bridge/src/storage.mjs';
import { ConversationDay } from '../../bridge/src/conversation-day.mjs';
import { composeTurn } from '../../bridge/src/turn-context.mjs';
import { DEFAULT_WINDOW_SYNC_MAX_BYTES } from '../../bridge/src/window-sync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BOT = '100000002';
const OWNER = '100000001';
const OWNER_CHAT = `private:${OWNER}`;
const WIN_A = `onebot-private-${OWNER}-winA`;
const WIN_B = `onebot-private-${OWNER}-winB`;
const WIN_C = `onebot-private-${OWNER}-winC`;
const BASE_SEC = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);

const bytes = (s) => Buffer.byteLength(String(s ?? ''), 'utf8');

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

function makeHarness() {
  const storage = new GatewayStorage(':memory:');
  const conv = new ConversationDay(storage);
  let ts = BASE_SEC;

  const insertMsg = ({ mid, text, isBot = false, sid = '', traceId = '', confirmed = true, tsVal = null }) => {
    const t = tsVal ?? ts++;
    const rec = storage.recordMessage({
      chatType: 'private',
      chatId: OWNER_CHAT,
      userId: isBot ? BOT : OWNER,
      nick: isBot ? 'B' : 'U',
      title: '',
      isAdmin: !isBot,
      isBot,
      triggered: !isBot,
      messageId: mid,
      ts: t,
      textSummary: text.slice(0, 160),
      rawText: text,
    });
    const row = storage.db.prepare('SELECT * FROM messages WHERE seq = ?').get(rec.seq);
    conv.note(BOT, row, {}, isBot ? confirmed : false, { ownerQQs: [OWNER], sid, traceId });
    return row;
  };

  const addPair = (label, sid, padLen = 160, botPadLen = padLen) => {
    const tid = `tr-${label}`;
    const u = insertMsg({ mid: `${label}-u`, text: `${label}_U_${'X'.repeat(padLen)}`, isBot: false, sid, traceId: tid });
    const b = insertMsg({ mid: `${label}-b`, text: `${label}_B_${'Y'.repeat(botPadLen)}`, isBot: true, sid, traceId: tid, confirmed: true });
    return { label, uSeq: u.seq, bSeq: b.seq, uTextLen: bytes(u.raw_text), bTextLen: bytes(b.raw_text) };
  };

  const runTurn = ({ sid, currentRow, maxBytes = DEFAULT_WINDOW_SYNC_MAX_BYTES, contextMaxBytes = 12288, ack = true, compacted = false, windowGen = null, traceId = '' }) => {
    const nowSec = ts++;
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
      ownerQQs: [OWNER],
      windowGen,
      compacted,
      mergedSeqs: [],
      digestAvailable: false,
    });
    const sections = composeTurn(
      { chatId: OWNER_CHAT, mid: currentRow.message_id, deltaMessages: [] },
      {
        current: currentRow,
        today: prep.today,
        digestText: '',
        todayHeader: prep.syncHeader || '',
        botQQ: BOT,
        maxBytes: contextMaxBytes,
      }
    );
    const tid = traceId || `tr-${sid}-${currentRow.seq}`;
    conv.stage(tid, BOT, currentRow, sid, sections.usedDaySeqs, prep.today, {
      windowInfo: prep.windowInfo,
      windowSync: prep.windowSync,
    });
    const ackRes = ack ? conv.ack(tid, { chatId: OWNER_CHAT, sid, seq: currentRow.seq, windowGen }) : null;
    const state = storage.db.prepare('SELECT generation, created_seq, last_ack_seq, pending_compact FROM whale_window_state WHERE sid = ?').get(sid) || null;
    const dayText = sections.dayText || '';
    const noticeCount = (dayText.match(/\[跨窗口提示\]/g) || []).length;
    const injectedBytes = bytes(dayText);
    return { prep, sections, ackRes, state, dayText, noticeCount, injectedBytes };
  };

  const extractLabels = (text, labels) => labels.filter((l) => text.includes(`${l}_U_`) && text.includes(`${l}_B_`));

  return { storage, conv, insertMsg, addPair, runTurn, extractLabels, close: () => storage.close() };
}

function scenarioCompactedOverflowLoss() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: 'co-a0', text: `BOOT_A_${'A'.repeat(120)}`, sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
    const e1 = h.addPair('E1', WIN_B, 160);
    const e2 = h.addPair('E2', WIN_B, 160);
    const e3 = h.addPair('E3', WIN_B, 160);
    const allLabels = ['E1', 'E2', 'E3'];

    const a1 = h.insertMsg({ mid: 'co-a1', text: 'CMP_TURN', sid: WIN_A });
    const t1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 560, contextMaxBytes: 4096, compacted: true, ack: true });
    const t1Labels = h.extractLabels(t1.dayText, allLabels);
    const floorAfterT1 = Number(t1.state?.created_seq ?? 0);

    const a2 = h.insertMsg({ mid: 'co-a2', text: 'RECOVER_TURN', sid: WIN_A });
    const t2 = h.runTurn({ sid: WIN_A, currentRow: a2, maxBytes: 8192, contextMaxBytes: 12288, ack: true });
    const t2Labels = h.extractLabels(t2.dayText, allLabels);

    const delivered = new Set([...t1Labels, ...t2Labels]);
    const lost = allLabels.filter((l) => !delivered.has(l));
    const duplicates = t1Labels.filter((l) => t2Labels.includes(l));

    return {
      scenario: 'compacted_overflow_loss',
      pairs: [e1, e2, e3],
      turn1: {
        mode: t1.prep.windowSync.mode,
        generation: t1.prep.windowSync.generation,
        capBytes: t1.prep.windowSync.capBytes,
        usedBytes: t1.prep.windowSync.usedBytes,
        actualDayBytes: t1.injectedBytes,
        selected: t1Labels,
        omitted: t1.prep.windowSync.omittedExchanges,
        createdSeqAfterAck: floorAfterT1,
        noticeCount: t1.noticeCount,
      },
      turn2: {
        mode: t2.prep.windowSync.mode,
        capBytes: t2.prep.windowSync.capBytes,
        usedBytes: t2.prep.windowSync.usedBytes,
        actualDayBytes: t2.injectedBytes,
        selected: t2Labels,
        omitted: t2.prep.windowSync.omittedExchanges,
        noticeCount: t2.noticeCount,
      },
      recoveredCount: t2Labels.length,
      lostCount: lost.length,
      lostLabels: lost,
      duplicateLabels: duplicates,
    };
  } finally {
    h.close();
  }
}

function scenarioCompactedAncientResurrection() {
  const h = makeHarness();
  try {
    const pairs = [1, 2, 3, 4].map((i) => h.addPair(`ANC${i}`, WIN_B, 160));
    const allLabels = pairs.map((p) => p.label);

    const a0 = h.insertMsg({ mid: 'ca-a0', text: 'NW_BOOT', sid: WIN_A });
    const t0 = h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 560, contextMaxBytes: 4096, ack: true });
    const t0Labels = h.extractLabels(t0.dayText, allLabels);
    const floorAfterBoot = Number(t0.state?.created_seq ?? 0);

    const a1 = h.insertMsg({ mid: 'ca-a1', text: 'CMP_AFTER_BOOT', sid: WIN_A });
    const t1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 8192, contextMaxBytes: 12288, compacted: true, ack: true });
    const t1Labels = h.extractLabels(t1.dayText, allLabels);
    const ancientResurrected = t1Labels.filter((l) => l !== 'ANC4');

    return {
      scenario: 'compacted_ancient_resurrection',
      pairs,
      boot: {
        mode: t0.prep.windowSync.mode,
        selected: t0Labels,
        omitted: t0.prep.windowSync.omittedExchanges,
        createdSeqAfterAck: floorAfterBoot,
        usedBytes: t0.prep.windowSync.usedBytes,
        actualDayBytes: t0.injectedBytes,
      },
      compacted: {
        mode: t1.prep.windowSync.mode,
        selected: t1Labels,
        ancientResurrectedCount: ancientResurrected.length,
        ancientResurrected,
        createdSeqAfterAck: Number(t1.state?.created_seq ?? 0),
        usedBytes: t1.prep.windowSync.usedBytes,
        actualDayBytes: t1.injectedBytes,
      },
    };
  } finally {
    h.close();
  }
}

function scenarioZeroFitAndOversizedSpam() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: 'zs-a0', text: 'BOOT_A', sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
    const huge = h.addPair('HUGE', WIN_B, 520);

    const tightTurns = [];
    let totalNotices = 0;
    for (let i = 1; i <= 4; i++) {
      const m = h.insertMsg({ mid: `zs-a${i}`, text: `TIGHT_${i}`, sid: WIN_A });
      const res = h.runTurn({ sid: WIN_A, currentRow: m, maxBytes: 180, contextMaxBytes: 1024, ack: true });
      totalNotices += res.noticeCount;
      tightTurns.push({
        turn: i,
        selected: res.prep.windowSync.selectedExchanges,
        omitted: res.prep.windowSync.omittedExchanges,
        degradeReason: res.prep.windowSync.degradeReason,
        noticeCount: res.noticeCount,
        usedBytes: res.prep.windowSync.usedBytes,
        actualDayBytes: res.injectedBytes,
        createdSeq: Number(res.state?.created_seq ?? 0),
      });
    }

    const m5 = h.insertMsg({ mid: 'zs-a5', text: 'EXPAND_5', sid: WIN_A });
    const t5 = h.runTurn({ sid: WIN_A, currentRow: m5, maxBytes: 8192, contextMaxBytes: 12288, ack: true });
    const recovered = h.extractLabels(t5.dayText, ['HUGE']).includes('HUGE');

    return {
      scenario: 'zero_fit_and_oversized_spam',
      hugePair: huge,
      tightTurns,
      totalNoticesIn4Turns: totalNotices,
      turn5Expanded: {
        selected: h.extractLabels(t5.dayText, ['HUGE']),
        recovered,
        usedBytes: t5.prep.windowSync.usedBytes,
        actualDayBytes: t5.injectedBytes,
      },
    };
  } finally {
    h.close();
  }
}

function scenarioOversizedStarvesSmall() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: 'os-a0', text: 'BOOT_A', sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
    const small = h.addPair('SMALL', WIN_B, 200); // ~442B
    const huge = h.addPair('HUGE', WIN_B, 700);   // ~1442B

    // cap=500 fits SMALL (~442B) alone, but SMALL + notice (~85B) > 500
    const a1 = h.insertMsg({ mid: 'os-a1', text: 'ASK_SMALL', sid: WIN_A });
    const t1 = h.runTurn({ sid: WIN_A, currentRow: a1, maxBytes: 500, contextMaxBytes: 4096, ack: true });
    const selected = h.extractLabels(t1.dayText, ['SMALL', 'HUGE']);

    return {
      scenario: 'oversized_starves_small',
      pairs: [small, huge],
      capBytes: 500,
      selected,
      smallStarved: !selected.includes('SMALL'),
      omitted: t1.prep.windowSync.omittedExchanges,
      degradeReason: t1.prep.windowSync.degradeReason,
      usedBytes: t1.prep.windowSync.usedBytes,
      actualDayBytes: t1.injectedBytes,
      noticeCount: t1.noticeCount,
    };
  } finally {
    h.close();
  }
}

function scenarioSingleSlotContinuousGrowth() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: 'ss-a0', text: 'BOOT_A', sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });

    const created = [];
    for (let i = 1; i <= 3; i++) created.push(h.addPair(`E${i}`, WIN_B, 160));

    const rounds = [];
    const seenCounts = new Map();
    let totalBytes = 0;

    for (let r = 1; r <= 5; r++) {
      if (r >= 2) created.push(h.addPair(`E${r + 2}`, WIN_B, 160));
      const allLabels = created.map((p) => p.label);
      const a = h.insertMsg({ mid: `ss-a${r}`, text: `RET_${r}`, sid: WIN_A });
      const res = h.runTurn({ sid: WIN_A, currentRow: a, maxBytes: 560, contextMaxBytes: 4096, ack: true });
      const sel = h.extractLabels(res.dayText, allLabels);
      for (const l of sel) seenCounts.set(l, (seenCounts.get(l) || 0) + 1);
      totalBytes += res.injectedBytes;
      rounds.push({
        round: r,
        totalCreated: allLabels.length,
        selected: sel,
        omitted: res.prep.windowSync.omittedExchanges,
        usedBytes: res.prep.windowSync.usedBytes,
        actualDayBytes: res.injectedBytes,
        noticeCount: res.noticeCount,
      });
    }

    const oldGaps = ['E1', 'E2'];
    const oldGapsDelivered = oldGaps.filter((l) => (seenCounts.get(l) || 0) > 0);
    const duplicates = [...seenCounts.entries()].filter(([, c]) => c > 1).map(([l, c]) => ({ label: l, count: c }));

    return {
      scenario: 'single_slot_continuous_growth',
      capBytes: 560,
      rounds,
      oldGapsDeliveredCount: oldGapsDelivered.length,
      oldGapsDelivered,
      oldGapsStarved: oldGaps.filter((l) => !oldGapsDelivered.includes(l)),
      totalDeliveredUnique: seenCounts.size,
      totalCreated: created.length,
      duplicateCount: duplicates.length,
      duplicates,
      totalActualDayBytes: totalBytes,
    };
  } finally {
    h.close();
  }
}

function scenarioMultiSlotContinuousGrowth() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: 'ms-a0', text: 'BOOT_A', sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });

    const created = [];
    for (let i = 1; i <= 4; i++) created.push(h.addPair(`E${i}`, WIN_B, 160));

    const rounds = [];
    const seenCounts = new Map();
    let totalBytes = 0;
    let nextIdx = 5;

    for (let r = 1; r <= 4; r++) {
      if (r >= 2) {
        created.push(h.addPair(`E${nextIdx++}`, WIN_B, 160));
        created.push(h.addPair(`E${nextIdx++}`, WIN_B, 160));
      }
      const allLabels = created.map((p) => p.label);
      const a = h.insertMsg({ mid: `ms-a${r}`, text: `RET_${r}`, sid: WIN_A });
      const res = h.runTurn({ sid: WIN_A, currentRow: a, maxBytes: 960, contextMaxBytes: 4096, ack: true });
      const sel = h.extractLabels(res.dayText, allLabels);
      for (const l of sel) seenCounts.set(l, (seenCounts.get(l) || 0) + 1);
      totalBytes += res.injectedBytes;
      rounds.push({
        round: r,
        totalCreated: allLabels.length,
        selected: sel,
        omitted: res.prep.windowSync.omittedExchanges,
        usedBytes: res.prep.windowSync.usedBytes,
        actualDayBytes: res.injectedBytes,
        noticeCount: res.noticeCount,
      });
    }

    const oldGaps = ['E1', 'E2'];
    const oldGapsDelivered = oldGaps.filter((l) => (seenCounts.get(l) || 0) > 0);
    const duplicates = [...seenCounts.entries()].filter(([, c]) => c > 1).map(([l, c]) => ({ label: l, count: c }));

    return {
      scenario: 'multi_slot_continuous_growth',
      capBytes: 960,
      rounds,
      oldGapsDeliveredCount: oldGapsDelivered.length,
      oldGapsDelivered,
      oldGapsStarved: oldGaps.filter((l) => !oldGapsDelivered.includes(l)),
      totalDeliveredUnique: seenCounts.size,
      totalCreated: created.length,
      duplicateCount: duplicates.length,
      duplicates,
      totalActualDayBytes: totalBytes,
    };
  } finally {
    h.close();
  }
}

function scenarioNewWindowBoundaryControl() {
  const h = makeHarness();
  try {
    const pairs = [1, 2, 3, 4].map((i) => h.addPair(`ANC${i}`, WIN_B, 160));
    const allLabels = pairs.map((p) => p.label);

    const c0 = h.insertMsg({ mid: 'nw-c0', text: 'NW_OPEN', sid: WIN_C });
    const t0 = h.runTurn({ sid: WIN_C, currentRow: c0, maxBytes: 560, contextMaxBytes: 4096, ack: true });
    const t0Labels = h.extractLabels(t0.dayText, allLabels);
    const floorAfterOpen = Number(t0.state?.created_seq ?? 0);

    const c1 = h.insertMsg({ mid: 'nw-c1', text: 'NW_NEXT', sid: WIN_C });
    const t1 = h.runTurn({ sid: WIN_C, currentRow: c1, maxBytes: 8192, contextMaxBytes: 12288, ack: true });
    const t1Labels = h.extractLabels(t1.dayText, allLabels);

    return {
      scenario: 'new_window_boundary_control',
      pairs,
      openTurn: {
        mode: t0.prep.windowSync.mode,
        selected: t0Labels,
        omitted: t0.prep.windowSync.omittedExchanges,
        createdSeqAfterAck: floorAfterOpen,
        expectedFloorSeq: pairs[3].uSeq,
        floorMatchesNewest: floorAfterOpen === pairs[3].uSeq,
        usedBytes: t0.prep.windowSync.usedBytes,
        actualDayBytes: t0.injectedBytes,
      },
      nextTurn: {
        mode: t1.prep.windowSync.mode,
        selected: t1Labels,
        ancientExcluded: t1Labels.length === 0,
        usedBytes: t1.prep.windowSync.usedBytes,
        actualDayBytes: t1.injectedBytes,
      },
    };
  } finally {
    h.close();
  }
}

function scenarioExplicit8kHighThroughput() {
  const h = makeHarness();
  try {
    const a0 = h.insertMsg({ mid: '8k-a0', text: 'INIT_A', sid: WIN_A });
    h.runTurn({ sid: WIN_A, currentRow: a0, maxBytes: 8192 });
    const b0 = h.insertMsg({ mid: '8k-b0', text: 'INIT_B', sid: WIN_B });
    h.runTurn({ sid: WIN_B, currentRow: b0, maxBytes: 8192 });

    let active = WIN_A;
    let other = WIN_B;
    const pendingFor = { [WIN_A]: [], [WIN_B]: [] };
    const seenIn = { [WIN_A]: new Map(), [WIN_B]: new Map() };
    let maxUsedBytes = 0;
    let totalExpected = 0;
    let totalCovered = 0;
    let duplicateCount = 0;

    for (let r = 1; r <= 6; r++) {
      const expected = pendingFor[active].slice();
      const sw = h.insertMsg({ mid: `8k-sw-${r}`, text: `SW_${r}`, sid: active });
      const res = h.runTurn({ sid: active, currentRow: sw, maxBytes: 8192, contextMaxBytes: 12288, ack: true });
      maxUsedBytes = Math.max(maxUsedBytes, res.prep.windowSync.usedBytes);
      const got = h.extractLabels(res.dayText, expected);
      totalExpected += expected.length;
      totalCovered += got.length;
      for (const l of got) {
        const c = (seenIn[active].get(l) || 0) + 1;
        seenIn[active].set(l, c);
        if (c > 1) duplicateCount++;
      }
      pendingFor[active] = [];
      for (let k = 1; k <= 3; k++) {
        const p = h.addPair(`R${r}P${k}`, active, 160);
        pendingFor[other].push(p.label);
      }
      [active, other] = [other, active];
    }

    return {
      scenario: 'explicit_8k_high_throughput',
      capBytes: 8192,
      totalExpected,
      totalCovered,
      coverageRate: totalExpected ? Number((totalCovered / totalExpected).toFixed(4)) : 1,
      duplicateCount,
      maxUsedBytes,
      withinCap: maxUsedBytes <= 8192,
    };
  } finally {
    h.close();
  }
}

const outIdx = process.argv.indexOf('--out');
const outFile = outIdx >= 0 ? process.argv[outIdx + 1] : '';

const report = withOwnerEnv(() => ({
  generatedAt: new Date().toISOString(),
  defaultMaxBytes: DEFAULT_WINDOW_SYNC_MAX_BYTES,
  scenarios: {
    compacted_overflow_loss: scenarioCompactedOverflowLoss(),
    compacted_ancient_resurrection: scenarioCompactedAncientResurrection(),
    zero_fit_and_oversized_spam: scenarioZeroFitAndOversizedSpam(),
    oversized_starves_small: scenarioOversizedStarvesSmall(),
    single_slot_continuous_growth: scenarioSingleSlotContinuousGrowth(),
    multi_slot_continuous_growth: scenarioMultiSlotContinuousGrowth(),
    new_window_boundary_control: scenarioNewWindowBoundaryControl(),
    explicit_8k_high_throughput: scenarioExplicit8kHighThroughput(),
  },
}));

const json = JSON.stringify(report, null, 2);
if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(__dirname, outFile)), { recursive: true });
  fs.writeFileSync(path.resolve(__dirname, outFile), json + '\n', 'utf8');
  console.log(`Wrote metrics to ${outFile}`);
} else {
  console.log(json);
}
