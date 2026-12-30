// Offline, zero-dependency billing and multiplier reconciliation tool.
// Never performs network I/O, never reads credentials, never modifies configs.

const CURRENCIES = new Set(['USD', 'CNY', 'micro_cny', 'quota']);
const ROUND_MODES = new Set(['none', 'half_up', 'half_even', 'ceil', 'floor']);

function toEpochMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Heuristic: seconds vs milliseconds
    return Math.abs(value) < 1e12 ? value * 1000 : value;
  }
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

function checkNonNegInt(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`invalid non-negative integer ${field}: ${value}`);
  }
  return value;
}

function checkNonNegFinite(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`invalid non-negative finite number ${field}: ${value}`);
  }
  return value;
}

function checkPositiveFinite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`invalid positive finite number ${field}: ${value}`);
  }
  return value;
}

/**
 * Convert timestamp (ISO string, epoch seconds, or epoch ms) to YYYY-MM-DD
 * in the specified fixed timezone offset (minutes east of UTC; default +480).
 */
export function dayKeyInOffset(isoOrEpoch, offsetMinutes = 480) {
  const ms = toEpochMs(isoOrEpoch);
  if (ms === null) return null;
  if (typeof offsetMinutes !== 'number' || !Number.isFinite(offsetMinutes)) {
    throw new TypeError(`invalid timezoneOffsetMinutes: ${offsetMinutes}`);
  }
  const shifted = new Date(ms + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Convert monetary amount between USD, CNY, micro_cny (1e6 per CNY), and quota.
 * Requires explicit FX rates when crossing USD/CNY or quota boundaries.
 * Returns null if required FX rate is missing rather than guessing.
 */
export function convertCurrency(amount, from, to, fx = {}) {
  if (amount === null || amount === undefined) return null;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new TypeError(`invalid amount: ${amount}`);
  }
  if (!CURRENCIES.has(from)) throw new TypeError(`unsupported currency from: ${from}`);
  if (!CURRENCIES.has(to)) throw new TypeError(`unsupported currency to: ${to}`);
  if (from === to) return amount;

  const usdToCny = fx?.usdToCny != null ? checkPositiveFinite(fx.usdToCny, 'fx.usdToCny') : null;
  const quotaPerUsd = fx?.quotaPerUsd != null ? checkPositiveFinite(fx.quotaPerUsd, 'fx.quotaPerUsd') : null;
  const quotaPerCny = fx?.quotaPerCny != null ? checkPositiveFinite(fx.quotaPerCny, 'fx.quotaPerCny') : null;

  // Normalize source to USD or CNY pivot
  let usd = null;
  let cny = null;
  if (from === 'USD') {
    usd = amount;
    if (usdToCny !== null) cny = usd * usdToCny;
  } else if (from === 'CNY') {
    cny = amount;
    if (usdToCny !== null) usd = cny / usdToCny;
  } else if (from === 'micro_cny') {
    cny = amount / 1e6;
    if (usdToCny !== null) usd = cny / usdToCny;
  } else if (from === 'quota') {
    if (quotaPerUsd !== null) {
      usd = amount / quotaPerUsd;
      if (usdToCny !== null) cny = usd * usdToCny;
    } else if (quotaPerCny !== null) {
      cny = amount / quotaPerCny;
      if (usdToCny !== null) usd = cny / usdToCny;
    } else {
      return null;
    }
  }

  // Convert pivot to target
  if (to === 'USD') return usd;
  if (to === 'CNY') return cny;
  if (to === 'micro_cny') return cny !== null ? cny * 1e6 : null;
  if (to === 'quota') {
    if (quotaPerUsd !== null && usd !== null) return usd * quotaPerUsd;
    if (quotaPerCny !== null && cny !== null) return cny * quotaPerCny;
    return null;
  }
  return null;
}

/**
 * Round a value using the configured mode, quantum, and optional minCharge.
 * half_up matches half-away-from-zero (e.g., 3010.5 -> 3011).
 */
export function roundAmount(value, rounding = null) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`invalid value to round: ${value}`);
  }
  const mode = rounding?.mode ?? 'none';
  if (!ROUND_MODES.has(mode)) throw new TypeError(`unsupported rounding mode: ${mode}`);

  let result = value;
  if (mode !== 'none') {
    const quantum = rounding?.quantum ?? 1;
    checkPositiveFinite(quantum, 'rounding.quantum');
    const scaled = value / quantum;
    // Small epsilon guards binary float representation of exact decimal halves (e.g., 2.5, 3010.5).
    const eps = 1e-12 * Math.max(1, Math.abs(scaled));
    let rounded;
    if (mode === 'half_up') {
      const sign = scaled < 0 ? -1 : 1;
      rounded = sign * Math.floor(Math.abs(scaled) + 0.5 + eps);
    } else if (mode === 'half_even') {
      const abs = Math.abs(scaled);
      const base = Math.floor(abs);
      const frac = abs - base;
      const sign = scaled < 0 ? -1 : 1;
      if (Math.abs(frac - 0.5) <= eps) {
        rounded = sign * (base % 2 === 0 ? base : base + 1);
      } else {
        rounded = sign * Math.round(abs);
      }
    } else if (mode === 'ceil') {
      rounded = Math.ceil(scaled - eps);
    } else if (mode === 'floor') {
      rounded = Math.floor(scaled + eps);
    }
    result = rounded * quantum;
  }

  const minCharge = rounding?.minCharge ?? 0;
  if (minCharge > 0 && result > 0 && result < minCharge) {
    result = minCharge;
  }
  return Object.is(result, -0) ? 0 : result;
}

