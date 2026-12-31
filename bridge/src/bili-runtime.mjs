/**
 * Bilibili runtime cutover facade (legacy <-> R6 platform-v1).
 *
 * Security & correctness invariants:
 *   1. Default runtime is 'legacy'; any unknown value fails closed to 'legacy'.
 *   2. Single-owner anti-duplicate-send guarantee: at most ONE backend (legacy OR v1)
 *      ever holds a live DM transport at any moment. Switching disarms the previous
 *      owner BEFORE arming the new owner, and rejects switching while any delivery
 *      is in-flight (`in_flight_active`).
 *   3. Strict SQLite isolation: v1 DM state lives in its own `bili-v1.db` (or ':memory:')
 *      and NEVER shares `gateway.db`, preventing `bili_dm_deliveries` schema collisions.
 *   4. Zero raw secrets, credentials, cookies, filesystem paths, or raw DM text in
 *      logs or `modeInfo()` snapshots.
 */
import path from 'node:path';
import {
  BiliDeliveryManager,
  BILI_DELIVERY_CODES,
} from './bili-delivery.mjs';
import {
  BILI_ERROR_CODES,
  createBiliWebImTransport,
  createDisabledDmTransport,
} from '../../tools/bili/lib/dm-transport.mjs';
import {
  DM_CODES,
  createBiliDmEngine,
  createDisabledDmService,
  createSqliteDmStore,
} from '../../modules/bili-adapter/dm/index.mjs';
import { isValidDmSessionId } from '../../modules/bili-adapter/dm/constants.mjs';

export const BILI_RUNTIMES = Object.freeze({
  LEGACY: 'legacy',
  V1: 'v1',
});

const POSITIVE_MID_RE = /^[1-9]\d*$/;
const KILL_SWITCH_OFF_RE = /^(?:off|0|false|no|stop|disabled)$/i;
const TRUE_RE = /^(?:1|true|yes|on)$/i;
const FALSE_RE = /^(?:0|false|no|off)$/i;

function isKillSwitchOff(value) {
  return value !== undefined && value !== null && KILL_SWITCH_OFF_RE.test(String(value).trim());
}

function parseBoolFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim();
  if (!s) return fallback;
  if (TRUE_RE.test(s)) return true;
  if (FALSE_RE.test(s)) return false;
  return fallback;
}

function parseRuntimeName(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === BILI_RUNTIMES.V1) return BILI_RUNTIMES.V1;
  return BILI_RUNTIMES.LEGACY;
}

function sameFilePath(a, b) {
  if (!a || !b || a === ':memory:' || b === ':memory:') return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function deriveSafeSiblingDbPath(gatewayDbPath) {
  if (!gatewayDbPath || gatewayDbPath === ':memory:') return ':memory:';
  const resolved = path.resolve(gatewayDbPath);
  const dir = path.dirname(resolved);
  const candidate = path.join(dir, 'bili-v1.db');
  if (sameFilePath(candidate, resolved)) {
    return path.join(dir, 'bili-v1.isolated.db');
  }
  return candidate;
}

function resolveV1DbPath(rawV1DbPath, gatewayDbPath) {
  const gw = String(gatewayDbPath ?? '').trim();
  const explicit = String(rawV1DbPath ?? '').trim();
  if (explicit === ':memory:') return ':memory:';
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (gw && gw !== ':memory:' && sameFilePath(resolved, gw)) {
      return deriveSafeSiblingDbPath(gw);
    }
    return resolved;
  }
  if (!gw || gw === ':memory:') return ':memory:';
  return deriveSafeSiblingDbPath(gw);
}

/**
 * Normalize Bilibili runtime configuration with fail-closed defaults and
 * guaranteed DB isolation from `gateway.db`.
 */
export function normalizeBiliRuntimeConfig(cfg = {}, env = process.env) {
  const e = env || {};
  const bili = cfg?.bili || {};
  const legacyDelivery = cfg?.behavior?.biliDelivery || {};
  const rawEnvRuntime = e.WHALE_BILI_RUNTIME !== undefined ? String(e.WHALE_BILI_RUNTIME).trim() : '';
  const rawCfgRuntime = bili.runtime !== undefined ? String(bili.runtime).trim() : '';
  const runtime = rawEnvRuntime
    ? parseRuntimeName(rawEnvRuntime)
    : rawCfgRuntime
      ? parseRuntimeName(rawCfgRuntime)
      : BILI_RUNTIMES.LEGACY;

  const gatewayDbPath = String(cfg?.storage?.dbPath ?? '').trim();
  const rawV1Db = (e.WHALE_BILI_V1_DB !== undefined && String(e.WHALE_BILI_V1_DB).trim() !== '')
    ? e.WHALE_BILI_V1_DB
    : bili.v1DbPath;
  const v1DbPath = resolveV1DbPath(rawV1Db, gatewayDbPath);

  const cfgV1 = bili.v1 && typeof bili.v1 === 'object' ? bili.v1 : {};
  const dm = parseBoolFlag(e.WHALE_BILI_V1_DM, parseBoolFlag(cfgV1.dm, true));
  const browse = parseBoolFlag(e.WHALE_BILI_V1_BROWSE, parseBoolFlag(cfgV1.browse, true));
  const social = parseBoolFlag(e.WHALE_BILI_V1_SOCIAL, parseBoolFlag(cfgV1.social, true));
  // allowWrite strictly defaults false (fail-closed)
  const allowWrite = parseBoolFlag(e.WHALE_BILI_V1_ALLOW_WRITE, parseBoolFlag(cfgV1.allowWrite, false)) === true;
  const pollerOwned = parseBoolFlag(
    e.WHALE_BILI_V1_POLLER_OWNED,
    parseBoolFlag(cfgV1.pollerOwned ?? bili.v1PollerOwned, false),
  ) === true;

  const autoSend = !isKillSwitchOff(e.WHALE_BILI_AUTO_SEND)
    && legacyDelivery.autoSend !== false
    && bili.autoSend !== false;

  const allowPeerAutoSend = legacyDelivery.allowPeerAutoSend === true
    || bili.allowPeerAutoSend === true
    || String(e.WHALE_BILI_ALLOW_PEER_AUTO_SEND ?? '').trim() === '1';

  const rawOwnerMid = String(e.WHALE_BILI_OWNER_MID ?? bili.ownerMid ?? legacyDelivery.ownerMid ?? '').trim();
  const rawAccountMid = String(e.WHALE_BILI_ACCOUNT_MID ?? bili.accountMid ?? legacyDelivery.accountMid ?? '').trim();

  return Object.freeze({
    runtime,
    v1DbPath,
    v1: Object.freeze({
      dm,
      browse,
      social,
      allowWrite,
      pollerOwned,
    }),
    autoSend,
    allowPeerAutoSend,
    ownerMid: POSITIVE_MID_RE.test(rawOwnerMid) ? rawOwnerMid : '',
    accountMid: POSITIVE_MID_RE.test(rawAccountMid) ? rawAccountMid : '',
    credPath: String(legacyDelivery.credPath || bili.credPath || '').trim(),
    timeoutMs: Math.max(500, Number(legacyDelivery.timeoutMs ?? bili.timeoutMs) || 8000),
    bindingTtlMs: Math.max(1000, Number(legacyDelivery.bindingTtlMs ?? bili.bindingTtlMs) || 600_000),
  });
}

