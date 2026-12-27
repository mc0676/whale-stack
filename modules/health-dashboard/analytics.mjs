import {
  isValidTs,
  toBeijingDay,
  computeDuration,
} from './time.mjs';

export const DEFAULT_SLOW_TOOL_MS = 5000;
export const OVER_60S_MS = 60_000;
export const OVER_120S_MS = 120_000;

export const TURN_CATEGORIES = [
  { key: 'replied', label: '正常回复', isFault: false, tone: 'teal' },
  { key: 'active_silence', label: '主动沉默', isFault: false, tone: 'blue' },
  { key: 'timeout_silence', label: '超时静默', isFault: false, tone: 'purple' },
  { key: 'cancelled', label: '已取消', isFault: false, tone: 'muted' },
  { key: 'unfinished', label: '未结束', isFault: false, tone: 'gold' },
  { key: 'abnormal_no_reply', label: '异常未回复', isFault: true, tone: 'coral' },
  { key: 'pending_audit', label: '缺关联待核', isFault: false, tone: 'gold' },
];

export const TURN_CATEGORY_MAP = Object.fromEntries(
  TURN_CATEGORIES.map((c) => [c.key, c]),
);

const SERVICE_OK = new Set(['ok', 'up', 'healthy', 'running', 'online', 'normal', '正常', '运行中']);
const SERVICE_DEGRADED = new Set(['degraded', 'warn', 'warning', 'slow', 'partial', '降级', '告警']);
const SERVICE_DOWN = new Set(['down', 'error', 'failed', 'offline', 'stopped', 'unhealthy', 'critical', '异常', '离线', '失败', '停机']);

const TURN_ACTIVE_SILENCE = new Set([
  'active_silence', 'active-silence', 'active_silent', 'silent', 'silence',
  'intentional_silence', 'ignored', 'skipped', '主动沉默',
]);
const TURN_TIMEOUT_SILENCE = new Set([
  'timeout_silence', 'timeout-silence', 'silent_timeout', 'timeout_silent',
  'idle_timeout', 'timeout', '等待超时', '超时静默',
]);
const TURN_CANCELLED = new Set([
  'cancelled', 'canceled', 'aborted', 'superseded',
  '已取消', '取消', '已被后续消息接替',
]);
const TURN_ABNORMAL = new Set([
  'abnormal_no_reply', 'abnormal-no-reply', 'failed', 'error', 'blocked',
  'send_failed', 'request_error', 'fault', 'exception',
  '请求失败', '发送失败', '已拦截', '请求异常', '异常未回复',
]);
const TURN_UNLINKED = new Set([
  'unlinked', 'missing_link', 'missing_correlation', 'uncorrelated',
  'pending_audit', 'pending-audit', 'needs_review',
  '结束 · 未关联出站', '未关联', '缺关联', '待核',
]);
const TURN_UNFINISHED = new Set([
  'unfinished', 'running', 'pending', 'in_progress', 'in-progress',
  'prepared', 'adopted', 'waiting', 'active', 'open',
  '未结束', '进行中', '已准备', '已采用',
]);
const TURN_REPLIED = new Set([
  'replied', 'ok', 'completed', 'finished', 'done', 'success', '已回复', '完成',
]);

const REQUEST_FAILED_STATES = new Set([
  'failed', 'error', 'blocked', 'interrupted', 'accounting-error', 'aborted', 'timeout',
]);

const TOOL_SUCCESS_STATES = new Set(['ok', 'success', 'succeeded', 'done', 'finished', 'completed', '成功', '完成']);
const TOOL_FAILED_STATES = new Set(['error', 'failed', 'fail', 'blocked', 'timeout', 'exception', '失败', '异常', '超时']);
const TOOL_CANCELLED_STATES = new Set(['cancelled', 'canceled', 'aborted', '已取消', '取消']);
const TOOL_UNFINISHED_STATES = new Set(['running', 'pending', 'in_progress', 'in-progress', 'unfinished', 'waiting', '进行中', '未结束']);

function cleanStr(v) {
  if (typeof v !== 'string') return '';
  return v.trim();
}

