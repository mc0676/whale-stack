/**
 * Offline evaluator for private-chat auto window rotation, token/cache optimization,
 * thrashing audit, and cross-window memory detail retention.
 *
 * Reuses existing production/QA code directly with zero external dependencies:
 *   - bridge/src/private-window.mjs (PrivateWindowController, privateWindowPolicy, extractMeteredInputTokens)
 *   - bridge/src/window-sync.mjs (SYNC_HEADER)
 *   - bridge/src/conversation-day.mjs (ConversationDay -> WindowSync)
 *   - bridge/src/storage.mjs (GatewayStorage)
 *   - qa/p0-sim/simulate-window-metrics.mjs (analyzeSwitchReplay, analyzeRotationAndCost)
 *   - qa/cache-cost/cost.mjs (compare)
 */

import {
  PrivateWindowController,
  privateWindowPolicy,
  extractMeteredInputTokens,
  normalizePrivateWindowConfig,
} from '../../bridge/src/private-window.mjs';
import { GatewayStorage } from '../../bridge/src/storage.mjs';
import { ConversationDay, SYNC_HEADER } from '../../bridge/src/conversation-day.mjs';
import {
  analyzeSwitchReplay,
  analyzeRotationAndCost,
} from '../p0-sim/simulate-window-metrics.mjs';
import { compare as compareCacheCost } from '../cache-cost/cost.mjs';
import {
  ANON_OWNER_QQ,
  ANON_BOT_QQ,
  ANON_CHAT_ID,
  SYNC_BUDGET_PROFILES,
  ANON_RATE_PROFILES,
} from './scenarios.mjs';

const BYTES_PER_TOKEN_EST = 2.2;
const SYNC_HEADER_BYTES = Buffer.byteLength(`${SYNC_HEADER}\n`, 'utf8') + 1;

function round1(n) {
  return Number(Number(n).toFixed(1));
}

function makeOpaqueScalarPayload(tag, targetBytes) {
  const prefix = `${tag}:`;
  const padLen = Math.max(0, targetBytes - Buffer.byteLength(prefix, 'utf8'));
  return prefix + 'x'.repeat(padLen);
}

/**
 * Strictly separates first-request input from tool-continuation requests.
 * Also splits continuation input into:
 *   - baseRepeat: (reqCount - 1) * req[0].input (scales down when window rotates)
 *   - toolPayloadDelta: sum_{k>=1} max(0, req[k].input - req[0].input) (irreducible per-turn tool return overhead)
 */
export function classifyTurnRequests(requests = [], hardTokens = 60_000) {
  const valid = (Array.isArray(requests) ? requests : []).filter(
    (r) => r && Number.isSafeInteger(r.input) && r.input > 0 && (!r.state || r.state === 'finished')
  );
  if (!valid.length) {
    return {
      requestCount: 0,
      firstRequestInput: 0,
      toolContinuationCount: 0,
      toolContinuationInput: 0,
      toolContinuationBaseRepeat: 0,
      toolContinuationPayloadDelta: 0,
      allRequestsInput: 0,
      peakInput: 0,
      outputTokens: 0,
      firstOverHard: false,
      anyOverHard: false,
      onlyContinuationOverHard: false,
    };
  }
  const first = valid[0].input;
  let peak = first;
  let contInput = 0;
  let payloadDelta = 0;
  let outputTokens = Number.isSafeInteger(valid[0].output) && valid[0].output >= 0 ? valid[0].output : 0;
  for (let i = 1; i < valid.length; i++) {
    const inp = valid[i].input;
    if (inp > peak) peak = inp;
    contInput += inp;
    payloadDelta += Math.max(0, inp - first);
    if (Number.isSafeInteger(valid[i].output) && valid[i].output >= 0) outputTokens += valid[i].output;
  }
  const contCount = valid.length - 1;
  const firstOverHard = first >= hardTokens;
  const anyOverHard = peak >= hardTokens;
  return {
    requestCount: valid.length,
    firstRequestInput: first,
    toolContinuationCount: contCount,
    toolContinuationInput: contInput,
    toolContinuationBaseRepeat: contCount * first,
    toolContinuationPayloadDelta: payloadDelta,
    allRequestsInput: first + contInput,
    peakInput: peak,
    outputTokens,
    firstOverHard,
    anyOverHard,
    onlyContinuationOverHard: !firstOverHard && anyOverHard,
  };
}

/**
 * Summarizes raw scenario turns into first-request vs tool-continuation breakdown,
 * verifying against privateWindowPolicy.
 */
export function auditFirstVsContinuation(scenario, hardTokens = 60_000) {
  let totalTurns = 0;
  let multiRequestTurns = 0;
  let totalRequests = 0;
  let firstOverHard = 0;
  let anyOverHard = 0;
  let onlyContinuationOverHard = 0;
  let policyImmediateHardCount = 0;
  let sumFirst = 0;
  let sumCont = 0;
  let sumContBaseRepeat = 0;
  let sumContPayloadDelta = 0;
  let sumAll = 0;
  let peakFirst = 0;
  let peakAll = 0;

  for (const t of scenario.turns) {
    totalTurns += 1;
    const c = classifyTurnRequests(t.requests, hardTokens);
    totalRequests += c.requestCount;
    if (c.toolContinuationCount > 0) multiRequestTurns += 1;
    if (c.firstOverHard) firstOverHard += 1;
    if (c.anyOverHard) anyOverHard += 1;
    if (c.onlyContinuationOverHard) onlyContinuationOverHard += 1;
    sumFirst += c.firstRequestInput;
    sumCont += c.toolContinuationInput;
    sumContBaseRepeat += c.toolContinuationBaseRepeat;
    sumContPayloadDelta += c.toolContinuationPayloadDelta;
    sumAll += c.allRequestsInput;
    if (c.firstRequestInput > peakFirst) peakFirst = c.firstRequestInput;
    if (c.peakInput > peakAll) peakAll = c.peakInput;

    const pol = privateWindowPolicy(
      { chat: ANON_CHAT_ID, sid: `s-${t.index}`, at: t.atMs, ended: true, endedAt: t.endedAtMs, requests: t.requests },
      t.endedAtMs + 2_000,
      { enabled: true, mode: 'active', hardTokens }
    );
    if (pol.rotate && pol.tier === 'hard') policyImmediateHardCount += 1;
  }

  return {
    scenarioId: scenario.id,
    dataOrigin: scenario.dataOrigin,
    hardTokens,
    totalTurns,
    multiRequestTurns,
    multiRequestSharePct: totalTurns ? round1((100 * multiRequestTurns) / totalTurns) : 0,
    totalRequests,
    anyOverHard,
    firstOverHard,
    onlyContinuationOverHard,
    policyImmediateHardCount,
    sumFirstRequestInput: sumFirst,
    sumToolContinuationInput: sumCont,
    sumToolContinuationBaseRepeat: sumContBaseRepeat,
    sumToolContinuationPayloadDelta: sumContPayloadDelta,
    sumAllRequestsInput: sumAll,
    continuationShareOfAllPct: sumAll ? round1((100 * sumCont) / sumAll) : 0,
    peakFirstRequestInput: peakFirst,
    peakAllRequestsInput: peakAll,
  };
}