/**
 * Adapts `tools/bili/lib/dm-transport.mjs` (`sendText`, `verifyReceipt`/`verifySent`,
 * `fetchRecent`/`dmFetch`) into the DM service contract expected by
 * `modules/bili-adapter/dm/engine.mjs` (`createBiliDmEngine`).
 *
 * When `!autoSendEnabled()` or transport is disabled, refuses sends with
 * `AUTO_SEND_DISABLED` without ever touching the underlying transport or network.
 */
export function createLiveBiliDmService({
  transport = null,
  autoSendEnabled = () => true,
  fetchRecent = null,
} = {}) {
  const isEnabled = () => {
    try {
      if (typeof autoSendEnabled === 'function') return autoSendEnabled() === true;
      return autoSendEnabled !== false;
    } catch {
      return false;
    }
  };

  const effectiveKind = !transport || transport.transportKind === 'disabled'
    ? 'disabled'
    : String(transport.transportKind || 'bili-web-im');

  const verifyImpl = typeof transport?.verifyReceipt === 'function'
    ? transport.verifyReceipt.bind(transport)
    : typeof transport?.verifySent === 'function'
      ? transport.verifySent.bind(transport)
      : null;

  const recentImpl = typeof fetchRecent === 'function'
    ? fetchRecent
    : typeof transport?.fetchRecent === 'function'
      ? transport.fetchRecent.bind(transport)
      : typeof transport?.dmFetch === 'function'
        ? transport.dmFetch.bind(transport)
        : typeof transport?.recent === 'function'
          ? transport.recent.bind(transport)
          : typeof transport?.fetchHistory === 'function'
            ? transport.fetchHistory.bind(transport)
            : null;

  return {
    get transportKind() {
      if (!isEnabled() || !transport || transport.transportKind === 'disabled') return 'disabled';
      return effectiveKind;
    },

    async sendText(req) {
      if (!isEnabled() || !transport || transport.transportKind === 'disabled' || typeof transport.sendText !== 'function') {
        return {
          status: 'failed',
          errorCode: DM_CODES.AUTO_SEND_DISABLED,
          transportKind: 'disabled',
        };
      }
      const res = await transport.sendText({
        accountMid: String(req?.accountMid ?? ''),
        targetMid: String(req?.targetMid ?? ''),
        text: String(req?.text ?? ''),
        idempotencyKey: String(req?.idempotencyKey ?? ''),
      });
      return {
        ...(res || {}),
        transportKind: String(res?.transportKind || effectiveKind),
      };
    },

    async verifyReceipt(req) {
      if (!transport || transport.transportKind === 'disabled' || !verifyImpl) {
        return {
          status: 'unknown',
          errorCode: DM_CODES.VERIFY_UNAVAILABLE,
          transportKind: effectiveKind,
        };
      }
      const res = await verifyImpl({
        accountMid: String(req?.accountMid ?? ''),
        targetMid: String(req?.targetMid ?? ''),
        text: String(req?.text ?? ''),
        sentAfterSec: Number(req?.sentAfterSec || 0),
        msgKey: String(req?.msgKey ?? ''),
        idempotencyKey: String(req?.idempotencyKey ?? ''),
      });
      return {
        ...(res || {}),
        transportKind: String(res?.transportKind || effectiveKind),
      };
    },

    async fetchHistory(req) {
      if (!recentImpl) return [];
      try {
        const raw = await recentImpl(req);
        if (Array.isArray(raw)) return raw;
        if (Array.isArray(raw?.messages)) return raw.messages;
        if (Array.isArray(raw?.items)) return raw.items;
        return [];
      } catch {
        return [];
      }
    },

    async recent(req) {
      if (!recentImpl) return [];
      try {
        const raw = await recentImpl(req);
        if (Array.isArray(raw)) return raw;
        if (Array.isArray(raw?.messages)) return raw.messages;
        if (Array.isArray(raw?.items)) return raw.items;
        return [];
      } catch {
        return [];
      }
    },
  };
}

function adaptLegacyHooks(hooks = {}) {
  if (!hooks || typeof hooks !== 'object') return {};
  const hasConfirmed = typeof hooks.recordConfirmed === 'function';
  const hasSent = typeof hooks.recordSent === 'function';
  if (!hasSent || (hasConfirmed && hooks.recordConfirmed === hooks.recordSent)) {
    return hooks;
  }
  return {
    ...hooks,
    recordConfirmed: async (payload) => {
      if (hasConfirmed) await hooks.recordConfirmed(payload);
      await hooks.recordSent(payload);
    },
  };
}

function normalizeConversationForCursor(talkerId, ownerMid) {
  const raw = String(talkerId ?? '').trim();
  if (!raw) return '';
  if (raw === 'bili:owner' || raw === 'owner') return 'bili:owner';
  if (/^bili:peer:[1-9]\d*$/.test(raw)) return raw;
  if (POSITIVE_MID_RE.test(raw)) {
    if (ownerMid && raw === ownerMid) return 'bili:owner';
    return `bili:peer:${raw}`;
  }
  return '';
}

