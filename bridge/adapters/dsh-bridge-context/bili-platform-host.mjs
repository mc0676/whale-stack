/**
 * DSH host integration for Bilibili R6 platform-v1 adapter (`whale_open` + lazy read tools).
 *
 * Isolation & security invariants:
 *   1. NEVER touches QQ sessions (`group:*`, `private:*`) or unknown sessions.
 *   2. Fail-closed to legacy (`isBiliV1Active()` defaults false on error/missing/async).
 *   3. Strictly read-only: only `effect === 'read'` tools are ever authorized;
 *      write tools (`save`, `publish`, `delete`) are never exposed or executable.
 *   4. Cleanly unmounts and closes host turns on next turn, `agent/turn-stopping`,
 *      `agent/disposed`, or `dispose`.
 */
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { install as installDm } from '../../../modules/bili-adapter/dm/index.mjs';
import { install as installBrowse } from '../../../modules/bili-adapter/browse/index.mjs';
import { install as installSocial, createSocialService } from '../../../modules/bili-adapter/social/index.mjs';
import { mountTurn } from '../platform-v1/host.mjs';

const PEER_CHAT_RE = /^bili:peer:[1-9]\d*$/;
const ALL_PLUGINS = Object.freeze({
  dm: installDm,
  browse: installBrowse,
  social: installSocial,
});

/**
 * Map a bridge `chatId` to its Bilibili platform-v1 scene, or `null` for non-Bili chats.
 * QQ chats (`group:*`, `private:*`) ALWAYS return `null`.
 */
export function resolveBiliScene(chatId) {
  if (typeof chatId !== 'string') return null;
  if (chatId === 'bili:owner' || PEER_CHAT_RE.test(chatId)) return 'dm';
  if (chatId === 'bili:chat' || chatId === 'bili:browse') return 'browse';
  if (chatId === 'bili:public' || chatId === 'bili:comment' || chatId === 'bili:live') return 'social';
  return null;
}

function evalActiveFlag(isBiliV1Active, chatId) {
  try {
    const raw = typeof isBiliV1Active === 'function' ? isBiliV1Active(chatId) : isBiliV1Active;
    if (raw && typeof raw.then === 'function') {
      Promise.resolve(raw).catch(() => {});
      return false;
    }
    return raw === true;
  } catch {
    return false;
  }
}

/**
 * Decide whether legacy `tool-directory.mjs` should yield to R6 `bili-platform-host`.
 * Returns `true` ONLY for `bili:*` chats when Bilibili v1 runtime is active.
 */
export function shouldSkipLegacyDirectory(chatId, isBiliV1Active) {
  if (typeof chatId !== 'string' || !chatId.startsWith('bili:')) return false;
  return evalActiveFlag(isBiliV1Active, chatId);
}

function createDefaultReadOnlyServices() {
  return {
    dm: Object.freeze({
      async recent() { return []; },
      async fetchHistory() { return []; },
      async getConversationStatus() {
        return {
          mode: 'stopped',
          autoSendEnabled: false,
          counts: { confirmed: 0, unknown: 0, failed: 0, sending: 0 },
          recentReceipts: [],
        };
      },
      async getReceipt() { return null; },
    }),
    browse: Object.freeze({
      async feed() { return { items: [], total: 0, hasMore: false }; },
      async search() { return { items: [], total: 0, hasMore: false }; },
      async recommend() { return { items: [], total: 0, hasMore: false }; },
      async listFavorites() { return { items: [], folders: [], total: 0, hasMore: false }; },
    }),
    social: createSocialService({
      publicSendEnabled: false,
      transport: {
        async notifications() { return []; },
        async listComments() { return []; },
        async listDynamics() { return []; },
      },
    }),
  };
}

function normalizeDomains(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dm: src.dm !== false,
    browse: src.browse !== false,
    social: src.social !== false,
  };
}

function senderForChat(chatId, scene, ownerMid) {
  if (chatId === 'bili:owner') {
    const id = typeof ownerMid === 'string' && /^[1-9]\d*$/.test(ownerMid.trim()) ? ownerMid.trim() : 'owner';
    return { id, label: 'owner' };
  }
  if (PEER_CHAT_RE.test(chatId)) {
    const mid = chatId.slice(10);
    return { id: mid, label: `peer:${mid}` };
  }
  return { id: scene, label: scene };
}

/**
 * Mount the Bilibili R6 platform-v1 host onto a DSH plugin `ctx`.
 * Registers `whale_open` and lazily opened read-only R6 tools on `agent.ctx.tools`
 * strictly for `bili:*` sessions when `opts.isBiliV1Active()` is true.
 */