/**
 * Evaluates real WindowSync detail retention across a list of session-switch turn indices
 * using GatewayStorage(':memory:') + ConversationDay/WindowSync (NO fabricated dialogue).
 */
export function evaluateWindowSyncRetention(scenario, switchTurnIndices, syncProfile = SYNC_BUDGET_PROFILES.EXPERIMENT_8K) {
  const storage = new GatewayStorage(':memory:');
  const convDay = new ConversationDay(storage, {
    windowSync: { maxBytes: Math.max(8192, syncProfile.maxBudgetBytes) },
  });
  const switchSet = new Set(switchTurnIndices);
  const effectiveCap = Math.max(0, syncProfile.maxBudgetBytes - SYNC_HEADER_BYTES);

  let sidCounter = 1;
  let curSid = `onebot-private-${ANON_OWNER_QQ}-s${sidCounter}`;
  const markersBySid = new Map([[curSid, []]]);
  const seenInjectedBySid = new Map([[curSid, new Set()]]);

  let switchEvents = 0;
  let totalCandidateComplete = 0;
  let totalSelectedComplete = 0;
  let totalOmittedExchanges = 0;
  let totalUsedBytes = 0;
  let fallbackExcerpts = 0;
  let noticeEmittedCount = 0;
  let duplicateInjections = 0;
  let continueTurns = 0;
  let continueExtraBytes = 0;
  const perSwitch = [];

  try {
    for (let i = 0; i < scenario.turns.length; i++) {
      const t = scenario.turns[i];
      const isSwitch = i > 0 && switchSet.has(i);
      if (isSwitch) {
        sidCounter += 1;
        curSid = `onebot-private-${ANON_OWNER_QQ}-s${sidCounter}`;
        markersBySid.set(curSid, []);
        seenInjectedBySid.set(curSid, new Set());
      }

      const uTs = Math.floor(t.atMs / 1000);
      const bTs = Math.floor(t.endedAtMs / 1000);
      const uMarker = `U${String(i).padStart(3, '0')}`;
      const bMarker = `B${String(i).padStart(3, '0')}`;
      const uText = makeOpaqueScalarPayload(uMarker, t.userBytes);
      const bText = makeOpaqueScalarPayload(bMarker, t.botBytes);
      const traceId = `${ANON_CHAT_ID}/u-${i}`;

      const uRec = storage.recordMessage({
        chatType: 'private',
        chatId: ANON_CHAT_ID,
        userId: ANON_OWNER_QQ,
        nick: 'owner',
        isAdmin: true,
        isBot: false,
        triggered: true,
        messageId: `u-${i}`,
        ts: uTs,
        textSummary: uText.slice(0, 120),
        rawText: uText,
      });
      const uRow = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(uRec.seq);
      convDay.note(ANON_BOT_QQ, uRow, { targets: [], reply: '' }, false, {
        ownerQQs: [ANON_OWNER_QQ],
        sid: curSid,
        traceId,
      });

      const prep = convDay.windowSync.prepare({
        current: uRow,
        bot: ANON_BOT_QQ,
        sid: curSid,
        ownerQQs: [ANON_OWNER_QQ],
        now: t.atMs,
        maxBytes: effectiveCap,
        digestAvailable: true,
      });

      const ackSeqs = prep.items.filter((it) => it.ackable && it.seq !== null).map((it) => it.seq);
      const earliestSelectedSeq = ackSeqs.length ? Math.min(...ackSeqs) : 0;
      const rendered = prep.items.map((it) => it.text).join('\n');

      // Duplicate injection check within the same window
      const seenSet = seenInjectedBySid.get(curSid);
      for (let j = 0; j < i; j++) {
        const prevUM = `U${String(j).padStart(3, '0')}:`;
        if (rendered.includes(prevUM)) {
          if (seenSet.has(prevUM)) duplicateInjections += 1;
          seenSet.add(prevUM);
        }
      }

      convDay.windowSync.stage({
        traceId,
        bot: ANON_BOT_QQ,
        current: uRow,
        sid: curSid,
        windowInfo: prep.windowInfo,
        ackSeqs,
        stamp: uTs,
        omittedExchanges: prep.stats.omittedExchanges,
        earliestSelectedSeq,
      });
      convDay.windowSync.ack(traceId, { chatId: ANON_CHAT_ID, sid: curSid, seq: uRow.seq });

      if (isSwitch) {
        switchEvents += 1;
        totalCandidateComplete += prep.stats.candidateComplete;
        totalSelectedComplete += prep.stats.selectedComplete;
        totalOmittedExchanges += prep.stats.omittedExchanges;
        totalUsedBytes += prep.stats.usedBytes;
        if (prep.stats.fallbackExcerpt) fallbackExcerpts += 1;
        if (rendered.includes('[跨窗口提示]')) noticeEmittedCount += 1;
        perSwitch.push({
          turnIndex: i,
          sid: curSid,
          mode: prep.stats.mode,
          capBytes: prep.stats.capBytes,
          usedBytes: prep.stats.usedBytes,
          unseenBytesTotal: prep.stats.unseenBytesTotal,
          candidateComplete: prep.stats.candidateComplete,
          selectedComplete: prep.stats.selectedComplete,
          omittedExchanges: prep.stats.omittedExchanges,
          coveragePct: prep.stats.candidateComplete
            ? round1((100 * prep.stats.selectedComplete) / prep.stats.candidateComplete)
            : 100,
          estSyncTokens: Math.round(prep.stats.usedBytes / BYTES_PER_TOKEN_EST),
        });
      } else if (prep.stats.mode === 'continue_window') {
        continueTurns += 1;
        continueExtraBytes += prep.stats.usedBytes;
      }

      const bRec = storage.recordMessage({
        chatType: 'private',
        chatId: ANON_CHAT_ID,
        userId: ANON_BOT_QQ,
        nick: 'bot',
        isAdmin: false,
        isBot: true,
        triggered: false,
        messageId: `b-${i}`,
        ts: bTs,
        textSummary: bText.slice(0, 120),
        rawText: bText,
      });
      const bRow = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(bRec.seq);
      convDay.note(ANON_BOT_QQ, bRow, {}, true, {
        ownerQQs: [ANON_OWNER_QQ],
        sid: curSid,
        traceId,
      });
      convDay.markSeen(ANON_BOT_QQ, ANON_CHAT_ID, curSid, bRow.seq, bTs, { ownerQQs: [ANON_OWNER_QQ] });
      markersBySid.get(curSid).push({ uMarker, bMarker });
    }
  } finally {
    storage.close();
  }

  return {
    syncProfile: syncProfile.name,
    effectiveCapBytes: effectiveCap,
    switchEvents,
    totalCandidateComplete,
    totalSelectedComplete,
    totalOmittedExchanges,
    bridgeInjectionCoveragePct: totalCandidateComplete
      ? round1((100 * totalSelectedComplete) / totalCandidateComplete)
      : 100,
    avgSyncBytesPerSwitch: switchEvents ? Math.round(totalUsedBytes / switchEvents) : 0,
    avgSyncTokensPerSwitchEst: switchEvents ? Math.round((totalUsedBytes / switchEvents) / BYTES_PER_TOKEN_EST) : 0,
    continueTurns,
    continueExtraBytes,
    duplicateInjections,
    fallbackExcerpts,
    noticeEmittedCount,
    // Explicit semantic guard: bridge injection != LLM answer correctness
    answerCorrectnessStatus: 'UNVERIFIED_OFFLINE',
    perSwitch,
  };
}