/**
 * Strictly resolve a tariff matching (channel, canonicalModel) and optional effective window.
 * NEVER falls back to a different channel's tariff.
 */
export function resolveTariff(record, tariffs = [], aliases = {}) {
  if (!record || !Array.isArray(tariffs) || tariffs.length === 0) return null;
  const rawModel = record.model ?? null;
  const canonicalModel = rawModel && aliases?.[rawModel] ? aliases[rawModel] : rawModel;
  const channel = record.channel ?? null;
  if (!channel || !canonicalModel) return null;

  const refMs = toEpochMs(record.requestedAt ?? record.billedAt);

  for (const t of tariffs) {
    if (!t || t.channel !== channel) continue;
    const tModel = aliases?.[t.model] ?? t.model;
    if (tModel !== canonicalModel) continue;

    if (refMs !== null) {
      if (t.effectiveFrom != null) {
        const fromMs = toEpochMs(t.effectiveFrom);
        if (fromMs !== null && refMs < fromMs) continue;
      }
      if (t.effectiveTo != null) {
        const toMs = toEpochMs(t.effectiveTo);
        if (toMs !== null && refMs > toMs) continue;
      }
    }
    return t;
  }
  return null;
}

function computeRawTokenCost(tokens, rates, inputMode, inputIncludesCacheWrite, reasoningMode) {
  const { input, cacheRead, cacheWrite, output, reasoning } = tokens;
  let uncachedInput;
  if (inputMode === 'inclusive') {
    uncachedInput = input - cacheRead - (inputIncludesCacheWrite ? cacheWrite : 0);
  } else {
    uncachedInput = input;
  }
  const cacheWriteCost = cacheWrite > 0 ? cacheWrite * (rates.cacheWriteRate ?? 0) : 0;
  const reasoningRate = rates.reasoningRate ?? rates.outputRate;
  const reasoningCost = reasoningMode === 'separate_output' ? reasoning * reasoningRate : 0;

  return (
    uncachedInput * rates.inputRate +
    cacheRead * (rates.cacheReadRate ?? 0) +
    cacheWriteCost +
    output * rates.outputRate +
    reasoningCost
  ) / 1e6;
}

function applyMultiplierAndRounding(rawCostInTariffCurrency, tariffCurrency, targetCurrency, fx, multiplier, minCharge, rounding) {
  const withMult = rawCostInTariffCurrency * multiplier;
  const minInTariff = minCharge ?? 0;
  const stage = rounding?.stage ?? 'currency';

  if (stage === 'quota' && fx?.quotaPerUsd != null) {
    const quotaVal = convertCurrency(withMult, tariffCurrency, 'quota', fx);
    if (quotaVal === null) return null;
    const roundedQuota = roundAmount(quotaVal, { mode: rounding.mode, quantum: rounding.quantum ?? 1 });
    let converted = convertCurrency(roundedQuota, 'quota', targetCurrency, fx);
    if (converted === null) return null;
    if (rounding.postQuantum != null) {
      converted = roundAmount(converted, { mode: rounding.postMode ?? 'half_up', quantum: rounding.postQuantum });
    }
    const minTarget = minInTariff > 0 ? convertCurrency(minInTariff, tariffCurrency, targetCurrency, fx) : 0;
    if (minTarget && converted > 0 && converted < minTarget) converted = minTarget;
    return converted;
  }

  let targetVal = convertCurrency(withMult, tariffCurrency, targetCurrency, fx);
  if (targetVal === null) return null;
  const minTarget = minInTariff > 0 ? convertCurrency(minInTariff, tariffCurrency, targetCurrency, fx) : 0;
  if (rounding && rounding.mode && rounding.mode !== 'none') {
    targetVal = roundAmount(targetVal, { ...rounding, minCharge: minTarget ?? 0 });
  } else if (minTarget && targetVal > 0 && targetVal < minTarget) {
    targetVal = minTarget;
  }
  return targetVal;
}

function isRange(v) {
  return v !== null && typeof v === 'object' && 'min' in v && 'max' in v;
}

