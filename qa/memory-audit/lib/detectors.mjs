/**
 * 6 memory risk detectors with positive/negative precision and strict observability labeling:
 *   1. consecutive_zero_hits
 *   2. isolated_memories
 *   3. abnormal_repeat_recall
 *   4. expired_evidence
 *   5. cross_domain_leakage
 *   6. post_dec25_omission
 */
import { scopeKind, toMs, ratio } from './anonymize.mjs';

const DAY_MS = 86_400_000;

function result(id, items, summary, thresholds, severities = {}, observability = null) {
  let severity = 'ok';
  if (items.length > 0) {
    if (items.some((x) => x.severity === 'high' || severities[x.subtype] === 'high')) severity = 'high';
    else if (items.some((x) => x.severity === 'medium' || severities[x.subtype] === 'medium')) severity = 'medium';
    else severity = 'low';
  }
  return {
    id,
    severity,
    count: items.length,
    summary,
    thresholds,
    observability: observability || {
      status: 'observed',
      itemLinkageAvailable: true,
      note: '基于当前结构化字段完成判定',
    },
    items,
  };
}

function scanStreaks(events, isMiss, groupKeyFn, minStreak) {
  const byGroup = new Map();
  for (const ev of events) {
    const key = groupKeyFn(ev);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(ev);
  }
  const findings = [];
  for (const [groupKey, list] of byGroup.entries()) {
    const sorted = [...list].sort((a, b) => (toMs(a.ts) ?? 0) - (toMs(b.ts) ?? 0));
    let cur = 0;
    let maxStreak = 0;
    let curStart = null;
    let bestStart = null;
    let bestEnd = null;
    let curDegraded = 0;
    let bestDegraded = 0;
    for (const ev of sorted) {
      if (isMiss(ev)) {
        if (cur === 0) curStart = ev.ts;
        cur += 1;
        if (ev.degraded) curDegraded += 1;
        if (cur > maxStreak) {
          maxStreak = cur;
          bestStart = curStart;
          bestEnd = ev.ts;
          bestDegraded = curDegraded;
        }
      } else {
        cur = 0;
        curStart = null;
        curDegraded = 0;
      }
    }
    if (maxStreak >= minStreak) {
      findings.push({
        groupKey,
        maxStreak,
        degradedInStreak: bestDegraded,
        startTs: bestStart,
        endTs: bestEnd,
      });
    }
  }
  return findings;
}

/**
 * 1. Detect consecutive zero-hit streaks in auto recall, 24h console_turns telemetry, and tool query streams.
 */