/**
 * Runs the REAL PrivateWindowController (with in-memory GatewayStorage + simulated /new transport)
 * across a scalar scenario, simulating post_turn, periodic timer ticks, and pre_inbound triggers.
 */
export async function simulateControllerTrace(scenario, rawPrivateWindowCfg = {}, {
  syncProfile = SYNC_BUDGET_PROFILES.EXPERIMENT_8K,
  hostHonorsNew = true,
  simulateTimerTicks = true,
  timerIntervalMs = 30_000,
  maxTicksPerGap = 10,
} = {}) {
  const cfg = normalizePrivateWindowConfig(rawPrivateWindowCfg);
  const ctrl = new PrivateWindowController(cfg);
  const storage = new GatewayStorage(':memory:');
  const convDay = new ConversationDay(storage, {
    windowSync: { maxBytes: Math.max(8192, syncProfile.maxBudgetBytes) },
  });
  const effectiveCap = Math.max(0, syncProfile.maxBudgetBytes - SYNC_HEADER_BYTES);

  const recent = new Map();
  const sentNewEvents = [];
  const observedSids = new Set();
  const nowRef = { ms: scenario.turns[0]?.atMs || Date.now() };
  let sidCounter = 1;
  let curSid = `onebot-private-${ANON_OWNER_QQ}-s${sidCounter}`;
  let pendingNewSwitch = false;
  let pendingRotReason = '';
  let pendingRotTrigger = '';
  let pendingRotAtMs = 0;

  const fakeBridge = {
    now: () => nowRef.ms,
    ownerQQs: () => [ANON_OWNER_QQ],
    primary: { readyState: 1 },
    cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
    storage,
    control: {
      hasActiveTurn: () => false,
      recent,
    },
    trackedOutbound: new Map(),
    offlineBuffer: new Map(),
    queue: { hasActiveWork: () => false, hasPending: () => false, hasInFlight: () => false },
    logger: { info() {}, warn() {} },
    sendSyntheticPrivateNew(chatId, sid, reason) {
      sentNewEvents.push({ chatId, sid, reason, atMs: nowRef.ms });
      if (hostHonorsNew) {
        pendingNewSwitch = true;
        queueMicrotask(() => ctrl.onResetAck(chatId));
      }
      return true;
    },
  };

  let simCtx = scenario.baseInTokens;
  let sumFirst = 0;
  let sumCont = 0;
  let sumContBaseRepeat = 0;
  let sumContPayloadDelta = 0;
  let sumAll = 0;
  let sumOutput = 0;
  let peakFirst = 0;
  let peakAll = 0;
  const rotations = [];
  const switchTurnIndices = [];
  const msgRowsForP0Sim = [];
  const turnRowsForP0Sim = [];
  const rotationsByReason = {};

  const applyPendingSwitch = (turnIdx, atMs) => {
    if (!pendingNewSwitch) return 0;
    pendingNewSwitch = false;
    sidCounter += 1;
    curSid = `onebot-private-${ANON_OWNER_QQ}-s${sidCounter}`;
    switchTurnIndices.push(turnIdx);
    rotations.push({
      turnIndex: turnIdx,
      rotatedAtMs: pendingRotAtMs || atMs,
      effectiveAtTurnMs: atMs,
      newSid: curSid,
      reason: pendingRotReason,
      trigger: pendingRotTrigger,
    });
    rotationsByReason[pendingRotReason] = (rotationsByReason[pendingRotReason] || 0) + 1;
    return 1;
  };

  try {
    for (let i = 0; i < scenario.turns.length; i++) {
      const t = scenario.turns[i];

      // Simulate periodic timer ticks during idle gap before turn i
      if (i > 0 && simulateTimerTicks) {
        const prevEnd = scenario.turns[i - 1].endedAtMs;
        const gapMs = Math.max(0, t.atMs - prevEnd);
        const rawSteps = Math.floor(gapMs / timerIntervalMs);
        const stepCount = Math.min(maxTicksPerGap, rawSteps);
        if (stepCount > 0) {
          const stride = Math.max(timerIntervalMs, Math.floor(gapMs / stepCount));
          for (let s = 1; s <= stepCount; s++) {
            const tickMs = Math.min(t.atMs - 1, prevEnd + s * stride);
            if (tickMs <= prevEnd) continue;
            nowRef.ms = tickMs;
            const res = await ctrl.maybeRotate(fakeBridge, ANON_CHAT_ID, { trigger: 'timer', now: tickMs });
            if (res.action === 'observed' && res.sid) observedSids.add(res.sid);
            if (res.action === 'rotated') {
              pendingRotReason = res.reason;
              pendingRotTrigger = 'timer';
              pendingRotAtMs = tickMs;
            }
          }
        }
      }

      // pre_inbound check right as message i arrives
      nowRef.ms = t.atMs;
      const preRes = await ctrl.maybeRotate(fakeBridge, ANON_CHAT_ID, {
        trigger: 'pre_inbound',
        ignoreInboundQueue: true,
        now: t.atMs,
      });
      if (preRes.action === 'observed' && preRes.sid) observedSids.add(preRes.sid);
      if (preRes.action === 'rotated') {
        pendingRotReason = preRes.reason;
        pendingRotTrigger = 'pre_inbound';
        pendingRotAtMs = t.atMs;
      }

      const switchedNow = applyPendingSwitch(i, t.atMs);

      // Record user message & measure actual WindowSync delta bytes on this turn
      const uTs = Math.floor(t.atMs / 1000);
      const bTs = Math.floor(t.endedAtMs / 1000);
      const uText = makeOpaqueScalarPayload(`U${String(i).padStart(3, '0')}`, t.userBytes);
      const bText = makeOpaqueScalarPayload(`B${String(i).padStart(3, '0')}`, t.botBytes);
      const traceId = `${ANON_CHAT_ID}/t-${i}`;

      const uRec = storage.recordMessage({
        chatType: 'private',
        chatId: ANON_CHAT_ID,
        userId: ANON_OWNER_QQ,
        nick: 'owner',
        isAdmin: true,
        isBot: false,
        triggered: true,
        messageId: `t-u-${i}`,
        ts: uTs,
        textSummary: uText.slice(0, 120),
        rawText: uText,
      });
      const uRow = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(uRec.seq);
      convDay.note(ANON_BOT_QQ, uRow, { targets: [], reply: '' }, false, {
        ownerQQs: [ANON_OWNER_QQ],
        sid: curSid,
        traceId,
      });
      const prep = convDay.windowSync.prepare({
        current: uRow,
        bot: ANON_BOT_QQ,
        sid: curSid,
        ownerQQs: [ANON_OWNER_QQ],
        now: t.atMs,
        maxBytes: effectiveCap,
        digestAvailable: true,
      });
      const ackSeqs = prep.items.filter((it) => it.ackable && it.seq !== null).map((it) => it.seq);
      convDay.windowSync.stage({
        traceId,
        bot: ANON_BOT_QQ,
        current: uRow,
        sid: curSid,
        windowInfo: prep.windowInfo,
        ackSeqs,
        stamp: uTs,
        omittedExchanges: prep.stats.omittedExchanges,
        earliestSelectedSeq: ackSeqs.length ? Math.min(...ackSeqs) : 0,
      });
      convDay.windowSync.ack(traceId, { chatId: ANON_CHAT_ID, sid: curSid, seq: uRow.seq });

      const syncDeltaTokens = switchedNow ? Math.round(prep.stats.usedBytes / BYTES_PER_TOKEN_EST) : 0;

      // Compute simulated turn requests (preserve irreducible tool payload deltas)
      const origClass = classifyTurnRequests(t.requests, cfg.hardTokens);
      if (i === 0) {
        simCtx = origClass.firstRequestInput;
      } else if (switchedNow) {
        simCtx = scenario.baseInTokens + syncDeltaTokens;
      } else {
        simCtx += t.baseGrowth;
      }

      const simRequests = [{ input: simCtx, output: t.requests[0]?.output ?? 300, state: 'finished' }];
      for (let k = 1; k < t.requests.length; k++) {
        const origDelta = Math.max(0, t.requests[k].input - t.requests[0].input);
        simRequests.push({
          input: simCtx + origDelta,
          output: t.requests[k].output ?? 240,
          state: 'finished',
        });
      }

      const simClass = classifyTurnRequests(simRequests, cfg.hardTokens);
      sumFirst += simClass.firstRequestInput;
      sumCont += simClass.toolContinuationInput;
      sumContBaseRepeat += simClass.toolContinuationBaseRepeat;
      sumContPayloadDelta += simClass.toolContinuationPayloadDelta;
      sumAll += simClass.allRequestsInput;
      sumOutput += simClass.outputTokens;
      if (simClass.firstRequestInput > peakFirst) peakFirst = simClass.firstRequestInput;
      if (simClass.peakInput > peakAll) peakAll = simClass.peakInput;

      // Record bot reply
      const bRec = storage.recordMessage({
        chatType: 'private',
        chatId: ANON_CHAT_ID,
        userId: ANON_BOT_QQ,
        nick: 'bot',
        isAdmin: false,
        isBot: true,
        triggered: false,
        messageId: `t-b-${i}`,
        ts: bTs,
        textSummary: bText.slice(0, 120),
        rawText: bText,
      });
      const bRow = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(bRec.seq);
      convDay.note(ANON_BOT_QQ, bRow, {}, true, {
        ownerQQs: [ANON_OWNER_QQ],
        sid: curSid,
        traceId,
      });
      convDay.markSeen(ANON_BOT_QQ, ANON_CHAT_ID, curSid, bRow.seq, bTs, { ownerQQs: [ANON_OWNER_QQ] });

      msgRowsForP0Sim.push(
        { seq: uRow.seq, chat_id: ANON_CHAT_ID, is_bot: 0, ts: uTs, blen: Buffer.byteLength(uText, 'utf8') },
        { seq: bRow.seq, chat_id: ANON_CHAT_ID, is_bot: 1, ts: bTs, blen: Buffer.byteLength(bText, 'utf8') }
      );
      turnRowsForP0Sim.push({
        trace: traceId,
        chat: ANON_CHAT_ID,
        at: t.atMs,
        body: JSON.stringify({ sid: curSid, endedAt: t.endedAtMs, requests: t.requests }),
      });

      // Turn ends -> save into control.recent -> post_turn settle check
      recent.set(traceId, {
        trace: traceId,
        chat: ANON_CHAT_ID,
        mid: `t-u-${i}`,
        sid: curSid,
        at: t.atMs,
        ended: true,
        endedAt: t.endedAtMs,
        requests: simRequests,
        replies: [`t-b-${i}`],
      });

      const postTurnTs = t.endedAtMs + cfg.postTurnSettleMs;
      nowRef.ms = postTurnTs;
      const postRes = await ctrl.maybeRotate(fakeBridge, ANON_CHAT_ID, { trigger: 'post_turn', now: postTurnTs });
      if (postRes.action === 'observed' && postRes.sid) observedSids.add(postRes.sid);
      if (postRes.action === 'rotated') {
        pendingRotReason = postRes.reason;
        pendingRotTrigger = 'post_turn';
        pendingRotAtMs = postTurnTs;
      }
    }
  } finally {
    ctrl.dispose();
    storage.close();
  }

  // Thrashing metrics
  let maxRotationsPerHour = 0;
  for (let i = 0; i < sentNewEvents.length; i++) {
    let count = 1;
    for (let j = i + 1; j < sentNewEvents.length; j++) {
      if (sentNewEvents[j].atMs - sentNewEvents[i].atMs <= 3_600_000) count += 1;
    }
    if (count > maxRotationsPerHour) maxRotationsPerHour = count;
  }
  let backToBackRotationCount = 0;
  for (let i = 1; i < switchTurnIndices.length; i++) {
    if (switchTurnIndices[i] === switchTurnIndices[i - 1] + 1) backToBackRotationCount += 1;
  }
  const sentSidCounts = new Map();
  for (const ev of sentNewEvents) {
    sentSidCounts.set(ev.sid, (sentSidCounts.get(ev.sid) || 0) + 1);
  }
  const duplicateSidRotationCount = [...sentSidCounts.values()].filter((n) => n > 1).reduce((s, n) => s + (n - 1), 0);

  // Cross-check with existing qa/p0-sim/simulate-window-metrics.mjs
  const p0SwitchPointsMs = rotations.map((r) => r.effectiveAtTurnMs);
  const p0SwitchReplay = analyzeSwitchReplay(msgRowsForP0Sim, p0SwitchPointsMs);
  const p0CostModel = analyzeRotationAndCost(turnRowsForP0Sim, msgRowsForP0Sim, {
    mediumTokens: cfg.mediumTokens,
    mediumIdleMin: cfg.mediumIdleMs / 60_000,
    highTokens: cfg.highTokens,
    highIdleMin: cfg.highIdleMs / 60_000,
    hardTokens: cfg.hardTokens,
    syncCapBytes: effectiveCap,
  });

  // Real WindowSync detail retention on the exact same switch turns
  const windowSyncRetention = evaluateWindowSyncRetention(scenario, switchTurnIndices, syncProfile);

  return {
    dataOrigin: scenario.dataOrigin,
    scenarioId: scenario.id,
    mode: cfg.mode,
    config: cfg,
    syncProfile: syncProfile.name,
    controllerStats: {
      evaluated: ctrl.stats.evaluated,
      observedDecisions: ctrl.stats.observed,
      uniqueObservedSids: observedSids.size,
      sentNewCount: sentNewEvents.length,
      effectiveSwitchCount: rotations.length,
      rotationsByReason,
      blockedByReason: { ...ctrl.stats.blockedByReason },
    },
    tokens: {
      turns: scenario.turns.length,
      firstRequestInputSum: sumFirst,
      toolContinuationInputSum: sumCont,
      toolContinuationBaseRepeatSum: sumContBaseRepeat,
      toolContinuationPayloadDeltaSum: sumContPayloadDelta,
      allRequestsInputSum: sumAll,
      outputTokensSum: sumOutput,
      peakFirstRequestInput: peakFirst,
      peakAllRequestsInput: peakAll,
    },
    thrash: {
      maxRotationsPerHour,
      backToBackRotationCount,
      duplicateSidRotationCount,
      sentNewEvents,
    },
    rotations,
    windowSyncRetention,
    p0SimCrossCheck: {
      switchReplayAggregate: p0SwitchReplay.aggregate,
      rotationCount: p0CostModel.simulation?.rotationCount ?? 0,
      firstStepSavedPct: p0CostModel.simulation?.firstStepSavedPct ?? 0,
      allReqsSavedPct: p0CostModel.simulation?.allReqsSavedPct ?? 0,
      simPeakTokens: p0CostModel.simulation?.simPeakTokens ?? 0,
    },
  };
}

