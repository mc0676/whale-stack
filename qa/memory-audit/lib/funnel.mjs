/**
 * 6-stage memory lifecycle funnel, 3-channel analyzer (auto_recall / tool_query / day_review),
 * 6-state status breakdown, and snapshot delta calculator with counter-reset detection.
 * Zero external dependencies, zero network access.
 */
import { ratio, toMs } from './anonymize.mjs';
import { buildStageProvenance, evaluateCapabilities } from './capabilities.mjs';

function inc(map, key, delta = 1) {
  const k = key || 'unknown';
  map[k] = (map[k] || 0) + delta;
}

function isPublicNonEphemeralActive(m) {
  return (
    Number(m.isActive ?? 1) === 1 &&
    Number(m.retired ?? 0) === 0 &&
    Number(m.privacy ?? 0) === 0 &&
    String(m.kind || 'other') !== 'ephemeral'
  );
}

/**
 * Compute full 6-stage funnel and separate auto_recall / tool_query / day_review channel metrics.
 */
export function analyzeFunnel(dataset = {}) {
  const nowMs = toMs(dataset.nowMs) ?? Date.now();
  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const edges = Array.isArray(dataset.edges) ? dataset.edges : [];
  const formationQueue = Array.isArray(dataset.formationQueue) ? dataset.formationQueue : [];
  const revisions = Array.isArray(dataset.revisions) ? dataset.revisions : [];
  const scopedIds = new Set((dataset.scoped || []).map((s) => String(s.legacy ?? s.memoryId ?? s)));
  const quotes = Array.isArray(dataset.quotes) ? dataset.quotes : [];
  const evidenceRows = Array.isArray(dataset.evidence) ? dataset.evidence : [];
  const revokedRows = Array.isArray(dataset.revoked) ? dataset.revoked : [];
  const autoEvents = Array.isArray(dataset.autoRecallEvents) ? dataset.autoRecallEvents : [];
  const turnTelemetry = Array.isArray(dataset.turnRecallTelemetry) ? dataset.turnRecallTelemetry : [];
  const toolEvents = Array.isArray(dataset.toolQueryEvents) ? dataset.toolQueryEvents : [];
  const toolStats = Array.isArray(dataset.toolReadStats) ? dataset.toolReadStats : [];
  const toolUsageRows = Array.isArray(dataset.toolUsageRows) ? dataset.toolUsageRows : [];
  const dayDigests = Array.isArray(dataset.dayDigests) ? dataset.dayDigests : [];
  const openLoops = Array.isArray(dataset.openLoops) ? dataset.openLoops : [];
  const dayReviewStats = dataset.dayReviewStats && typeof dataset.dayReviewStats === 'object' ? dataset.dayReviewStats : {};
  const missingCols = new Set(dataset.capabilities?.missingColumns || []);
  const missingTables = Array.isArray(dataset.capabilities?.missingTables) ? dataset.capabilities.missingTables : [];

  const missRetrieved = missingCols.has('memories.hits_retrieved');
  const missInjected = missingCols.has('memories.hits_injected');
  const missUsed = missingCols.has('memories.hits_used');
  const missWeight = missingCols.has('memories.weight');

  // Stage 1: Intake (收录)
  const queueByState = {};
  for (const row of formationQueue) {
    inc(queueByState, String(row.state || 'waiting'));
  }
  const activeMemories = memories.filter((m) => Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0);
  const retiredOrSuperseded = memories.length - activeMemories.length;

  // Stage 2: Curation (整理)
  const committed = queueByState.committed || 0;
  const excluded = queueByState.excluded || 0;
  const expired = queueByState.expired || 0;
  const oversize = queueByState.oversize || 0;
  const backlog = (queueByState.waiting || 0) + (queueByState.held || 0) + (queueByState.review || 0);
  const activeRevisions = revisions.filter((r) => Number(r.active ?? 1) === 1);
  const revisionsByKind = {};
  for (const r of activeRevisions) inc(revisionsByKind, String(r.kind || 'other'));

  // Stage 3: Indexing (索引)
  const aboutEdgeMemoryIds = new Set(
    edges
      .filter((e) => String(e.srcKind || 'memory') === 'memory' && String(e.relation || '') === 'about')
      .map((e) => String(e.srcId))
  );
  const eligibleForIndex = memories.filter(isPublicNonEphemeralActive);
  const indexedWithAboutEdge = eligibleForIndex.filter((m) => aboutEdgeMemoryIds.has(String(m.id))).length;
  const noEdgeCount = eligibleForIndex.length - indexedWithAboutEdge;

  // Stage 4/5/6: Retrieval / Injection / Usage (memories cumulative + event streams)
  let hitsRetrievedTotal = 0;
  let hitsInjectedTotal = 0;
  let hitsUsedTotal = 0;
  let everRetrievedMemories = 0;
  let everInjectedMemories = 0;
  let everUsedMemories = 0;
  let activeEverUsedMemories = 0;
  let weightMutatedCount = 0;
  let weightMin = null;
  let weightMax = null;
  let weightSum = 0;
  let weightCount = 0;
  let counterResetCount = 0;
  let unknownCounterMemories = 0;

  for (const m of memories) {
    const rawHr = m.hitsRetrieved;
    const rawHi = m.hitsInjected;
    const rawHu = m.hitsUsed;
    const hr = missRetrieved || rawHr === null ? null : Number(rawHr ?? 0);
    const hi = missInjected || rawHi === null ? null : Number(rawHi ?? 0);
    const hu = missUsed || rawHu === null ? null : Number(rawHu ?? 0);

    if (hr === null || hi === null || hu === null) {
      if (dataset.capabilities) unknownCounterMemories += 1;
    }

    if (hr !== null) {
      hitsRetrievedTotal += hr;
      if (hr > 0) everRetrievedMemories += 1;
      if (hr === 0 && m.lastRecalledAt) counterResetCount += 1;
    }
    if (hi !== null) {
      hitsInjectedTotal += hi;
      if (hi > 0) everInjectedMemories += 1;
    }
    if (hu !== null) {
      hitsUsedTotal += hu;
      if (hu > 0) {
        everUsedMemories += 1;
        if (Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0) activeEverUsedMemories += 1;
      }
    }
    const hasHr = rawHr !== null && rawHr !== undefined;
    const hasHi = rawHi !== null && rawHi !== undefined;
    const hasHu = rawHu !== null && rawHu !== undefined;
    if (!missRetrieved && !missInjected && hasHr && hasHi && Number(rawHi) > Number(rawHr)) counterResetCount += 1;
    if (!missInjected && !missUsed && hasHi && hasHu && Number(rawHu) > Number(rawHi)) counterResetCount += 1;

    if (!missWeight && m.weight !== undefined && m.weight !== null && Number.isFinite(Number(m.weight))) {
      const w = Number(m.weight);
      weightCount += 1;
      weightSum += w;
      if (weightMin === null || w < weightMin) weightMin = w;
      if (weightMax === null || w > weightMax) weightMax = w;
      if (Math.abs(w - 1.0) > 1e-6) weightMutatedCount += 1;
    }
  }

  const effRetrievedTotal = missRetrieved ? null : hitsRetrievedTotal;
  const effInjectedTotal = missInjected ? null : hitsInjectedTotal;
  const effUsedTotal = missUsed ? null : hitsUsedTotal;

  // Auto-recall event breakdown (prevent fake 100% when only hits are logged)
  const onlyHitsLogged = autoEvents.length > 0 && autoEvents.every((ev) => ev.onlyHitsRecorded === true);
  let autoAttempts = 0;
  let autoEligibleAttempts = 0;
  let autoHits = 0;
  let autoZeroHits = 0;
  let autoSkippedTotal = 0;
  let autoIntentionalSkipped = 0;
  let autoDegraded = 0;
  let autoUnknown = 0;
  let autoInjectedEvents = 0;
  let autoInjectedItemCount = 0;
  let autoUsedItemCount = 0;
  const autoSkippedByReason = {};

  for (const ev of autoEvents) {
    autoAttempts += 1;
    const hitIds = Array.isArray(ev.hitIds) ? ev.hitIds : [];
    const usedIds = Array.isArray(ev.usedIds) ? ev.usedIds : [];
    if (ev.skippedReason) {
      autoSkippedTotal += 1;
      inc(autoSkippedByReason, String(ev.skippedReason));
    }
    if (ev.degraded) autoDegraded += 1;
    if (ev.intentionalSkip) autoIntentionalSkipped += 1;
    if (ev.skipCategory === 'unknown') autoUnknown += 1;
    if (!ev.intentionalSkip) autoEligibleAttempts += 1;

    if (ev.injected || hitIds.length > 0 || Number(ev.hitCount ?? 0) > 0) {
      autoHits += 1;
      autoInjectedEvents += 1;
      autoInjectedItemCount += hitIds.length || Number(ev.hitCount ?? 1);
      autoUsedItemCount += usedIds.length || Number(ev.usedCount ?? 0);
    } else if (!ev.intentionalSkip && ev.skipCategory !== 'unknown') {
      autoZeroHits += 1;
    }
  }

  // Recent 24h console_turns whitelisted recall telemetry (if present)
  let recent24hTelemetry = null;
  if (turnTelemetry.length > 0) {
    let tHit = 0;
    let tZero = 0;
    let tIntSkip = 0;
    let tDegraded = 0;
    let tUnknown = 0;
    for (const row of turnTelemetry) {
      if (row.hasRecall) tHit += 1;
      else if (row.skipCategory === 'intentional_skip') tIntSkip += 1;
      else if (row.skipCategory === 'degraded') tDegraded += 1;
      else if (row.skipCategory === 'zero_hit') tZero += 1;
      else tUnknown += 1;
    }
    const eligible = tHit + tZero + tDegraded;
    recent24hTelemetry = {
      source: 'console_turns',
      window: 'recent_24h',
      total: turnTelemetry.length,
      hit: tHit,
      zeroHit: tZero,
      intentionalSkip: tIntSkip,
      degraded: tDegraded,
      unknown: tUnknown,
      eligibleHitRate: ratio(tHit, eligible),
    };
  }

  // Tool-query channel breakdown (strictly separated from auto recall)
  let toolAttempts = 0;
  let toolOk = 0;
  let toolEmpty = 0;
  let toolErrorTotal = 0;
  const toolErrorsByStatus = {};
  let toolEventReturned = 0;
  let toolEventUsed = 0;

  for (const ev of toolEvents) {
    toolAttempts += 1;
    const status = String(ev.status || 'ok');
    if (status === 'ok') {
      toolOk += 1;
      toolEventReturned += Number(ev.returnedCount ?? (Array.isArray(ev.returnedRefs) ? ev.returnedRefs.length : 0));
      toolEventUsed += Number(ev.usedCount ?? (Array.isArray(ev.usedRefs) ? ev.usedRefs.length : 0));
    } else if (status === 'empty') {
      toolEmpty += 1;
    } else {
      toolErrorTotal += 1;
      inc(toolErrorsByStatus, status);
    }
  }

  let statsReturnedTotal = 0;
  let statsUsedTotal = 0;
  const toolByRefKind = {
    memory: { count: 0, returned: 0, used: 0 },
    version: { count: 0, returned: 0, used: 0 },
    other: { count: 0, returned: 0, used: 0 },
  };
  for (const r of toolStats) {
    const ret = Number(r.returned ?? 0);
    const used = Number(r.used ?? 0);
    statsReturnedTotal += ret;
    statsUsedTotal += used;
    if (used > ret) counterResetCount += 1;
    const rk = r.refKind === 'memory' || r.refKind === 'version' ? r.refKind : (String(r.ref || '').startsWith('v:') || String(r.ref || '').startsWith('v_') ? 'version' : String(r.ref || '').startsWith('m:') || String(r.ref || '').startsWith('m_') ? 'memory' : 'other');
    toolByRefKind[rk].count += 1;
    toolByRefKind[rk].returned += ret;
    toolByRefKind[rk].used += used;
  }
  const toolReturnedTotal = toolStats.length > 0 ? statsReturnedTotal : toolEventReturned;
  const toolUsedTotal = toolStats.length > 0 ? statsUsedTotal : toolEventUsed;

  const toolUsageSummary = {
    turns: toolUsageRows.length,
    totalCalls: toolUsageRows.reduce((s, r) => s + Number(r.calls ?? 0), 0),
    totalBytes: toolUsageRows.reduce((s, r) => s + Number(r.usedBytes ?? 0), 0),
    budgetExhaustedTurns: toolUsageRows.filter((r) => Number(r.calls ?? 0) >= 6 || Number(r.usedBytes ?? 0) >= 2400).length,
  };

  // Day-review channel breakdown (strictly separated from auto_recall & tool_query)
  const dayDigestsWithSummary = dayDigests.filter((d) => d.hasSummary !== false).length;
  let openLoopsOpen = 0;
  let openLoopsExpired = 0;
  let openLoopsDone = 0;
  for (const lp of openLoops) {
    const status = String(lp.status || 'open');
    const expMs = toMs(lp.expiresAt);
    if (status === 'done') openLoopsDone += 1;
    else if (status === 'open') {
      if (expMs !== null && expMs <= nowMs) openLoopsExpired += 1;
      else openLoopsOpen += 1;
    }
  }
  const dayReviewChannel = {
    label: '当日回顾（day_digests + open_loops + whale_window_*）',
    dayDigestsTotal: dayDigests.length,
    dayDigestsWithSummary,
    dayDigestSeenCount: dayReviewStats.digestSeenCount ?? null,
    openLoopsOpen,
    openLoopsExpired,
    openLoopsDone,
    participationCount: dayReviewStats.participationTotal ?? null,
    participationDirectCount: dayReviewStats.participationDirect ?? null,
    windowSyncTurns: dayReviewStats.windowSyncTurns ?? null,
    windowSyncStates: dayReviewStats.windowSyncStates ?? null,
    windowSyncCompacted: dayReviewStats.windowSyncCompacted ?? null,
    dayReviewEventsCount: dayDigests.length + openLoops.length,
  };

  const autoTopRepeats = memories
    .filter((m) => !missInjected && m.hitsInjected !== null && Number(m.hitsInjected ?? 0) > 0)
    .sort((a, b) => Number(b.hitsInjected ?? 0) - Number(a.hitsInjected ?? 0))
    .slice(0, 5)
    .map((m) => ({
      id: String(m.id),
      kind: String(m.kind || 'other'),
      hitsInjected: Number(m.hitsInjected ?? 0),
      hitsUsed: missUsed || m.hitsUsed === null ? null : Number(m.hitsUsed ?? 0),
      useRate: missUsed || m.hitsUsed === null ? null : ratio(Number(m.hitsUsed ?? 0), Number(m.hitsInjected ?? 0)),
    }));

  const toolTopRepeats = [...toolStats]
    .sort((a, b) => Number(b.returned ?? 0) - Number(a.returned ?? 0))
    .slice(0, 5)
    .map((r) => ({
      ref: String(r.ref).slice(0, 18),
      refKind: r.refKind || (String(r.ref || '').startsWith('v') ? 'version' : String(r.ref || '').startsWith('m') ? 'memory' : 'other'),
      returned: Number(r.returned ?? 0),
      used: Number(r.used ?? 0),
      useRate: ratio(Number(r.used ?? 0), Number(r.returned ?? 0)),
    }));

  const curationDenom = committed + excluded + expired;
  const autoRetrievedToInjected = effRetrievedTotal === null || effInjectedTotal === null ? null : ratio(effInjectedTotal, effRetrievedTotal);
  const autoInjectedToUsed = effInjectedTotal === null || effUsedTotal === null ? null : ratio(effUsedTotal, effInjectedTotal);
  const autoRetrievedToUsed = effRetrievedTotal === null || effUsedTotal === null ? null : ratio(effUsedTotal, effRetrievedTotal);
  const toolReturnedToUsed = ratio(toolUsedTotal, toolReturnedTotal);

  const statusBreakdown = {
    hit: (onlyHitsLogged ? (recent24hTelemetry?.hit ?? autoHits) : autoHits) + toolOk,
    zeroHit: (onlyHitsLogged ? (recent24hTelemetry?.zeroHit ?? null) : autoZeroHits),
    toolEmpty,
    intentionalSkip: onlyHitsLogged ? (recent24hTelemetry?.intentionalSkip ?? null) : autoIntentionalSkipped,
    degradedOrError: (onlyHitsLogged ? (recent24hTelemetry?.degraded ?? 0) : autoDegraded) + toolErrorTotal,
    unknown: (onlyHitsLogged ? (recent24hTelemetry?.unknown ?? autoEvents.length) : autoUnknown) + unknownCounterMemories,
    counterReset: counterResetCount,
    missingTables,
    missingColumns: [...missingCols],
  };

  return {
    stages: {
      intake: {
        formationQueueTotal: formationQueue.length,
        queueByState,
        memoriesTotal: memories.length,
        activeMemories: activeMemories.length,
        retiredOrSuperseded,
      },
      curation: {
        committed,
        excluded,
        expired,
        oversize,
        backlog,
        revisionsTotal: revisions.length,
        activeRevisions: activeRevisions.length,
        revisionsByKind,
        curationYieldRate: ratio(committed, curationDenom),
      },
      indexing: {
        activePublicNonEphemeral: eligibleForIndex.length,
        indexedWithAboutEdge,
        noEdgeCount,
        edgeCoverageRate: ratio(indexedWithAboutEdge, eligibleForIndex.length),
        scopedCount: scopedIds.size,
        quoteCount: quotes.length,
        evidenceCount: evidenceRows.length,
        revokedCount: revokedRows.length,
      },
      retrieval: {
        autoRecall: {
          hitsRetrievedTotal: effRetrievedTotal,
          everRetrievedMemories: missRetrieved ? null : everRetrievedMemories,
          autoAttempts,
          autoEligibleAttempts: onlyHitsLogged ? null : autoEligibleAttempts,
          autoHits,
          autoZeroHits: onlyHitsLogged ? null : autoZeroHits,
          autoSkippedTotal,
          autoIntentionalSkipped: onlyHitsLogged ? null : autoIntentionalSkipped,
          autoSkippedByReason,
          autoDegraded,
          onlyHitsLogged,
        },
        toolQuery: {
          toolAttempts,
          toolOk,
          toolEmpty,
          toolErrorTotal,
          toolErrorsByStatus,
          toolReturnedTotal,
          sourceOfTotals: toolStats.length > 0 ? 'whale_read_stats' : 'tool_events',
          byRefKind: toolByRefKind,
          turnUsage: toolUsageSummary,
        },
      },
      injection: {
        autoInjectedTotal: effInjectedTotal,
        everInjectedMemories: missInjected ? null : everInjectedMemories,
        autoInjectedEvents,
        autoInjectedItemCount,
        toolDeliveredTotal: toolReturnedTotal,
        dayDigestsTotal: dayDigests.length,
      },
      usage: {
        autoUsedTotal: effUsedTotal,
        everUsedMemories: missUsed ? null : everUsedMemories,
        activeEverUsedMemories: missUsed ? null : activeEverUsedMemories,
        autoEventUsedItemCount: autoUsedItemCount,
        toolUsedTotal,
        readReceiptStats: dataset.readReceiptStats || null,
        weightImmutabilityCheck: {
          checkedCount: weightCount,
          mutatedCount: missWeight ? null : weightMutatedCount,
          mean: weightCount > 0 ? Number((weightSum / weightCount).toFixed(4)) : null,
          min: weightMin,
          max: weightMax,
          ok: missWeight ? null : weightMutatedCount === 0,
        },
      },
    },
    conversions: {
      intakeToCurated: ratio(committed, formationQueue.length),
      activeToIndexed: ratio(indexedWithAboutEdge, eligibleForIndex.length),
      autoRetrievedToInjected,
      autoInjectedToUsed,
      autoRetrievedToUsed,
      toolReturnedToUsed,
      overallActiveUtilizedRate: missUsed ? null : ratio(activeEverUsedMemories, activeMemories.length),
    },
    statusBreakdown,
    channels: {
      auto_recall: {
        label: '自动召回（memory_graph.py + hits_*）',
        observability: onlyHitsLogged ? 'partial_hits_only' : 'observed',
        attempts: autoAttempts,
        eligibleAttempts: onlyHitsLogged ? null : autoEligibleAttempts,
        hits: autoHits,
        zeroHits: onlyHitsLogged ? null : autoZeroHits,
        intentionalSkipped: onlyHitsLogged ? null : autoIntentionalSkipped,
        hitRate: onlyHitsLogged ? null : ratio(autoHits, autoEligibleAttempts),
        zeroHitRate: onlyHitsLogged ? null : ratio(autoZeroHits, autoEligibleAttempts),
        degradedRate: onlyHitsLogged ? null : ratio(autoDegraded, autoAttempts),
        deliveredItems: effInjectedTotal,
        usedItems: effUsedTotal,
        useConversionRate: autoInjectedToUsed,
        recent24hTelemetry,
        topRepeats: autoTopRepeats,
      },
      tool_query: {
        label: '主动工具查询（whale_memory + whale_read_stats）',
        attempts: toolAttempts,
        ok: toolOk,
        empty: toolEmpty,
        errors: toolErrorTotal,
        hitRate: ratio(toolOk, toolAttempts),
        emptyRate: ratio(toolEmpty, toolAttempts),
        errorRate: ratio(toolErrorTotal, toolAttempts),
        deliveredItems: toolReturnedTotal,
        usedItems: toolUsedTotal,
        useConversionRate: toolReturnedToUsed,
        byRefKind: toolByRefKind,
        turnUsage: toolUsageSummary,
        topRepeats: toolTopRepeats,
      },
      day_review: dayReviewChannel,
      separationNote: '自动召回、主动工具查询与当日回顾分属不同计数体系（hits_retrieved/injected/used vs whale_read_stats returned/used vs day_digests/open_loops），禁止相加混算；累计值不可当作本日增量。',
    },
    stageProvenance: buildStageProvenance(dataset),
    capabilities: evaluateCapabilities(dataset.capabilities || null),
  };
}