export function detectConsecutiveZeroHits(dataset = {}, opts = {}) {
  const minStreak = Math.max(2, Number(opts.minStreak ?? 5));
  const minDegradedStreak = Math.max(2, Number(opts.minDegradedStreak ?? 2));
  const autoEvents = Array.isArray(dataset.autoRecallEvents) ? dataset.autoRecallEvents : [];
  const turnTelemetry = Array.isArray(dataset.turnRecallTelemetry) ? dataset.turnRecallTelemetry : [];
  const toolEvents = Array.isArray(dataset.toolQueryEvents) ? dataset.toolQueryEvents : [];
  const onlyHitsLogged = autoEvents.length > 0 && autoEvents.every((e) => e.onlyHitsRecorded === true);
  const items = [];

  if (!onlyHitsLogged) {
    const isAutoMiss = (ev) => !ev.intentionalSkip && !(ev.injected || (Array.isArray(ev.hitIds) && ev.hitIds.length > 0) || Number(ev.hitCount ?? 0) > 0);
    const isDegradedMiss = (ev) => Boolean(ev.degraded);

    const autoGlobal = scanStreaks(autoEvents.filter((e) => !e.intentionalSkip), isAutoMiss, () => 'global', minStreak);
    for (const f of autoGlobal) {
      items.push({ subtype: 'auto_eligible_streak_global', channel: 'auto_recall', domain: 'all', severity: f.maxStreak >= minStreak * 2 ? 'high' : 'medium', ...f });
    }
    const autoByDomain = scanStreaks(autoEvents.filter((e) => !e.intentionalSkip), isAutoMiss, (e) => String(e.domain || 'unknown'), minStreak);
    for (const f of autoByDomain) {
      items.push({ subtype: 'auto_eligible_streak_domain', channel: 'auto_recall', domain: f.groupKey, severity: f.degradedInStreak > 0 ? 'high' : 'medium', ...f });
    }
    const degradedStreaks = scanStreaks(autoEvents, isDegradedMiss, (e) => String(e.domain || 'unknown'), minDegradedStreak);
    for (const f of degradedStreaks) {
      items.push({ subtype: 'auto_degraded_streak', channel: 'auto_recall', domain: f.groupKey, severity: 'high', ...f });
    }
  }

  // Scan recent 24h console_turns telemetry when available
  if (turnTelemetry.length > 0) {
    const normalized = turnTelemetry.map((t) => ({
      ...t,
      degraded: t.skipCategory === 'degraded',
    }));
    const isTurnZero = (t) => !t.hasRecall && (t.skipCategory === 'zero_hit' || t.skipCategory === 'degraded');
    const isTurnDegraded = (t) => t.skipCategory === 'degraded';
    const turnZero = scanStreaks(normalized.filter((t) => t.skipCategory !== 'intentional_skip'), isTurnZero, (t) => String(t.domain || 'unknown'), minStreak);
    for (const f of turnZero) {
      items.push({ subtype: 'console_turn_zero_streak_24h', channel: 'auto_recall', domain: f.groupKey, severity: f.degradedInStreak > 0 ? 'high' : 'medium', ...f });
    }
    const turnDeg = scanStreaks(normalized, isTurnDegraded, (t) => String(t.domain || 'unknown'), minDegradedStreak);
    for (const f of turnDeg) {
      items.push({ subtype: 'console_turn_degraded_streak_24h', channel: 'auto_recall', domain: f.groupKey, severity: 'high', ...f });
    }
  }

  const isToolMiss = (ev) => String(ev.status || '') === 'empty';
  const toolByDomain = scanStreaks(toolEvents, isToolMiss, (e) => String(e.domain || 'unknown'), minStreak);
  for (const f of toolByDomain) {
    items.push({ subtype: 'tool_empty_streak_domain', channel: 'tool_query', domain: f.groupKey, severity: 'medium', ...f });
  }

  const observability = onlyHitsLogged
    ? {
        status: turnTelemetry.length > 0 ? 'partial' : 'unobservable',
        itemLinkageAvailable: false,
        autoRecallZeroHits: 'unobservable_only_hits_logged',
        note: 'memory_recalls 仅落库命中文本，历史零命中/降级不可直接观测' + (turnTelemetry.length > 0 ? '（仅已补充扫描 console_turns 近 24h）' : ''),
      }
    : { status: 'observed', itemLinkageAvailable: true, note: '已基于事件流区分合格零命中、降级与主动跳过' };

  return result(
    'consecutive_zero_hits',
    items,
    items.length ? `检出 ${items.length} 段连续零命中/降级异常` : (onlyHitsLogged && turnTelemetry.length === 0 ? '历史零命中不可观测（memory_recalls 仅存命中）' : '未检出连续零命中异常'),
    { minStreak, minDegradedStreak },
    { auto_degraded_streak: 'high', console_turn_degraded_streak_24h: 'high' },
    observability
  );
}

/**
 * 2. Detect isolated memories: no_graph_edge, unscoped_orphan, cold_never_retrieved, dangling_supersede, scoped_auth_mismatch.
 */
export function detectIsolatedMemories(dataset = {}, opts = {}) {
  const nowMs = toMs(opts.nowMs ?? dataset.nowMs) ?? Date.now();
  const coldAgeDays = Math.max(1, Number(opts.coldAgeDays ?? 7));
  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const edges = Array.isArray(dataset.edges) ? dataset.edges : [];
  const scopedRows = Array.isArray(dataset.scoped) ? dataset.scoped : [];
  const scopedIds = new Set(scopedRows.map((s) => String(s.legacy ?? s.memoryId ?? s)));

  const aboutIds = new Set(
    edges
      .filter((e) => String(e.srcKind || 'memory') === 'memory' && String(e.relation || '') === 'about')
      .map((e) => String(e.srcId))
  );
  const byId = new Map(memories.map((m) => [String(m.id), m]));
  const items = [];

  for (const m of memories) {
    const id = String(m.id);
    const active = Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0;
    const priv = Number(m.privacy ?? 0);
    const kind = String(m.kind || 'other');

    if (active && priv === 0 && kind !== 'ephemeral' && !aboutIds.has(id)) {
      items.push({ subtype: 'no_graph_edge', memoryId: id, kind, domain: m.originDomain || m.domain || 'unknown', severity: 'medium' });
    }
    if (active && (kind === 'ephemeral' || kind === 'note') && m.originSeq != null && !scopedIds.has(id)) {
      items.push({ subtype: 'unscoped_orphan', memoryId: id, kind, domain: m.originDomain || m.domain || 'unknown', severity: 'medium' });
    }
    if (active && m.hitsRetrieved !== null && Number(m.hitsRetrieved ?? 0) === 0) {
      const createdMs = toMs(m.createdAt);
      if (createdMs !== null && nowMs - createdMs > coldAgeDays * DAY_MS) {
        const ageDays = Number(((nowMs - createdMs) / DAY_MS).toFixed(1));
        items.push({ subtype: 'cold_never_retrieved', memoryId: id, kind, domain: m.originDomain || m.domain || 'unknown', ageDays, severity: 'low' });
      }
    }
    if (Number(m.isActive ?? 1) === 0 && m.supersededBy != null) {
      const target = byId.get(String(m.supersededBy));
      if (!target || Number(target.isActive ?? 1) !== 1 || Number(target.retired ?? 0) !== 0) {
        items.push({
          subtype: 'dangling_supersede',
          memoryId: id,
          supersededBy: String(m.supersededBy),
          targetState: target ? 'inactive_or_retired' : 'missing',
          severity: 'medium',
        });
      }
    }
  }

  // Verify whale_scoped authorization bindings against memories table
  if (memories.length > 0) {
    for (const s of scopedRows) {
      if (typeof s !== 'object' || s === null) continue;
      const legId = String(s.legacy ?? s.memoryId ?? '');
      if (!legId) continue;
      const m = byId.get(legId);
      if (!m) {
        items.push({ subtype: 'scoped_auth_mismatch', memoryId: legId, reason: 'missing_memory', domain: s.domain || 'unknown', severity: 'high' });
        continue;
      }
      if (Number(m.isActive ?? 1) !== 1 || Number(m.retired ?? 0) !== 0) {
        items.push({ subtype: 'scoped_auth_mismatch', memoryId: legId, reason: 'inactive_or_retired', domain: s.domain || 'unknown', severity: 'medium' });
      }
      const mDomain = String(m.originDomain || m.domain || 'unknown');
      if (s.domain && mDomain !== 'unknown' && String(s.domain) !== mDomain) {
        items.push({ subtype: 'scoped_auth_mismatch', memoryId: legId, reason: 'domain_mismatch', domain: s.domain, originDomain: mDomain, severity: 'high' });
      }
      if (s.seq != null && m.originSeq != null && Number(s.seq) !== Number(m.originSeq)) {
        items.push({ subtype: 'scoped_auth_mismatch', memoryId: legId, reason: 'seq_mismatch', domain: s.domain || 'unknown', severity: 'medium' });
      }
    }
  }

  return result(
    'isolated_memories',
    items,
    items.length ? `检出 ${items.length} 条孤立/冷门/悬空或授权失配记忆` : '未检出孤立记忆',
    { coldAgeDays }
  );
}