/**
 * Reuses qa/cache-cost/cost.mjs compare() across anonymous sensitivity profiles.
 * Models:
 *   - Cold-idle rotations (medium/high idle >= 10m): assume cache already expired in both before & after.
 *   - Hot hard-limit rotations (post_turn >= 60K): rotation turn's first request loses prefix cache (cached = 0),
 *     while subsequent requests and non-rotation turns assume `assumedHitRatio`.
 */
export function evaluateCacheSensitivity(observeResult, activeResult, {
  assumedHitRatio = 0.67,
  rateProfiles = ANON_RATE_PROFILES,
} = {}) {
  const beforeAll = observeResult.tokens.allRequestsInputSum;
  const afterAll = activeResult.tokens.allRequestsInputSum;
  const output = observeResult.tokens.outputTokensSum;

  // Estimate cache-bust input tokens on hot rotations (hard post_turn rotations bust active prefix cache on next turn's first request)
  const hotRotations = activeResult.rotations.filter((r) => r.reason === 'post_turn_hard_limit').length;
  const avgTurnFirstAfter = Math.round(activeResult.tokens.firstRequestInputSum / Math.max(1, activeResult.tokens.turns));
  const hotBustTokens = Math.min(afterAll, hotRotations * avgTurnFirstAfter);

  const beforeCached = Math.round(beforeAll * assumedHitRatio);
  const afterCacheable = Math.max(0, afterAll - hotBustTokens);
  const afterCached = Math.round(afterCacheable * assumedHitRatio);

  const beforeUsage = { input: beforeAll, cached: beforeCached, output };
  const afterUsage = { input: afterAll, cached: afterCached, output };

  const matrix = rateProfiles.map((rp) => {
    const res = compareCacheCost(beforeUsage, afterUsage, rp.rates);
    const savedPct = res.beforeUsd > 0 ? round1((100 * res.savedUsd) / res.beforeUsd) : 0;
    return {
      profileId: rp.id,
      label: rp.label,
      rates: rp.rates,
      beforeUsd: Number(res.beforeUsd.toFixed(6)),
      afterUsd: Number(res.afterUsd.toFixed(6)),
      savedUsd: Number(res.savedUsd.toFixed(6)),
      savedPct,
    };
  });

  // Single-turn immediate break-even check under BOTH average hit ratio and 90% hot-cache streak (like qa/cache-cost/cases.json)
  const makeSingleTurnBreakEven = (hitRatio) => {
    const before1 = { input: 65_000, cached: Math.round(65_000 * hitRatio), output: 300 };
    const after1 = { input: 14_500, cached: 0, output: 300 };
    const afterSteady = { input: 16_500, cached: Math.round(16_500 * hitRatio), output: 300 };
    return rateProfiles.map((rp) => {
      const turn1 = compareCacheCost(before1, after1, rp.rates);
      const steady = compareCacheCost(before1, afterSteady, rp.rates);
      const breakEvenTurns = turn1.savedUsd >= 0
        ? 1
        : (steady.savedUsd > 0 ? 1 + Math.ceil((-turn1.savedUsd) / steady.savedUsd) : null);
      return {
        profileId: rp.id,
        hitRatio,
        turn1SavedUsd: Number(turn1.savedUsd.toFixed(6)),
        steadyTurnSavedUsd: Number(steady.savedUsd.toFixed(6)),
        netPositiveImmediately: turn1.savedUsd > 0,
        breakEvenTurns,
      };
    });
  };

  return {
    dataOrigin: 'anonymous_scalar_sensitivity',
    assumedHitRatio,
    hotRotations,
    hotBustTokens,
    beforeUsage,
    afterUsage,
    matrix,
    singleTurnAtObservedHit: makeSingleTurnBreakEven(assumedHitRatio),
    singleTurnAtHotCache90: makeSingleTurnBreakEven(0.9),
  };
}

