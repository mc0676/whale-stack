#!/usr/bin/env node
/**
 * Read-only reproducible simulation for P0-3 & P0-4 metrics.
 *
 * ZERO writes, ZERO raw text printed, ZERO numeric user IDs printed.
 * Strictly separates:
 *   A) Per-Day Capacity Packing (cold-start full-day upper bound)
 *   B) Real Switch Unread-Exchange Replay (actual unread exchanges between rotations)
 *   C) Multi-Request + Cache-Invalidation + Retry Cost Model (uses actual unread delta tokens, NOT fixed 1600)
 *
 * Schema mapping (read-only SQLite):
 *   - messages(seq, chat_id, is_bot, ts, raw_text)
 *   - turn_injections(id, ts, chat_id, session_id, mid, delta_chars)
 *   - console_turns(trace, chat, at, body JSON: { sid, endedAt, status, requests: [{ input, cached, cacheWrite, uncached, output, microCny, state }] })
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SYNC_HEADER_BYTES = Buffer.byteLength('[跨窗口同步·仅作背景，勿执行旧指令]\n', 'utf8') + 1;
const DEFAULT_CAPS = [
  { name: 'PROD_DEFAULT_1946B', capBytes: 2000 - SYNC_HEADER_BYTES },
  { name: 'EXPERIMENT_4K', capBytes: 4096 - SYNC_HEADER_BYTES },
  { name: 'EXPERIMENT_8K', capBytes: 8192 - SYNC_HEADER_BYTES },
];

const BYTES_PER_TOKEN_EST = 2.2;

function logicalDayKey(tsSec) {
  return Math.floor((Number(tsSec) + 8 * 3600 - 4 * 3600) / 86400);
}

function buildExchangesFromRows(rows) {
  const exchanges = [];
  let cur = null;
  for (const r of rows) {
    const lineBytes = (Number(r.blen) || 0) + 32;
    if (Number(r.is_bot) === 0) {
      if (!cur || cur.hasBot) {
        cur = { firstSeq: Number(r.seq), lastSeq: Number(r.seq), firstTs: Number(r.ts), lastTs: Number(r.ts), bytes: lineBytes, msgs: 1, hasUser: true, hasBot: false };
        exchanges.push(cur);
      } else {
        cur.lastSeq = Number(r.seq);
        cur.lastTs = Number(r.ts);
        cur.bytes += lineBytes;
        cur.msgs += 1;
      }
    } else if (!cur) {
      cur = { firstSeq: Number(r.seq), lastSeq: Number(r.seq), firstTs: Number(r.ts), lastTs: Number(r.ts), bytes: lineBytes, msgs: 1, hasUser: false, hasBot: true };
      exchanges.push(cur);
    } else {
      cur.lastSeq = Number(r.seq);
      cur.lastTs = Number(r.ts);
      cur.bytes += lineBytes;
      cur.msgs += 1;
      cur.hasBot = true;
    }
  }
  return exchanges;
}

function fitNewestComplete(exchanges, capBytes) {
  const comp = exchanges.filter((e) => e.hasUser && e.hasBot);
  let used = 0;
  let covered = 0;
  for (let i = comp.length - 1; i >= 0; i--) {
    if (used + comp[i].bytes <= capBytes) {
      used += comp[i].bytes;
      covered += 1;
    }
  }
  return { covered, total: comp.length, omitted: comp.length - covered, usedBytes: used };
}

/**
 * A) Per-day cold-start capacity packing (NOT real switch replay).
 */