function round6(v) {
  if (v === null || v === undefined || typeof v !== 'number') return v;
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Reconcile a single billing record against configured tariffs, FX, and rounding rules.
 */
export function reconcileRecord(record, config = {}) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('invalid record object');
  }
  const targetCurrency = config.currency ?? 'CNY';
  const offsetMinutes = config.timezoneOffsetMinutes ?? 480;
  const fx = config.fx ?? {};
  const aliases = config.aliases ?? {};
  const tariffs = config.tariffs ?? [];
  const primaryClient = config.primaryClient ?? null;

  const kind = record.kind ?? 'charge';
  if (!['charge', 'refund', 'grant'].includes(kind)) {
    throw new TypeError(`unsupported record kind: ${kind}`);
  }
  const status = record.status ?? 'ok';
  const rawModel = record.model ?? null;
  const canonicalModel = rawModel && aliases[rawModel] ? aliases[rawModel] : rawModel;
  const channel = record.channel ?? null;

  const input = checkNonNegInt(record.input, 'input');
  const cacheReadRaw = checkNonNegInt(record.cacheRead, 'cacheRead');
  const cacheWrite = checkNonNegInt(record.cacheWrite, 'cacheWrite') ?? 0;
  const output = checkNonNegInt(record.output, 'output');
  const reasoning = checkNonNegInt(record.reasoning, 'reasoning') ?? 0;

  const actualCurrency = record.actualCurrency ?? targetCurrency;
  const actualCostRaw = record.actualCost !== undefined && record.actualCost !== null
    ? (typeof record.actualCost === 'number' && Number.isFinite(record.actualCost)
      ? record.actualCost
      : (() => { throw new TypeError(`invalid actualCost: ${record.actualCost}`); })())
    : null;
  const actualCost = actualCostRaw !== null
    ? convertCurrency(actualCostRaw, actualCurrency, targetCurrency, fx)
    : null;

  const requestedDay = dayKeyInOffset(record.requestedAt, offsetMinutes);
  const billedDay = dayKeyInOffset(record.billedAt, offsetMinutes);
  const crossDayShift = Boolean(requestedDay && billedDay && requestedDay !== billedDay);
  const sharedClient = Boolean(primaryClient && record.clientTag && record.clientTag !== primaryClient);

  const tariff = resolveTariff(record, tariffs, aliases);
  const inputMode = record.inputMode ?? tariff?.inputMode ?? 'inclusive';
  const inputIncludesCacheWrite = record.inputIncludesCacheWrite ?? tariff?.inputIncludesCacheWrite ?? false;
  const reasoningMode = record.reasoningMode ?? tariff?.reasoningMode ?? 'included_in_output';
  const rounding = record.rounding ?? tariff?.rounding ?? config.rounding ?? null;

  const flags = [];
  const uncertainty = [];

  if (actualCostRaw !== null && actualCost === null) {
    uncertainty.push('missing_fx_for_actual_cost');
  }

  let cacheStatus = 'known';
  if (cacheReadRaw === null) {
    cacheStatus = 'unknown';
    uncertainty.push('cache_read_unknown');
  } else if (input !== null && inputMode === 'inclusive') {
    const cacheSum = cacheReadRaw + (inputIncludesCacheWrite ? cacheWrite : 0);
    if (cacheSum > input) {
      cacheStatus = 'excess';
      flags.push('excess_cache');
    } else if (input === 0) {
      cacheStatus = 'zero_input';
    } else if (cacheReadRaw === 0) {
      cacheStatus = 'zero_hit';
    } else if (cacheReadRaw === input) {
      cacheStatus = 'full_hit';
    } else {
      cacheStatus = 'mixed';
    }
  } else if (input !== null && inputMode === 'exclusive') {
    if (input === 0 && cacheReadRaw === 0) cacheStatus = 'zero_input';
    else if (cacheReadRaw === 0) cacheStatus = 'zero_hit';
    else if (input === 0 && cacheReadRaw > 0) cacheStatus = 'full_hit';
    else cacheStatus = 'mixed';
  }

  if (crossDayShift) flags.push('cross_day_shift');
  if (sharedClient) flags.push('shared_client');

  const modelMultiplier = checkNonNegFinite(record.modelMultiplier ?? tariff?.modelMultiplier ?? 1, 'modelMultiplier');
  const groupMultiplier = checkNonNegFinite(record.groupMultiplier ?? tariff?.groupMultiplier ?? 1, 'groupMultiplier');
  const channelMultiplier = checkNonNegFinite(record.channelMultiplier ?? tariff?.channelMultiplier ?? 1, 'channelMultiplier');
  const discount = checkNonNegFinite(record.discount ?? tariff?.discount ?? 1, 'discount');
  const appliedMultiplier = modelMultiplier * groupMultiplier * channelMultiplier * discount;
  const minCharge = checkNonNegFinite(record.minCharge ?? tariff?.minCharge ?? 0, 'minCharge');

  let totalInputTokens = null;
  let uncachedInputTokens = null;
  if (input !== null && cacheReadRaw !== null) {
    if (inputMode === 'inclusive') {
      totalInputTokens = input + (inputIncludesCacheWrite ? 0 : cacheWrite);
      if (cacheStatus !== 'excess') {
        uncachedInputTokens = input - cacheReadRaw - (inputIncludesCacheWrite ? cacheWrite : 0);
      }
    } else {
      totalInputTokens = input + cacheReadRaw + cacheWrite;
      uncachedInputTokens = input;
    }
  }

  let listBaseline = null;
  let expectedCost = null;
  let diff = null;
  let effectiveMultiplier = null;

  if (!tariff) {
    uncertainty.push('missing_tariff_for_channel_model');
  } else if (input === null || output === null) {
    uncertainty.push('missing_input_or_output_tokens');
  } else if (kind !== 'charge') {
    // Refunds and grants are financial adjustments, not token-priced charges.
  } else if (cacheStatus === 'excess') {
    uncertainty.push('excess_cache_prevents_pricing');
  } else {
    const tariffCurrency = tariff.currency ?? 'USD';
    const rates = {
      inputRate: checkNonNegFinite(tariff.inputRate, 'tariff.inputRate'),
      cacheReadRate: tariff.cacheReadRate != null ? checkNonNegFinite(tariff.cacheReadRate, 'tariff.cacheReadRate') : null,
      cacheWriteRate: tariff.cacheWriteRate != null ? checkNonNegFinite(tariff.cacheWriteRate, 'tariff.cacheWriteRate') : null,
      outputRate: checkNonNegFinite(tariff.outputRate, 'tariff.outputRate'),
      reasoningRate: tariff.reasoningRate != null ? checkNonNegFinite(tariff.reasoningRate, 'tariff.reasoningRate') : null,
    };

    if (cacheWrite > 0 && rates.cacheWriteRate === null) {
      uncertainty.push('missing_cache_write_rate');
    }
    if (cacheReadRaw !== null && cacheReadRaw > 0 && rates.cacheReadRate === null) {
      uncertainty.push('missing_cache_read_rate');
    }

    if (cacheStatus === 'unknown') {
      if (rates.cacheReadRate === null) {
        uncertainty.push('missing_cache_read_rate');
      }
      const maxCacheRead = inputMode === 'inclusive'
        ? Math.max(0, input - (inputIncludesCacheWrite ? cacheWrite : 0))
        : null;
      if (maxCacheRead !== null && rates.cacheReadRate !== null) {
        const lowRaw = computeRawTokenCost({ input, cacheRead: maxCacheRead, cacheWrite, output, reasoning }, rates, inputMode, inputIncludesCacheWrite, reasoningMode);
        const highRaw = computeRawTokenCost({ input, cacheRead: 0, cacheWrite, output, reasoning }, rates, inputMode, inputIncludesCacheWrite, reasoningMode);
        const rawMin = Math.min(lowRaw, highRaw);
        const rawMax = Math.max(lowRaw, highRaw);
        const bMin = convertCurrency(rawMin, tariffCurrency, targetCurrency, fx);
        const bMax = convertCurrency(rawMax, tariffCurrency, targetCurrency, fx);
        if (bMin !== null && bMax !== null) listBaseline = { min: bMin, max: bMax };
        const eMin = applyMultiplierAndRounding(rawMin, tariffCurrency, targetCurrency, fx, appliedMultiplier, minCharge, rounding);
        const eMax = applyMultiplierAndRounding(rawMax, tariffCurrency, targetCurrency, fx, appliedMultiplier, minCharge, rounding);
        if (eMin !== null && eMax !== null) expectedCost = { min: eMin, max: eMax };
      } else {
        uncertainty.push('unbounded_unknown_cache_in_exclusive_mode');
      }
    } else if (!uncertainty.includes('missing_cache_read_rate') && !uncertainty.includes('missing_cache_write_rate')) {
      const raw = computeRawTokenCost(
        { input, cacheRead: cacheReadRaw, cacheWrite, output, reasoning },
        rates,
        inputMode,
        inputIncludesCacheWrite,
        reasoningMode,
      );
      listBaseline = convertCurrency(raw, tariffCurrency, targetCurrency, fx);
      expectedCost = applyMultiplierAndRounding(raw, tariffCurrency, targetCurrency, fx, appliedMultiplier, minCharge, rounding);
      if (listBaseline === null || expectedCost === null) {
        uncertainty.push('missing_fx_for_tariff');
      }
    }
  }

  if (actualCost !== null && expectedCost !== null && !isRange(expectedCost)) {
    diff = actualCost - expectedCost;
  }
  if (actualCost !== null && listBaseline !== null && !isRange(listBaseline) && listBaseline > 0) {
    effectiveMultiplier = actualCost / listBaseline;
  }

  return {
    id: record.id ?? null,
    requestId: record.requestId ?? null,
    turnId: record.turnId ?? null,
    clientTag: record.clientTag ?? null,
    kind,
    status,
    channel,
    model: rawModel,
    canonicalModel,
    requestedAt: record.requestedAt ?? null,
    billedAt: record.billedAt ?? null,
    day: billedDay ?? requestedDay,
    requestedDay,
    billedDay,
    crossDayShift,
    sharedClient,
    inputMode,
    reasoningMode,
    cacheStatus,
    tokens: {
      input,
      cacheRead: cacheReadRaw,
      cacheWrite,
      output,
      reasoning,
      totalInput: totalInputTokens,
      uncachedInput: uncachedInputTokens,
    },
    hitRate: totalInputTokens !== null && totalInputTokens > 0 && cacheReadRaw !== null
      ? cacheReadRaw / totalInputTokens
      : null,
    appliedMultiplier,
    multipliers: { modelMultiplier, groupMultiplier, channelMultiplier, discount },
    currency: targetCurrency,
    listBaseline,
    expectedCost,
    actualCost,
    diff,
    effectiveMultiplier,
    routeNote: record.routeNote ?? null,
    flags,
    uncertainty,
  };
}