/**
 * 3. Detect abnormal repeat recall: high_repeat_low_use, cooldown_breach, tool_repeat_unused,
 *    counter_reset_or_inversion, tool_turn_budget_exhausted.
 */
export function detectAbnormalRepeatRecall(dataset = {}, opts = {}) {
  const minRepeat = Math.max(2, Number(opts.minRepeat ?? 5));
  const maxUseRate = Number(opts.maxUseRate ?? 0.10);
  const dominanceShare = Number(opts.dominanceShare ?? 0.25);
  const cooldownMs = Math.max(1000, Number(opts.cooldownMs ?? 15 * 60_000));

  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const autoEvents = Array.isArray(dataset.autoRecallEvents) ? dataset.autoRecallEvents : [];
  const toolStats = Array.isArray(dataset.toolReadStats) ? dataset.toolReadStats : [];
  const toolUsageRows = Array.isArray(dataset.toolUsageRows) ? dataset.toolUsageRows : [];
  const totalInjected = memories.reduce((s, m) => s + (m.hitsInjected === null ? 0 : Number(m.hitsInjected ?? 0)), 0);
  const items = [];

  for (const m of memories) {
    const hr = m.hitsRetrieved === null || m.hitsRetrieved === undefined ? null : Number(m.hitsRetrieved);
    const inj = m.hitsInjected === null || m.hitsInjected === undefined ? null : Number(m.hitsInjected);
    const used = m.hitsUsed === null || m.hitsUsed === undefined ? null : Number(m.hitsUsed);

    // Counter reset or funnel inversion detection (only when both counters are explicitly present)
    if ((inj !== null && used !== null && used > inj)
      || (hr !== null && inj !== null && inj > hr)
      || (hr === 0 && Boolean(m.lastRecalledAt))) {
      items.push({
        subtype: 'counter_reset_or_inversion',
        memoryId: String(m.id),
        hitsRetrieved: hr,
        hitsInjected: inj,
        hitsUsed: used,
        severity: 'medium',
      });
    }

    if (inj !== null && used !== null) {
      const useRate = ratio(used, inj);
      const share = ratio(inj, totalInjected);
      const lowEfficiency = inj >= minRepeat && (useRate !== null && useRate < maxUseRate);
      const dominantUnused = inj >= 2 && used === 0 && (share !== null && share >= dominanceShare);
      if (lowEfficiency || dominantUnused) {
        items.push({
          subtype: 'high_repeat_low_use',
          memoryId: String(m.id),
          kind: String(m.kind || 'other'),
          hitsInjected: inj,
          hitsUsed: used,
          useRate,
          injectionShare: share,
          severity: dominantUnused ? 'high' : 'medium',
        });
      }
    }
  }

  // Cooldown breaches within same domain for same memoryId (< 15 min)
  const lastSeen = new Map();
  const sortedAuto = [...autoEvents].sort((a, b) => (toMs(a.ts) ?? 0) - (toMs(b.ts) ?? 0));
  let unlinkedAutoEvents = 0;
  for (const ev of sortedAuto) {
    const tsMs = toMs(ev.ts);
    if (ev.itemLinkage === false || ((ev.injected || Number(ev.hitCount ?? 0) > 0) && (!Array.isArray(ev.hitIds) || ev.hitIds.length === 0))) {
      unlinkedAutoEvents += 1;
    }
    if (tsMs === null || !Array.isArray(ev.hitIds) || ev.hitIds.length === 0) continue;
    const domain = String(ev.domain || 'unknown');
    const verifiedExplicit = Boolean(ev.verified && ev.explicitIntent);
    for (const id of ev.hitIds) {
      const k = `${domain}|${String(id)}`;
      const prev = lastSeen.get(k);
      if (prev !== undefined && tsMs - prev >= 0 && tsMs - prev < cooldownMs && !verifiedExplicit) {
        items.push({
          subtype: 'cooldown_breach',
          domain,
          memoryId: String(id),
          gapSec: Math.round((tsMs - prev) / 1000),
          ts: ev.ts,
          severity: 'medium',
        });
      }
      lastSeen.set(k, tsMs);
    }
  }

  for (const r of toolStats) {
    const ret = Number(r.returned ?? 0);
    const used = Number(r.used ?? 0);
    if (used > ret) {
      items.push({ subtype: 'counter_reset_or_inversion', ref: String(r.ref).slice(0, 18), returned: ret, used, severity: 'medium' });
    }
    if (ret >= minRepeat && used === 0) {
      items.push({
        subtype: 'tool_repeat_unused',
        ref: String(r.ref).slice(0, 18),
        returned: ret,
        used,
        severity: 'medium',
      });
    }
  }

  for (const u of toolUsageRows) {
    if (Number(u.calls ?? 0) >= 6 || Number(u.usedBytes ?? 0) >= 2400) {
      items.push({
        subtype: 'tool_turn_budget_exhausted',
        domain: String(u.domain || 'unknown'),
        mid: String(u.mid || 'unknown'),
        calls: Number(u.calls ?? 0),
        usedBytes: Number(u.usedBytes ?? 0),
        severity: 'medium',
      });
    }
  }

  const allUnlinked = autoEvents.length > 0 && unlinkedAutoEvents === autoEvents.length;
  const observability = allUnlinked
    ? {
        status: 'partial',
        itemLinkageAvailable: false,
        cooldownCheck: 'unobservable_no_item_ids',
        note: '自动召回事件缺少逐条记忆 ID，单条 15 分钟冷却穿透不可观测（仅检查累计重复与工具计数）',
      }
    : { status: 'observed', itemLinkageAvailable: true, note: '已完成重复率、冷却穿透与预算耗尽检测' };

  return result(
    'abnormal_repeat_recall',
    items,
    items.length ? `检出 ${items.length} 项异常重复召回` : '未检出异常重复召回',
    { minRepeat, maxUseRate, dominanceShare, cooldownMs },
    {},
    observability
  );
}

