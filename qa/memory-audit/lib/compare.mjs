/**
 * Multi-dimensional slicing & comparison by CST date, memory kind, and anonymized domain.
 * Prevents cumulative counters from polluting single-day slices and guards against raw scope leaks.
 */
import { anonymizeScope, calendarDayCst, scopeKind, ratio } from './anonymize.mjs';

function ensure(map, key, factory) {
  if (!map[key]) map[key] = factory(key);
  return map[key];
}

function normDomain(raw) {
  if (!raw || raw === 'unknown') return 'unknown';
  return anonymizeScope(raw);
}

/**
 * Slice event activity and ingestion by Beijing calendar date (YYYY-MM-DD).
 * Cumulative hits_* counters are intentionally excluded from daily slices.
 */
export function sliceByDate(dataset = {}, detectorResult = null) {
  const out = {};
  const init = (date) => ({
    date,
    memoriesCreated: 0,
    autoAttempts: 0,
    autoHits: 0,
    autoZeroHits: 0,
    autoSkipped: 0,
    autoIntentionalSkipped: 0,
    autoDegraded: 0,
    autoUnknown: 0,
    autoOnlyHitsLogged: true,
    autoUsedItems: 0,
    toolAttempts: 0,
    toolOk: 0,
    toolEmpty: 0,
    toolErrors: 0,
    toolUsageCalls: 0,
    dayDigests: 0,
    anomalyCount: 0,
    cumulativeExcluded: true,
  });

  for (const m of dataset.memories || []) {
    const d = calendarDayCst(m.createdAt);
    ensure(out, d, init).memoriesCreated += 1;
  }
  for (const ev of dataset.autoRecallEvents || []) {
    const d = calendarDayCst(ev.ts);
    const s = ensure(out, d, init);
    s.autoAttempts += 1;
    if (ev.onlyHitsRecorded !== true) s.autoOnlyHitsLogged = false;
    const hit = ev.injected || (Array.isArray(ev.hitIds) && ev.hitIds.length > 0) || Number(ev.hitCount ?? 0) > 0;
    if (ev.skippedReason) s.autoSkipped += 1;
    if (ev.intentionalSkip) s.autoIntentionalSkipped += 1;
    if (ev.degraded) s.autoDegraded += 1;
    if (ev.skipCategory === 'unknown') s.autoUnknown += 1;
    if (hit) {
      s.autoHits += 1;
      s.autoUsedItems += Array.isArray(ev.usedIds) ? ev.usedIds.length : Number(ev.usedCount ?? 0);
    } else if (!ev.intentionalSkip && ev.skipCategory !== 'unknown') {
      s.autoZeroHits += 1;
    }
  }
  for (const ev of dataset.toolQueryEvents || []) {
    const d = calendarDayCst(ev.ts);
    const s = ensure(out, d, init);
    s.toolAttempts += 1;
    if (ev.status === 'ok') s.toolOk += 1;
    else if (ev.status === 'empty') s.toolEmpty += 1;
    else s.toolErrors += 1;
  }
  for (const u of dataset.toolUsageRows || []) {
    const d = calendarDayCst(u.ts);
    ensure(out, d, init).toolUsageCalls += Number(u.calls ?? 0);
  }
  for (const dg of dataset.dayDigests || []) {
    const d = dg.updatedAt ? calendarDayCst(dg.updatedAt) : String(dg.dayKey ?? 'unknown');
    ensure(out, d, init).dayDigests += 1;
  }
  if (detectorResult?.detectors) {
    for (const det of Object.values(detectorResult.detectors)) {
      for (const it of det.items || []) {
        const ts = it.ts ?? it.endTs;
        if (ts !== undefined && ts !== null) {
          const d = calendarDayCst(ts);
          ensure(out, d, init).anomalyCount += 1;
        }
      }
    }
  }

  for (const s of Object.values(out)) {
    const onlyHits = s.autoAttempts > 0 && s.autoOnlyHitsLogged;
    const eligible = s.autoHits + s.autoZeroHits;
    s.autoHitRate = onlyHits ? null : ratio(s.autoHits, eligible);
    s.toolHitRate = ratio(s.toolOk, s.toolAttempts);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Slice memories and revisions by kind (cumulative totals only).
 */
export function sliceByKind(dataset = {}) {
  const out = {};
  const aboutIds = new Set(
    (dataset.edges || [])
      .filter((e) => String(e.srcKind || 'memory') === 'memory' && String(e.relation || '') === 'about')
      .map((e) => String(e.srcId))
  );
  const scopedIds = new Set((dataset.scoped || []).map((s) => String(s.legacy ?? s.memoryId ?? s)));
  const init = (kind) => ({
    kind,
    total: 0,
    active: 0,
    eligibleForEdge: 0,
    indexedWithEdge: 0,
    isolatedNoEdge: 0,
    scopedCount: 0,
    hitsRetrieved: 0,
    hitsInjected: 0,
    hitsUsed: 0,
    activeRevisions: 0,
    cumulativeOnly: true,
  });

  for (const m of dataset.memories || []) {
    const k = String(m.kind || 'other');
    const s = ensure(out, k, init);
    s.total += 1;
    const active = Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0;
    if (active) s.active += 1;
    if (scopedIds.has(String(m.id))) s.scopedCount += 1;
    if (active && Number(m.privacy ?? 0) === 0 && k !== 'ephemeral') {
      s.eligibleForEdge += 1;
      if (aboutIds.has(String(m.id))) s.indexedWithEdge += 1;
      else s.isolatedNoEdge += 1;
    }
    s.hitsRetrieved += Number(m.hitsRetrieved ?? 0);
    s.hitsInjected += Number(m.hitsInjected ?? 0);
    s.hitsUsed += Number(m.hitsUsed ?? 0);
  }
  for (const r of dataset.revisions || []) {
    if (Number(r.active ?? 1) === 1) {
      ensure(out, String(r.kind || 'other'), init).activeRevisions += 1;
    }
  }
  for (const s of Object.values(out)) {
    s.edgeCoverageRate = ratio(s.indexedWithEdge, s.eligibleForEdge);
    s.isolatedRate = ratio(s.isolatedNoEdge, s.eligibleForEdge);
    s.useRate = ratio(s.hitsUsed, s.hitsInjected);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Slice memories, 3-channel metrics, evidence survival, and risk signals by anonymized domain.
 */
export function sliceByDomain(dataset = {}, detectorResult = null) {
  const out = {};
  const init = (domain) => ({
    domain,
    domainKind: scopeKind(domain),
    memoriesTotal: 0,
    memoriesActive: 0,
    privateMemories: 0,
    scopedCount: 0,
    autoAttempts: 0,
    autoHits: 0,
    autoZeroHits: 0,
    autoIntentionalSkipped: 0,
    autoDegraded: 0,
    autoUnknown: 0,
    autoOnlyHitsLogged: true,
    toolAttempts: 0,
    toolOk: 0,
    toolEmpty: 0,
    toolUsageCalls: 0,
    dayDigests: 0,
    evidenceCount: 0,
    evidenceRevokedCount: 0,
    revokedCount: 0,
    maxZeroHitStreak: 0,
    leakageCount: 0,
    leakageObservability: detectorResult?.detectors?.cross_domain_leakage?.observability?.status || 'observed',
  });

  const revokedSet = new Set();
  for (const r of dataset.revoked || []) {
    const dom = normDomain(r.domain);
    revokedSet.add(`${dom}|${String(r.mid ?? '')}`);
    ensure(out, dom, init).revokedCount += 1;
  }

  for (const m of dataset.memories || []) {
    const dom = normDomain(m.originDomain || m.domain || 'unknown');
    const s = ensure(out, dom, init);
    s.memoriesTotal += 1;
    if (Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0) s.memoriesActive += 1;
    if (Number(m.privacy ?? 0) === 1) s.privateMemories += 1;
  }
  for (const sc of dataset.scoped || []) {
    if (sc && typeof sc === 'object' && sc.domain) {
      ensure(out, normDomain(sc.domain), init).scopedCount += 1;
    }
  }
  for (const ev of dataset.autoRecallEvents || []) {
    const dom = normDomain(ev.domain || 'unknown');
    const s = ensure(out, dom, init);
    s.autoAttempts += 1;
    if (ev.onlyHitsRecorded !== true) s.autoOnlyHitsLogged = false;
    const hit = ev.injected || (Array.isArray(ev.hitIds) && ev.hitIds.length > 0) || Number(ev.hitCount ?? 0) > 0;
    if (ev.intentionalSkip) s.autoIntentionalSkipped += 1;
    if (ev.degraded) s.autoDegraded += 1;
    if (ev.skipCategory === 'unknown') s.autoUnknown += 1;
    if (hit) s.autoHits += 1;
    else if (!ev.intentionalSkip && ev.skipCategory !== 'unknown') s.autoZeroHits += 1;
  }
  for (const ev of dataset.toolQueryEvents || []) {
    const dom = normDomain(ev.domain || 'unknown');
    const s = ensure(out, dom, init);
    s.toolAttempts += 1;
    if (ev.status === 'ok') s.toolOk += 1;
    else if (ev.status === 'empty') s.toolEmpty += 1;
  }
  for (const u of dataset.toolUsageRows || []) {
    ensure(out, normDomain(u.domain || 'unknown'), init).toolUsageCalls += Number(u.calls ?? 0);
  }
  for (const dg of dataset.dayDigests || []) {
    ensure(out, normDomain(dg.domain || 'unknown'), init).dayDigests += 1;
  }
  for (const e of dataset.evidence || []) {
    const dom = normDomain(e.domain || 'unknown');
    const s = ensure(out, dom, init);
    s.evidenceCount += 1;
    if (revokedSet.has(`${dom}|${String(e.mid ?? '')}`)) {
      s.evidenceRevokedCount += 1;
    }
  }
  if (detectorResult?.detectors) {
    for (const it of detectorResult.detectors.consecutive_zero_hits?.items || []) {
      if (it.domain && it.domain !== 'all') {
        const s = ensure(out, normDomain(it.domain), init);
        if (Number(it.maxStreak || 0) > s.maxZeroHitStreak) s.maxZeroHitStreak = Number(it.maxStreak);
      }
    }
    for (const it of detectorResult.detectors.cross_domain_leakage?.items || []) {
      const dom = it.targetDomain || it.scopedDomain || it.originDomain || it.revisionDomain || it.domain;
      if (dom) ensure(out, normDomain(dom), init).leakageCount += 1;
    }
  }

  for (const s of Object.values(out)) {
    const onlyHits = s.autoAttempts > 0 && s.autoOnlyHitsLogged;
    s.autoHitRate = onlyHits ? null : ratio(s.autoHits, s.autoHits + s.autoZeroHits);
    s.toolHitRate = ratio(s.toolOk, s.toolAttempts);
    // Only subtract revoked entries that actually belong to this domain's evidence rows
    s.evidenceAliveRate = ratio(
      Math.max(0, s.evidenceCount - s.evidenceRevokedCount),
      s.evidenceCount
    );
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Compare two slice entries (delta = target - baseline).
 * If opts.monotonicKeys flags a key whose target < baseline, records it in counterResets with delta=null.
 */
export function compareSlices(slices, baselineKey, targetKey, opts = {}) {
  const base = slices?.[baselineKey];
  const target = slices?.[targetKey];
  if (!base || !target) {
    return {
      ok: false,
      error: `missing slice key: ${!base ? baselineKey : targetKey}`,
      baselineKey,
      targetKey,
    };
  }
  const monotonic = new Set(Array.isArray(opts.monotonicKeys) ? opts.monotonicKeys : []);
  const deltas = {};
  const counterResets = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(target)]);
  for (const k of keys) {
    const bv = base[k];
    const tv = target[k];
    if (typeof bv === 'number' && typeof tv === 'number') {
      if (monotonic.has(k) && tv < bv) {
        counterResets.push(k);
        deltas[k] = null;
      } else {
        deltas[k] = Number((tv - bv).toFixed(4));
      }
    } else if (k.endsWith('Rate') && (bv === null || typeof bv === 'number') && (tv === null || typeof tv === 'number')) {
      deltas[k] = bv !== null && tv !== null ? Number(((tv - bv) * 100).toFixed(2)) : null;
    }
  }
  return {
    ok: true,
    baselineKey,
    targetKey,
    baseline: base,
    target,
    deltas,
    counterResets,
  };
}