export function mountBiliPlatformHost(ctx, parse, opts = {}) {
  if (!ctx || typeof ctx.on !== 'function' || typeof parse !== 'function') {
    return Object.freeze({
      dispose() {},
      activeCount() { return 0; },
      getActive() { return null; },
    });
  }

  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const defaults = createDefaultReadOnlyServices();
  const extraPolicy = typeof opts.policy === 'function' ? opts.policy : () => true;
  const groupedDirectory = opts.groupedDirectory ?? true;
  const allowCloseTool = opts.allowCloseTool ?? false;
  const safeToolErrors = opts.safeToolErrors ?? true;
  const formatOutput = typeof opts.formatOutput === 'function' ? opts.formatOutput : undefined;

  let cachedMode = null;
  const isActive = (chatId) => {
    if (opts.isBiliV1Active !== undefined) {
      return evalActiveFlag(opts.isBiliV1Active, chatId);
    }
    if (cachedMode && typeof cachedMode === 'object') {
      return cachedMode.runtime === 'v1';
    }
    return false;
  };

  function resolveDomains() {
    if (typeof opts.getDomains === 'function') {
      try { return normalizeDomains(opts.getDomains()); } catch { return normalizeDomains(); }
    }
    if (opts.domains && typeof opts.domains === 'object') {
      return normalizeDomains(opts.domains);
    }
    if (cachedMode?.domains) {
      return normalizeDomains(cachedMode.domains);
    }
    return normalizeDomains();
  }

  // Adapter cache keyed by enabled-domain bitmask (`dm,browse,social`).
  const adaptersByKey = new Map();

  function getAdapter(enabledDomains) {
    const keys = ['dm', 'browse', 'social'].filter((k) => enabledDomains[k]);
    const cacheKey = keys.join(',');
    if (!cacheKey) return null;
    const existing = adaptersByKey.get(cacheKey);
    if (existing) return existing;

    const plugins = {};
    const services = {};
    const supplied = opts.services && typeof opts.services === 'object' ? opts.services : {};
    for (const key of keys) {
      plugins[key] = ALL_PLUGINS[key];
      services[key] = Object.hasOwn(supplied, key) && supplied[key] !== undefined
        ? supplied[key]
        : defaults[key];
    }

    const adapter = createBiliAdapter({
      plugins,
      services,
      policy(pCtx) {
        // Double read-only fence: never permit non-read effects even if opts.policy returns true.
        if (pCtx?.def?.effect !== 'read') return false;
        try {
          return extraPolicy(pCtx) === true;
        } catch {
          return false;
        }
      },
    });
    adaptersByKey.set(cacheKey, adapter);
    return adapter;
  }

  const states = new WeakMap();
  const active = new Set();
  const disposers = [];
  let turnSeq = 0;
  let disposed = false;

  function unmountState(state) {
    if (!state || !active.delete(state)) return;
    try {
      state.binding.unmount();
    } catch { /* ignore unmount errors */ }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const state of [...active]) unmountState(state);
    for (const adapter of adaptersByKey.values()) {
      try { adapter.dispose(); } catch { /* ignore */ }
    }
    adaptersByKey.clear();
    for (const off of disposers.splice(0, disposers.length)) {
      if (typeof off === 'function') {
        try { off(); } catch { /* ignore */ }
      }
    }
  }

  const offClaimed = ctx.on('agent/inbox/claimed', ({ agent, turn } = {}) => {
    if (disposed || !agent) return;
    const hasValidTurn = Number.isInteger(turn) || (typeof turn === 'string' && turn.trim().length > 0);
    if (!hasValidTurn) return;

    const sid = String(agent?.session?.id ?? '');
    const last = states.get(agent);
    if (last && last.turn === turn && last.sid === sid && active.has(last)) return;
    unmountState(last);

    const chatId = parse(sid);
    const scene = resolveBiliScene(chatId);
    // Strict isolation: non-Bili sessions (QQ group:*, private:*, etc.) are never touched.
    if (!scene) return;
    if (!isActive(chatId)) return;

    const enabledDomains = resolveDomains();
    if (!enabledDomains[scene]) return;

    const toolSink = agent?.ctx?.tools;
    if (!toolSink || typeof toolSink.register !== 'function') return;

    const adapter = getAdapter(enabledDomains);
    if (!adapter) return;

    turnSeq += 1;
    const safeTurnSuffix = String(turn).replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 32) || '0';
    const turnId = `bili_t_${turnSeq}_${safeTurnSuffix}`;
    const eventId = `bili_ev_${turnSeq}_${safeTurnSuffix}`;
    const tsNow = Math.max(1, Math.floor(Number(now()) || Date.now()));
    const sender = senderForChat(chatId, scene, opts.ownerMid);

    let hostTurn = null;
    try {
      hostTurn = adapter.start(
        {
          version: 1,
          id: eventId,
          platform: 'bili',
          type: 'message.received',
          at: tsNow,
          conversation: {
            id: chatId,
            kind: scene === 'dm' ? 'direct' : 'channel',
          },
          sender,
          content: [{ type: 'text', text: '' }],
        },
        { turnId, scene },
      );

      const binding = mountTurn(hostTurn, toolSink, {
        groupedDirectory,
        allowCloseTool,
        safeToolErrors,
        formatOutput,
      });

      const state = { turn, sid, chatId, scene, turnId, binding };
      states.set(agent, state);
      active.add(state);
    } catch {
      try { hostTurn?.close(); } catch { /* ignore */ }
    }
  });
  if (typeof offClaimed === 'function') disposers.push(offClaimed);

  const offStopping = ctx.on('agent/turn-stopping', ({ agent, turn } = {}) => {
    const state = agent ? states.get(agent) : null;
    if (state && state.turn === turn) unmountState(state);
  });
  if (typeof offStopping === 'function') disposers.push(offStopping);

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
    const state = agent ? states.get(agent) : null;
    if (state) unmountState(state);
  });
  if (typeof offAgentDisposed === 'function') disposers.push(offAgentDisposed);

  const offDispose = ctx.on('dispose', () => {
    dispose();
  });
  if (typeof offDispose === 'function') disposers.push(offDispose);

  async function refreshMode() {
    if (typeof opts.fetchMode !== 'function') return cachedMode;
    try {
      const next = await opts.fetchMode();
      if (next && typeof next === 'object') {
        cachedMode = next;
      }
    } catch {
      // Fail-closed: do not promote to v1 on refresh failure.
    }
    return cachedMode;
  }

  return Object.freeze({
    dispose,
    refreshMode,
    activeCount() { return active.size; },
    getActive(agent) {
      const st = agent ? states.get(agent) : null;
      return st && active.has(st) ? st : null;
    },
  });
}