/**
 * Reproduces and checks all 5 thrashing / repeated-switch stress cases directly on PrivateWindowController.
 */
export async function runThrashingAuditSuite() {
  const results = {};

  // 1. Observe mode repeated trigger hits on the same sid (timer + post_turn + pre_inbound)
  {
    const ctrl = new PrivateWindowController({ enabled: true, mode: 'observe', hardTokens: 60_000, postTurnSettleMs: 1_500 });
    const tEnd = 1_700_000_000_000;
    const recent = new Map([['t1', {
      trace: 't1', chat: ANON_CHAT_ID, sid: 'sid-obs-1', at: tEnd - 5_000, ended: true, endedAt: tEnd,
      requests: [{ input: 68_000, state: 'finished' }],
    }]]);
    let sent = 0;
    const bridge = {
      now: () => tEnd + 10_000,
      ownerQQs: () => [ANON_OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
      control: { hasActiveTurn: () => false, recent },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue: { hasActiveWork: () => false },
      logger: { info() {}, warn() {} },
      sendSyntheticPrivateNew: () => { sent += 1; return true; },
    };
    for (let k = 0; k < 5; k++) {
      await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'timer', now: tEnd + 5_000 + k * 30_000 });
    }
    ctrl.dispose();
    results.observeRepeatHits = {
      sameSidEvaluations: 5,
      observedCount: ctrl.stats.observed,
      sentNewCount: sent,
      finding: 'observe does not mark sid rotated; stats.observed counts trigger hits, not unique rotations',
    };
  }

  // 2. Active mode: host ignores /new and keeps same sid -> already_rotated prevents infinite loop
  {
    const storage = new GatewayStorage(':memory:');
    const ctrl = new PrivateWindowController({ enabled: true, mode: 'active', hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500 });
    const tEnd = 1_700_000_100_000;
    const recent = new Map([['t1', {
      trace: 't1', chat: ANON_CHAT_ID, sid: 'sid-stuck-1', at: tEnd - 5_000, ended: true, endedAt: tEnd,
      requests: [{ input: 68_000, state: 'finished' }],
    }]]);
    let sent = 0;
    const bridge = {
      now: () => tEnd + 5_000,
      ownerQQs: () => [ANON_OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
      storage,
      control: { hasActiveTurn: () => false, recent },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue: { hasActiveWork: () => false },
      logger: { info() {}, warn() {} },
      sendSyntheticPrivateNew: () => { sent += 1; return true; },
    };
    const r1 = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'post_turn', now: tEnd + 2_000 });
    const r2 = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'timer', now: tEnd + 120_000 });
    const r3 = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'pre_inbound', ignoreInboundQueue: true, now: tEnd + 300_000 });
    ctrl.dispose();
    storage.close();
    results.hostIgnoresNewStaleSid = {
      firstAction: r1.action,
      secondBlockReason: r2.blockReason,
      thirdBlockReason: r3.blockReason,
      sentNewCount: sent,
      infiniteLoopPrevented: sent === 1 && r2.blockReason === 'already_rotated' && r3.blockReason === 'already_rotated',
    };
  }

  // 3. 24h rotatedSidTtlMs expiry on completely idle chat -> spurious re-trigger on same stale turn!
  {
    const storage = new GatewayStorage(':memory:');
    const ttlMs = 24 * 60 * 60_000;
    const ctrl = new PrivateWindowController({
      enabled: true, mode: 'active', hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500, rotatedSidTtlMs: ttlMs,
    });
    const tEnd = 1_700_000_200_000;
    const recent = new Map([['t-idle', {
      trace: 't-idle', chat: ANON_CHAT_ID, sid: 'sid-idle-24h', at: tEnd - 5_000, ended: true, endedAt: tEnd,
      requests: [{ input: 68_000, state: 'finished' }],
    }]]);
    let sent = 0;
    const bridge = {
      now: () => tEnd + 2_000,
      ownerQQs: () => [ANON_OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
      storage,
      control: { hasActiveTurn: () => false, recent },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue: { hasActiveWork: () => false },
      logger: { info() {}, warn() {} },
      sendSyntheticPrivateNew: () => { sent += 1; return true; },
    };
    const r1 = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'post_turn', now: tEnd + 2_000 });
    const rBeforeTtl = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'timer', now: tEnd + 2_000 + ttlMs - 1_000 });
    const rAfterTtl = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'timer', now: tEnd + 2_000 + ttlMs + 30_000 });
    ctrl.dispose();
    storage.close();
    results.idle24hTtlRetrigger = {
      firstAction: r1.action,
      beforeTtlBlockReason: rBeforeTtl.blockReason,
      afterTtlAction: rAfterTtl.action,
      sentNewCountForZeroNewMessages: sent,
      spuriousRetriggerReproduced: sent === 2 && rAfterTtl.action === 'rotated',
    };
  }

  // 4. Low threshold / high base (e.g. hardTokens <= baseIn + syncDelta) with new sid per turn -> thrashing!
  {
    const storage = new GatewayStorage(':memory:');
    const ctrl = new PrivateWindowController({
      enabled: true, mode: 'active', mediumTokens: 12_000, highTokens: 14_000, hardTokens: 15_000, cooldownMs: 60_000, postTurnSettleMs: 1_500,
    });
    const recent = new Map();
    let sent = 0;
    const bridge = {
      now: () => 0,
      ownerQQs: () => [ANON_OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
      storage,
      control: { hasActiveTurn: () => false, recent },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue: { hasActiveWork: () => false },
      logger: { info() {}, warn() {} },
      sendSyntheticPrivateNew: () => { sent += 1; return true; },
    };
    const baseT = 1_700_000_500_000;
    for (let i = 0; i < 6; i++) {
      const tEnd = baseT + i * 120_000; // 2 min apart (> 60s cooldown)
      recent.set(`t-${i}`, {
        trace: `t-${i}`, chat: ANON_CHAT_ID, sid: `sid-new-${i}`, at: tEnd - 5_000, ended: true, endedAt: tEnd,
        requests: [{ input: 15_200, state: 'finished' }],
      });
      await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'post_turn', now: tEnd + 2_000 });
    }
    ctrl.dispose();
    storage.close();
    results.lowThresholdEveryTurnThrash = {
      turns: 6,
      sentNewCount: sent,
      thrashDetected: sent === 6,
      finding: 'no maxRotationsPerHour cap; if hardTokens <= post-switch input (~11K + syncDelta), every turn > cooldownMs rotates',
    };
  }

  // 5. pre_inbound ack timeout (fail-open) + send_failed retry without lock
  {
    const storage = new GatewayStorage(':memory:');
    const ctrl = new PrivateWindowController({
      enabled: true, mode: 'active', hardTokens: 60_000, cooldownMs: 60_000, postTurnSettleMs: 1_500, preInboundWaitMs: 25,
    });
    const tEnd = 1_700_000_900_000;
    const recent = new Map([['t1', {
      trace: 't1', chat: ANON_CHAT_ID, sid: 'sid-ack-1', at: tEnd - 5_000, ended: true, endedAt: tEnd,
      requests: [{ input: 66_000, state: 'finished' }],
    }]]);
    let failOnce = true;
    let sent = 0;
    const bridge = {
      now: () => tEnd + 5_000,
      ownerQQs: () => [ANON_OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [ANON_OWNER_QQ] } },
      storage,
      control: { hasActiveTurn: () => false, recent },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue: { hasActiveWork: () => false },
      logger: { info() {}, warn() {} },
      sendSyntheticPrivateNew: () => {
        if (failOnce) { failOnce = false; return false; }
        sent += 1;
        return true;
      },
    };
    const rFail = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'pre_inbound', ignoreInboundQueue: true, now: tEnd + 5_000 });
    // Keep event loop alive past preInboundWaitMs (25ms) because waitForAck calls timer.unref()
    const keepAlive = setTimeout(() => {}, 100);
    let rOk;
    try {
      rOk = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'pre_inbound', ignoreInboundQueue: true, now: tEnd + 6_000 });
    } finally {
      clearTimeout(keepAlive);
    }
    const rDup = await ctrl.maybeRotate(bridge, ANON_CHAT_ID, { trigger: 'pre_inbound', ignoreInboundQueue: true, now: tEnd + 7_000 });
    ctrl.dispose();
    storage.close();
    results.preInboundAckAndRetry = {
      firstAttemptBlockReason: rFail.blockReason,
      retryAction: rOk.action,
      retryAcked: rOk.acked,
      followUpBlockReason: rDup.blockReason,
      sentNewCount: sent,
      noDoubleSendAfterTimeout: sent === 1 && rOk.acked === false && rDup.blockReason === 'already_rotated',
    };
  }

  return results;
}