function normalizeId(v) {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function validNonNegNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function validNonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function statusKey(v) {
  if (typeof v !== 'string') return '';
  return v.trim().toLowerCase();
}

export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedValues.length) - 1;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, rank));
  return sortedValues[idx];
}

function analyzeCoverage(from, to, rawCoverage) {
  const hasFrom = isValidTs(from);
  const hasTo = isValidTs(to);
  const windowInverted = hasFrom && hasTo && to <= from;
  const windowValid = hasFrom && hasTo && to > from;
  const windowMs = windowValid ? to - from : null;

  if (!Array.isArray(rawCoverage)) {
    return {
      windowFrom: hasFrom ? from : null,
      windowTo: hasTo ? to : null,
      windowValid,
      windowInverted,
      windowMs,
      coverageKnown: false,
      coveredMs: null,
      gapMs: null,
      coverageRatio: null,
      mergedIntervals: [],
      gaps: [],
      timeline: [],
      invalidIntervals: [],
    };
  }

  const invalidIntervals = [];
  const validIntervals = [];

  for (let i = 0; i < rawCoverage.length; i++) {
    const item = rawCoverage[i];
    if (!item || typeof item !== 'object' || !isValidTs(item.from) || !isValidTs(item.to) || item.to < item.from) {
      invalidIntervals.push({
        index: i,
        from: item && isValidTs(item.from) ? item.from : null,
        to: item && isValidTs(item.to) ? item.to : null,
        reason: item && isValidTs(item.from) && isValidTs(item.to) && item.to < item.from
          ? '负覆盖区间 (to < from)'
          : '覆盖区间时间戳缺失或无效',
      });
      continue;
    }
    if (windowValid) {
      const cFrom = Math.max(from, item.from);
      const cTo = Math.min(to, item.to);
      if (cTo > cFrom) validIntervals.push({ from: cFrom, to: cTo });
    } else if (item.to > item.from) {
      validIntervals.push({ from: item.from, to: item.to });
    }
  }

  validIntervals.sort((a, b) => a.from - b.from || a.to - b.to);

  const mergedIntervals = [];
  for (const cur of validIntervals) {
    const prev = mergedIntervals[mergedIntervals.length - 1];
    if (prev && cur.from <= prev.to) {
      if (cur.to > prev.to) prev.to = cur.to;
    } else {
      mergedIntervals.push({ from: cur.from, to: cur.to });
    }
  }

  if (!windowValid) {
    const coveredMs = mergedIntervals.reduce((acc, seg) => acc + (seg.to - seg.from), 0);
    return {
      windowFrom: hasFrom ? from : null,
      windowTo: hasTo ? to : null,
      windowValid: false,
      windowInverted,
      windowMs: null,
      coverageKnown: true,
      coveredMs: mergedIntervals.length > 0 ? coveredMs : 0,
      gapMs: null,
      coverageRatio: null,
      mergedIntervals,
      gaps: [],
      timeline: [],
      invalidIntervals,
    };
  }

  const gaps = [];
  const timeline = [];
  let cursor = from;
  let coveredMs = 0;

  for (const seg of mergedIntervals) {
    if (seg.from > cursor) {
      const durationMs = seg.from - cursor;
      gaps.push({ from: cursor, to: seg.from, durationMs });
      timeline.push({
        kind: 'gap',
        from: cursor,
        to: seg.from,
        durationMs,
        startPct: ((cursor - from) / windowMs) * 100,
        widthPct: (durationMs / windowMs) * 100,
      });
    }
    const durationMs = seg.to - seg.from;
    coveredMs += durationMs;
    timeline.push({
      kind: 'covered',
      from: seg.from,
      to: seg.to,
      durationMs,
      startPct: ((seg.from - from) / windowMs) * 100,
      widthPct: (durationMs / windowMs) * 100,
    });
    cursor = seg.to;
  }

  if (cursor < to) {
    const durationMs = to - cursor;
    gaps.push({ from: cursor, to, durationMs });
    timeline.push({
      kind: 'gap',
      from: cursor,
      to,
      durationMs,
      startPct: ((cursor - from) / windowMs) * 100,
      widthPct: (durationMs / windowMs) * 100,
    });
  }

  const gapMs = Math.max(0, windowMs - coveredMs);
  return {
    windowFrom: from,
    windowTo: to,
    windowValid: true,
    windowInverted: false,
    windowMs,
    coverageKnown: true,
    coveredMs,
    gapMs,
    coverageRatio: coveredMs / windowMs,
    mergedIntervals,
    gaps,
    timeline,
    invalidIntervals,
  };
}

