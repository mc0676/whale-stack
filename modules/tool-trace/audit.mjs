import {
  TOOL_STATES,
  UNKNOWN_TOOL_NAME,
  DEFAULT_TIMEOUT_MS,
  OBSERVED_NAMES,
  UNOBSERVABLE_TOOL_SOURCES,
} from './constants.mjs';
import { createToolTrace } from './trace.mjs';
import { isValidTs } from './sanitize.mjs';

const VALID_STATE_SET = new Set(Object.values(TOOL_STATES));
const SAFE_SLOW_MS_DEFAULT = 5000;

function positiveFinite(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function buildLatencySummary(records, slowMs) {
  const durations = [];
  let missingDurationCount = 0;
  let negativeDurationCount = 0;
  const slowCalls = [];
  const byToolMap = new Map();

  for (const r of records) {
    const name = typeof r.name === 'string' && r.name ? r.name : UNKNOWN_TOOL_NAME;
    const state = VALID_STATE_SET.has(r.state) ? r.state : 'unknown';
    let bucket = byToolMap.get(name);
    if (!bucket) {
      bucket = {
        name,
        calls: 0,
        ok: 0,
        error: 0,
        timeout: 0,
        cancelled: 0,
        blocked: 0,
        unobservable: 0,
        unknown: 0,
        explicitRetries: 0,
        slowCount: 0,
        durations: [],
      };
      byToolMap.set(name, bucket);
    }
    bucket.calls += 1;
    bucket[state] = (bucket[state] ?? 0) + 1;
    if (r.retryOf !== null && r.retryOf !== undefined) bucket.explicitRetries += 1;

    if (isValidTs(r.startedAt) && isValidTs(r.finishedAt)) {
      const diff = r.finishedAt - r.startedAt;
      if (diff < 0) {
        negativeDurationCount += 1;
        missingDurationCount += 1;
      } else {
        durations.push(diff);
        bucket.durations.push(diff);
        if (diff >= slowMs) {
          bucket.slowCount += 1;
          slowCalls.push({
            id: r.id ?? null,
            turnId: r.turnId ?? null,
            name,
            state,
            durationMs: diff,
          });
        }
      }
    } else {
      missingDurationCount += 1;
    }
  }

  durations.sort((a, b) => a - b);
  slowCalls.sort((a, b) => b.durationMs - a.durationMs);

  const byTool = Array.from(byToolMap.values())
    .map((b) => {
      b.durations.sort((x, y) => x - y);
      return {
        name: b.name,
        calls: b.calls,
        ok: b.ok,
        error: b.error,
        timeout: b.timeout,
        cancelled: b.cancelled,
        blocked: b.blocked,
        unobservable: b.unobservable,
        unknown: b.unknown,
        explicitRetries: b.explicitRetries,
        slowCount: b.slowCount,
        validDurationCount: b.durations.length,
        p50Ms: percentile(b.durations, 50),
        p95Ms: percentile(b.durations, 95),
        maxMs: b.durations.length ? b.durations[b.durations.length - 1] : null,
      };
    })
    .sort((a, b) => b.calls - a.calls || (b.maxMs ?? -1) - (a.maxMs ?? -1) || a.name.localeCompare(b.name));

  return {
    slowThresholdMs: slowMs,
    validCount: durations.length,
    missingDurationCount,
    negativeDurationCount,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxMs: durations.length ? durations[durations.length - 1] : null,
    slowCount: slowCalls.length,
    slowCalls: slowCalls.slice(0, 10),
    byTool,
  };
}

function countSameTurnSameNameRepeats(records) {
  const seen = new Map();
  let repeats = 0;
  for (const r of records) {
    if (!r.turnId || r.retryOf !== null) continue;
    const key = `${r.turnId}\0${r.name}`;
    const prev = seen.get(key) ?? 0;
    if (prev > 0) repeats += 1;
    seen.set(key, prev + 1);
  }
  return repeats;
}

/**
 * Replay abstract tool lifecycle events through createToolTrace and report
 * scalar-only integrity, latency, retry, and failure metrics.
 */
export function auditToolEvents(events, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const allowedNames = opts.allowedNames ?? OBSERVED_NAMES;
  const timeoutMs = positiveFinite(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const slowMs = positiveFinite(opts.slowMs, SAFE_SLOW_MS_DEFAULT);

  let clock = 0;
  const emitted = [];
  const startOrder = [];
  const finishOrder = [];

  const trace = createToolTrace({
    allowedNames,
    timeoutMs,
    now: () => clock,
    emit: (rec) => {
      emitted.push(rec);
      finishOrder.push(rec.id);
    },
  });

  if (Array.isArray(events)) {
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (isValidTs(ev.ts)) clock = ev.ts;
      if (ev.kind === 'start') {
        const res = trace.start({
          id: ev.id,
          turnId: ev.turnId,
          name: ev.name,
          retryOf: ev.retryOf,
          startedAt: isValidTs(ev.startedAt) ? ev.startedAt : undefined,
        });
        if (res.accepted) startOrder.push(res.id);
      } else if (ev.kind === 'finish') {
        trace.finish({
          id: ev.id,
          state: ev.state,
          errorKind: ev.errorKind,
          error: ev.error,
          ...(Object.hasOwn(ev, 'finishedAt') ? { finishedAt: ev.finishedAt } : {}),
        });
      } else if (ev.kind === 'cancelTurn') {
        trace.cancelTurn(ev.turnId);
      } else if (ev.kind === 'sweep') {
        trace.sweep();
      } else if (ev.kind === 'close') {
        trace.close();
      }
    }
  }

  const st = trace.stats();
  const startRank = new Map(startOrder.map((id, idx) => [id, idx]));
  let maxStartRank = -1;
  let outOfOrderCompletions = 0;
  for (const id of finishOrder) {
    const rank = startRank.get(id);
    if (rank === undefined) continue;
    if (rank < maxStartRank) outOfOrderCompletions += 1;
    else maxStartRank = rank;
  }

  const stateCounts = { ok: 0, error: 0, timeout: 0, cancelled: 0, blocked: 0, unobservable: 0 };
  let unknownToolCount = 0;
  let explicitRetries = 0;
  for (const r of emitted) {
    if (Object.hasOwn(stateCounts, r.state)) stateCounts[r.state] += 1;
    if (r.name === UNKNOWN_TOOL_NAME) unknownToolCount += 1;
    if (r.retryOf !== null) explicitRetries += 1;
  }

  const sameTurnSameNameRepeats = countSameTurnSameNameRepeats(emitted);
  const latency = buildLatencySummary(emitted, slowMs);
  trace.close();

  return {
    source: 'abstract_events',
    neverInferFromDirectory: true,
    lifecycle: {
      started: st.started,
      emitted: st.emitted,
      dropped: st.dropped,
      ok: stateCounts.ok,
      error: stateCounts.error,
      timeout: stateCounts.timeout,
      cancelled: stateCounts.cancelled,
      blocked: stateCounts.blocked,
      unobservable: stateCounts.unobservable,
      unclosedPending: st.pending,
    },
    integrity: {
      duplicateStarts: st.duplicateStarts,
      duplicateFinishes: st.duplicateFinishes,
      unknownFinishes: st.unknownFinishes,
      clockSkewFinishes: st.clockSkewFinishes,
      outOfOrderCompletions,
      unknownToolCount,
      emitErrors: st.emitErrors,
    },
    retries: {
      explicitRetries,
      sameTurnSameNameRepeats,
      notInferredAsRetry: true,
      retryInferencePolicy: 'explicit_retryOf_only',
    },
    latency,
    failureBreakdown: {
      error: stateCounts.error,
      timeout: stateCounts.timeout,
      cancelled: stateCounts.cancelled,
      blocked: stateCounts.blocked,
      unobservable: stateCounts.unobservable,
    },
    unobservableGaps: UNOBSERVABLE_TOOL_SOURCES,
  };
}

/**
 * Audit a health-history / health-observer snapshot strictly from observed
 * turns, hh_tool_checks audits, and hh_tools rows.
 */
export function auditToolSnapshot(snapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const slowMs = positiveFinite(opts.slowMs, SAFE_SLOW_MS_DEFAULT);
  const rawTurns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
  const rawTools = Array.isArray(snapshot?.tools) ? snapshot.tools : [];

  const turnMap = new Map();
  const callsByTurn = new Map();
  let windowMismatchTurns = 0;

  for (const t of rawTurns) {
    if (!t || typeof t.id !== 'string' || !t.id) continue;
    turnMap.set(t.id, t);
    callsByTurn.set(t.id, []);
    if (isValidTs(t.at) && isValidTs(t.endedAt) && t.endedAt < t.at) {
      windowMismatchTurns += 1;
    }
  }

  const seenCallIds = new Set();
  const uniqueTools = [];
  let duplicateCallIds = 0;
  let orphanMissingTurnId = 0;
  let orphanOutsideTurnWindow = 0;
  let unknownToolCalls = 0;
  let missingFinishedAt = 0;
  let negativeDuration = 0;
  let explicitRetries = 0;
  const failureBreakdown = {
    ok: 0,
    error: 0,
    timeout: 0,
    cancelled: 0,
    blocked: 0,
    unobservable: 0,
    unknown: 0,
  };

  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object') continue;
    const callId = typeof raw.id === 'string' && raw.id ? raw.id : null;
    if (callId) {
      if (seenCallIds.has(callId)) {
        duplicateCallIds += 1;
        continue;
      }
      seenCallIds.add(callId);
    }

    const turnId = typeof raw.turnId === 'string' && raw.turnId ? raw.turnId : null;
    const name = typeof raw.name === 'string' && raw.name ? raw.name : UNKNOWN_TOOL_NAME;
    const state = VALID_STATE_SET.has(raw.state) ? raw.state : 'unknown';
    const startedAt = isValidTs(raw.startedAt) ? raw.startedAt : null;
    const finishedAt = isValidTs(raw.finishedAt) ? raw.finishedAt : null;
    const retryOf = typeof raw.retryOf === 'string' && raw.retryOf && raw.retryOf !== callId
      ? raw.retryOf
      : null;

    if (name === UNKNOWN_TOOL_NAME) unknownToolCalls += 1;
    if (finishedAt === null) missingFinishedAt += 1;
    if (startedAt !== null && finishedAt !== null && finishedAt < startedAt) negativeDuration += 1;
    if (retryOf !== null) explicitRetries += 1;
    failureBreakdown[state] = (failureBreakdown[state] ?? 0) + 1;

    const linkedTurn = turnId ? turnMap.get(turnId) ?? null : null;
    if (!linkedTurn) {
      orphanMissingTurnId += 1;
    } else {
      callsByTurn.get(turnId).push(raw);
      if (
        startedAt !== null
        && isValidTs(linkedTurn.at)
        && (startedAt < linkedTurn.at - 2000 || (isValidTs(linkedTurn.endedAt) && startedAt > linkedTurn.endedAt + 1000))
      ) {
        orphanOutsideTurnWindow += 1;
      }
    }

    uniqueTools.push({
      id: callId,
      turnId,
      name,
      state,
      startedAt,
      finishedAt,
      retryOf,
    });
  }

  let checked = 0;
  let unchecked = 0;
  let checkedZeroTools = 0;
  let checkedWithTools = 0;
  let checkedWithIssues = 0;
  let expected = 0;
  let matched = 0;
  let noResult = 0;
  let resultOnly = 0;
  let notObservedByListener = 0;
  let extraPersisted = 0;

  for (const t of turnMap.values()) {
    const a = t.audit;
    if (!a || typeof a !== 'object') {
      unchecked += 1;
      continue;
    }
    checked += 1;
    const exp = nonNegInt(a.expected);
    const mat = nonNegInt(a.matched);
    const noRes = nonNegInt(a.noResult);
    const resOnly = nonNegInt(a.resultOnly);
    const notObs = nonNegInt(a.notObserved);
    const persistedCount = callsByTurn.get(t.id)?.length ?? 0;

    expected += exp;
    matched += mat;
    noResult += noRes;
    resultOnly += resOnly;
    notObservedByListener += notObs;
    extraPersisted += Math.max(0, persistedCount - mat);

    if (exp === 0) checkedZeroTools += 1;
    else checkedWithTools += 1;

    if (exp !== mat || noRes > 0 || resOnly > 0 || persistedCount !== mat) {
      checkedWithIssues += 1;
    }
  }

  const missedTotal = Math.max(0, expected - matched);
  const observedNotPersisted = Math.max(0, missedTotal - notObservedByListener);
  const rate = expected > 0 ? matched / expected : null;
  const sameTurnSameNameRepeats = countSameTurnSameNameRepeats(uniqueTools);
  const latency = buildLatencySummary(uniqueTools, slowMs);

  return {
    source: 'health_snapshot',
    neverInferFromDirectory: true,
    toolsPresent: snapshot?.tools !== null && snapshot?.tools !== undefined,
    sampleSizeNote: 'Recorded call/turn counts reflect sample scale only; completeness requires hh_tool_checks denominator.',
    turns: {
      total: turnMap.size,
      checked,
      unchecked,
      checkedZeroTools,
      checkedWithTools,
      checkedWithIssues,
      windowMismatchTurns,
    },
    completeness: {
      denominator: expected,
      numerator: matched,
      rate,
      missedTotal,
      notObservedByListener,
      observedNotPersisted,
      noResult,
      resultOnly,
      extraPersisted,
      excludedUncheckedTurns: unchecked,
    },
    integrity: {
      orphanTotal: orphanMissingTurnId + orphanOutsideTurnWindow,
      orphanMissingTurnId,
      orphanOutsideTurnWindow,
      duplicateCallIds,
      unknownToolCalls,
      missingFinishedAt,
      negativeDuration,
    },
    retries: {
      explicitRetries,
      sameTurnSameNameRepeats,
      notInferredAsRetry: true,
      retryInferencePolicy: 'explicit_retryOf_only',
    },
    latency,
    failureBreakdown,
    unobservableGaps: UNOBSERVABLE_TOOL_SOURCES,
  };
}