/**
 * Test whether a channel's input token field includes cacheRead by comparing
 * absolute residuals under 'inclusive' vs 'exclusive' hypotheses on cached records.
 */
export function detectInputInclusion(records = [], config = {}) {
  const candidates = records.filter((r) => (r.kind ?? 'charge') === 'charge' && (r.cacheRead ?? 0) > 0 && r.actualCost != null);
  const scoreMode = (mode) => {
    let count = 0;
    let absErrSum = 0;
    let excessCount = 0;
    for (const r of candidates) {
      const rec = reconcileRecord({ ...r, inputMode: mode }, config);
      if (rec.cacheStatus === 'excess') {
        excessCount += 1;
        continue;
      }
      if (rec.diff !== null) {
        count += 1;
        absErrSum += Math.abs(rec.diff);
      }
    }
    return {
      compared: count,
      excessCount,
      meanAbsError: count > 0 ? absErrSum / count : null,
    };
  };

  const inclusive = scoreMode('inclusive');
  const exclusive = scoreMode('exclusive');
  let verdict = 'inconclusive';
  if (inclusive.excessCount > 0 && exclusive.compared > 0 && inclusive.compared === 0) {
    verdict = 'exclusive';
  } else if (inclusive.meanAbsError !== null && exclusive.meanAbsError !== null) {
    if (inclusive.meanAbsError + 1e-12 < exclusive.meanAbsError) verdict = 'inclusive';
    else if (exclusive.meanAbsError + 1e-12 < inclusive.meanAbsError) verdict = 'exclusive';
  }
  return { testedRecords: candidates.length, verdict, inclusive, exclusive };
}