function analyzeServices(rawServices) {
  const counts = { ok: 0, degraded: 0, down: 0, unknown: 0 };
  if (!Array.isArray(rawServices)) {
    return { provided: false, items: [], counts };
  }

  const items = rawServices.map((svc, idx) => {
    const obj = svc && typeof svc === 'object' ? svc : {};
    const name = cleanStr(obj.name) || `未知服务#${idx + 1}`;
    const rawState = cleanStr(obj.state);
    const key = rawState.toLowerCase();
    let stateKind = 'unknown';
    if (SERVICE_OK.has(key)) stateKind = 'ok';
    else if (SERVICE_DEGRADED.has(key)) stateKind = 'degraded';
    else if (SERVICE_DOWN.has(key)) stateKind = 'down';
    counts[stateKind] += 1;

    return {
      name,
      stateKind,
      rawState: rawState || null,
      checkedAt: isValidTs(obj.checkedAt) ? obj.checkedAt : null,
    };
  });

  return { provided: true, items, counts };
}

function classifyTurn(turn, snapshotTo) {
  const obj = turn && typeof turn === 'object' ? turn : {};
  const id = normalizeId(obj.id);
  const channel = cleanStr(obj.channel) || '未知渠道';
  const at = isValidTs(obj.at) ? obj.at : null;
  const endedAt = isValidTs(obj.endedAt) ? obj.endedAt : null;
  const rawStatus = cleanStr(obj.status);
  const sk = statusKey(rawStatus);
  const replyCount = validNonNegInt(obj.replyCount) ? obj.replyCount : null;
  const requests = Array.isArray(obj.requests) ? obj.requests : [];
  const hasFailedRequest = requests.some((r) => {
    const st = statusKey(r?.state);
    return REQUEST_FAILED_STATES.has(st);
  });

  const duration = computeDuration(at, endedAt);
  const missingEndedAt = endedAt === null;
  const negativeDuration = duration.negative;
  const notes = [];
  if (!id) notes.push('缺少回合 ID');
  if (at === null) notes.push('缺少开始时间 at');
  if (negativeDuration) notes.push(`负时长 (${duration.rawDiff} ms)`);

  let category = 'pending_audit';
  let auditReason = null;

  if (TURN_UNLINKED.has(sk)) {
    category = 'pending_audit';
    auditReason = '缺出站或上下文关联';
  } else if (TURN_ACTIVE_SILENCE.has(sk)) {
    category = 'active_silence';
    if (replyCount !== null && replyCount > 0) {
      notes.push('标记主动沉默但存在回复计数');
    }
  } else if (TURN_TIMEOUT_SILENCE.has(sk)) {
    category = 'timeout_silence';
    if (replyCount !== null && replyCount > 0) {
      notes.push('标记超时静默但存在回复计数');
    }
  } else if (TURN_CANCELLED.has(sk)) {
    category = 'cancelled';
  } else if (TURN_ABNORMAL.has(sk)) {
    if (replyCount === 0 || replyCount === null) {
      category = 'abnormal_no_reply';
    } else {
      category = 'pending_audit';
      auditReason = '状态异常但已有回复计数，待核';
    }
  } else if (TURN_UNFINISHED.has(sk) || (missingEndedAt && !sk)) {
    category = 'unfinished';
  } else if (TURN_REPLIED.has(sk)) {
    if (replyCount === null) {
      category = 'pending_audit';
      auditReason = '缺少 replyCount，待核';
    } else if (replyCount > 0) {
      category = 'replied';
    } else if (hasFailedRequest) {
      category = 'abnormal_no_reply';
      notes.push('无回复且关联请求失败');
    } else {
      category = 'pending_audit';
      auditReason = '状态完成/已回复但 replyCount=0 且无失败请求，缺关联待核';
    }
  } else if (hasFailedRequest && (replyCount === 0 || replyCount === null)) {
    category = 'abnormal_no_reply';
    notes.push(sk ? `未识别状态(${rawStatus})且关联请求失败` : '缺少状态但关联请求失败');
  } else {
    category = 'pending_audit';
    auditReason = sk ? `未识别状态: ${rawStatus}` : '缺少状态字段，待核';
  }

  if (!id && category !== 'pending_audit') {
    notes.push('缺少回合 ID，无法稳定关联');
  }

  const over60s = duration.ms !== null && duration.ms > OVER_60S_MS;
  const over120s = duration.ms !== null && duration.ms > OVER_120S_MS;
  const between60And120s = over60s && !over120s;

  let openElapsedMs = null;
  let openOver60s = false;
  let openOver120s = false;
  if (category === 'unfinished' && missingEndedAt && at !== null && isValidTs(snapshotTo) && snapshotTo >= at) {
    openElapsedMs = snapshotTo - at;
    openOver60s = openElapsedMs > OVER_60S_MS;
    openOver120s = openElapsedMs > OVER_120S_MS;
  }

  return {
    id,
    displayId: id ?? '未知回合',
    channel,
    at,
    endedAt,
    rawStatus: rawStatus || null,
    replyCount,
    requestCount: requests.length,
    hasFailedRequest,
    category,
    auditReason,
    durationMs: duration.ms,
    missingEndedAt,
    negativeDuration,
    over60s,
    between60And120s,
    over120s,
    openElapsedMs,
    openOver60s,
    openOver120s,
    notes,
    rawRequests: requests,
  };
}