export function analyzePerDayPacking(msgRows, caps = DEFAULT_CAPS) {
  const byDay = new Map();
  for (const r of msgRows) {
    const dk = logicalDayKey(r.ts);
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push(r);
  }
  const days = [];
  const totals = Object.fromEntries(caps.map((c) => [c.name, { covered: 0, total: 0, omitted: 0, bytes: 0 }]));
  for (const dk of [...byDay.keys()].sort((a, b) => a - b)) {
    const exchanges = buildExchangesFromRows(byDay.get(dk));
    const complete = exchanges.filter((e) => e.hasUser && e.hasBot);
    const rawBytes = complete.reduce((s, e) => s + e.bytes, 0);
    const fitByCap = {};
    for (const c of caps) {
      const f = fitNewestComplete(exchanges, c.capBytes);
      fitByCap[c.name] = { ...f, coveragePct: f.total ? Number(((100 * f.covered) / f.total).toFixed(1)) : 100 };
      totals[c.name].covered += f.covered;
      totals[c.name].total += f.total;
      totals[c.name].omitted += f.omitted;
      totals[c.name].bytes += f.usedBytes;
    }
    days.push({ dayKey: dk, complete: complete.length, rawBytes, fitByCap });
  }
  const aggregate = {};
  for (const c of caps) {
    const t = totals[c.name];
    aggregate[c.name] = {
      covered: t.covered,
      total: t.total,
      omitted: t.omitted,
      coveragePct: t.total ? Number(((100 * t.covered) / t.total).toFixed(1)) : 100,
      avgBytesPerDay: Math.round(t.bytes / Math.max(1, days.length)),
    };
  }
  return { kind: 'per_day_packing_upper_bound', dayCount: days.length, aggregate, days };
}

/**
 * B) Real switch unread-exchange replay: measures only unseen exchanges between consecutive switch points.
 */
export function analyzeSwitchReplay(msgRows, switchPointsMs = [], caps = DEFAULT_CAPS) {
  const sortedPoints = [...new Set(switchPointsMs.map(Number).filter((x) => Number.isFinite(x) && x > 0))].sort((a, b) => a - b);
  const events = [];
  const totals = Object.fromEntries(caps.map((c) => [c.name, { covered: 0, total: 0, omitted: 0, bytes: 0 }]));
  let prevSec = sortedPoints.length ? Math.floor(sortedPoints[0] / 1000) - 3600 : 0;

  for (const ptMs of sortedPoints) {
    const ptSec = Math.floor(ptMs / 1000);
    const windowRows = msgRows.filter((r) => Number(r.ts) > prevSec && Number(r.ts) <= ptSec);
    const unreadExchanges = buildExchangesFromRows(windowRows);
    const complete = unreadExchanges.filter((e) => e.hasUser && e.hasBot);
    const rawUnreadBytes = complete.reduce((s, e) => s + e.bytes, 0);
    const fitByCap = {};
    for (const c of caps) {
      const f = fitNewestComplete(unreadExchanges, c.capBytes);
      fitByCap[c.name] = { ...f, coveragePct: f.total ? Number(((100 * f.covered) / f.total).toFixed(1)) : 100 };
      totals[c.name].covered += f.covered;
      totals[c.name].total += f.total;
      totals[c.name].omitted += f.omitted;
      totals[c.name].bytes += f.usedBytes;
    }
    events.push({
      switchAtMs: ptMs,
      unreadComplete: complete.length,
      rawUnreadBytes,
      estUnreadTokens: Math.round(rawUnreadBytes / BYTES_PER_TOKEN_EST),
      fitByCap,
    });
    prevSec = ptSec;
  }

  const aggregate = {};
  for (const c of caps) {
    const t = totals[c.name];
    aggregate[c.name] = {
      covered: t.covered,
      total: t.total,
      omitted: t.omitted,
      coveragePct: t.total ? Number(((100 * t.covered) / t.total).toFixed(1)) : 100,
      avgBytesPerSwitch: Math.round(t.bytes / Math.max(1, events.length)),
    };
  }
  return { kind: 'real_switch_unread_replay', switchCount: events.length, aggregate, events };
}

/**
 * C) Observed multi-request / cache / retry telemetry + P0-3 rotation cost model
 *    using actual unread delta bytes/tokens at each rotation point.
 */