/**
 * Distinguish confirmed duplicate charges, suspected duplicates (without requestId),
 * failed-attempt retries, and legitimate multi-step tool follow-up sequences.
 */
export function classifyDuplicatesAndRetries(records = [], opts = {}) {
  const duplicateWindowMs = opts.duplicateWindowMs ?? 2000;
  const followupWindowMs = opts.followupWindowMs ?? 15000;

  const duplicateRequestIds = [];
  const suspectedDuplicates = [];
  const retryAttempts = [];
  const toolFollowupSequences = [];
  const recordTags = new Map();
  const addTag = (idx, tag) => {
    if (!recordTags.has(idx)) recordTags.set(idx, []);
    if (!recordTags.get(idx).includes(tag)) recordTags.get(idx).push(tag);
  };

  // 1. Confirmed duplicate requestId among charge events
  const byReqId = new Map();
  records.forEach((r, idx) => {
    if ((r.kind ?? 'charge') !== 'charge' || !r.requestId) return;
    if (!byReqId.has(r.requestId)) byReqId.set(r.requestId, []);
    byReqId.get(r.requestId).push(idx);
  });
  for (const [requestId, indices] of byReqId) {
    if (indices.length > 1) {
      duplicateRequestIds.push({ requestId, indices, count: indices.length });
      for (const idx of indices) addTag(idx, 'duplicate_request_id');
    }
  }

  // 2. Retries within same turnId where a prior attempt failed/aborted/errored
  const byTurn = new Map();
  records.forEach((r, idx) => {
    if (!r.turnId) return;
    if (!byTurn.has(r.turnId)) byTurn.set(r.turnId, []);
    byTurn.get(r.turnId).push({ idx, r, ms: toEpochMs(r.requestedAt ?? r.billedAt) });
  });
  for (const [turnId, items] of byTurn) {
    items.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    const hasFailure = items.some((x) => ['failed', 'aborted', 'error'].includes(x.r.status ?? 'ok'));
    if (hasFailure && items.length > 1) {
      retryAttempts.push({ turnId, indices: items.map((x) => x.idx), count: items.length });
      for (const item of items) addTag(item.idx, 'retry_attempt');
    }
  }

  // 3. Suspected duplicates without requestId: identical key tuple within duplicateWindowMs
  const sorted = records
    .map((r, idx) => ({ idx, r, ms: toEpochMs(r.requestedAt ?? r.billedAt) }))
    .filter((x) => (x.r.kind ?? 'charge') === 'charge')
    .sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));

  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    if (a.r.requestId) continue;
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j];
      if (b.r.requestId) continue;
      if (a.ms !== null && b.ms !== null && Math.abs(b.ms - a.ms) > duplicateWindowMs) break;
      const sameTuple =
        a.r.channel === b.r.channel &&
        a.r.model === b.r.model &&
        a.r.input === b.r.input &&
        (a.r.cacheRead ?? null) === (b.r.cacheRead ?? null) &&
        a.r.output === b.r.output &&
        a.r.actualCost === b.r.actualCost;
      if (sameTuple) {
        suspectedDuplicates.push({ indices: [a.idx, b.idx], deltaMs: a.ms !== null && b.ms !== null ? b.ms - a.ms : null });
        addTag(a.idx, 'suspected_duplicate_no_id');
        addTag(b.idx, 'suspected_duplicate_no_id');
      }
    }
  }

  // 4. Legitimate multi-step tool follow-up chains (monotonically increasing input, distinct output, short gaps)
  let chain = [];
  const flushChain = () => {
    if (chain.length >= 2) {
      toolFollowupSequences.push({
        channel: chain[0].r.channel ?? null,
        indices: chain.map((x) => x.idx),
        count: chain.length,
        startInput: chain[0].r.input,
        endInput: chain[chain.length - 1].r.input,
      });
      for (const item of chain) addTag(item.idx, 'tool_followup_sequence');
    }
    chain = [];
  };
  for (const item of sorted) {
    if (item.r.input == null || item.r.output == null || item.ms === null) {
      flushChain();
      continue;
    }
    if (chain.length === 0) {
      chain.push(item);
      continue;
    }
    const prev = chain[chain.length - 1];
    const gap = item.ms - prev.ms;
    const sameChannel = item.r.channel === prev.r.channel;
    const growing = item.r.input > prev.r.input;
    const distinct = item.r.output !== prev.r.output || item.r.actualCost !== prev.r.actualCost;
    if (sameChannel && gap >= 0 && gap <= followupWindowMs && growing && distinct) {
      chain.push(item);
    } else {
      flushChain();
      chain.push(item);
    }
  }
  flushChain();

  return {
    duplicateRequestIds,
    suspectedDuplicates,
    retryAttempts,
    toolFollowupSequences,
    tagsByIndex: Object.fromEntries([...recordTags.entries()].map(([k, v]) => [k, v])),
  };
}