/**
 * Compares a matrix of policies on a given scalar scenario, computing deltas vs observe baseline.
 */
export async function comparePolicyMatrix(scenario, policies) {
  const runs = [];
  for (const p of policies) {
    const res = await simulateControllerTrace(scenario, p.privateWindow, { syncProfile: p.syncProfile });
    runs.push({ id: p.id, label: p.label, result: res });
  }
  const baseline = runs.find((r) => r.result.mode === 'observe')?.result || runs[0].result;
  const rows = runs.map(({ id, label, result }) => {
    const firstSavedPct = baseline.tokens.firstRequestInputSum
      ? round1((100 * (baseline.tokens.firstRequestInputSum - result.tokens.firstRequestInputSum)) / baseline.tokens.firstRequestInputSum)
      : 0;
    const contSavedPct = baseline.tokens.toolContinuationInputSum
      ? round1((100 * (baseline.tokens.toolContinuationInputSum - result.tokens.toolContinuationInputSum)) / baseline.tokens.toolContinuationInputSum)
      : 0;
    const allSavedPct = baseline.tokens.allRequestsInputSum
      ? round1((100 * (baseline.tokens.allRequestsInputSum - result.tokens.allRequestsInputSum)) / baseline.tokens.allRequestsInputSum)
      : 0;
    return {
      id,
      label,
      mode: result.mode,
      syncProfile: result.syncProfile,
      observedDecisions: result.controllerStats.observedDecisions,
      uniqueObservedSids: result.controllerStats.uniqueObservedSids,
      rotations: result.controllerStats.effectiveSwitchCount,
      rotationsByReason: result.controllerStats.rotationsByReason,
      firstRequestInputSum: result.tokens.firstRequestInputSum,
      toolContinuationInputSum: result.tokens.toolContinuationInputSum,
      allRequestsInputSum: result.tokens.allRequestsInputSum,
      peakFirstRequestInput: result.tokens.peakFirstRequestInput,
      peakAllRequestsInput: result.tokens.peakAllRequestsInput,
      firstSavedPct,
      contSavedPct,
      allSavedPct,
      maxRotationsPerHour: result.thrash.maxRotationsPerHour,
      backToBackRotationCount: result.thrash.backToBackRotationCount,
      bridgeInjectionCoveragePct: result.windowSyncRetention.bridgeInjectionCoveragePct,
      omittedExchanges: result.windowSyncRetention.totalOmittedExchanges,
      avgSyncBytesPerSwitch: result.windowSyncRetention.avgSyncBytesPerSwitch,
      duplicateInjections: result.windowSyncRetention.duplicateInjections,
      answerCorrectnessStatus: result.windowSyncRetention.answerCorrectnessStatus,
      p0SimAllReqsSavedPct: result.p0SimCrossCheck.allReqsSavedPct,
    };
  });
  return { scenarioId: scenario.id, dataOrigin: scenario.dataOrigin, baselineId: runs[0].id, rows, runs };
}