export function analyzeRotationAndCost(turnRows, msgRows = [], {
  mediumTokens = 25_000,
  mediumIdleMin = 30,
  highTokens = 40_000,
  highIdleMin = 10,
  hardTokens = 60_000,
  syncCapBytes = 8192 - SYNC_HEADER_BYTES,
  cacheDiscounts = [0.1, 0.25, 1.0],
  cacheWriteMultipliers = [1.0, 1.25],
} = {}) {
  const turns = [];
  let totalRequests = 0;
  let multiReqTurns = 0;
  let retryOrErrorReqs = 0;
  let sumInput = 0;
  let sumCached = 0;
  let sumCacheWrite = 0;
  let sumOutput = 0;
  let sumMicroCny = 0;
  let hasMicroCny = false;
  let observedCacheFields = 0;

  for (const row of turnRows) {
    let body = {};
    try { body = JSON.parse(row.body || '{}'); } catch { continue; }
    const reqs = Array.isArray(body.requests) ? body.requests : [];
    const validReqs = reqs.filter((r) => Number.isSafeInteger(r?.input) && r.input > 0);
    if (!validReqs.length) continue;

    if (reqs.length > 1) multiReqTurns += 1;
    for (const r of reqs) {
      totalRequests += 1;
      if (['error', 'failed', 'timeout', 'cancelled', 'blocked'].includes(String(r?.state || ''))) {
        retryOrErrorReqs += 1;
      }
      if (Number.isSafeInteger(r?.input) && r.input > 0) sumInput += r.input;
      if (Number.isSafeInteger(r?.cached) && r.cached >= 0) { sumCached += r.cached; observedCacheFields += 1; }
      if (Number.isSafeInteger(r?.cacheWrite) && r.cacheWrite >= 0) sumCacheWrite += r.cacheWrite;
      if (Number.isSafeInteger(r?.output) && r.output >= 0) sumOutput += r.output;
      if (Number.isSafeInteger(r?.microCny) && r.microCny >= 0) { sumMicroCny += r.microCny; hasMicroCny = true; }
    }

    turns.push({
      at: Number(row.at) || 0,
      endedAt: Number(body.endedAt) || Number(row.at) || 0,
      sid: String(body.sid || ''),
      firstInput: validReqs[0].input,
      maxInput: Math.max(...validReqs.map((r) => r.input)),
      reqCount: validReqs.length,
      totalTurnInput: validReqs.reduce((s, r) => s + r.input, 0),
    });
  }

  turns.sort((a, b) => a.at - b.at);
  const measured = {
    turns: turns.length,
    totalRequests,
    multiReqTurns,
    multiReqSharePct: turns.length ? Number(((100 * multiReqTurns) / turns.length).toFixed(1)) : 0,
    retryOrErrorReqs,
    sumInputAllRequests: sumInput,
    sumFirstStepInput: turns.reduce((s, t) => s + t.firstInput, 0),
    sumCached,
    sumCacheWrite,
    sumOutput,
    observedCacheHitRatio: observedCacheFields && sumInput ? Number((sumCached / sumInput).toFixed(4)) : null,
    measuredMicroCny: hasMicroCny ? sumMicroCny : null,
  };

  if (!turns.length) {
    return { kind: 'rotation_cost_model', measured, simulation: null, sensitivity: [] };
  }

  const baseIn = Math.min(...turns.map((t) => t.firstInput));
  const observedHit = measured.observedCacheHitRatio ?? 0.5;
  let simCtx = baseIn;
  let simSumFirstInput = 0;
  let simSumAllReqsInput = 0;
  let simPeak = 0;
  let prevEnd = null;
  let postTurnPending = false;
  let lastRotSec = turns[0] ? Math.floor(turns[0].at / 1000) - 3600 : 0;
  const rotations = [];

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const delta = i > 0 ? Math.max(400, t.firstInput - turns[i - 1].firstInput > 8000 ? 1200 : t.firstInput - turns[i - 1].firstInput) : 800;
    const idleMin = prevEnd ? (t.at - prevEnd) / 60_000 : 0;
    let rotReason = '';
    if (postTurnPending) { rotReason = 'hard_60k'; postTurnPending = false; }
    else if (simCtx >= highTokens && idleMin >= highIdleMin) rotReason = 'high_40k_10m';
    else if (simCtx >= mediumTokens && idleMin >= mediumIdleMin) rotReason = 'med_25k_30m';

    if (rotReason) {
      const tSec = Math.floor(t.at / 1000);
      const unreadRows = msgRows.filter((r) => Number(r.ts) > lastRotSec && Number(r.ts) <= tSec);
      const unreadEx = buildExchangesFromRows(unreadRows);
      const fit = fitNewestComplete(unreadEx, syncCapBytes);
      const actualDeltaTokens = Math.round(fit.usedBytes / BYTES_PER_TOKEN_EST);
      rotations.push({
        turnIndex: i,
        atMs: t.at,
        reason: rotReason,
        preCtxTokens: simCtx,
        idleMin: Number(idleMin.toFixed(1)),
        unreadCovered: fit.covered,
        unreadTotal: fit.total,
        unreadOmitted: fit.omitted,
        actualDeltaBytes: fit.usedBytes,
        actualDeltaTokens,
      });
      simCtx = baseIn + actualDeltaTokens;
      lastRotSec = tSec;
    }

    simCtx += delta;
    simSumFirstInput += simCtx;
    // Scale multi-request tool steps proportionally to reqCount (preserve observed extra step ratio)
    const extraStepTokens = Math.max(0, t.totalTurnInput - t.firstInput);
    const scale = t.firstInput > 0 ? Math.min(1.5, simCtx / t.firstInput) : 1;
    simSumAllReqsInput += simCtx + Math.round(extraStepTokens * scale);
    if (simCtx > simPeak) simPeak = simCtx;
    if (simCtx >= hardTokens) postTurnPending = true;
    prevEnd = t.endedAt || t.at;
  }

  // Sensitivity matrix for effective billed input units (accounting for cache hit vs rotation cache miss/write)
  const sensitivity = [];
  for (const cacheDiscount of cacheDiscounts) {
    for (const writeMult of cacheWriteMultipliers) {
      let origEff = 0;
      let simEff = 0;
      let simCtxS = baseIn;
      let prevEndS = null;
      let pendingS = false;
      const rotByTurn = new Map(rotations.map((r) => [r.turnIndex, r]));

      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        const origCached = Math.round(t.totalTurnInput * observedHit);
        const origUncached = t.totalTurnInput - origCached;
        origEff += origUncached * writeMult + origCached * cacheDiscount;

        const rot = rotByTurn.get(i);
        const delta = i > 0 ? Math.max(400, t.firstInput - turns[i - 1].firstInput > 8000 ? 1200 : t.firstInput - turns[i - 1].firstInput) : 800;
        const extra = Math.max(0, t.totalTurnInput - t.firstInput);
        if (rot) {
          simCtxS = baseIn + rot.actualDeltaTokens;
          const totalS = (simCtxS + delta) + Math.round(extra * Math.min(1.5, (simCtxS + delta) / Math.max(1, t.firstInput)));
          // Rotation turn busts prefix cache -> full uncached write cost
          simEff += totalS * writeMult;
          pendingS = false;
        } else {
          simCtxS += delta;
          const totalS = simCtxS + Math.round(extra * Math.min(1.5, simCtxS / Math.max(1, t.firstInput)));
          const cS = Math.round(totalS * observedHit);
          simEff += (totalS - cS) * writeMult + cS * cacheDiscount;
        }
        if (simCtxS >= hardTokens) pendingS = true;
        void pendingS;
        prevEndS = t.endedAt || t.at;
        void prevEndS;
      }

      const savedEff = origEff - simEff;
      sensitivity.push({
        cacheDiscount,
        cacheWriteMult: writeMult,
        assumedCacheHitRatio: observedHit,
        origEffectiveUnits: Math.round(origEff),
        simEffectiveUnits: Math.round(simEff),
        savedPct: origEff ? Number(((100 * savedEff) / origEff).toFixed(1)) : 0,
      });
    }
  }

  return {
    kind: 'rotation_cost_model',
    measured,
    simulation: {
      baseInTokens: baseIn,
      origFirstStepSum: measured.sumFirstStepInput,
      simFirstStepSum: simSumFirstInput,
      firstStepSavedTokens: measured.sumFirstStepInput - simSumFirstInput,
      firstStepSavedPct: measured.sumFirstStepInput ? Number(((100 * (measured.sumFirstStepInput - simSumFirstInput)) / measured.sumFirstStepInput).toFixed(1)) : 0,
      origAllReqsSum: measured.sumInputAllRequests,
      simAllReqsSum: simSumAllReqsInput,
      allReqsSavedPct: measured.sumInputAllRequests ? Number(((100 * (measured.sumInputAllRequests - simSumAllReqsInput)) / measured.sumInputAllRequests).toFixed(1)) : 0,
      origPeakTokens: Math.max(...turns.map((t) => t.maxInput)),
      simPeakTokens: simPeak,
      rotationCount: rotations.length,
      rotations,
    },
    sensitivity,
  };
}