function analyzeHealth(rawTurns, snapshotTo) {
  const counts = {
    replied: 0,
    active_silence: 0,
    timeout_silence: 0,
    cancelled: 0,
    unfinished: 0,
    abnormal_no_reply: 0,
    pending_audit: 0,
  };

  if (!Array.isArray(rawTurns)) {
    return {
      provided: false,
      totalTurns: null,
      turns: [],
      turnMap: new Map(),
      channels: [],
      counts,
      over60sCount: 0,
      between60And120sCount: 0,
      over120sCount: 0,
      openOver60sCount: 0,
      openOver120sCount: 0,
      missingEndedAtCount: 0,
      negativeDurationCount: 0,
      faultCount: 0,
      silenceCount: 0,
      faultDenominator: 0,
      faultRate: null,
      pendingAuditTurns: [],
      anomalousTurns: [],
      latency: { p50Ms: null, p95Ms: null, maxMs: null, validCount: 0 },
    };
  }

  const turns = [];
  const turnMap = new Map();
  const channelSet = new Set();
  const completedDurations = [];
  const pendingAuditTurns = [];
  const anomalousTurns = [];

  let over60sCount = 0;
  let between60And120sCount = 0;
  let over120sCount = 0;
  let openOver60sCount = 0;
  let openOver120sCount = 0;
  let missingEndedAtCount = 0;
  let negativeDurationCount = 0;

  for (const raw of rawTurns) {
    const t = classifyTurn(raw, snapshotTo);
    turns.push(t);
    channelSet.add(t.channel);
    if (t.id && !turnMap.has(t.id)) {
      turnMap.set(t.id, t);
    }

    counts[t.category] += 1;
    if (t.category === 'pending_audit') pendingAuditTurns.push(t);
    if (t.negativeDuration || t.notes.length > 0) anomalousTurns.push(t);
    if (t.missingEndedAt) missingEndedAtCount += 1;
    if (t.negativeDuration) negativeDurationCount += 1;
    if (t.durationMs !== null) {
      completedDurations.push(t.durationMs);
      if (t.over60s) over60sCount += 1;
      if (t.between60And120s) between60And120sCount += 1;
      if (t.over120s) over120sCount += 1;
    }
    if (t.openOver60s) openOver60sCount += 1;
    if (t.openOver120s) openOver120sCount += 1;
  }

  completedDurations.sort((a, b) => a - b);
  turns.sort((a, b) => (b.at ?? -1) - (a.at ?? -1));

  const faultCount = counts.abnormal_no_reply;
  const silenceCount = counts.active_silence + counts.timeout_silence;
  const totalTurns = turns.length;
  const faultDenominator = totalTurns - counts.pending_audit;
  const faultRate = faultDenominator > 0 ? faultCount / faultDenominator : null;

  return {
    provided: true,
    totalTurns,
    turns,
    turnMap,
    channels: Array.from(channelSet).sort((a, b) => a.localeCompare(b)),
    counts,
    over60sCount,
    between60And120sCount,
    over120sCount,
    openOver60sCount,
    openOver120sCount,
    missingEndedAtCount,
    negativeDurationCount,
    faultCount,
    silenceCount,
    faultDenominator,
    faultRate,
    pendingAuditTurns,
    anomalousTurns,
    latency: {
      p50Ms: percentile(completedDurations, 50),
      p95Ms: percentile(completedDurations, 95),
      maxMs: completedDurations.length ? completedDurations[completedDurations.length - 1] : null,
      validCount: completedDurations.length,
    },
  };
}