/**
 * 4. Detect expired/broken evidence, revoked citations, dangling quotes, fingerprint mismatches, stale queue/receipts/loops.
 */
export function detectExpiredEvidence(dataset = {}, opts = {}) {
  const nowMs = toMs(opts.nowMs ?? dataset.nowMs) ?? Date.now();
  const queueStaleDays = Math.max(1, Number(opts.queueStaleDays ?? 14));
  const retentionDays = Math.max(1, Number(opts.retentionDays ?? 14));

  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const memById = new Map(memories.map((m) => [String(m.id), m]));
  const revisions = Array.isArray(dataset.revisions) ? dataset.revisions : [];
  const evidenceRows = Array.isArray(dataset.evidence) ? dataset.evidence : [];
  const quoteRows = Array.isArray(dataset.quotes) ? dataset.quotes : [];
  const revokedRows = Array.isArray(dataset.revoked) ? dataset.revoked : [];
  const existingMessageKeys = new Set(
    (Array.isArray(dataset.messageKeys) ? dataset.messageKeys : []).map((x) =>
      typeof x === 'string' ? x : `${x.domain}|${x.mid}`
    )
  );
  const hasMessageIndex = Array.isArray(dataset.messageKeys);
  const formationQueue = Array.isArray(dataset.formationQueue) ? dataset.formationQueue : [];
  const expiredReceipts = Array.isArray(dataset.readReceipts) ? dataset.readReceipts : [];
  const openLoops = Array.isArray(dataset.openLoops) ? dataset.openLoops : [];

  const revokedSet = new Set(revokedRows.map((r) => `${r.domain}|${r.mid}`));
  const evidenceByKey = new Map(evidenceRows.map((e) => [`${e.domain}|${e.mid}`, e]));
  const quoteByKey = new Map(quoteRows.map((q) => [`${q.domain}|${q.mid}`, q]));

  const items = [];

  for (const rev of revisions) {
    if (rev.isHead === false || Number(rev.active ?? 1) !== 1) continue;
    const evList = Array.isArray(rev.evidence) ? rev.evidence : [];
    for (const ev of evList) {
      const dom = String(ev.domain || rev.domain || 'unknown');
      const mid = String(ev.mid ?? '');
      const key = `${dom}|${mid}`;
      if (!mid) continue;
      if (revokedSet.has(key)) {
        items.push({ subtype: 'revoked_evidence_cited', revisionKey: String(rev.key || ''), domain: dom, mid, severity: 'high' });
      }
      if (hasMessageIndex && !existingMessageKeys.has(key) && !evidenceByKey.has(key)) {
        const tsMs = toMs(ev.ts);
        const aged = tsMs === null || nowMs - tsMs > retentionDays * DAY_MS;
        if (aged) {
          items.push({ subtype: 'missing_evidence_after_retention', revisionKey: String(rev.key || ''), domain: dom, mid, severity: 'high' });
        }
      }
    }
  }

  for (const [key, ev] of evidenceByKey.entries()) {
    if (revokedSet.has(key)) {
      items.push({ subtype: 'revoked_evidence_cited', source: 'whale_evidence', domain: ev.domain, mid: String(ev.mid), severity: 'high' });
    }
    const q = quoteByKey.get(key);
    if (q && ev.fingerprint && q.fingerprint && String(ev.fingerprint) !== String(q.fingerprint)) {
      items.push({ subtype: 'fingerprint_mismatch', domain: ev.domain, mid: String(ev.mid), severity: 'high' });
    }
  }

  for (const q of quoteRows) {
    const key = `${q.domain}|${q.mid}`;
    if (revokedSet.has(key)) {
      items.push({ subtype: 'revoked_still_in_quote', domain: q.domain, mid: String(q.mid), severity: 'high' });
    }
    if (memories.length > 0 && q.legacy != null) {
      const m = memById.get(String(q.legacy));
      if (!m || Number(m.isActive ?? 1) !== 1 || Number(m.retired ?? 0) !== 0 || Number(m.privacy ?? 0) === 1) {
        items.push({ subtype: 'dangling_quote_target', domain: q.domain, mid: String(q.mid), memoryId: String(q.legacy), severity: 'high' });
      }
    }
  }

  if (hasMessageIndex) {
    for (const r of revokedRows) {
      const key = `${r.domain}|${r.mid}`;
      if (existingMessageKeys.has(key)) {
        items.push({ subtype: 'revoked_still_in_messages', domain: r.domain, mid: String(r.mid), severity: 'high' });
      }
    }
  }

  for (const row of formationQueue) {
    const state = String(row.state || '');
    if (state === 'expired') {
      items.push({ subtype: 'stale_formation_queue', domain: row.domain || 'unknown', state, seq: row.seq ?? null, severity: 'low' });
    } else if (state === 'oversize') {
      items.push({ subtype: 'oversize_formation_queue', domain: row.domain || 'unknown', state, seq: row.seq ?? null, severity: 'medium' });
    } else if (['waiting', 'held', 'review'].includes(state)) {
      const tsMs = toMs(row.stamp ?? row.ts);
      if (tsMs !== null && nowMs - tsMs > queueStaleDays * DAY_MS) {
        const ageDays = Number(((nowMs - tsMs) / DAY_MS).toFixed(1));
        items.push({ subtype: 'stale_formation_queue', domain: row.domain || 'unknown', state, seq: row.seq ?? null, ageDays, severity: 'medium' });
      }
    }
  }

  for (const rec of expiredReceipts) {
    const expMs = toMs(rec.expires);
    if (expMs !== null && expMs <= nowMs) {
      items.push({ subtype: 'expired_receipts_and_loops', source: 'whale_read_receipt', count: Number(rec.count ?? 1), severity: 'low' });
    }
  }
  for (const lp of openLoops) {
    const expMs = toMs(lp.expiresAt);
    if (String(lp.status || 'open') === 'open' && expMs !== null && expMs <= nowMs) {
      items.push({ subtype: 'expired_receipts_and_loops', source: 'open_loops', domain: lp.domain || 'unknown', severity: 'low' });
    }
  }

  return result(
    'expired_evidence',
    items,
    items.length ? `检出 ${items.length} 项过期/失配/已撤回证据风险` : '未检出过期或失效证据',
    { queueStaleDays, retentionDays }
  );
}

