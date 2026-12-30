import {
  TOOL_STATES,
  ANONYMOUS_ID_PREFIX,
  DEFAULT_MAX_PENDING,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_COMPLETED_IDS,
} from './constants.mjs';
import {
  isValidTs,
  sanitizeAnonymousId,
  normalizeAllowedNames,
  sanitizeToolName,
  normalizeTerminalState,
} from './sanitize.mjs';
import { wrapToolCall } from './wrapper.mjs';

function positiveInt(v, fallback) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
}

function positiveFinite(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

export function createToolTrace(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const emit = typeof opts.emit === 'function' ? opts.emit : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const allowedSet = normalizeAllowedNames(opts.allowedNames);
  const maxPending = positiveInt(opts.maxPending, DEFAULT_MAX_PENDING);
  const timeoutMs = positiveFinite(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxCompletedIds = positiveInt(opts.maxCompletedIds, Math.max(DEFAULT_MAX_COMPLETED_IDS, maxPending * 4));
  const onEmitError = typeof opts.onEmitError === 'function' ? opts.onEmitError : null;

  const pending = new Map();
  const completedIds = new Set();
  let anonSeq = 0;
  let closed = false;

  const counters = {
    started: 0,
    emitted: 0,
    dropped: 0,
    timedOut: 0,
    cancelled: 0,
    duplicateStarts: 0,
    duplicateFinishes: 0,
    unknownFinishes: 0,
    clockSkewFinishes: 0,
    emitErrors: 0,
    unobservable: 0,
  };

  function safeNow() {
    try {
      const ts = nowFn();
      return isValidTs(ts) ? ts : null;
    } catch {
      return null;
    }
  }

  function reportEmitError(reasonEnum) {
    counters.emitErrors += 1;
    if (onEmitError) {
      try {
        onEmitError(reasonEnum);
      } catch {
        // 观测错误回调不得影响主流程
      }
    }
  }

  function safeEmit(record) {
    if (!emit) return;
    try {
      const maybePromise = emit(record);
      if (maybePromise !== null && (typeof maybePromise === 'object' || typeof maybePromise === 'function')
          && typeof maybePromise.then === 'function') {
        maybePromise.then(
          undefined,
          () => { reportEmitError('emit_rejected'); },
        );
      }
    } catch {
      reportEmitError('emit_threw');
    }
  }

  function rememberCompleted(id) {
    if (completedIds.has(id)) return;
    completedIds.add(id);
    while (completedIds.size > maxCompletedIds) {
      const oldest = completedIds.values().next().value;
      if (oldest === undefined) break;
      completedIds.delete(oldest);
    }
  }

  function finalizeEntry(entry, state, finishedAt) {
    pending.delete(entry.id);
    rememberCompleted(entry.id);

    // 严格显式白名单构造，绝不使用对象展开。
    const record = Object.freeze({
      id: entry.id,
      turnId: entry.turnId,
      name: entry.name,
      state,
      startedAt: entry.startedAt,
      finishedAt: isValidTs(finishedAt) ? finishedAt : null,
      retryOf: entry.retryOf,
    });

    counters.emitted += 1;
    if (state === TOOL_STATES.TIMEOUT) counters.timedOut += 1;
    else if (state === TOOL_STATES.CANCELLED) counters.cancelled += 1;
    else if (state === TOOL_STATES.UNOBSERVABLE) counters.unobservable += 1;

    safeEmit(record);
    return { emitted: true, record };
  }

  function sweep() {
    if (closed) return 0;
    const ts = safeNow();
    if (ts === null) return 0;

    const expired = [];
    for (const entry of pending.values()) {
      if (entry.startedAt !== null && (ts - entry.startedAt) >= timeoutMs) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      // 超时回收无真实结束时间戳，诚实记录为 null。
      finalizeEntry(entry, TOOL_STATES.TIMEOUT, null);
    }
    return expired.length;
  }

  function start(meta) {
    if (closed) {
      return { accepted: false, reason: 'closed', id: null };
    }

    const input = meta && typeof meta === 'object' ? meta : {};
    const sanitizedId = sanitizeAnonymousId(input.id);
    const id = sanitizedId ?? `${ANONYMOUS_ID_PREFIX}${++anonSeq}`;

    if (pending.has(id) || completedIds.has(id)) {
      counters.duplicateStarts += 1;
      return { accepted: false, reason: 'duplicate_id', id };
    }

    if (pending.size >= maxPending) {
      sweep();
      if (pending.size >= maxPending) {
        counters.dropped += 1;
        return { accepted: false, reason: 'max_pending_exceeded', id };
      }
    }

    const turnId = sanitizeAnonymousId(input.turnId);
    const name = sanitizeToolName(input.name, allowedSet);
    const retryCandidate = sanitizeAnonymousId(input.retryOf);
    // 仅在显式提供且非自身 ID 时认定重试关联。
    const retryOf = retryCandidate && retryCandidate !== id ? retryCandidate : null;
    const startedAt = isValidTs(input.startedAt) ? input.startedAt : safeNow();

    pending.set(id, { id, turnId, name, startedAt, retryOf });
    counters.started += 1;

    return { accepted: true, id, turnId, name, startedAt, retryOf };
  }

  function finish(meta) {
    if (closed) {
      return { emitted: false, reason: 'closed' };
    }

    const input = meta && typeof meta === 'object' ? meta : {};
    const id = sanitizeAnonymousId(input.id);
    if (!id) {
      counters.unknownFinishes += 1;
      return { emitted: false, reason: 'invalid_id' };
    }
    if (completedIds.has(id)) {
      counters.duplicateFinishes += 1;
      return { emitted: false, reason: 'duplicate_finish' };
    }
    const entry = pending.get(id);
    if (!entry) {
      counters.unknownFinishes += 1;
      return { emitted: false, reason: 'unknown_id' };
    }

    const state = normalizeTerminalState({
      state: input.state,
      errorKind: input.errorKind,
      error: Object.hasOwn(input, 'error') ? input.error : undefined,
    });

    let finishedAt;
    if (state === TOOL_STATES.UNOBSERVABLE) {
      finishedAt = null;
    } else if (Object.hasOwn(input, 'finishedAt')) {
      finishedAt = isValidTs(input.finishedAt) ? input.finishedAt : null;
    } else {
      finishedAt = safeNow();
    }

    if (entry.startedAt !== null && finishedAt !== null && finishedAt < entry.startedAt) {
      finishedAt = null;
      counters.clockSkewFinishes += 1;
    }

    return finalizeEntry(entry, state, finishedAt);
  }

  function cancelTurn(turnId) {
    if (closed) return 0;
    const cleanTurnId = sanitizeAnonymousId(turnId);
    if (!cleanTurnId) return 0;

    const targets = [];
    for (const entry of pending.values()) {
      if (entry.turnId === cleanTurnId) {
        targets.push(entry);
      }
    }
    if (targets.length === 0) return 0;

    const ts = safeNow();
    for (const entry of targets) {
      finalizeEntry(entry, TOOL_STATES.CANCELLED, ts);
    }
    return targets.length;
  }

  function close() {
    if (closed) return 0;
    const remaining = Array.from(pending.values());
    for (const entry of remaining) {
      finalizeEntry(entry, TOOL_STATES.CANCELLED, null);
    }
    closed = true;
    pending.clear();
    completedIds.clear();
    return remaining.length;
  }

  function stats() {
    return Object.freeze({
      started: counters.started,
      emitted: counters.emitted,
      dropped: counters.dropped,
      timedOut: counters.timedOut,
      cancelled: counters.cancelled,
      duplicateStarts: counters.duplicateStarts,
      duplicateFinishes: counters.duplicateFinishes,
      unknownFinishes: counters.unknownFinishes,
      clockSkewFinishes: counters.clockSkewFinishes,
      emitErrors: counters.emitErrors,
      unobservable: counters.unobservable,
      pending: pending.size,
      completedTracked: completedIds.size,
      closed,
    });
  }

  const api = {
    start,
    finish,
    cancelTurn,
    sweep,
    close,
    stats,
    wrap(fn, wrapOptions) {
      return wrapToolCall(api, fn, wrapOptions);
    },
  };

  return api;
}