function aggregateCostGroup(key, items) {
  let inputSum = 0;
  let inputKnownCount = 0;
  let cachedSum = 0;
  let cacheKnownCount = 0;
  let cacheRatioCachedSum = 0;
  let cacheRatioInputBase = 0;
  let outputSum = 0;
  let outputKnownCount = 0;
  let microCnySum = 0;
  let pricedCount = 0;
  let zeroPricedCount = 0;
  let unpricedCount = 0;
  let cachedExceedsInputCount = 0;

  for (const r of items) {
    if (r.input !== null) {
      inputSum += r.input;
      inputKnownCount += 1;
    }
    if (r.output !== null) {
      outputSum += r.output;
      outputKnownCount += 1;
    }
    if (r.cachedExceedsInput) {
      cachedExceedsInputCount += 1;
    } else if (r.cached !== null) {
      cachedSum += r.cached;
      cacheKnownCount += 1;
      if (r.input !== null && r.input > 0) {
        cacheRatioCachedSum += r.cached;
        cacheRatioInputBase += r.input;
      }
    }

    if (r.microCny !== null) {
      microCnySum += r.microCny;
      pricedCount += 1;
      if (r.microCny === 0) zeroPricedCount += 1;
    } else {
      unpricedCount += 1;
    }
  }

  return {
    key,
    requestCount: items.length,
    inputTokens: inputKnownCount > 0 ? inputSum : null,
    inputKnownCount,
    cachedTokens: cacheKnownCount > 0 ? cachedSum : null,
    cacheKnownCount,
    cacheRatioInputBase,
    cacheRatio: cacheRatioInputBase > 0 ? cacheRatioCachedSum / cacheRatioInputBase : null,
    outputTokens: outputKnownCount > 0 ? outputSum : null,
    outputKnownCount,
    knownMicroCny: pricedCount > 0 ? microCnySum : null,
    pricedCount,
    zeroPricedCount,
    unpricedCount,
    hasPartialPricing: pricedCount > 0 && unpricedCount > 0,
    cachedExceedsInputCount,
  };
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const k = keyFn(item);
    let bucket = map.get(k);
    if (!bucket) {
      bucket = [];
      map.set(k, bucket);
    }
    bucket.push(item);
  }
  return map;
}