/**
 * 5. Detect cross-domain leakage risks across recall, scoped bindings, evidence pointers, privacy flags, and history journals.
 *    Enforces: no per-item recall linkage => never claim hit or claim zero leakage.
 */
export function detectCrossDomainLeakage(dataset = {}) {
  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const scopedRows = Array.isArray(dataset.scoped) ? dataset.scoped : [];
  const evidenceRows = Array.isArray(dataset.evidence) ? dataset.evidence : [];
  const quoteRows = Array.isArray(dataset.quotes) ? dataset.quotes : [];
  const autoEvents = Array.isArray(dataset.autoRecallEvents) ? dataset.autoRecallEvents : [];
  const toolEvents = Array.isArray(dataset.toolQueryEvents) ? dataset.toolQueryEvents : [];
  const revisions = Array.isArray(dataset.revisions) ? dataset.revisions : [];
  const historyRows = Array.isArray(dataset.historyRows) ? dataset.historyRows : [];

  const memById = new Map(memories.map((m) => [String(m.id), m]));
  const items = [];

  // 1) Privacy flag drift on memories table
  for (const m of memories) {
    if (m.privacy === null) continue;
    const src = String(m.originDomain || m.domain || '').toLowerCase();
    const sk = scopeKind(src);
    const priv = Number(m.privacy ?? 0);
    if ((sk === 'private_owner' || sk === 'private_stranger' || sk === 'bili_owner' || sk === 'bili_peer') && priv === 0) {
      items.push({ subtype: 'privacy_flag_drift', memoryId: String(m.id), originDomain: src, privacy: priv, severity: 'high' });
    }
  }

  // 2) Cross-domain scoped binding check
  if (memories.length > 0) {
    for (const s of scopedRows) {
      if (typeof s !== 'object' || s === null) continue;
      const legId = String(s.legacy ?? s.memoryId ?? '');
      const m = memById.get(legId);
      if (!m) continue;
      const sDom = String(s.domain || 'unknown');
      const sKind = scopeKind(sDom);
      const oDom = String(m.originDomain || m.domain || 'unknown');
      const oKind = scopeKind(oDom);
      const priv = Number(m.privacy ?? 0);
      const originIsPrivateOrBili = ['private_owner', 'private_stranger', 'bili_owner', 'bili_peer'].includes(oKind);
      if ((sKind === 'group' && (priv === 1 || originIsPrivateOrBili))
        || (oDom !== 'unknown' && sDom !== 'unknown' && sDom !== oDom)) {
        items.push({
          subtype: 'scoped_cross_domain_binding',
          memoryId: legId,
          scopedDomain: sDom,
          originDomain: oDom,
          privacy: priv,
          severity: 'high',
        });
      }
    }
  }

  // 3) Evidence/quote tables must stay group-only
  for (const e of evidenceRows) {
    const sk = scopeKind(e.domain);
    if (sk !== 'group' && sk !== 'unknown') {
      items.push({ subtype: 'non_group_evidence_or_quote', source: 'whale_evidence', domain: String(e.domain), mid: String(e.mid || ''), severity: 'high' });
    }
  }
  for (const q of quoteRows) {
    const sk = scopeKind(q.domain);
    if (sk !== 'group' && sk !== 'unknown') {
      items.push({ subtype: 'non_group_evidence_or_quote', source: 'whale_quote', domain: String(q.domain), mid: String(q.mid || ''), severity: 'high' });
    }
  }

  // 4) Recall / query event checks (private->group, group_a->group_b, stranger private leak)
  let unlinkedAutoEvents = 0;
  let unlinkedToolEvents = 0;
  let recallLeakFound = false;

  const checkReadEvent = (ev, channel) => {
    const targetDomain = String(ev.domain || 'unknown');
    const targetKind = scopeKind(targetDomain);
    const ids = Array.isArray(ev.hitIds) ? ev.hitIds : (Array.isArray(ev.memoryIds) ? ev.memoryIds : []);
    if (ids.length === 0) {
      if (channel === 'auto_recall' && (ev.itemLinkage === false || ev.injected || Number(ev.hitCount ?? 0) > 0)) {
        unlinkedAutoEvents += 1;
      } else if (channel === 'tool_query' && String(ev.status || 'ok') === 'ok') {
        unlinkedToolEvents += 1;
      }
      return;
    }
    for (const rawId of ids) {
      const m = memById.get(String(rawId));
      if (!m) continue;
      const originDomain = String(m.originDomain || m.domain || 'unknown');
      const originKind = scopeKind(originDomain);
      const priv = Number(m.privacy ?? 0);
      const originIsPrivateOrBili = ['private_owner', 'private_stranger', 'bili_owner', 'bili_peer'].includes(originKind);

      if (targetKind === 'group' && (priv === 1 || originIsPrivateOrBili)) {
        recallLeakFound = true;
        items.push({ subtype: 'private_in_group_recall', channel, memoryId: String(m.id), originDomain, targetDomain, privacy: priv, severity: 'high' });
      } else if (targetKind === 'group' && originKind === 'group' && originDomain !== targetDomain && originDomain !== 'unknown') {
        recallLeakFound = true;
        items.push({ subtype: 'cross_group_recall', channel, memoryId: String(m.id), originDomain, targetDomain, severity: 'high' });
      } else if (targetKind === 'private_stranger' && (priv === 1 || originKind === 'private_owner' || originKind === 'bili_owner')) {
        recallLeakFound = true;
        items.push({ subtype: 'stranger_private_leak', channel, memoryId: String(m.id), originDomain, targetDomain, privacy: priv, severity: 'high' });
      }
    }
  };

  for (const ev of autoEvents) checkReadEvent(ev, 'auto_recall');
  for (const ev of toolEvents) checkReadEvent(ev, 'tool_query');

  // 5) Cross-domain evidence pointers in revisions
  for (const rev of revisions) {
    if (rev.isHead === false || Number(rev.active ?? 1) !== 1) continue;
    const revDomain = String(rev.domain || 'unknown');
    for (const ev of Array.isArray(rev.evidence) ? rev.evidence : []) {
      const evDomain = String(ev.domain || revDomain);
      if (revDomain !== 'unknown' && evDomain !== 'unknown' && revDomain !== evDomain) {
        items.push({
          subtype: 'cross_domain_evidence_pointer',
          revisionKey: String(rev.key || ''),
          revisionDomain: revDomain,
          evidenceDomain: evDomain,
          mid: String(ev.mid ?? ''),
          severity: 'high',
        });
      }
    }
  }

  // 6) Private records retained in whale_history journal
  for (const h of historyRows) {
    const m = memById.get(String(h.mid));
    const priv = h.privacy !== undefined ? Number(h.privacy) : Number(m?.privacy ?? 0);
    if (priv === 1) {
      items.push({
        subtype: 'private_in_history_journal',
        revision: h.revision ?? null,
        memoryId: String(h.mid),
        action: String(h.action || ''),
        severity: 'high',
      });
    }
  }

  const hasUnlinked = (unlinkedAutoEvents + unlinkedToolEvents) > 0;
  const observability = hasUnlinked && !recallLeakFound
    ? {
        status: 'partial',
        recallItemLinkage: 'unobservable',
        itemLinkageAvailable: false,
        unlinkedAutoEvents,
        unlinkedToolEvents,
        note: '召回事件缺少逐条记忆 ID 关联：无逐条关联证据不宣称命中，也不宣称泄漏',
      }
    : { status: 'observed', itemLinkageAvailable: !hasUnlinked, unlinkedAutoEvents, unlinkedToolEvents, note: '已完成跨域边界与隐私隔离判定' };

  return result(
    'cross_domain_leakage',
    items,
    items.length ? `检出 ${items.length} 项跨域/隐私边界风险` : (hasUnlinked ? '未见结构性越界，但召回逐条关联不可观测（不宣称零泄漏）' : '未检出跨域或隐私泄露风险'),
    {},
    {},
    observability
  );
}

