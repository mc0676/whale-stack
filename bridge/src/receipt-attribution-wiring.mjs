import { randomUUID } from 'node:crypto';
import {
  OUTCOMES,
  TURN_STATES,
  createReceiptAttributor,
  normalizeReceiptStatus,
  parseLegacyChatId,
  parseSnapshot,
} from '../../modules/receipt-attribution/index.mjs';

export const RECEIPT_ATTRIBUTION_MODES = Object.freeze({
  OFF: 'off',
  SHADOW: 'shadow',
  ACTIVE: 'active',
});

const VALID_MODES = new Set(Object.values(RECEIPT_ATTRIBUTION_MODES));
const VALID_OUTCOMES = new Set(Object.values(OUTCOMES));

const DEFAULT_FALLBACK_GRACE_MS = 3_000;
const DEFAULT_SESSION_POST_END_MAX_MS = 60_000;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 30_000;

const SNAPSHOT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS whale_receipt_attribution_snapshot(
    id INTEGER PRIMARY KEY CHECK(id=1),
    updated_at INTEGER NOT NULL,
    body TEXT NOT NULL
  )
`;

function nonNegativeInt(value, fallback) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return fallback;
}

function normalizeMode(raw) {
  if (typeof raw !== 'string') return RECEIPT_ATTRIBUTION_MODES.OFF;
  const clean = raw.trim().toLowerCase();
  return VALID_MODES.has(clean) ? clean : RECEIPT_ATTRIBUTION_MODES.OFF;
}

function safeClock(nowFn) {
  try {
    const val = nowFn();
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
  } catch {
    // Fall back to wall clock below.
  }
  return Date.now();
}

function resolveTime(explicitAt, nowFn) {
  if (typeof explicitAt === 'number' && Number.isSafeInteger(explicitAt) && explicitAt >= 0) {
    return explicitAt;
  }
  return safeClock(nowFn);
}

function resolveScope(input) {
  const chat = input?.chat ?? input?.chatId;
  if (typeof chat === 'string' && chat.trim()) {
    return parseLegacyChatId(chat, { accountId: input?.accountId ? String(input.accountId) : '' });
  }
  if (typeof input?.platform === 'string' && typeof input?.conversationId === 'string') {
    return Object.freeze({
      platform: input.platform,
      conversationId: input.conversationId,
      accountId: input?.accountId ? String(input.accountId) : '',
    });
  }
  return null;
}

function mapTurnEndState(outcome, silent) {
  const raw = typeof outcome === 'string' ? outcome.trim().toLowerCase() : '';
  if (raw === 'failed' || raw === 'error') return TURN_STATES.FAILED;
  if (raw === 'timeout') return TURN_STATES.TIMEOUT;
  if (raw === 'cancelled' || raw === 'canceled' || raw === 'aborted') return TURN_STATES.CANCELLED;
  if (raw === 'blocked') return TURN_STATES.BLOCKED;
  if (raw === 'superseded') return TURN_STATES.SUPERSEDED;
  if (raw === 'silent' || silent === true) return TURN_STATES.SILENT;
  return TURN_STATES.COMPLETED;
}

function isAttributionResult(input) {
  return Boolean(
    input
    && typeof input === 'object'
    && typeof input.outcome === 'string'
    && VALID_OUTCOMES.has(input.outcome)
    && input.chat === undefined
    && input.chatId === undefined
    && input.platform === undefined,
  );
}

function formatActiveResolution(res) {
  if (!res || typeof res !== 'object') {
    return Object.freeze({
      matched: false,
      turnId: null,
      needsReview: true,
      conflict: false,
      candidates: Object.freeze([]),
      reasonCode: 'invalid_receipt',
      evidence: '',
      outcome: null,
      lateMs: 0,
      anomalies: Object.freeze([]),
    });
  }
  const matched = Boolean(
    res.turnId
    && (
      res.outcome === OUTCOMES.ATTRIBUTED
      || (res.outcome === OUTCOMES.DUPLICATE && res.resolvedOutcome === OUTCOMES.ATTRIBUTED)
    ),
  );
  const needsReview = res.outcome === OUTCOMES.NEEDS_REVIEW
    || (res.outcome === OUTCOMES.DUPLICATE && res.resolvedOutcome === OUTCOMES.NEEDS_REVIEW);
  const conflict = res.outcome === OUTCOMES.CONFLICT;

  return Object.freeze({
    matched,
    turnId: matched ? String(res.turnId) : null,
    needsReview,
    conflict,
    candidates: Object.freeze(Array.isArray(res.candidates) ? [...res.candidates] : []),
    reasonCode: typeof res.reason === 'string' ? res.reason : '',
    evidence: typeof res.evidence === 'string' ? res.evidence : '',
    outcome: res.outcome ?? null,
    lateMs: Number.isSafeInteger(res.lateMs) && res.lateMs >= 0 ? res.lateMs : 0,
    anomalies: Object.freeze(Array.isArray(res.anomalies) ? [...res.anomalies] : []),
  });
}

/**
 * Normalizes receipt-attribution bridge configuration from config + environment.
 * Defaults to `'off'`; invalid mode values fail closed to `'off'`.
 */
export function normalizeReceiptAttributionConfig(cfg, env = process.env) {
  const raw = cfg?.storage?.receiptAttribution && typeof cfg.storage.receiptAttribution === 'object'
    ? cfg.storage.receiptAttribution
    : {};

  const envModeRaw = env?.WHALE_RECEIPT_ATTRIBUTION_MODE;
  const hasEnvMode = typeof envModeRaw === 'string' && envModeRaw.trim() !== '';
  const mode = hasEnvMode
    ? normalizeMode(envModeRaw)
    : (raw.mode !== undefined && raw.mode !== null && String(raw.mode).trim() !== ''
      ? normalizeMode(String(raw.mode))
      : RECEIPT_ATTRIBUTION_MODES.OFF);

  return Object.freeze({
    mode,
    fallbackGraceMs: nonNegativeInt(raw.fallbackGraceMs, DEFAULT_FALLBACK_GRACE_MS),
    sessionPostEndMaxMs: nonNegativeInt(raw.sessionPostEndMaxMs, DEFAULT_SESSION_POST_END_MAX_MS),
    snapshotIntervalMs: nonNegativeInt(raw.snapshotIntervalMs, DEFAULT_SNAPSHOT_INTERVAL_MS),
  });
}

/**
 * Creates the bridge receipt-attribution lifecycle & SQLite snapshot facade.
 * - `'off'`: lightweight no-op facade.
 * - `'shadow'`: tracks full lifecycle + shadow parity/divergence counts without overriding legacy routing.
 * - `'active'`: full lifecycle + SQLite snapshot persistence + active receipt attribution resolution.
 */
export function createBridgeReceiptAttribution({
  db = null,
  cfg = null,
  env = process.env,
  logger = null,
  now,
} = {}) {
  const config = normalizeReceiptAttributionConfig(cfg, env);
  const nowFn = typeof now === 'function' ? now : Date.now;

  if (config.mode === RECEIPT_ATTRIBUTION_MODES.OFF) {
    return Object.freeze({
      mode: RECEIPT_ATTRIBUTION_MODES.OFF,
      config,
      onTurnStart() { return null; },
      onTurnAdopt() { return null; },
      onTurnEnd() { return null; },
      onDispatch() { return null; },
      onReceipt() { return null; },
      compareShadow() { return null; },
      resolveActive() { return null; },
      stats() {
        return Object.freeze({
          mode: RECEIPT_ATTRIBUTION_MODES.OFF,
          attributor: null,
          pendingReviewCount: 0,
          shadowComparisons: 0,
          shadowDivergences: 0,
          lastSnapshotAt: null,
        });
      },
      listPendingReviews() { return Object.freeze([]); },
      snapshot() { return null; },
      flush() { return false; },
      close() { return false; },
    });
  }

  let lastSnapshotAt = null;
  let snapshotHydrated = false;
  let snapshotFailures = 0;
  let shadowComparisons = 0;
  let shadowDivergences = 0;
  let dirty = false;
  let closed = false;

  if (db?.exec) {
    try {
      db.exec(SNAPSHOT_TABLE_SQL);
    } catch {
      snapshotFailures += 1;
      try { logger?.warn?.('[receipt-attribution] snapshot_table_init_failed'); } catch {}
    }
  }

  const restartId = `boot-${safeClock(nowFn)}-${randomUUID().slice(0, 8)}`;

  let hydratedRaw = null;
  if (db?.prepare) {
    try {
      const row = db.prepare(
        'SELECT updated_at, body FROM whale_receipt_attribution_snapshot WHERE id = 1',
      ).get();
      if (row && typeof row.body === 'string' && row.body.trim()) {
        const parsedJson = JSON.parse(row.body);
        // Validate strict scalar schema before hydrating into attributor.
        parseSnapshot(parsedJson);
        hydratedRaw = parsedJson;
        if (Number.isSafeInteger(row.updated_at) && row.updated_at >= 0) {
          lastSnapshotAt = row.updated_at;
        }
      }
    } catch {
      snapshotFailures += 1;
      hydratedRaw = null;
      try { logger?.warn?.('[receipt-attribution] snapshot_corrupt_fail_open'); } catch {}
    }
  }

  let attributor;
  const baseAttributorOptions = {
    now: () => safeClock(nowFn),
    restartId,
    fallbackGraceMs: config.fallbackGraceMs,
    sessionPostEndMaxMs: config.sessionPostEndMaxMs,
  };
  if (hydratedRaw) {
    try {
      attributor = createReceiptAttributor({
        ...baseAttributorOptions,
        snapshot: hydratedRaw,
      });
      snapshotHydrated = true;
    } catch {
      snapshotFailures += 1;
      lastSnapshotAt = null;
      try { logger?.warn?.('[receipt-attribution] snapshot_hydrate_fail_open'); } catch {}
      attributor = createReceiptAttributor(baseAttributorOptions);
    }
  } else {
    attributor = createReceiptAttributor(baseAttributorOptions);
  }

  function onTurnStart({ trace, traceId, chat, chatId, sid, sessionId, mid, at, accountId } = {}) {
    const resolvedTrace = trace ?? traceId;
    if (!resolvedTrace) return null;
    try {
      const scope = resolveScope({ chat, chatId, accountId });
      if (!scope) return null;
      const res = attributor.registerTurn({
        turnId: String(resolvedTrace),
        platform: scope.platform,
        conversationId: scope.conversationId,
        accountId: scope.accountId,
        sessionId: (sid ?? sessionId) ? String(sid ?? sessionId) : '',
        inboundEventId: (mid !== undefined && mid !== null && String(mid) !== '') ? String(mid) : '',
        startedAt: resolveTime(at, nowFn),
        state: TURN_STATES.PREPARED,
      });
      dirty = true;
      return res;
    } catch {
      return null;
    }
  }

  function onTurnAdopt({ trace, traceId, sid, sessionId, adoptedAt, at } = {}) {
    const resolvedTrace = trace ?? traceId;
    if (!resolvedTrace) return null;
    try {
      const res = attributor.adoptTurn(String(resolvedTrace), {
        adoptedAt: resolveTime(adoptedAt ?? at, nowFn),
        sessionId: (sid ?? sessionId) ? String(sid ?? sessionId) : '',
      });
      dirty = true;
      return res;
    } catch {
      return null;
    }
  }

  function onTurnEnd({ trace, traceId, endedAt, at, outcome, silent } = {}) {
    const resolvedTrace = trace ?? traceId;
    if (!resolvedTrace) return null;
    try {
      const state = mapTurnEndState(outcome, silent);
      const res = attributor.endTurn(String(resolvedTrace), {
        endedAt: resolveTime(endedAt ?? at, nowFn),
        state,
      });
      dirty = true;
      return res;
    } catch {
      return null;
    }
  }

  function onDispatch({
    dispatchId,
    idempotencyKey,
    trace,
    traceId,
    chat,
    chatId,
    sid,
    sessionId,
    replyTo,
    replyToEventId,
    at,
    dispatchedAt,
    accountId,
  } = {}) {
    if (!dispatchId) return null;
    try {
      const scope = resolveScope({ chat, chatId, accountId });
      if (!scope) return null;
      const resolvedTrace = trace ?? traceId;
      const resolvedReply = replyTo ?? replyToEventId;
      const res = attributor.registerDispatch({
        dispatchId: String(dispatchId),
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
        turnId: resolvedTrace ? String(resolvedTrace) : '',
        platform: scope.platform,
        conversationId: scope.conversationId,
        accountId: scope.accountId,
        sessionId: (sid ?? sessionId) ? String(sid ?? sessionId) : '',
        replyToEventId: (resolvedReply !== undefined && resolvedReply !== null && String(resolvedReply) !== '')
          ? String(resolvedReply)
          : '',
        dispatchedAt: resolveTime(at ?? dispatchedAt, nowFn),
      });
      dirty = true;
      return res;
    } catch {
      return null;
    }
  }

  function onReceipt({
    chat,
    chatId,
    platform,
    conversationId,
    accountId,
    dispatchId,
    idempotencyKey,
    receiptId,
    trace,
    traceId,
    sid,
    sessionId,
    replyTo,
    replyToEventId,
    messageId,
    status,
    ok,
    confirmed,
    dispatchedAt,
    at,
    observedAt,
  } = {}) {
    try {
      const scope = resolveScope({ chat, chatId, platform, conversationId, accountId });
      if (!scope) return null;
      const resolvedTrace = trace ?? traceId;
      const resolvedReply = replyTo ?? replyToEventId;
      const normalizedStatus = normalizeReceiptStatus({ status, ok, confirmed });
      const res = attributor.recordReceipt({
        platform: scope.platform,
        conversationId: scope.conversationId,
        accountId: scope.accountId,
        receiptId: receiptId ? String(receiptId) : '',
        messageId: (messageId !== undefined && messageId !== null && String(messageId) !== '')
          ? String(messageId)
          : '',
        dispatchId: dispatchId ? String(dispatchId) : '',
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
        turnId: resolvedTrace ? String(resolvedTrace) : '',
        sessionId: (sid ?? sessionId) ? String(sid ?? sessionId) : '',
        replyToEventId: (resolvedReply !== undefined && resolvedReply !== null && String(resolvedReply) !== '')
          ? String(resolvedReply)
          : '',
        status: normalizedStatus,
        dispatchedAt: Number.isSafeInteger(dispatchedAt) && dispatchedAt >= 0 ? dispatchedAt : undefined,
        observedAt: resolveTime(at ?? observedAt, nowFn),
      });
      dirty = true;
      return res;
    } catch {
      return null;
    }
  }

  function compareShadow({ legacyTrace, attributionResult } = {}) {
    const legacy = legacyTrace !== undefined && legacyTrace !== null && String(legacyTrace).trim() !== ''
      ? String(legacyTrace).trim()
      : null;
    const outcome = typeof attributionResult?.outcome === 'string' ? attributionResult.outcome : null;
    const engineHasTurn = Boolean(
      attributionResult?.turnId
      && (
        outcome === OUTCOMES.ATTRIBUTED
        || (outcome === OUTCOMES.DUPLICATE && attributionResult?.resolvedOutcome === OUTCOMES.ATTRIBUTED)
      ),
    );
    const engineTrace = engineHasTurn ? String(attributionResult.turnId) : null;

    shadowComparisons += 1;
    const diverged = legacy !== engineTrace;
    if (diverged) {
      shadowDivergences += 1;
    }

    let kind = 'parity';
    if (diverged) {
      if (!legacy && engineTrace) kind = 'engine_only';
      else if (legacy && !engineTrace) kind = 'legacy_only';
      else kind = 'trace_mismatch';
    }

    return Object.freeze({
      parity: !diverged,
      diverged,
      kind,
      legacyTrace: legacy,
      engineTrace,
      outcome,
      reason: typeof attributionResult?.reason === 'string' ? attributionResult.reason : '',
      evidence: typeof attributionResult?.evidence === 'string' ? attributionResult.evidence : '',
    });
  }

  function resolveActive(receiptInput) {
    if (config.mode !== RECEIPT_ATTRIBUTION_MODES.ACTIVE) {
      return null;
    }
    if (!receiptInput || typeof receiptInput !== 'object') {
      return formatActiveResolution(null);
    }
    const res = isAttributionResult(receiptInput)
      ? receiptInput
      : onReceipt(receiptInput);
    return formatActiveResolution(res);
  }

  function listPendingReviews(limit) {
    const items = attributor.listPendingReviews();
    if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 0) {
      if (limit === 0) return Object.freeze([]);
      return Object.freeze(items.slice(-limit));
    }
    return Object.freeze(items);
  }

  function snapshot() {
    return attributor.exportSnapshot(safeClock(nowFn));
  }

  function stats() {
    const attrStats = attributor.stats();
    return Object.freeze({
      mode: config.mode,
      attributor: attrStats,
      pendingReviewCount: attrStats.stored.pendingReview,
      shadowComparisons,
      shadowDivergences,
      lastSnapshotAt,
      snapshotHydrated,
      snapshotFailures,
    });
  }

  function flush() {
    if (!db?.prepare) return false;
    try {
      const at = safeClock(nowFn);
      const snap = attributor.exportSnapshot(at);
      const body = JSON.stringify(snap);
      db.prepare(`
        INSERT INTO whale_receipt_attribution_snapshot(id, updated_at, body)
        VALUES(1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          body = excluded.body
      `).run(at, body);
      lastSnapshotAt = at;
      dirty = false;
      return true;
    } catch {
      snapshotFailures += 1;
      try { logger?.warn?.('[receipt-attribution] snapshot_write_failed'); } catch {}
      return false;
    }
  }

  let intervalTimer = null;
  if (config.snapshotIntervalMs > 0 && db?.prepare) {
    intervalTimer = setInterval(() => {
      if (dirty && !closed) {
        flush();
      }
    }, config.snapshotIntervalMs);
    intervalTimer.unref?.();
  }

  function close() {
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (closed) return false;
    flush();
    closed = true;
    return true;
  }

  return Object.freeze({
    mode: config.mode,
    config,
    onTurnStart,
    onTurnAdopt,
    onTurnEnd,
    onDispatch,
    onReceipt,
    compareShadow,
    resolveActive,
    stats,
    listPendingReviews,
    snapshot,
    flush,
    close,
  });
}