export function analyzeCostFromTurns(turns) {
  const seen = new Set();
  const duplicateIds = [];
  const requests = [];
  let duplicateRequestCount = 0;
  let missingRequestIdCount = 0;
  let cachedExceedsInputCount = 0;
  let negativeDurationCount = 0;
  let missingFinishedAtCount = 0;

  for (const turn of turns) {
    const list = Array.isArray(turn.rawRequests) ? turn.rawRequests : [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const reqId = normalizeId(raw.id);
      if (reqId) {
        if (seen.has(reqId)) {
          duplicateRequestCount += 1;
          if (duplicateIds.length < 50 && !duplicateIds.includes(reqId)) {
            duplicateIds.push(reqId);
          }
          continue;
        }
        seen.add(reqId);
      } else {
        missingRequestIdCount += 1;
      }

      const startedAt = isValidTs(raw.startedAt) ? raw.startedAt : null;
      const finishedAt = isValidTs(raw.finishedAt) ? raw.finishedAt : null;
      const duration = computeDuration(startedAt, finishedAt);
      if (duration.negative) negativeDurationCount += 1;
      if (finishedAt === null) missingFinishedAtCount += 1;

      // input ALREADY includes cached; never add input + cached.
      const input = validNonNegNumber(raw.input) ? raw.input : null;
      const cached = validNonNegNumber(raw.cached) ? raw.cached : null;
      const output = validNonNegNumber(raw.output) ? raw.output : null;
      const cachedExceedsInput = input !== null && cached !== null && cached > input;
      if (cachedExceedsInput) cachedExceedsInputCount += 1;

      const uncached = input !== null && cached !== null && !cachedExceedsInput
        ? input - cached
        : null;

      // Preserve 0 as known zero; only null/invalid becomes unknown (null).
      const microCny = validNonNegNumber(raw.microCny) ? raw.microCny : null;
      const beijingDay = toBeijingDay(startedAt) ?? toBeijingDay(finishedAt) ?? toBeijingDay(turn.at) ?? '未知日期';

      requests.push({
        id: reqId,
        displayId: reqId ?? '未知请求',
        turnId: turn.id,
        displayTurnId: turn.displayId,
        channel: turn.channel || '未知渠道',
        model: cleanStr(raw.model) || '未知模型',
        state: cleanStr(raw.state) || '未知',
        beijingDay,
        startedAt,
        finishedAt,
        durationMs: duration.ms,
        missingFinishedAt: finishedAt === null,
        negativeDuration: duration.negative,
        input,
        cached,
        uncached,
        output,
        cachedExceedsInput,
        microCny,
        isZeroPriced: microCny === 0,
        unpriced: microCny === null,
      });
    }
  }

  requests.sort((a, b) => (b.startedAt ?? -1) - (a.startedAt ?? -1));

  const totals = aggregateCostGroup('all', requests);

  const byDay = Array.from(groupBy(requests, (r) => r.beijingDay).entries())
    .map(([k, list]) => aggregateCostGroup(k, list))
    .sort((a, b) => {
      if (a.key === '未知日期') return 1;
      if (b.key === '未知日期') return -1;
      return b.key.localeCompare(a.key);
    });

  const byCostSort = (a, b) => {
    const ca = a.knownMicroCny ?? -1;
    const cb = b.knownMicroCny ?? -1;
    if (cb !== ca) return cb - ca;
    if (b.requestCount !== a.requestCount) return b.requestCount - a.requestCount;
    return a.key.localeCompare(b.key);
  };

  const byChannel = Array.from(groupBy(requests, (r) => r.channel).entries())
    .map(([k, list]) => aggregateCostGroup(k, list))
    .sort(byCostSort);

  const byModel = Array.from(groupBy(requests, (r) => r.model).entries())
    .map(([k, list]) => aggregateCostGroup(k, list))
    .sort(byCostSort);

  return {
    totals,
    byDay,
    byChannel,
    byModel,
    requests,
    days: byDay.map((g) => g.key),
    channels: byChannel.map((g) => g.key).sort((a, b) => a.localeCompare(b)),
    models: byModel.map((g) => g.key).sort((a, b) => a.localeCompare(b)),
    anomalies: {
      duplicateRequestCount,
      duplicateIds,
      missingRequestIdCount,
      unpricedCount: totals.unpricedCount,
      cachedExceedsInputCount,
      negativeDurationCount,
      missingFinishedAtCount,
    },
  };
}

function classifyToolState(rawState) {
  const s = statusKey(rawState);
  if (TOOL_SUCCESS_STATES.has(s)) return 'success';
  if (TOOL_FAILED_STATES.has(s)) return 'failed';
  if (TOOL_CANCELLED_STATES.has(s)) return 'cancelled';
  if (TOOL_UNFINISHED_STATES.has(s)) return 'unfinished';
  return 'unknown';
}

