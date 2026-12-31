/**
 * Runtime fence for legacy `dsh-bili-whale` plugin routes and schedulers.
 *
 * Prevents split-brain actions (e.g. legacy `comment --go` backdoor on pending
 * approval, duplicate social/live/browse polling, or dual DM polling) when the
 * gateway is running Bilibili `v1`, while releasing all fences immediately on
 * rollback to `legacy`.
 */

const TRUE_RE = /^(?:1|true|yes|on)$/i;
const FALSE_RE = /^(?:0|false|no|off)$/i;

function parseBoolFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim();
  if (!s) return fallback;
  if (TRUE_RE.test(s)) return true;
  if (FALSE_RE.test(s)) return false;
  return fallback;
}

function fallbackModeFromEnv(env = process.env) {
  const e = env || {};
  const raw = String(e.WHALE_BILI_RUNTIME ?? '').trim().toLowerCase();
  const runtime = raw === 'v1' ? 'v1' : 'legacy';
  const domains = {
    dm: parseBoolFlag(e.WHALE_BILI_V1_DM, true),
    browse: parseBoolFlag(e.WHALE_BILI_V1_BROWSE, true),
    social: parseBoolFlag(e.WHALE_BILI_V1_SOCIAL, true),
    allowWrite: parseBoolFlag(e.WHALE_BILI_V1_ALLOW_WRITE, false) === true,
  };
  const v1PollerOwned = parseBoolFlag(e.WHALE_BILI_V1_POLLER_OWNED, false) === true;
  return {
    runtime,
    effectiveDmBackend: runtime === 'v1' && domains.dm ? 'v1' : 'legacy',
    domains,
    v1PollerOwned,
    legacyDisabled: runtime === 'v1' && domains.dm,
    source: 'env_fallback',
  };
}

/**
 * Query bridge `GET /channel/bili/mode` with a short timeout.
 * Falls back to `env.WHALE_BILI_RUNTIME === 'v1' ? 'v1' : 'legacy'` on network
 * error or timeout, and fails closed to `'legacy'` on any unknown runtime value.
 */
export async function fetchBiliRuntimeMode({
  bridgeUrl = '',
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = 800,
  accessToken = '',
} = {}) {
  const e = env || {};
  const rawBase = String(bridgeUrl || e.WHALE_BRIDGE_URL || '').trim();
  if (!rawBase || typeof fetchImpl !== 'function') {
    return fallbackModeFromEnv(e);
  }

  const base = rawBase.replace(/\/+$/, '');
  const url = `${base}/channel/bili/mode`;
  const effTimeout = Math.max(50, Number(timeoutMs) || 800);
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
      controller.abort();
    }, effTimeout);
  });

  try {
    const headers = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await Promise.race([
      fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: controller.signal }),
      deadline,
    ]);
    if (!res || !res.ok) {
      return fallbackModeFromEnv(e);
    }
    const json = await Promise.race([res.json(), deadline]);
    if (!json || typeof json !== 'object') {
      return fallbackModeFromEnv(e);
    }

    const rawRuntime = String(json.runtime ?? '').trim().toLowerCase();
    // Fail-closed to 'legacy' on unknown runtime string.
    const runtime = rawRuntime === 'v1' ? 'v1' : 'legacy';
    const rawDomains = json.domains && typeof json.domains === 'object' ? json.domains : {};
    const domains = {
      dm: rawDomains.dm !== false,
      browse: rawDomains.browse !== false,
      social: rawDomains.social !== false,
      allowWrite: rawDomains.allowWrite === true,
    };
    const v1PollerOwned = json.v1PollerOwned === true;
    return {
      runtime,
      effectiveDmBackend: runtime === 'v1' && domains.dm ? 'v1' : 'legacy',
      domains,
      v1PollerOwned,
      autoSend: json.autoSend !== false,
      legacyDisabled: runtime === 'v1' && domains.dm,
      source: 'bridge',
    };
  } catch {
    return fallbackModeFromEnv(e);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Determine whether a legacy `dsh-bili-whale` action must be fenced under the
 * current Bilibili runtime mode.
 *
 * `actionKind`: `'pending_approve' | 'social_poll' | 'live_poll' | 'browse_poll' | 'dm_poll'`
 */
export function shouldFenceLegacyAction(modeInfo, actionKind) {
  const kind = String(actionKind ?? '').trim();
  if (!modeInfo || typeof modeInfo !== 'object' || modeInfo.runtime !== 'v1') {
    return { fenced: false, code: null, runtime: 'legacy', actionKind: kind };
  }

  const domains = modeInfo.domains && typeof modeInfo.domains === 'object' ? modeInfo.domains : {};

  if (kind === 'pending_approve' || kind === 'social_poll' || kind === 'live_poll') {
    if (domains.social !== false) {
      return { fenced: true, code: 'bili_v1_managed', runtime: 'v1', actionKind: kind, domain: 'social' };
    }
    return { fenced: false, code: null, runtime: 'v1', actionKind: kind, domain: 'social' };
  }

  if (kind === 'browse_poll') {
    if (domains.browse !== false) {
      return { fenced: true, code: 'bili_v1_managed', runtime: 'v1', actionKind: kind, domain: 'browse' };
    }
    return { fenced: false, code: null, runtime: 'v1', actionKind: kind, domain: 'browse' };
  }

  if (kind === 'dm_poll') {
    if (modeInfo.v1PollerOwned === true && domains.dm !== false) {
      return { fenced: true, code: 'bili_v1_managed', runtime: 'v1', actionKind: kind, domain: 'dm' };
    }
    return { fenced: false, code: null, runtime: 'v1', actionKind: kind, domain: 'dm' };
  }

  return { fenced: false, code: null, runtime: 'v1', actionKind: kind };
}