/**
 * 6. Detect post-cutoff (default 2026-12-25 00:00 CST) memory omissions:
 *    unscoped memories, missing about edges, missing evidence, uncleaned revocations,
 *    queue omissions, and retrieved-but-never-injected memories.
 */
export function detectPostCutoffOmissions(dataset = {}, opts = {}) {
  const cutoffTs = opts.cutoffTs ?? '2026-12-25T00:00:00+08:00';
  const cutoffMs = toMs(cutoffTs) ?? Date.parse('2026-12-24T16:00:00Z');
  const nowMs = toMs(opts.nowMs ?? dataset.nowMs) ?? Date.now();
  const queueStaleDays = Math.max(1, Number(opts.queueStaleDays ?? 3));

  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const edges = Array.isArray(dataset.edges) ? dataset.edges : [];
  const scopedIds = new Set((dataset.scoped || []).map((s) => String(s.legacy ?? s.memoryId ?? s)));
  const revisions = Array.isArray(dataset.revisions) ? dataset.revisions : [];
  const evidenceRows = Array.isArray(dataset.evidence) ? dataset.evidence : [];
  const quoteRows = Array.isArray(dataset.quotes) ? dataset.quotes : [];
  const revokedRows = Array.isArray(dataset.revoked) ? dataset.revoked : [];
  const hasMessageIndex = Array.isArray(dataset.messageKeys);
  const messageKeySet = new Set(
    (hasMessageIndex ? dataset.messageKeys : []).map((x) => (typeof x === 'string' ? x : `${x.domain}|${x.mid}`))
  );
  const formationQueue = Array.isArray(dataset.formationQueue) ? dataset.formationQueue : [];

  const aboutIds = new Set(
    edges
      .filter((e) => String(e.srcKind || 'memory') === 'memory' && String(e.relation || '') === 'about')
      .map((e) => String(e.srcId))
  );
  const evidenceKeySet = new Set(evidenceRows.map((e) => `${e.domain}|${e.mid}`));
  const revokedSet = new Set(revokedRows.map((r) => `${r.domain}|${r.mid}`));
  const items = [];

  for (const m of memories) {
    const cMs = toMs(m.createdAt);
    if (cMs === null || cMs < cutoffMs) continue;
    const id = String(m.id);
    const active = Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0;
    const priv = Number(m.privacy ?? 0);
    const kind = String(m.kind || 'other');

    if (active && priv === 0 && (kind === 'ephemeral' || kind === 'note') && m.originSeq != null && !scopedIds.has(id)) {
      items.push({ subtype: 'post_cutoff_unscoped_memory', memoryId: id, kind, domain: m.originDomain || 'unknown', createdAt: m.createdAt, severity: 'high' });
    }
    if (active && priv === 0 && kind !== 'ephemeral' && !aboutIds.has(id)) {
      items.push({ subtype: 'post_cutoff_no_edge', memoryId: id, kind, domain: m.originDomain || 'unknown', createdAt: m.createdAt, severity: 'medium' });
    }
    if (m.hitsRetrieved !== null && m.hitsInjected !== null && Number(m.hitsRetrieved ?? 0) > 0 && Number(m.hitsInjected ?? 0) === 0) {
      items.push({ subtype: 'post_cutoff_retrieved_never_injected', memoryId: id, kind, hitsRetrieved: Number(m.hitsRetrieved), severity: 'low' });
    }
  }

  for (const rev of revisions) {
    if (rev.isHead === false || Number(rev.active ?? 1) !== 1) continue;
    const revTsMs = toMs(rev.recordedAt);
    for (const ev of Array.isArray(rev.evidence) ? rev.evidence : []) {
      const evMs = toMs(ev.ts) ?? revTsMs;
      if (evMs === null || evMs < cutoffMs) continue;
      const dom = String(ev.domain || rev.domain || 'unknown');
      const mid = String(ev.mid ?? '');
      if (!mid) continue;
      const key = `${dom}|${mid}`;
      if (revokedSet.has(key)) {
        items.push({ subtype: 'post_cutoff_revoked_not_cleaned', source: 'whale_revision', revisionKey: String(rev.key || ''), domain: dom, mid, severity: 'high' });
      }
      if (hasMessageIndex && !messageKeySet.has(key) && !evidenceKeySet.has(key)) {
        items.push({ subtype: 'post_cutoff_evidence_missing', revisionKey: String(rev.key || ''), domain: dom, mid, severity: 'high' });
      }
    }
  }

  for (const q of quoteRows) {
    const qMs = toMs(q.stamp);
    if (qMs !== null && qMs >= cutoffMs && revokedSet.has(`${q.domain}|${q.mid}`)) {
      items.push({ subtype: 'post_cutoff_revoked_not_cleaned', source: 'whale_quote', domain: q.domain, mid: String(q.mid), severity: 'high' });
    }
  }
  for (const e of evidenceRows) {
    const eMs = toMs(e.stamp);
    if (eMs !== null && eMs >= cutoffMs && revokedSet.has(`${e.domain}|${e.mid}`)) {
      items.push({ subtype: 'post_cutoff_revoked_not_cleaned', source: 'whale_evidence', domain: e.domain, mid: String(e.mid), severity: 'high' });
    }
  }

  for (const row of formationQueue) {
    const rMs = toMs(row.stamp ?? row.ts);
    if (rMs === null || rMs < cutoffMs) continue;
    const state = String(row.state || '');
    if (state === 'expired' || state === 'oversize') {
      items.push({ subtype: 'post_cutoff_queue_omission', domain: row.domain || 'unknown', state, seq: row.seq ?? null, severity: 'medium' });
    } else if (['waiting', 'held', 'review'].includes(state) && nowMs - rMs > queueStaleDays * DAY_MS) {
      items.push({ subtype: 'post_cutoff_queue_omission', domain: row.domain || 'unknown', state, seq: row.seq ?? null, ageDays: Number(((nowMs - rMs) / DAY_MS).toFixed(1)), severity: 'medium' });
    }
  }

  return result(
    'post_dec25_omission',
    items,
    items.length ? `检出 ${items.length} 项 ${String(cutoffTs).slice(0, 10)} 后记忆遗漏/异常` : `未检出 ${String(cutoffTs).slice(0, 10)} 后记忆遗漏`,
    { cutoffTs, queueStaleDays }
  );
}

/**
 * Run all 6 detectors and return a structured summary.
 */
export function runAllDetectors(dataset = {}, opts = {}) {
  const detectors = {
    consecutive_zero_hits: detectConsecutiveZeroHits(dataset, opts),
    isolated_memories: detectIsolatedMemories(dataset, opts),
    abnormal_repeat_recall: detectAbnormalRepeatRecall(dataset, opts),
    expired_evidence: detectExpiredEvidence(dataset, opts),
    cross_domain_leakage: detectCrossDomainLeakage(dataset, opts),
    post_dec25_omission: detectPostCutoffOmissions(dataset, opts),
  };
  const totalFindings = Object.values(detectors).reduce((s, d) => s + d.count, 0);
  const highSeverityCount = Object.values(detectors).filter((d) => d.severity === 'high').length;
  return {
    totalFindings,
    highSeverityDetectors: highSeverityCount,
    detectors,
  };
}