/**
 * Explicitly guard quota-page percentages and balance diffs against being treated
 * as unique per-token unit prices.
 */
export function evaluateQuotaSnapshots(snapshots = []) {
  return snapshots.map((s, idx) => {
    const balanceDiff =
      typeof s?.balanceBefore === 'number' && Number.isFinite(s.balanceBefore) &&
      typeof s?.balanceAfter === 'number' && Number.isFinite(s.balanceAfter)
        ? s.balanceBefore - s.balanceAfter
        : null;
    return {
      index: idx,
      label: s?.label ?? `snapshot-${idx}`,
      windowType: s?.windowType ?? 'other',
      usedPercent: s?.usedPercent ?? null,
      balanceDiff,
      currency: s?.currency ?? null,
      periodStart: s?.periodStart ?? null,
      periodEnd: s?.periodEnd ?? null,
      unitPriceInferable: false,
      reason: s?.windowType === 'balance_diff'
        ? 'balance_diff_alone_cannot_determine_unique_unit_price_without_token_and_tariff_breakdown'
        : 'quota_percentage_has_no_absolute_monetary_denominator_or_token_breakdown',
    };
  });
}

function addToBucket(map, key, rec) {
  if (!map.has(key)) {
    map.set(key, {
      key,
      count: 0,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      actualCharge: 0,
      expectedCost: 0,
      listBaseline: 0,
      diff: 0,
      comparableCount: 0,
      unknownCacheCount: 0,
      missingTariffCount: 0,
      multipliers: new Set(),
    });
  }
  const b = map.get(key);
  b.count += 1;
  if (rec.kind === 'charge') {
    b.input += rec.tokens.input ?? 0;
    b.cacheRead += rec.tokens.cacheRead ?? 0;
    b.cacheWrite += rec.tokens.cacheWrite ?? 0;
    b.output += rec.tokens.output ?? 0;
    b.actualCharge += rec.actualCost ?? 0;
    if (rec.cacheStatus === 'unknown') b.unknownCacheCount += 1;
    if (rec.uncertainty.includes('missing_tariff_for_channel_model')) b.missingTariffCount += 1;
    if (typeof rec.listBaseline === 'number') b.listBaseline += rec.listBaseline;
    if (typeof rec.expectedCost === 'number') b.expectedCost += rec.expectedCost;
    if (typeof rec.diff === 'number') {
      b.diff += rec.diff;
      b.comparableCount += 1;
    }
    if (rec.effectiveMultiplier !== null) b.multipliers.add(round6(rec.effectiveMultiplier));
    else if (rec.appliedMultiplier !== null) b.multipliers.add(round6(rec.appliedMultiplier));
  }
}