/**
 * Single-owner Bilibili runtime facade exposing the full `BiliDeliveryManager`
 * surface expected by `bridge/src/bridge.mjs`, plus safe runtime switching,
 * observability (`modeInfo`), and lossless cursor export/import.
 */
export function createBiliRuntimeFacade({
  db = null,
  cfg = {},
  logger = null,
  now = Date.now,
  env = process.env,
  legacyTransport = null,
  v1Transport = null,
  createLegacyManager = null,
} = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const runtimeEnv = env || process.env;
  const baseCfg = normalizeBiliRuntimeConfig(cfg, runtimeEnv);

  const domains = {
    dm: baseCfg.v1.dm,
    browse: baseCfg.v1.browse,
    social: baseCfg.v1.social,
    allowWrite: baseCfg.v1.allowWrite,
    pollerOwned: baseCfg.v1.pollerOwned,
  };

  let currentRuntime = baseCfg.runtime;
  const computeEffectiveDmBackend = (rt) => (
    rt === BILI_RUNTIMES.V1 && domains.dm === true ? BILI_RUNTIMES.V1 : BILI_RUNTIMES.LEGACY
  );
  let effectiveDmBackend = computeEffectiveDmBackend(currentRuntime);
  let closed = false;

  const deliveryBaseConfig = {
    ...(cfg?.behavior?.biliDelivery || {}),
    autoSend: baseCfg.autoSend,
    allowPeerAutoSend: baseCfg.allowPeerAutoSend,
    accountMid: baseCfg.accountMid,
    ownerMid: baseCfg.ownerMid,
    credPath: baseCfg.credPath,
    timeoutMs: baseCfg.timeoutMs,
    bindingTtlMs: baseCfg.bindingTtlMs,
  };

  // Lazy live transport resolvers — only invoked for the active owner!
  let cachedLegacyLiveTransport = legacyTransport || null;
  let cachedV1LiveTransport = v1Transport || null;

  function resolveLegacyLiveTransport() {
    if (!baseCfg.autoSend || isKillSwitchOff(runtimeEnv.WHALE_BILI_AUTO_SEND)) {
      return createDisabledDmTransport();
    }
    if (!cachedLegacyLiveTransport) {
      cachedLegacyLiveTransport = createBiliWebImTransport({
        credPath: baseCfg.credPath,
        timeoutMs: baseCfg.timeoutMs,
      });
    }
    return cachedLegacyLiveTransport;
  }

  function resolveV1LiveTransport() {
    if (!baseCfg.autoSend || isKillSwitchOff(runtimeEnv.WHALE_BILI_AUTO_SEND)) {
      return createDisabledDmTransport();
    }
    if (!cachedV1LiveTransport) {
      cachedV1LiveTransport = createBiliWebImTransport({
        credPath: baseCfg.credPath,
        timeoutMs: baseCfg.timeoutMs,
      });
    }
    return cachedV1LiveTransport;
  }

  // Track active in-flight calls across both backends so switchRuntime never races.
  let activeInFlight = 0;

  // Facade-level counters & enum log support (matches BiliDeliveryManager calls in bridge.mjs).
  const facadeCounters = {
    total: 0,
    confirmed: 0,
    failed: 0,
    unknown: 0,
    suppressed: 0,
    duplicate: 0,
    rejected: 0,
  };
  const facadeByCode = new Map();

  function bumpCode(code) {
    if (!code) return;
    const key = String(code);
    facadeByCode.set(key, (facadeByCode.get(key) || 0) + 1);
    if (effectiveDmBackend === BILI_RUNTIMES.LEGACY && typeof legacyManager?.bumpCode === 'function') {
      legacyManager.bumpCode(key);
    }
  }

  function logEnum(level, eventName, code, extraCount = null) {
    const safeEvent = String(eventName || 'bili_runtime').replace(/[^a-z0-9_]/gi, '_');
    const safeCode = String(code || 'NONE').replace(/[^A-Z0-9_]/gi, '_');
    const suffix = Number.isFinite(extraCount) ? ` count=${extraCount}` : '';
    const line = `[bili-runtime] backend=${effectiveDmBackend} event=${safeEvent} code=${safeCode}${suffix}`;
    try {
      if (level === 'warn' && typeof logger?.warn === 'function') logger.warn(line);
      else if (typeof logger?.info === 'function') logger.info(line);
    } catch { /* never break DM flow on log error */ }
  }

  function configuredAccountMid() {
    const mid = String(runtimeEnv.WHALE_BILI_ACCOUNT_MID ?? baseCfg.accountMid ?? '').trim();
    return POSITIVE_MID_RE.test(mid) ? mid : '';
  }

  function configuredOwnerMid() {
    const mid = String(runtimeEnv.WHALE_BILI_OWNER_MID ?? baseCfg.ownerMid ?? '').trim();
    return POSITIVE_MID_RE.test(mid) ? mid : '';
  }

  // Dynamic per-call hooks bridge for R6 `createBiliDmEngine`.
  const hooksByTurn = new Map();
  const hooksByKey = new Map();
  let activeReconcileHooks = null;
  let lastHooks = null;
  let syncSanitizers = {};

  function resolveHooksFor(turnId, idempotencyKey) {
    return (turnId && hooksByTurn.get(String(turnId)))
      || (idempotencyKey && hooksByKey.get(String(idempotencyKey)))
      || activeReconcileHooks
      || lastHooks
      || null;
  }

  const dynamicV1Hooks = {
    get sanitizers() {
      return syncSanitizers || {};
    },
    onIntrospect(ev) {
      const h = resolveHooksFor(ev?.turnId, '');
      if (typeof h?.recordIntrospect === 'function') {
        h.recordIntrospect({
          chatId: ev.conversationId,
          sessionId: ev.sessionId,
          traceId: ev.turnId,
          text: ev.text,
        });
      }
    },
    hasExternalConfirmedOutbound(turnId, ownMessageId) {
      const h = resolveHooksFor(turnId, '');
      if (typeof h?.hasExternalConfirmedOutbound === 'function') {
        return Boolean(h.hasExternalConfirmedOutbound(turnId, ownMessageId));
      }
      return false;
    },
    async onConfirmed(ev) {
      const h = resolveHooksFor(ev?.turnId, ev?.idempotencyKey);
      if (!h) return;
      const confirmedPayload = {
        chatId: ev.conversationId,
        conversationId: ev.conversationId,
        sessionId: ev.sessionId,
        traceId: ev.turnId,
        turnId: ev.turnId,
        inboundMessageId: ev.inboundMessageId,
        accountMid: ev.accountMid,
        targetMid: ev.targetMid,
        receiptId: ev.receiptId,
        idempotencyKey: ev.idempotencyKey,
        messageId: ev.messageId,
        msgKey: ev.msgKey,
        text: ev.text,
        transportKind: ev.transportKind,
        ts: ev.ts,
        confirmedAt: ev.confirmedAt,
      };
      const hasConfirmed = typeof h.recordConfirmed === 'function';
      const hasSent = typeof h.recordSent === 'function';
      if (hasConfirmed) await h.recordConfirmed(confirmedPayload);
      if (hasSent && h.recordSent !== h.recordConfirmed) await h.recordSent(confirmedPayload);
    },
    onFailed(ev) {
      const h = resolveHooksFor(ev?.turnId, ev?.idempotencyKey);
      if (typeof h?.recordFailed === 'function') {
        h.recordFailed({
          chatId: ev.conversationId,
          conversationId: ev.conversationId,
          sessionId: ev.sessionId,
          traceId: ev.turnId,
          turnId: ev.turnId,
          receiptId: ev.receiptId,
          idempotencyKey: ev.idempotencyKey,
          errorCode: ev.errorCode,
          ts: ev.ts,
        });
      }
    },
  };

  // Backend instances (strictly single-owner).
  let legacyManager = null;
  let v1Store = null;
  let v1Engine = null;
  const knownCursorConversations = new Set(['bili:owner']);

  function buildLegacyManager(armed) {
    const transport = armed ? resolveLegacyLiveTransport() : createDisabledDmTransport();
    const mgrConfig = {
      ...deliveryBaseConfig,
      autoSend: armed ? baseCfg.autoSend : false,
    };
    if (typeof createLegacyManager === 'function') {
      return createLegacyManager({
        db,
        transport,
        config: mgrConfig,
        logger,
        now: clock,
      });
    }
    return new BiliDeliveryManager(db, {
      transport,
      config: mgrConfig,
      logger,
      now: clock,
      bindingTtlMs: baseCfg.bindingTtlMs,
    });
  }

  function disarmLegacy() {
    if (!legacyManager) return;
    try {
      if (legacyManager.config && typeof legacyManager.config === 'object') {
        legacyManager.config.autoSend = false;
      }
    } catch { /* ignore frozen config */ }
    try {
      legacyManager.transport = createDisabledDmTransport();
    } catch { /* ignore read-only transport */ }
  }

  function armLegacy() {
    if (!legacyManager) {
      legacyManager = buildLegacyManager(true);
      return;
    }
    const canMutate = (() => {
      try {
        legacyManager.transport = resolveLegacyLiveTransport();
        if (legacyManager.config && typeof legacyManager.config === 'object') {
          legacyManager.config.autoSend = baseCfg.autoSend;
        }
        return true;
      } catch {
        return false;
      }
    })();
    if (!canMutate) {
      legacyManager = buildLegacyManager(true);
    }
  }

  function ensureV1Store() {
    if (!v1Store) {
      // Strictly isolated DB path — NEVER pass gateway `db`.
      v1Store = createSqliteDmStore(baseCfg.v1DbPath);
    }
    return v1Store;
  }

  function buildLiveV1Service() {
    return createLiveBiliDmService({
      transport: resolveV1LiveTransport(),
      autoSendEnabled: () => (
        !closed
        && effectiveDmBackend === BILI_RUNTIMES.V1
        && baseCfg.autoSend
        && !isKillSwitchOff(runtimeEnv.WHALE_BILI_AUTO_SEND)
      ),
    });
  }

  function ensureV1Engine(armed) {
    const store = ensureV1Store();
    if (!v1Engine) {
      v1Engine = createBiliDmEngine({
        accountMid: baseCfg.accountMid,
        ownerMid: baseCfg.ownerMid,
        store,
        service: armed ? buildLiveV1Service() : createDisabledDmService(),
        config: {
          autoSend: armed ? baseCfg.autoSend : false,
          allowPeerAutoSend: baseCfg.allowPeerAutoSend,
          bindingTtlMs: baseCfg.bindingTtlMs,
        },
        hooks: dynamicV1Hooks,
        logger,
        now: clock,
      });
    } else if (armed) {
      v1Engine.setService(buildLiveV1Service());
      v1Engine.setAutoSend(baseCfg.autoSend);
    } else {
      v1Engine.setService(createDisabledDmService());
      v1Engine.setAutoSend(false);
    }
    return v1Engine;
  }

  function disarmV1() {
    if (!v1Engine) return;
    v1Engine.setService(createDisabledDmService());
    v1Engine.setAutoSend(false);
  }

  // Initial wiring: strictly arm ONLY the active owner.
  if (effectiveDmBackend === BILI_RUNTIMES.V1) {
    // Instantiate legacy strictly disabled so it can never send.
    legacyManager = buildLegacyManager(false);
    ensureV1Engine(true);
  } else {
    legacyManager = buildLegacyManager(true);
    // Keep v1 un-armed (no live transport ever handed to v1 while in legacy mode).
  }

  function getInFlightCount() {
    const legacyFlight = legacyManager?.inFlight?.size || 0;
    return Math.max(activeInFlight, legacyFlight);
  }

  function isAutoSendEnabled() {
    if (closed) return false;
    if (isKillSwitchOff(runtimeEnv.WHALE_BILI_AUTO_SEND)) return false;
    if (effectiveDmBackend === BILI_RUNTIMES.V1) {
      return Boolean(v1Engine?.isAutoSendEnabled());
    }
    return Boolean(legacyManager?.isAutoSendEnabled());
  }

  function recordInboundBinding(payload = {}) {
    if (effectiveDmBackend !== BILI_RUNTIMES.V1) {
      return legacyManager.recordInboundBinding(payload);
    }

    const store = ensureV1Store();
    const autoSendAllowed = !(payload.dmAutoSend === false || payload.autoSend === false);
    const cid = String(payload.chatId || payload.conversationId || '').trim();
    const mid = String(payload.messageId || payload.inboundMessageId || '').trim();
    const src = String(payload.source || 'bili_dm_plugin').trim();
    const acc = String(payload.accountMid || configuredAccountMid() || '').trim();
    const dst = String(payload.targetMid || '').trim();
    const sid = String(payload.sessionId || '').trim();
    const ownerFlag = payload.isOwner === true;
    const tsNow = Number(payload.now) || clock();

    if (!mid || !(cid === 'bili:owner' || /^bili:peer:[1-9]\d*$/.test(cid))) {
      facadeCounters.rejected += 1;
      bumpCode(BILI_DELIVERY_CODES.UNSUPPORTED_CHAT);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.UNSUPPORTED_CHAT };
    }
    if (!POSITIVE_MID_RE.test(acc)) {
      facadeCounters.rejected += 1;
      bumpCode(BILI_DELIVERY_CODES.INVALID_ACCOUNT);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.INVALID_ACCOUNT };
    }
    if (!POSITIVE_MID_RE.test(dst) || acc === dst) {
      facadeCounters.rejected += 1;
      bumpCode(BILI_DELIVERY_CODES.INVALID_TARGET);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.INVALID_TARGET };
    }
    const cfgAcc = configuredAccountMid();
    if (cfgAcc && acc !== cfgAcc) {
      facadeCounters.rejected += 1;
      bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }
    if (cid.startsWith('bili:peer:')) {
      const peerUid = cid.slice(10);
      if (dst !== peerUid || ownerFlag) {
        facadeCounters.rejected += 1;
        bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
      }
    } else {
      const cfgOwner = configuredOwnerMid();
      if (!ownerFlag || (cfgOwner && dst !== cfgOwner)) {
        facadeCounters.rejected += 1;
        bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
      }
    }

    knownCursorConversations.add(cid);

    const existing = store.getInboundBinding(cid, mid);
    if (existing) {
      const conflict = existing.accountMid !== acc
        || existing.targetMid !== dst
        || Boolean(existing.isOwner) !== ownerFlag
        || (existing.sessionId && sid && existing.sessionId !== sid);
      if (conflict) {
        facadeCounters.rejected += 1;
        bumpCode(BILI_DELIVERY_CODES.BINDING_MISMATCH);
        logEnum('warn', 'inbound_binding_conflict', BILI_DELIVERY_CODES.BINDING_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.BINDING_MISMATCH };
      }
      if (!autoSendAllowed && existing.autoSendAllowed) {
        store.disableInboundAutoSend(cid, mid);
      }
      const effectiveAllowed = autoSendAllowed && existing.autoSendAllowed;
      return {
        ok: true,
        duplicate: true,
        accountMid: acc,
        targetMid: dst,
        sessionId: existing.sessionId || sid,
        autoSendAllowed: effectiveAllowed,
      };
    }

    // Align v1 session state with incoming valid DSH sessionId (without un-archiving stale sids).
    if (sid && isValidDmSessionId(cid, sid)) {
      const prevSess = store.getSessionState(cid);
      const archived = Array.isArray(prevSess?.archivedSids) ? [...prevSess.archivedSids] : [];
      if (!archived.includes(sid)) {
        if (prevSess?.activeSid && prevSess.activeSid !== sid) {
          archived.push(prevSess.activeSid);
        }
        store.saveSessionState(cid, {
          activeSid: sid,
          archivedSids: archived,
          rotatedAt: prevSess?.activeSid && prevSess.activeSid !== sid ? tsNow : (prevSess?.rotatedAt || tsNow),
          lastActivityAt: tsNow,
        });
      }
    }

    const msgKeys = Array.isArray(payload.msgKeys) ? payload.msgKeys.map(String) : [];
    const seqnos = Array.isArray(payload.seqnos)
      ? payload.seqnos.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : (Number.isFinite(Number(payload.seqno)) && Number(payload.seqno) > 0 ? [Number(payload.seqno)] : []);

    store.insertInboundBinding({
      conversationId: cid,
      inboundMessageId: mid,
      source: src,
      accountMid: acc,
      targetMid: dst,
      sessionId: sid,
      isOwner: ownerFlag,
      autoSendAllowed,
      msgKeys,
      seqnos,
      createdAt: tsNow,
    });

    const maxSeqno = seqnos.length ? Math.max(...seqnos) : 0;
    const inboundTs = Number(payload.ts || payload.lastTs || 0);
    if (maxSeqno > 0 || inboundTs > 0) {
      store.updateCursor(cid, {
        lastSeqno: maxSeqno,
        lastTs: inboundTs > 0 ? inboundTs : Math.floor(tsNow / 1000),
        updatedAt: tsNow,
      });
    }

    if (typeof payload.text === 'string' && payload.text.trim()) {
      store.appendHistory(cid, {
        direction: 'in',
        senderId: dst,
        senderLabel: ownerFlag ? 'owner' : `peer:${dst}`,
        messageId: mid,
        text: payload.text,
        resources: [],
        at: tsNow,
      });
    }

    return {
      ok: true,
      duplicate: false,
      accountMid: acc,
      targetMid: dst,
      sessionId: sid,
      autoSendAllowed,
    };
  }

  function prepareTurnDelivery(payload = {}) {
    if (effectiveDmBackend !== BILI_RUNTIMES.V1) {
      return legacyManager.prepareTurnDelivery(payload);
    }

    const engine = ensureV1Engine(true);
    const store = ensureV1Store();
    const cid = String(payload.chatId || payload.conversationId || '').trim();
    const mid = String(payload.mid || payload.inboundMessageId || '').trim();
    const sid = String(payload.sid || payload.sessionId || '').trim();
    const traceId = String(payload.traceId || payload.turnId || '').trim();
    const syntheticAnchor = Boolean(payload.syntheticAnchor);
    const isValidChannelSid = typeof payload.isValidChannelSid === 'function'
      ? payload.isValidChannelSid
      : () => true;
    const tsNow = Number(payload.now) || clock();

    if (!isAutoSendEnabled()) {
      return { enabled: false, mode: 'stopped', reason: BILI_DELIVERY_CODES.AUTO_SEND_DISABLED };
    }
    if (syntheticAnchor || !mid) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.PROACTIVE_NOT_AUTO_SENT };
    }
    if (!(cid === 'bili:owner' || /^bili:peer:[1-9]\d*$/.test(cid))) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.UNSUPPORTED_CHAT };
    }
    if (!traceId || !sid || !isValidChannelSid(cid, sid)) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.INVALID_SESSION };
    }

    const res = engine.bindTurn({
      turnId: traceId,
      conversationId: cid,
      inboundMessageId: mid,
      sessionId: sid,
      syntheticAnchor,
      tsNow,
    });

    if (!res?.enabled) {
      return {
        enabled: false,
        mode: res?.mode || 'disabled',
        reason: res?.reason || BILI_DELIVERY_CODES.INVALID_REQUEST,
      };
    }

    const inbound = store.getInboundBinding(cid, mid);
    return {
      enabled: true,
      mode: 'auto',
      traceId: res.turnId,
      turnId: res.turnId,
      chatId: res.conversationId,
      conversationId: res.conversationId,
      sessionId: res.sessionId,
      mid: res.inboundMessageId,
      inboundMessageId: res.inboundMessageId,
      accountMid: res.accountMid,
      targetMid: res.targetMid,
      source: inbound?.source || '',
      runtime: BILI_RUNTIMES.V1,
    };
  }

  async function deliverTurnReply(payload = {}, hooks = {}) {
    activeInFlight += 1;
    try {
      if (effectiveDmBackend !== BILI_RUNTIMES.V1) {
        return await legacyManager.deliverTurnReply(payload, adaptLegacyHooks(hooks));
      }

      const engine = ensureV1Engine(true);
      const turnId = String(payload.traceId || payload.turnId || '').trim();
      const conversationId = String(payload.chatId || payload.conversationId || '').trim();
      const sessionId = String(payload.sessionId || '').trim();
      const inboundMessageId = String(payload.mid || payload.inboundMessageId || '').trim();
      const accountMid = String(payload.accountMid || '').trim();
      const targetMid = String(payload.targetMid || '').trim();

      lastHooks = hooks;
      if (turnId) hooksByTurn.set(turnId, hooks);
      syncSanitizers = hooks?.sanitizers || {};

      try {
        const res = await engine.deliverTurnReply({
          turnId,
          conversationId,
          sessionId,
          inboundMessageId,
          accountMid,
          targetMid,
          segments: payload.segments,
          text: payload.text,
          retry: payload.retry,
        });
        return {
          ...res,
          runtime: BILI_RUNTIMES.V1,
        };
      } finally {
        syncSanitizers = {};
        if (turnId) hooksByTurn.delete(turnId);
      }
    } finally {
      activeInFlight -= 1;
    }
  }

  async function confirmReceipt(payload = {}, hooks = {}) {
    if (effectiveDmBackend !== BILI_RUNTIMES.V1) {
      return await legacyManager.confirmReceipt(payload, adaptLegacyHooks(hooks));
    }

    const engine = ensureV1Engine(true);
    const store = ensureV1Store();
    const idempotencyKey = String(payload.idempotencyKey || '').trim();
    const turnId = String(payload.traceId || payload.turnId || '').trim();
    const conversationId = String(payload.chatId || payload.conversationId || '').trim();
    const receiptId = String(payload.receiptId || '').trim();

    const row = idempotencyKey
      ? store.getDelivery(idempotencyKey)
      : turnId
        ? store.getDeliveryByTurn(turnId)
        : (conversationId && receiptId)
          ? store.getDeliveryByReceiptId(conversationId, receiptId)
          : null;

    const mapTurnId = row?.turnId || turnId;
    const mapKey = row?.idempotencyKey || idempotencyKey;
    lastHooks = hooks;
    if (mapTurnId) hooksByTurn.set(mapTurnId, hooks);
    if (mapKey) hooksByKey.set(mapKey, hooks);

    try {
      const res = await engine.confirmReceipt({
        idempotencyKey,
        turnId,
        receiptId,
        conversationId,
        sessionId: payload.sessionId,
        status: payload.status,
        msgKey: payload.msgKey,
        text: payload.text,
        errorCode: payload.errorCode,
      });
      return {
        ...res,
        runtime: BILI_RUNTIMES.V1,
      };
    } finally {
      if (mapTurnId) hooksByTurn.delete(mapTurnId);
      if (mapKey) hooksByKey.delete(mapKey);
    }
  }

  async function reconcilePending(entries = [], hooks = {}) {
    activeInFlight += 1;
    try {
      if (effectiveDmBackend !== BILI_RUNTIMES.V1) {
        return await legacyManager.reconcilePending(entries, adaptLegacyHooks(hooks));
      }
      const engine = ensureV1Engine(true);
      activeReconcileHooks = hooks;
      lastHooks = hooks;
      try {
        const res = await engine.reconcilePending(entries);
        return {
          ...res,
          runtime: BILI_RUNTIMES.V1,
        };
      } finally {
        activeReconcileHooks = null;
      }
    } finally {
      activeInFlight -= 1;
    }
  }

  function lookupV1Active(tid, filterChatId) {
    if (!v1Engine) return null;
    const row = v1Engine.hasActiveOrConfirmedDelivery(tid);
    if (!row) return null;
    if (filterChatId && row.conversationId !== filterChatId) return null;
    return {
      idempotency_key: row.idempotencyKey,
      idempotencyKey: row.idempotencyKey,
      receiptId: row.receiptId,
      status: row.status,
      message_id: row.messageId,
      messageId: row.messageId,
      chatId: row.conversationId,
      traceId: row.turnId,
      runtime: BILI_RUNTIMES.V1,
    };
  }

  function lookupLegacyActive(tid, filterChatId) {
    if (!legacyManager) return null;
    const row = legacyManager.hasActiveOrConfirmedAutoDelivery(tid);
    if (!row) return null;
    if (filterChatId && row.chat_id && row.chat_id !== filterChatId) return null;
    return {
      ...row,
      idempotencyKey: row.idempotency_key,
      messageId: row.message_id,
      runtime: BILI_RUNTIMES.LEGACY,
    };
  }

  /**
   * Compatible with BOTH:
   *   - `hasActiveOrConfirmedAutoDelivery(traceId)` (current `bridge.mjs` call)
   *   - `hasActiveOrConfirmedAutoDelivery(chatId, traceId, turnId)`
   * Checks active backend first, then falls back to the secondary backend if
   * initialized so a rollback never allows a duplicate manual `/channel/outbound`.
   */
  function hasActiveOrConfirmedAutoDelivery(chatIdOrTraceId, traceId, turnId) {
    let tid = '';
    let filterChatId = '';
    if (arguments.length >= 2) {
      const first = String(chatIdOrTraceId || '').trim();
      if (first.startsWith('bili:')) filterChatId = first;
      tid = String(traceId || turnId || (!filterChatId ? first : '') || '').trim();
    } else {
      tid = String(chatIdOrTraceId || '').trim();
    }
    if (!tid) return null;

    if (effectiveDmBackend === BILI_RUNTIMES.V1) {
      return lookupV1Active(tid, filterChatId) || lookupLegacyActive(tid, filterChatId);
    }
    return lookupLegacyActive(tid, filterChatId) || lookupV1Active(tid, filterChatId);
  }

  function stats() {
    if (effectiveDmBackend === BILI_RUNTIMES.V1) {
      const st = v1Engine.status();
      const mergedByCode = { ...st.byCode };
      for (const [k, v] of facadeByCode.entries()) {
        mergedByCode[k] = (mergedByCode[k] || 0) + v;
      }
      return {
        runtime: currentRuntime,
        effectiveDmBackend,
        mode: st.mode,
        transportKind: st.transportKind,
        allowPeerAutoSend: st.allowPeerAutoSend,
        storeKind: st.storeKind,
        counters: {
          total: st.counters.totalDeliveries,
          confirmed: st.counters.confirmed,
          failed: st.counters.failed,
          unknown: st.counters.unknown,
          suppressed: st.counters.suppressed,
          duplicate: st.counters.duplicateDeliveries,
          rejected: st.counters.rejected + facadeCounters.rejected,
        },
        persistedByStatus: st.persistedByStatus,
        byCode: mergedByCode,
        inFlight: getInFlightCount(),
      };
    }

    const legacyStats = legacyManager.stats();
    return {
      runtime: currentRuntime,
      effectiveDmBackend,
      ...legacyStats,
      inFlight: getInFlightCount(),
    };
  }

  function modeInfo() {
    return {
      runtime: currentRuntime,
      effectiveDmBackend,
      domains: {
        dm: domains.dm,
        browse: domains.browse,
        social: domains.social,
        allowWrite: domains.allowWrite,
      },
      v1PollerOwned: domains.pollerOwned,
      autoSend: isAutoSendEnabled(),
      v1DbPath: baseCfg.v1DbPath === ':memory:' ? ':memory:' : 'configured',
      legacyDisabled: effectiveDmBackend === BILI_RUNTIMES.V1,
    };
  }

  function switchRuntime(nextRuntime, opts = {}) {
    if (closed) {
      return { ok: false, errorCode: 'closed', runtime: currentRuntime, effectiveDmBackend };
    }
    const normalizedNext = String(nextRuntime ?? '').trim().toLowerCase();
    if (normalizedNext !== BILI_RUNTIMES.LEGACY && normalizedNext !== BILI_RUNTIMES.V1) {
      return { ok: false, errorCode: 'invalid_runtime', runtime: currentRuntime, effectiveDmBackend };
    }
    if (getInFlightCount() > 0) {
      bumpCode('IN_FLIGHT_ACTIVE');
      logEnum('warn', 'runtime_switch_blocked', 'IN_FLIGHT_ACTIVE', getInFlightCount());
      return {
        ok: false,
        errorCode: 'in_flight_active',
        runtime: currentRuntime,
        effectiveDmBackend,
        inFlight: getInFlightCount(),
      };
    }

    if (opts?.v1 && typeof opts.v1 === 'object') {
      if (typeof opts.v1.dm === 'boolean') domains.dm = opts.v1.dm;
      if (typeof opts.v1.browse === 'boolean') domains.browse = opts.v1.browse;
      if (typeof opts.v1.social === 'boolean') domains.social = opts.v1.social;
      if (typeof opts.v1.allowWrite === 'boolean') domains.allowWrite = opts.v1.allowWrite;
      if (typeof opts.v1.pollerOwned === 'boolean') domains.pollerOwned = opts.v1.pollerOwned;
    }

    const previousRuntime = currentRuntime;
    const previousEffective = effectiveDmBackend;
    const nextEffective = computeEffectiveDmBackend(normalizedNext);

    // Strictly disarm old owner BEFORE arming new owner (zero overlap window).
    if (nextEffective === BILI_RUNTIMES.V1) {
      disarmLegacy();
      currentRuntime = normalizedNext;
      effectiveDmBackend = nextEffective;
      ensureV1Engine(true);
    } else {
      disarmV1();
      currentRuntime = normalizedNext;
      effectiveDmBackend = nextEffective;
      armLegacy();
    }

    logEnum('info', 'runtime_switched', `${previousEffective}_TO_${nextEffective}`.toUpperCase());
    return {
      ok: true,
      runtime: currentRuntime,
      effectiveDmBackend,
      previousRuntime,
      previousEffective,
      switched: previousRuntime !== currentRuntime || previousEffective !== effectiveDmBackend,
    };
  }

  /**
   * Export lossless cursor(s) from `bili-v1.db` for handoff to/from legacy `dm-await-state.json`.
   * - With `talkerId`: returns single conversation cursor `{ talkerId, conversationId, lastSeqno, lastTs, lastSeen, updatedAt }`.
   * - Without `talkerId`: returns `dm-await-state.json`-compatible object `{ lastSeen, lastSeqno, seen, seenSeqno, conversations }`.
   */
  function exportCursor(talkerId) {
    const store = ensureV1Store();
    const ownerMid = configuredOwnerMid();
    if (talkerId !== undefined && talkerId !== null && String(talkerId).trim() !== '') {
      const cid = normalizeConversationForCursor(talkerId, ownerMid);
      if (!cid) return null;
      const cur = store.getCursor(cid);
      return {
        talkerId: String(talkerId).trim(),
        conversationId: cid,
        lastSeqno: Number(cur.lastSeqno || 0),
        lastTs: Number(cur.lastTs || 0),
        lastSeen: Number(cur.lastTs || 0),
        updatedAt: Number(cur.updatedAt || 0),
      };
    }

    const ownerCur = store.getCursor('bili:owner');
    const seen = {};
    const seenSeqno = {};
    const conversations = {
      'bili:owner': {
        lastSeqno: Number(ownerCur.lastSeqno || 0),
        lastTs: Number(ownerCur.lastTs || 0),
        updatedAt: Number(ownerCur.updatedAt || 0),
      },
    };
    for (const cid of knownCursorConversations) {
      if (!cid.startsWith('bili:peer:')) continue;
      const peerMid = cid.slice(10);
      const cur = store.getCursor(cid);
      if (cur.lastTs > 0) seen[peerMid] = Number(cur.lastTs);
      if (cur.lastSeqno > 0) seenSeqno[peerMid] = Number(cur.lastSeqno);
      conversations[cid] = {
        lastSeqno: Number(cur.lastSeqno || 0),
        lastTs: Number(cur.lastTs || 0),
        updatedAt: Number(cur.updatedAt || 0),
      };
    }
    return {
      lastSeen: Number(ownerCur.lastTs || 0),
      lastSeqno: Number(ownerCur.lastSeqno || 0),
      seen,
      seenSeqno,
      conversations,
    };
  }

  /**
   * Import lossless cursor(s) from either a single-talker cursor object or
   * legacy `dm-await-state.json` into `bili-v1.db` (monotonic MAX — never regresses).
   */
  function importCursor(cursorObj) {
    if (!cursorObj || typeof cursorObj !== 'object') {
      return { ok: false, errorCode: 'invalid_cursor', imported: 0, cursors: [] };
    }
    const store = ensureV1Store();
    const ownerMid = configuredOwnerMid();
    const tsNow = clock();
    const imported = [];

    // Case 1: single conversation cursor ({ conversationId | talkerId, lastSeqno, lastTs | lastSeen })
    if (cursorObj.conversationId || cursorObj.talkerId) {
      const cid = normalizeConversationForCursor(cursorObj.conversationId || cursorObj.talkerId, ownerMid);
      if (!cid) {
        return { ok: false, errorCode: 'invalid_cursor', imported: 0, cursors: [] };
      }
      knownCursorConversations.add(cid);
      const updated = store.updateCursor(cid, {
        lastSeqno: Number(cursorObj.lastSeqno || 0),
        lastTs: Number(cursorObj.lastTs ?? cursorObj.lastSeen ?? 0),
        updatedAt: Number(cursorObj.updatedAt) || tsNow,
      });
      imported.push(updated);
      return { ok: true, imported: imported.length, cursors: imported };
    }

    // Case 2: legacy `dm-await-state.json` format ({ lastSeen, lastSeqno, seen, seenSeqno, conversations? })
    const ownerSeq = Number(cursorObj.lastSeqno || 0);
    const ownerTs = Number(cursorObj.lastTs ?? cursorObj.lastSeen ?? 0);
    if (ownerSeq > 0 || ownerTs > 0) {
      knownCursorConversations.add('bili:owner');
      imported.push(store.updateCursor('bili:owner', {
        lastSeqno: ownerSeq,
        lastTs: ownerTs,
        updatedAt: tsNow,
      }));
    }

    const peerMids = new Set([
      ...Object.keys(cursorObj.seen && typeof cursorObj.seen === 'object' ? cursorObj.seen : {}),
      ...Object.keys(cursorObj.seenSeqno && typeof cursorObj.seenSeqno === 'object' ? cursorObj.seenSeqno : {}),
    ]);
    for (const mid of peerMids) {
      if (!POSITIVE_MID_RE.test(mid)) continue;
      const cid = normalizeConversationForCursor(mid, ownerMid);
      if (!cid) continue;
      knownCursorConversations.add(cid);
      imported.push(store.updateCursor(cid, {
        lastSeqno: Number(cursorObj.seenSeqno?.[mid] || 0),
        lastTs: Number(cursorObj.seen?.[mid] || 0),
        updatedAt: tsNow,
      }));
    }

    if (cursorObj.conversations && typeof cursorObj.conversations === 'object') {
      for (const [rawCid, entry] of Object.entries(cursorObj.conversations)) {
        const cid = normalizeConversationForCursor(rawCid, ownerMid);
        if (!cid || !entry || typeof entry !== 'object') continue;
        knownCursorConversations.add(cid);
        imported.push(store.updateCursor(cid, {
          lastSeqno: Number(entry.lastSeqno || 0),
          lastTs: Number(entry.lastTs ?? entry.lastSeen ?? 0),
          updatedAt: Number(entry.updatedAt) || tsNow,
        }));
      }
    }

    return { ok: true, imported: imported.length, cursors: imported };
  }

  function close() {
    if (closed) return;
    closed = true;
    disarmLegacy();
    disarmV1();
    try { v1Engine?.dispose(); } catch { /* ignore */ }
    try { v1Store?.close(); } catch { /* ignore */ }
    v1Engine = null;
    v1Store = null;
    hooksByTurn.clear();
    hooksByKey.clear();
  }

  return {
    // BiliDeliveryManager-compatible API
    isAutoSendEnabled,
    configuredAccountMid,
    configuredOwnerMid,
    recordInboundBinding,
    prepareTurnDelivery,
    deliverTurnReply,
    confirmReceipt,
    reconcilePending,
    hasActiveOrConfirmedAutoDelivery,
    stats,
    bumpCode,
    logEnum,
    close,

    // Bridge-expected properties
    get counters() {
      return effectiveDmBackend === BILI_RUNTIMES.V1 ? facadeCounters : legacyManager.counters;
    },
    get inFlight() {
      return effectiveDmBackend === BILI_RUNTIMES.V1 ? { size: getInFlightCount() } : legacyManager.inFlight;
    },
    get transport() {
      if (effectiveDmBackend === BILI_RUNTIMES.V1) {
        return { transportKind: v1Engine?.status()?.transportKind || 'disabled' };
      }
      return legacyManager.transport;
    },

    // R7 cutover & control API
    modeInfo,
    switchRuntime,
    exportCursor,
    importCursor,
    getV1Engine: () => v1Engine,
    getLegacyManager: () => legacyManager,
    getRuntimeConfig: () => baseCfg,
  };
}

export { BILI_DELIVERY_CODES, BILI_ERROR_CODES };