function analyzeTools(rawTools, turnMap, slowThresholdMs) {
  const threshold = typeof slowThresholdMs === 'number' && Number.isFinite(slowThresholdMs) && slowThresholdMs > 0
    ? slowThresholdMs
    : DEFAULT_SLOW_TOOL_MS;

  // Never infer call count from any directory count field.
  if (!Array.isArray(rawTools)) {
    return {
      provided: false,
      slowThresholdMs: threshold,
      totals: {
        calls: null,
        successes: null,
        failures: null,
        failureRate: null,
        cancelled: null,
        unfinished: null,
        unknownState: null,
        retries: null,
        retryRate: null,
        p50Ms: null,
        p95Ms: null,
        maxMs: null,
        slowCalls: null,
        orphanCalls: null,
        missingFinishedAtCount: null,
        negativeDurationCount: null,
        duplicateToolCount: 0,
      },
      byTool: [],
      calls: [],
      slowCallList: [],
      orphanCalls: [],
      toolNames: [],
    };
  }

  const seenIds = new Set();
  let duplicateToolCount = 0;
  const calls = [];
  const allDurations = [];

  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object') continue;
    // Strict privacy whitelist: ignore args, arguments, params, input, output, result, payload, raw.
    const id = normalizeId(raw.id);
    if (id) {
      if (seenIds.has(id)) {
        duplicateToolCount += 1;
        continue;
      }
      seenIds.add(id);
    }
    const turnId = normalizeId(raw.turnId);
    const name = cleanStr(raw.name) || '未知工具';
    const rawState = cleanStr(raw.state);
    const stateKind = classifyToolState(rawState);
    const startedAt = isValidTs(raw.startedAt) ? raw.startedAt : null;
    const finishedAt = isValidTs(raw.finishedAt) ? raw.finishedAt : null;
    const retryOf = normalizeId(raw.retryOf);
    const duration = computeDuration(startedAt, finishedAt);
    const isRetry = retryOf !== null;
    const isSlow = duration.ms !== null && duration.ms >= threshold;
    const linkedTurn = turnId ? turnMap.get(turnId) ?? null : null;
    const missingTurnLink = !linkedTurn;

    if (duration.ms !== null) allDurations.push(duration.ms);

    calls.push({
      id,
      displayId: id ?? '未知调用',
      turnId,
      displayTurnId: turnId ?? '缺回合ID',
      name,
      rawState: rawState || null,
      stateKind,
      startedAt,
      finishedAt,
      durationMs: duration.ms,
      missingFinishedAt: finishedAt === null,
      negativeDuration: duration.negative,
      retryOf,
      isRetry,
      isSlow,
      missingTurnLink,
      turnChannel: linkedTurn?.channel ?? null,
    });
  }

  allDurations.sort((a, b) => a - b);
  calls.sort((a, b) => (b.startedAt ?? -1) - (a.startedAt ?? -1));

  const grouped = groupBy(calls, (c) => c.name);
  const byTool = [];

  let totalSuccesses = 0;
  let totalFailures = 0;
  let totalCancelled = 0;
  let totalUnfinished = 0;
  let totalUnknownState = 0;
  let totalRetries = 0;
  let totalSlow = 0;
  let totalOrphan = 0;
  let totalMissingFinishedAt = 0;
  let totalNegativeDuration = 0;

  for (const [name, list] of grouped.entries()) {
    const durations = [];
    const turnIdSet = new Set();
    let successes = 0;
    let failures = 0;
    let cancelled = 0;
    let unfinished = 0;
    let unknownState = 0;
    let retries = 0;
    let slowCalls = 0;
    let orphanCalls = 0;
    let missingFinishedAtCount = 0;
    let negativeDurationCount = 0;

    for (const c of list) {
      if (c.stateKind === 'success') successes += 1;
      else if (c.stateKind === 'failed') failures += 1;
      else if (c.stateKind === 'cancelled') cancelled += 1;
      else if (c.stateKind === 'unfinished') unfinished += 1;
      else unknownState += 1;

      if (c.isRetry) retries += 1;
      if (c.isSlow) slowCalls += 1;
      if (c.missingTurnLink) orphanCalls += 1;
      if (c.missingFinishedAt) missingFinishedAtCount += 1;
      if (c.negativeDuration) negativeDurationCount += 1;
      if (c.durationMs !== null) durations.push(c.durationMs);
      if (c.turnId) turnIdSet.add(c.turnId);
    }

    durations.sort((a, b) => a - b);
    totalSuccesses += successes;
    totalFailures += failures;
    totalCancelled += cancelled;
    totalUnfinished += unfinished;
    totalUnknownState += unknownState;
    totalRetries += retries;
    totalSlow += slowCalls;
    totalOrphan += orphanCalls;
    totalMissingFinishedAt += missingFinishedAtCount;
    totalNegativeDuration += negativeDurationCount;

    byTool.push({
      name,
      calls: list.length,
      successes,
      failures,
      failureRate: list.length > 0 ? failures / list.length : null,
      cancelled,
      unfinished,
      unknownState,
      retries,
      retryRate: list.length > 0 ? retries / list.length : null,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      maxMs: durations.length ? durations[durations.length - 1] : null,
      slowCalls,
      validDurationCount: durations.length,
      missingFinishedAtCount,
      negativeDurationCount,
      turnIds: Array.from(turnIdSet),
      orphanCalls,
    });
  }

  byTool.sort((a, b) => {
    if (b.calls !== a.calls) return b.calls - a.calls;
    if (b.failures !== a.failures) return b.failures - a.failures;
    return a.name.localeCompare(b.name);
  });

  const slowCallList = calls
    .filter((c) => c.isSlow)
    .sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1));
  const orphanCalls = calls.filter((c) => c.missingTurnLink);
  const totalCalls = calls.length;

  return {
    provided: true,
    slowThresholdMs: threshold,
    totals: {
      calls: totalCalls,
      successes: totalSuccesses,
      failures: totalFailures,
      failureRate: totalCalls > 0 ? totalFailures / totalCalls : null,
      cancelled: totalCancelled,
      unfinished: totalUnfinished,
      unknownState: totalUnknownState,
      retries: totalRetries,
      retryRate: totalCalls > 0 ? totalRetries / totalCalls : null,
      p50Ms: percentile(allDurations, 50),
      p95Ms: percentile(allDurations, 95),
      maxMs: allDurations.length ? allDurations[allDurations.length - 1] : null,
      slowCalls: totalSlow,
      orphanCalls: totalOrphan,
      missingFinishedAtCount: totalMissingFinishedAt,
      negativeDurationCount: totalNegativeDuration,
      duplicateToolCount,
    },
    byTool,
    calls,
    slowCallList,
    orphanCalls,
    toolNames: byTool.map((t) => t.name),
  };
}