/**
 * Programmatic go/no-go enablement gate checker for transitioning production from `observe` -> `active`.
 */
export function evaluateEnablementGates({
  postSwitchBaseTokens = 11_000,
  syncBudgetTokensEst = 3_700,
  mediumTokens = 25_000,
  hardTokens = 60_000,
  windowSyncEnabled = false,
  maxRotationsPerHour = 0,
  duplicateSidRotations = 0,
  liveHumanAnswerSampleCount = 2,
  liveHumanAnswerPassCount = 1,
  liveSyntheticNewVerified = false,
  idle24hRetriggerGuarded = false,
} = {}) {
  const postSwitchCeiling = postSwitchBaseTokens + syncBudgetTokensEst;
  const gates = [
    {
      id: 'threshold_headroom',
      status: mediumTokens >= postSwitchCeiling + 8_000 && hardTokens >= postSwitchCeiling * 2 ? 'pass' : 'block',
      detail: `postSwitchBase(${postSwitchBaseTokens})+syncEst(${syncBudgetTokensEst})=${postSwitchCeiling}; medium=${mediumTokens}, hard=${hardTokens}`,
    },
    {
      id: 'no_thrashing_offline',
      status: maxRotationsPerHour <= 2 && duplicateSidRotations === 0 ? 'pass' : 'block',
      detail: `maxRotationsPerHour=${maxRotationsPerHour}, duplicateSidRotations=${duplicateSidRotations}`,
    },
    {
      id: 'window_sync_budget_paired',
      status: windowSyncEnabled ? 'pass' : 'warn',
      detail: windowSyncEnabled
        ? 'windowSync expanded budget enabled (4K/8K) to protect cross-window detail retention'
        : 'PROD_DEFAULT 1946B leaves high unread omission on rotation; pair with windowSync 4K/8K before active',
    },
    {
      id: 'idle_24h_retrigger_guard',
      status: idle24hRetriggerGuarded ? 'pass' : 'warn',
      detail: idle24hRetriggerGuarded
        ? '24h TTL idle re-trigger guarded'
        : 'rotatedSidTtlMs=24h can re-send /new on an idle unchanged turn if control.recent still retains it',
    },
    {
      id: 'live_synthetic_new_e2e',
      status: liveSyntheticNewVerified ? 'pass' : 'block',
      detail: liveSyntheticNewVerified
        ? 'real host /new equivalence verified'
        : 'UNVERIFIED: gateway synthetic /new vs real host session creation & ack race not yet verified live',
    },
    {
      id: 'live_answer_correctness_sample',
      status: liveHumanAnswerSampleCount >= 10 && liveHumanAnswerPassCount / Math.max(1, liveHumanAnswerSampleCount) >= 0.9 ? 'pass' : 'block',
      detail: `live answer sample n=${liveHumanAnswerSampleCount} (pass=${liveHumanAnswerPassCount}); injection presence != answer correctness`,
    },
  ];

  const blocked = gates.filter((g) => g.status === 'block');
  const warnings = gates.filter((g) => g.status === 'warn');
  return {
    readyForImmediateProdActive: blocked.length === 0,
    blockedIds: blocked.map((g) => g.id),
    warningIds: warnings.map((g) => g.id),
    gates,
  };
}