/**
 * Diff cumulative metrics between two serialized audit snapshots.
 * Flags counter resets when next < prev instead of emitting misleading negative deltas.
 */
export function diffSnapshots(prevResult, nextResult) {
  const get = (res, getter) => {
    const v = getter(res || {});
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  const metrics = [
    ['memoriesTotal', (r) => r.funnel?.stages?.intake?.memoriesTotal],
    ['activeRevisions', (r) => r.funnel?.stages?.curation?.activeRevisions],
    ['hitsRetrievedTotal', (r) => r.funnel?.stages?.retrieval?.autoRecall?.hitsRetrievedTotal],
    ['hitsInjectedTotal', (r) => r.funnel?.stages?.injection?.autoInjectedTotal],
    ['hitsUsedTotal', (r) => r.funnel?.stages?.usage?.autoUsedTotal],
    ['toolReturnedTotal', (r) => r.funnel?.stages?.injection?.toolDeliveredTotal],
    ['toolUsedTotal', (r) => r.funnel?.stages?.usage?.toolUsedTotal],
  ];
  const out = {};
  let hasReset = false;
  for (const [key, getter] of metrics) {
    const prev = get(prevResult, getter);
    const next = get(nextResult, getter);
    if (prev === null || next === null) {
      out[key] = { prev, next, delta: null, counterReset: false };
    } else if (next < prev) {
      hasReset = true;
      out[key] = { prev, next, delta: null, counterReset: true };
    } else {
      out[key] = { prev, next, delta: next - prev, counterReset: false };
    }
  }
  return {
    ok: true,
    hasCounterReset: hasReset,
    metrics: out,
  };
}