export function analyzeSnapshot(snapshot, options = {}) {
  const slowThresholdMs = options?.slowThresholdMs ?? DEFAULT_SLOW_TOOL_MS;
  const isObject = snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot);
  const rawVersion = isObject ? snapshot.version : undefined;
  const versionValid = rawVersion === 1;
  const versionError = versionValid
    ? null
    : isObject
      ? `不支持的快照版本：期望 1，实际收到 ${rawVersion === undefined ? '未知' : String(rawVersion)}`
      : '快照数据无效：期望对象且 version 为 1';

  if (!versionValid) {
    return {
      versionValid: false,
      versionError,
      receivedVersion: rawVersion ?? null,
      from: null,
      to: null,
      coverage: analyzeCoverage(null, null, null),
      services: analyzeServices(null),
      health: analyzeHealth(null, null),
      cost: analyzeCostFromTurns([]),
      tools: analyzeTools(null, new Map(), slowThresholdMs),
    };
  }

  const from = isValidTs(snapshot.from) ? snapshot.from : null;
  const to = isValidTs(snapshot.to) ? snapshot.to : null;
  const coverage = analyzeCoverage(from, to, snapshot.coverage);
  const services = analyzeServices(snapshot.services);
  const health = analyzeHealth(snapshot.turns, to);
  const cost = analyzeCostFromTurns(health.turns);
  const tools = analyzeTools(snapshot.tools, health.turnMap, slowThresholdMs);

  return {
    versionValid: true,
    versionError: null,
    receivedVersion: 1,
    from,
    to,
    coverage,
    services,
    health,
    cost,
    tools,
  };
}