function finalizeBuckets(map) {
  return [...map.values()].map((b) => ({
    key: b.key,
    count: b.count,
    input: b.input,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    output: b.output,
    actualCharge: round6(b.actualCharge),
    expectedCost: b.comparableCount > 0 ? round6(b.expectedCost) : null,
    listBaseline: b.listBaseline > 0 ? round6(b.listBaseline) : null,
    diff: b.comparableCount > 0 ? round6(b.diff) : null,
    effectiveMultiplier: b.listBaseline > 0 ? round6(b.actualCharge / b.listBaseline) : null,
    comparableCount: b.comparableCount,
    unknownCacheCount: b.unknownCacheCount,
    missingTariffCount: b.missingTariffCount,
    distinctMultipliers: [...b.multipliers].sort((x, y) => x - y),
  }));
}

/**
 * Full batch reconciliation: per-request, per-model, per-channel, per-day,
 * anomaly attribution, duplicate/retry classification, and quota snapshot isolation.
 */
export function reconcileBatch(input = {}) {
  const records = input.records ?? [];
  const config = {
    currency: input.currency ?? 'CNY',
    timezoneOffsetMinutes: input.timezoneOffsetMinutes ?? 480,
    primaryClient: input.primaryClient ?? null,
    fx: input.fx ?? {},
    rounding: input.rounding ?? null,
    aliases: input.aliases ?? {},
    tariffs: input.tariffs ?? [],
  };

  const byRequest = records.map((r) => reconcileRecord(r, config));
  const dupReport = classifyDuplicatesAndRetries(records, {
    duplicateWindowMs: input.duplicateWindowMs ?? 2000,
    followupWindowMs: input.followupWindowMs ?? 15000,
  });

  // Attach duplicate/retry/followup flags onto per-request results
  for (const [idxStr, tags] of Object.entries(dupReport.tagsByIndex)) {
    const rec = byRequest[Number(idxStr)];
    if (!rec) continue;
    for (const tag of tags) {
      if (!rec.flags.includes(tag)) rec.flags.push(tag);
    }
  }

  const modelBuckets = new Map();
  const channelBuckets = new Map();
  const dayBuckets = new Map();

  let actualChargeTotal = 0;
  let refundTotal = 0;
  let grantTotal = 0;
  let sharedClientChargeTotal = 0;
  let expectedTotal = 0;
  let listBaselineTotal = 0;
  let diffTotal = 0;
  let absDiffTotal = 0;
  let comparableCount = 0;
  let unpricedChargeCount = 0;
  let unknownCacheCount = 0;
  let excessCacheCount = 0;
  let crossDayShiftCount = 0;
  let zeroHitChargeCount = 0;
  let zeroHitActualTotal = 0;
  let cachedChargeCount = 0;
  let cachedActualTotal = 0;

  for (const r of byRequest) {
    if (r.kind === 'refund') {
      refundTotal += r.actualCost ?? 0;
      continue;
    }
    if (r.kind === 'grant') {
      grantTotal += r.actualCost ?? 0;
      continue;
    }
    actualChargeTotal += r.actualCost ?? 0;
    if (r.sharedClient) sharedClientChargeTotal += r.actualCost ?? 0;
    if (r.crossDayShift) crossDayShiftCount += 1;
    if (r.cacheStatus === 'unknown') unknownCacheCount += 1;
    if (r.cacheStatus === 'excess') excessCacheCount += 1;
    if (r.cacheStatus === 'zero_hit') {
      zeroHitChargeCount += 1;
      zeroHitActualTotal += r.actualCost ?? 0;
    } else if (r.cacheStatus === 'mixed' || r.cacheStatus === 'full_hit') {
      cachedChargeCount += 1;
      cachedActualTotal += r.actualCost ?? 0;
    }

    if (typeof r.listBaseline === 'number') listBaselineTotal += r.listBaseline;
    if (typeof r.expectedCost === 'number') expectedTotal += r.expectedCost;
    if (typeof r.diff === 'number') {
      diffTotal += r.diff;
      absDiffTotal += Math.abs(r.diff);
      comparableCount += 1;
    } else {
      unpricedChargeCount += 1;
    }

    addToBucket(modelBuckets, r.canonicalModel ?? 'unknown-model', r);
    addToBucket(channelBuckets, r.channel ?? 'unknown-channel', r);
    addToBucket(dayBuckets, r.day ?? 'unknown-day', r);
  }

  const byModel = finalizeBuckets(modelBuckets);
  const byChannel = finalizeBuckets(channelBuckets);
  const byDay = finalizeBuckets(dayBuckets);

  // Detect multiplier jumps across charges sharing a canonicalModel (or overall when model absent)
  const confirmedAnomalies = [];
  const possibleCauses = [];
  const minimalNextEvidence = [];

  for (const grp of byModel) {
    if (grp.distinctMultipliers.length >= 2) {
      const minM = grp.distinctMultipliers[0];
      const maxM = grp.distinctMultipliers[grp.distinctMultipliers.length - 1];
      if (minM > 0 && maxM / minM > 1.5) {
        confirmedAnomalies.push({
          type: 'multiplier_jump',
          model: grp.key,
          minMultiplier: minM,
          maxMultiplier: maxM,
          ratio: round6(maxM / minM),
        });
      }
    }
  }

  if (excessCacheCount > 0) {
    confirmedAnomalies.push({ type: 'excess_cache', count: excessCacheCount });
  }
  if (dupReport.duplicateRequestIds.length > 0) {
    confirmedAnomalies.push({
      type: 'duplicate_request_id',
      count: dupReport.duplicateRequestIds.length,
      groups: dupReport.duplicateRequestIds,
    });
  }
  if (dupReport.suspectedDuplicates.length > 0) {
    possibleCauses.push({
      type: 'suspected_duplicate_no_id',
      count: dupReport.suspectedDuplicates.length,
    });
    minimalNextEvidence.push('Provide anonymized upstream request_id to distinguish duplicates from concurrent calls.');
  }
  if (zeroHitChargeCount > 0 && cachedChargeCount > 0) {
    possibleCauses.push({
      type: 'intermittent_cache_miss_spike',
      zeroHitCount: zeroHitChargeCount,
      zeroHitActualTotal: round6(zeroHitActualTotal),
      cachedCount: cachedChargeCount,
      cachedActualTotal: round6(cachedActualTotal),
      zeroHitShare: actualChargeTotal > 0 ? round6(zeroHitActualTotal / actualChargeTotal) : null,
    });
  }
  if (crossDayShiftCount > 0) {
    possibleCauses.push({ type: 'cross_day_settlement_delay', count: crossDayShiftCount });
  }
  if (unknownCacheCount > 0) {
    minimalNextEvidence.push('Provide cacheRead token breakdown for records currently marked cache_read_unknown.');
  }
  if (unpricedChargeCount > 0) {
    minimalNextEvidence.push('Provide channel-specific tariff table (input/cacheRead/cacheWrite/output rates, currency, FX, effective dates) for unpriced records.');
  }

  const netActualTotal = actualChargeTotal - refundTotal - grantTotal;
  const explainedRatio =
    comparableCount > 0 && unpricedChargeCount === 0 && actualChargeTotal > 0
      ? Math.max(0, Math.min(1, (actualChargeTotal - absDiffTotal) / actualChargeTotal))
      : null;

  const residualUncertainty = [];
  if (unpricedChargeCount > 0) residualUncertainty.push(`unpriced_charges:${unpricedChargeCount}`);
  if (unknownCacheCount > 0) residualUncertainty.push(`unknown_cache:${unknownCacheCount}`);
  if (excessCacheCount > 0) residualUncertainty.push(`excess_cache:${excessCacheCount}`);
  if (dupReport.suspectedDuplicates.length > 0) residualUncertainty.push(`suspected_duplicates:${dupReport.suspectedDuplicates.length}`);

  const quotaEvaluations = evaluateQuotaSnapshots(input.quotaSnapshots ?? []);
  const inputInclusionCheck = config.tariffs.length > 0 ? detectInputInclusion(records, config) : null;

  return {
    currency: config.currency,
    timezoneOffsetMinutes: config.timezoneOffsetMinutes,
    summary: {
      totalRecords: records.length,
      chargeCount: byRequest.filter((r) => r.kind === 'charge').length,
      refundCount: byRequest.filter((r) => r.kind === 'refund').length,
      grantCount: byRequest.filter((r) => r.kind === 'grant').length,
      sharedClientChargeTotal: round6(sharedClientChargeTotal),
      comparableCount,
      unpricedChargeCount,
      listBaselineTotal: listBaselineTotal > 0 ? round6(listBaselineTotal) : null,
      expectedTotal: comparableCount > 0 ? round6(expectedTotal) : null,
      actualChargeTotal: round6(actualChargeTotal),
      refundTotal: round6(refundTotal),
      grantTotal: round6(grantTotal),
      netActualTotal: round6(netActualTotal),
      diffTotal: comparableCount > 0 ? round6(diffTotal) : null,
      explainedRatio: explainedRatio !== null ? round6(explainedRatio) : null,
      effectiveMultiplier: listBaselineTotal > 0 ? round6(actualChargeTotal / listBaselineTotal) : null,
      residualUncertainty,
      confirmedAnomalies,
      possibleCauses,
      minimalNextEvidence,
    },
    duplicatesAndRetries: dupReport,
    inputInclusionCheck,
    quotaEvaluations,
    byRequest,
    byModel,
    byChannel,
    byDay,
  };
}