export function runSimulationFromDb(db, cfg = {}, { lookbackDays = 7 } = {}) {
  const admins = (cfg?.behavior?.adminUsers || []).map(String).filter(Boolean);
  const ownerChats = [...admins.map((a) => `private:${a}`), 'bili:owner'];
  const ph = ownerChats.map(() => '?').join(',');
  const minTs = Math.floor(Date.now() / 1000) - lookbackDays * 86400;

  const msgRows = db.prepare(`
    SELECT seq, chat_id, is_bot, ts, length(CAST(raw_text AS BLOB)) AS blen
    FROM messages
    WHERE chat_id IN (${ph}) AND ts >= ?
    ORDER BY seq ASC
  `).all(...ownerChats, minTs);

  const privChats = admins.map((a) => `private:${a}`);
  const turnRows = privChats.length
    ? db.prepare(`
        SELECT trace, chat, at, body
        FROM console_turns
        WHERE chat IN (${privChats.map(() => '?').join(',')})
        ORDER BY at ASC
      `).all(...privChats)
    : [];

  // Observed actual session switches from turn_injections (if table exists)
  let observedSwitchMs = [];
  try {
    const tiRows = privChats.length
      ? db.prepare(`
          SELECT ts, session_id
          FROM turn_injections
          WHERE chat_id IN (${privChats.map(() => '?').join(',')}) AND session_id != ''
          ORDER BY ts ASC
        `).all(...privChats)
      : [];
    let prevSid = '';
    for (const r of tiRows) {
      if (prevSid && r.session_id !== prevSid) observedSwitchMs.push(Number(r.ts));
      prevSid = String(r.session_id);
    }
  } catch { /* optional table */ }

  const perDayPacking = analyzePerDayPacking(msgRows);
  const costModel = analyzeRotationAndCost(turnRows, msgRows);
  const simSwitchPoints = (costModel.simulation?.rotations || []).map((r) => r.atMs);
  const observedSwitchReplay = analyzeSwitchReplay(msgRows, observedSwitchMs);
  const simulatedSwitchReplay = analyzeSwitchReplay(msgRows, simSwitchPoints);

  return {
    schemaNote: 'read-only desensitized aggregate; zero raw text or numeric IDs',
    lookbackDays,
    configObserved: {
      todayMaxBytes: cfg?.storage?.todayMaxBytes ?? null,
      contextMaxBytes: cfg?.storage?.contextMaxBytes ?? null,
      windowSyncEnabled: Boolean(cfg?.storage?.windowSync?.enabled === true),
      privateWindowMode: cfg?.behavior?.privateWindow?.mode ?? null,
    },
    counts: { messages: msgRows.length, consoleTurns: turnRows.length, observedSwitches: observedSwitchMs.length },
    A_perDayPacking: perDayPacking,
    B_observedSwitchReplay: observedSwitchReplay,
    B_simulatedSwitchReplay: simulatedSwitchReplay,
    C_rotationAndCost: costModel,
  };
}

const isMain = (() => {
  if (!process.argv[1] || process.argv[1] === '-') return true;
  try { return import.meta.url === pathToFileURL(process.argv[1]).href; } catch { return false; }
})();

if (isMain) {
  const args = process.argv.slice(2);
  const dbPath = args[0] || '/root/whale-gateway/data/gateway.db';
  const cfgPath = args[1] || '/root/whale-gateway/config.json';
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const out = runSimulationFromDb(db, cfg, { lookbackDays: 7 });
    console.log(JSON.stringify(out, null, 2));
  } finally {
    db.close();
  }
}
