/**
 * Owner private chat dynamic auto window rotation.
 *
 * Reuses the gateway -> OneBot `/new` mechanism with zero DSH internal patches.
 * Strictly isolated from group chat rotation (`group-window.mjs` / `/internal/group-window`).
 *
 * Default tiers (all configurable, supports `enabled: false` and `mode: 'off' | 'observe' | 'active'`):
 *   - `< 25K`: continue normally
 *   - `25K–40K`: rotate after 30 min idle
 *   - `40K–60K`: rotate after 10 min idle
 *   - `>= 60K`: rotate after current turn ends (post-turn settle)
 */

export const DEFAULT_PRIVATE_WINDOW_CONFIG = {
  enabled: true,
  mode: 'observe', // 'off' | 'observe' | 'active' (default observe; explicit active required to send /new)
  mediumTokens: 25_000,
  mediumIdleMs: 30 * 60_000,
  highTokens: 40_000,
  highIdleMs: 10 * 60_000,
  hardTokens: 60_000,
  postTurnSettleMs: 1_500,
  checkIntervalMs: 30_000,
  preInboundWaitMs: 600,
  cooldownMs: 60_000,
  rotatedSidTtlMs: 24 * 60 * 60_000,
};

const PRIVATE_CHAT_RE = /^private:([1-9]\d*)$/;
const MAX_ROTATED_SIDS = 256;
const MAX_DECISIONS = 40;

function posInt(v, fallback) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function normalizePrivateWindowConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let mode;
  if (src.mode === undefined || src.mode === null || src.mode === '') {
    mode = 'observe';
  } else if (src.mode === 'observe' || src.mode === 'off' || src.mode === 'active') {
    mode = src.mode;
  } else {
    // Fail-closed: invalid or misspelled modes never fall back to 'active'
    mode = 'off';
  }
  const mediumTokens = posInt(src.mediumTokens, DEFAULT_PRIVATE_WINDOW_CONFIG.mediumTokens);
  const highTokens = Math.max(mediumTokens, posInt(src.highTokens, DEFAULT_PRIVATE_WINDOW_CONFIG.highTokens));
  const hardTokens = Math.max(highTokens, posInt(src.hardTokens, DEFAULT_PRIVATE_WINDOW_CONFIG.hardTokens));
  const rawSidTtl = posInt(src.rotatedSidTtlMs, DEFAULT_PRIVATE_WINDOW_CONFIG.rotatedSidTtlMs);
  const rotatedSidTtlMs = rawSidTtl > 0 ? rawSidTtl : DEFAULT_PRIVATE_WINDOW_CONFIG.rotatedSidTtlMs;
  return {
    enabled: src.enabled !== false,
    mode,
    mediumTokens,
    mediumIdleMs: posInt(src.mediumIdleMs, DEFAULT_PRIVATE_WINDOW_CONFIG.mediumIdleMs),
    highTokens,
    highIdleMs: posInt(src.highIdleMs, DEFAULT_PRIVATE_WINDOW_CONFIG.highIdleMs),
    hardTokens,
    postTurnSettleMs: posInt(src.postTurnSettleMs, DEFAULT_PRIVATE_WINDOW_CONFIG.postTurnSettleMs),
    checkIntervalMs: Math.max(1_000, posInt(src.checkIntervalMs, DEFAULT_PRIVATE_WINDOW_CONFIG.checkIntervalMs)),
    preInboundWaitMs: Math.min(5_000, posInt(src.preInboundWaitMs, DEFAULT_PRIVATE_WINDOW_CONFIG.preInboundWaitMs)),
    cooldownMs: posInt(src.cooldownMs, DEFAULT_PRIVATE_WINDOW_CONFIG.cooldownMs),
    rotatedSidTtlMs,
  };
}

export function isOwnerPrivateChat(chatId, ownerQQs = []) {
  const m = String(chatId ?? '').match(PRIVATE_CHAT_RE);
  if (!m) return false;
  const owners = new Set((Array.isArray(ownerQQs) ? ownerQQs : []).map((q) => String(q ?? '').trim()).filter(Boolean));
  return owners.has(m[1]);
}

function isNonNegSafeInt(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function isValidMeterRequest(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.state !== undefined && r.state !== null && r.state !== '') {
    if (r.state !== 'finished') return false;
  }
  const input = r.input;
  if (!Number.isSafeInteger(input) || input <= 0) return false;
  if (r.cached != null && !isNonNegSafeInt(r.cached)) return false;
  if (r.cacheWrite != null && !isNonNegSafeInt(r.cacheWrite)) return false;
  if (r.uncached != null && !isNonNegSafeInt(r.uncached)) return false;
  if (r.output != null && !isNonNegSafeInt(r.output)) return false;
  const cached = r.cached ?? 0;
  const cacheWrite = r.cacheWrite ?? 0;
  if (cached + cacheWrite > input) return false;
  if (r.uncached != null) {
    if (r.uncached + cached + cacheWrite > input) return false;
    if (r.cached != null && r.cacheWrite != null && r.uncached + cached + cacheWrite !== input) {
      return false;
    }
  }
  return true;
}

export function extractMeteredInputTokens(turn) {
  const reqs = Array.isArray(turn?.requests) ? turn.requests : [];
  if (reqs.length === 0) return { input: 0, peakInput: 0 };
  const first = reqs[0];
  if (!isValidMeterRequest(first)) {
    return { input: 0, peakInput: 0 };
  }
  const input = first.input;
  let peakInput = input;
  for (let i = 1; i < reqs.length; i += 1) {
    const r = reqs[i];
    if (isValidMeterRequest(r) && r.input > peakInput) {
      peakInput = r.input;
    }
  }
  return { input, peakInput };
}

export function latestEndedTurnForChat(recent, chatId) {
  if (!recent || typeof recent.values !== 'function') return null;
  let latest = null;
  for (const t of recent.values()) {
    if (!t || t.chat !== chatId || !t.sid) continue;
    if (!latest || (Number(t.at) || 0) >= (Number(latest.at) || 0)) {
      latest = t;
    }
  }
  return latest;
}

export function privateWindowPolicy(previousTurn, now, rawCfg = {}) {
  const cfg = normalizePrivateWindowConfig(rawCfg);
  const base = {
    rotate: false,
    tier: 'normal',
    reason: 'not_eligible',
    input: 0,
    peakInput: 0,
    idleMs: 0,
    thresholdTokens: cfg.mediumTokens,
    thresholdIdleMs: 0,
    sid: String(previousTurn?.sid || ''),
  };

  if (!cfg.enabled || cfg.mode === 'off') {
    return { ...base, reason: 'disabled' };
  }
  if (!previousTurn || !previousTurn.ended || !previousTurn.sid) {
    return base;
  }
  const refTs = Number(previousTurn.endedAt || previousTurn.at || 0);
  if (!Number.isFinite(refTs) || refTs <= 0 || !Number.isFinite(now) || now < refTs) {
    return base;
  }
  const { input, peakInput } = extractMeteredInputTokens(previousTurn);
  const idleMs = Math.max(0, now - refTs);
  if (input <= 0) {
    return { ...base, idleMs, reason: 'missing_meter' };
  }
  if (input < cfg.mediumTokens) {
    return {
      ...base,
      input,
      peakInput,
      idleMs,
      tier: 'normal',
      reason: 'below_threshold',
      thresholdTokens: cfg.mediumTokens,
      thresholdIdleMs: 0,
    };
  }
  if (input >= cfg.hardTokens) {
    return {
      ...base,
      rotate: true,
      input,
      peakInput,
      idleMs,
      tier: 'hard',
      reason: 'post_turn_hard_limit',
      thresholdTokens: cfg.hardTokens,
      thresholdIdleMs: 0,
    };
  }
  if (input >= cfg.highTokens) {
    const due = idleMs >= cfg.highIdleMs;
    return {
      ...base,
      rotate: due,
      input,
      peakInput,
      idleMs,
      tier: 'high',
      reason: due ? 'idle_high_tokens' : 'idle_not_reached',
      thresholdTokens: cfg.highTokens,
      thresholdIdleMs: cfg.highIdleMs,
    };
  }
  const due = idleMs >= cfg.mediumIdleMs;
  return {
    ...base,
    rotate: due,
    input,
    peakInput,
    idleMs,
    tier: 'medium',
    reason: due ? 'idle_medium_tokens' : 'idle_not_reached',
    thresholdTokens: cfg.mediumTokens,
    thresholdIdleMs: cfg.mediumIdleMs,
  };
}

export function checkPrivateWindowInFlight({
  now = Date.now(),
  cfg = DEFAULT_PRIVATE_WINDOW_CONFIG,
  dryRun = false,
  primaryOpen = false,
  hasActiveTurn = false,
  hasActiveTrace = false,
  hasPendingOutbound = false,
  hasPendingInbound = false,
  hasOfflineBuffer = false,
  lastEndedAt = 0,
  lastTurnSid = '',
  rotatedSids = new Set(),
  lastRotatedAt = 0,
  tier = 'normal',
  ignoreInboundQueue = false,
} = {}) {
  const c = normalizePrivateWindowConfig(cfg);
  if (dryRun) return { blocked: true, blockReason: 'dry_run' };
  if (!primaryOpen) return { blocked: true, blockReason: 'primary_offline' };
  if (hasActiveTurn) return { blocked: true, blockReason: 'active_turn' };
  if (hasActiveTrace) return { blocked: true, blockReason: 'active_tool_or_trace' };
  if (hasPendingOutbound) return { blocked: true, blockReason: 'awaiting_receipt' };
  if (!ignoreInboundQueue && hasPendingInbound) return { blocked: true, blockReason: 'inbound_merging' };
  if (hasOfflineBuffer) return { blocked: true, blockReason: 'offline_buffered' };
  if (lastTurnSid && rotatedSids?.has?.(lastTurnSid)) return { blocked: true, blockReason: 'already_rotated' };
  if (lastRotatedAt > 0 && now >= lastRotatedAt && now - lastRotatedAt < c.cooldownMs) return { blocked: true, blockReason: 'cooldown' };
  if (tier === 'hard' && lastEndedAt > 0 && now >= lastEndedAt && now - lastEndedAt < c.postTurnSettleMs) {
    return { blocked: true, blockReason: 'settling' };
  }
  return { blocked: false, blockReason: '' };
}

export class PrivateWindowController {
  constructor(rawCfg = {}) {
    this.cfg = normalizePrivateWindowConfig(rawCfg);
    this.rotatedByChat = new Map();
    this.lastRotatedAt = new Map();
    this._initializedDbs = new WeakSet();
    this.pendingTimers = new Map();
    this.pendingAcks = new Map();
    this.inFlightChecks = new Set();
    this.recentDecisions = [];
    this.stats = {
      evaluated: 0,
      rotated: 0,
      observed: 0,
      blockedByReason: {},
    };
  }

  _getDb(bridge) {
    const db = bridge?.storage?.db;
    if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') return null;
    if (this._initializedDbs.has(db)) return db;
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS whale_private_window_rotations (
          chat_id TEXT NOT NULL,
          sid TEXT NOT NULL,
          rotated_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, sid)
        );
        CREATE INDEX IF NOT EXISTS idx_pw_rot_chat_time
          ON whale_private_window_rotations(chat_id, rotated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pw_rot_expires
          ON whale_private_window_rotations(expires_at);
      `);
      this._initializedDbs.add(db);
      return db;
    } catch (e) {
      bridge?.logger?.warn?.(`[private-window] storage init failed: ${e?.message ?? e}`);
      return null;
    }
  }

  _recordChatSidMemory(chatId, sid, rotatedAt, expiresAt) {
    let sidMap = this.rotatedByChat.get(chatId);
    if (!sidMap) {
      sidMap = new Map();
      this.rotatedByChat.set(chatId, sidMap);
    }
    if (sidMap.has(sid)) sidMap.delete(sid);
    sidMap.set(sid, { rotatedAt, expiresAt });
    while (sidMap.size > MAX_ROTATED_SIDS) {
      sidMap.delete(sidMap.keys().next().value);
    }
  }

  _pruneExpired(bridge, now) {
    if (!Number.isFinite(now) || now <= 0) return;
    const staleThreshold = Math.max(this.cfg.cooldownMs, this.cfg.rotatedSidTtlMs);
    for (const [chatId, sidMap] of this.rotatedByChat) {
      for (const [sid, entry] of sidMap) {
        if (!entry || entry.expiresAt <= now) sidMap.delete(sid);
      }
      while (sidMap.size > MAX_ROTATED_SIDS) {
        sidMap.delete(sidMap.keys().next().value);
      }
      if (sidMap.size === 0) this.rotatedByChat.delete(chatId);
    }
    for (const [chatId, ts] of this.lastRotatedAt) {
      const sidMap = this.rotatedByChat.get(chatId);
      if ((!sidMap || sidMap.size === 0) && now >= ts && now - ts >= staleThreshold) {
        this.lastRotatedAt.delete(chatId);
      }
    }
    const db = this._getDb(bridge);
    if (db) {
      try {
        db.prepare('DELETE FROM whale_private_window_rotations WHERE expires_at <= ?').run(now);
      } catch (e) {
        bridge?.logger?.warn?.(`[private-window] storage prune failed: ${e?.message ?? e}`);
      }
    }
  }

  _syncChatState(bridge, chatId, now) {
    this._pruneExpired(bridge, now);
    const db = this._getDb(bridge);
    if (!db || !Number.isFinite(now) || now <= 0) return;
    try {
      const rows = db.prepare(
        'SELECT sid, rotated_at, expires_at FROM whale_private_window_rotations WHERE chat_id = ? AND expires_at > ? ORDER BY rotated_at ASC'
      ).all(chatId, now);
      let maxAt = this.lastRotatedAt.get(chatId) || 0;
      for (const row of rows) {
        const sid = String(row?.sid || '');
        const rotatedAt = Number(row?.rotated_at) || 0;
        const expiresAt = Number(row?.expires_at) || 0;
        if (rotatedAt > maxAt) maxAt = rotatedAt;
        if (sid && expiresAt > now) {
          this._recordChatSidMemory(chatId, sid, rotatedAt, expiresAt);
        }
      }
      if (maxAt > 0) this.lastRotatedAt.set(chatId, maxAt);
    } catch (e) {
      bridge?.logger?.warn?.(`[private-window] storage read failed: ${e?.message ?? e}`);
    }
  }

  _syncAllFromStorage(bridge, now) {
    this._pruneExpired(bridge, now);
    const db = this._getDb(bridge);
    if (!db || !Number.isFinite(now) || now <= 0) return;
    try {
      const rows = db.prepare(
        'SELECT chat_id, sid, rotated_at, expires_at FROM whale_private_window_rotations WHERE expires_at > ? ORDER BY rotated_at ASC'
      ).all(now);
      for (const row of rows) {
        const chatId = String(row?.chat_id || '');
        const sid = String(row?.sid || '');
        const rotatedAt = Number(row?.rotated_at) || 0;
        const expiresAt = Number(row?.expires_at) || 0;
        if (!chatId) continue;
        const curMax = this.lastRotatedAt.get(chatId) || 0;
        if (rotatedAt > curMax) this.lastRotatedAt.set(chatId, rotatedAt);
        if (sid && expiresAt > now) {
          this._recordChatSidMemory(chatId, sid, rotatedAt, expiresAt);
        }
      }
    } catch (e) {
      bridge?.logger?.warn?.(`[private-window] storage status sync failed: ${e?.message ?? e}`);
    }
  }

  _getChatRotatedSids(chatId, now) {
    const out = new Set();
    const sidMap = this.rotatedByChat.get(chatId);
    if (!sidMap) return out;
    for (const [sid, entry] of sidMap) {
      if (entry && (!Number.isFinite(now) || now <= 0 || entry.expiresAt > now)) {
        out.add(sid);
      }
    }
    return out;
  }

  _countActiveRotatedSids(now) {
    let total = 0;
    for (const sidMap of this.rotatedByChat.values()) {
      for (const entry of sidMap.values()) {
        if (entry && (!Number.isFinite(now) || now <= 0 || entry.expiresAt > now)) {
          total += 1;
        }
      }
    }
    return total;
  }

  _recordDecision(entry) {
    this.recentDecisions.push(entry);
    while (this.recentDecisions.length > MAX_DECISIONS) {
      this.recentDecisions.shift();
    }
  }

  _bumpBlock(reason) {
    if (!reason) return;
    this.stats.blockedByReason[reason] = (this.stats.blockedByReason[reason] || 0) + 1;
  }

  _markRotated(bridge, chatId, sid, now) {
    const expiresAt = now + this.cfg.rotatedSidTtlMs;
    this.lastRotatedAt.set(chatId, now);
    if (sid) {
      this._recordChatSidMemory(chatId, sid, now, expiresAt);
    }
    const db = this._getDb(bridge);
    if (db && sid && Number.isFinite(now) && now > 0) {
      try {
        db.prepare(`
          INSERT INTO whale_private_window_rotations (chat_id, sid, rotated_at, expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(chat_id, sid) DO UPDATE SET
            rotated_at = excluded.rotated_at,
            expires_at = excluded.expires_at
        `).run(chatId, sid, now, expiresAt);
        db.prepare('DELETE FROM whale_private_window_rotations WHERE expires_at <= ?').run(now);
        db.prepare(`
          DELETE FROM whale_private_window_rotations
          WHERE chat_id = ? AND sid NOT IN (
            SELECT sid FROM whale_private_window_rotations
            WHERE chat_id = ?
            ORDER BY rotated_at DESC
            LIMIT ?
          )
        `).run(chatId, chatId, MAX_ROTATED_SIDS);
      } catch (e) {
        bridge?.logger?.warn?.(`[private-window] storage write failed: ${e?.message ?? e}`);
      }
    }
  }

  _inspectInFlight(bridge, chatId, policy, now, ignoreInboundQueue = false) {
    this._syncChatState(bridge, chatId, now);
    const primaryOpen = Boolean(bridge.primary && bridge.primary.readyState === 1);
    const hasActiveTurn = Boolean(bridge.control?.hasActiveTurn?.(chatId, now));
    let hasActiveTrace = false;
    if (bridge.control?.recent) {
      for (const t of bridge.control.recent.values()) {
        if (t?.chat === chatId && !t.ended && !t.endedAt && now - (Number(t.at) || 0) < 300_000) {
          hasActiveTrace = true;
          break;
        }
      }
    }
    let hasPendingOutbound = false;
    if (bridge.trackedOutbound) {
      for (const out of bridge.trackedOutbound.values()) {
        if (out?.chatId === chatId) {
          hasPendingOutbound = true;
          break;
        }
      }
    }
    const hasPendingInbound = Boolean(
      bridge.queue?.hasActiveWork?.(chatId)
      ?? (bridge.queue?.hasPending?.(chatId)
        || bridge.queue?.hasInFlight?.(chatId)
        || bridge.queue?.chains?.has?.(chatId))
    );
    const hasOfflineBuffer = Boolean((bridge.offlineBuffer?.get?.(chatId)?.length ?? 0) > 0);
    const latestTurn = latestEndedTurnForChat(bridge.control?.recent, chatId);
    const lastEndedAt = Number(latestTurn?.endedAt || latestTurn?.at || 0);
    return checkPrivateWindowInFlight({
      chatId,
      now,
      cfg: this.cfg,
      dryRun: Boolean(bridge.cfg?.behavior?.dryRun),
      primaryOpen,
      hasActiveTurn,
      hasActiveTrace,
      hasPendingOutbound,
      hasPendingInbound,
      hasOfflineBuffer,
      lastEndedAt,
      lastTurnSid: policy.sid,
      rotatedSids: this._getChatRotatedSids(chatId, now),
      lastRotatedAt: this.lastRotatedAt.get(chatId) || 0,
      tier: policy.tier,
      ignoreInboundQueue,
    });
  }

  evaluate(bridge, chatId, { now = bridge.now(), ignoreInboundQueue = false, ownerQQs = null } = {}) {
    const owners = ownerQQs ?? bridge.ownerQQs?.() ?? bridge.cfg?.behavior?.adminUsers ?? [];
    if (!isOwnerPrivateChat(chatId, owners)) {
      return { eligible: false, rotate: false, tier: 'normal', reason: 'not_owner_private', blocked: false, blockReason: '' };
    }
    const prev = latestEndedTurnForChat(bridge.control?.recent, chatId);
    const policy = privateWindowPolicy(prev, now, this.cfg);
    if (!policy.rotate) {
      return { eligible: true, ...policy, blocked: false, blockReason: '' };
    }
    const guard = this._inspectInFlight(bridge, chatId, policy, now, ignoreInboundQueue);
    return { eligible: true, ...policy, ...guard };
  }

  waitForAck(chatId, timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const existing = this.pendingAcks.get(chatId);
      if (existing) {
        clearTimeout(existing.timer);
        existing.resolve(false);
      }
      const timer = setTimeout(() => {
        if (this.pendingAcks.get(chatId)?.timer === timer) {
          this.pendingAcks.delete(chatId);
        }
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(chatId, { resolve, timer });
    });
  }

  _cancelAck(chatId) {
    const pending = this.pendingAcks.get(chatId);
    if (!pending) return false;
    this.pendingAcks.delete(chatId);
    clearTimeout(pending.timer);
    pending.resolve(false);
    return true;
  }

  onResetAck(chatId) {
    const pending = this.pendingAcks.get(chatId);
    if (!pending) return false;
    this.pendingAcks.delete(chatId);
    clearTimeout(pending.timer);
    pending.resolve(true);
    return true;
  }

  async maybeRotate(bridge, chatId, { trigger = 'timer', ignoreInboundQueue = false, now = bridge.now(), ownerQQs = null } = {}) {
    if (!this.cfg.enabled || this.cfg.mode === 'off') return { action: 'skipped', reason: 'disabled' };
    if (this.inFlightChecks.has(chatId)) return { action: 'skipped', reason: 'check_in_flight' };
    this.inFlightChecks.add(chatId);
    try {
      this.stats.evaluated += 1;
      const evalRes = this.evaluate(bridge, chatId, { now, ignoreInboundQueue, ownerQQs });
      if (!evalRes.eligible || !evalRes.rotate) {
        return { action: 'none', ...evalRes };
      }
      if (evalRes.blocked) {
        this._bumpBlock(evalRes.blockReason);
        this._recordDecision({ at: now, trigger, action: 'blocked', tier: evalRes.tier, reason: evalRes.reason, blockReason: evalRes.blockReason, input: evalRes.input, idleMs: evalRes.idleMs });
        return { action: 'blocked', ...evalRes };
      }
      if (this.cfg.enabled !== true || this.cfg.mode !== 'active') {
        this.stats.observed += 1;
        this._recordDecision({ at: now, trigger, action: 'observed', tier: evalRes.tier, reason: evalRes.reason, input: evalRes.input, idleMs: evalRes.idleMs });
        bridge.logger?.info?.(`[private-window] observe rotate trigger=${trigger} tier=${evalRes.tier} input=${evalRes.input} idleMs=${evalRes.idleMs}`);
        return { action: 'observed', ...evalRes };
      }
      if (typeof bridge.sendSyntheticPrivateNew !== 'function') {
        return { action: 'skipped', reason: 'no_sender' };
      }
      const ackPromise = trigger === 'pre_inbound' && this.cfg.preInboundWaitMs > 0
        ? this.waitForAck(chatId, this.cfg.preInboundWaitMs)
        : null;
      let sent = false;
      try {
        sent = Boolean(await Promise.resolve(bridge.sendSyntheticPrivateNew(chatId, evalRes.sid, evalRes.reason)));
      } catch (err) {
        bridge.logger?.warn?.(`[private-window] send failed trigger=${trigger}: ${err?.message ?? err}`);
        sent = false;
      }
      if (!sent) {
        this._cancelAck(chatId);
        this._bumpBlock('send_failed');
        this._recordDecision({ at: now, trigger, action: 'blocked', tier: evalRes.tier, reason: evalRes.reason, blockReason: 'send_failed', input: evalRes.input, idleMs: evalRes.idleMs });
        return { action: 'blocked', ...evalRes, blocked: true, blockReason: 'send_failed' };
      }
      this._markRotated(bridge, chatId, evalRes.sid, now);
      this.stats.rotated += 1;
      this._recordDecision({ at: now, trigger, action: 'rotated', tier: evalRes.tier, reason: evalRes.reason, input: evalRes.input, idleMs: evalRes.idleMs });
      bridge.logger?.info?.(`[private-window] rotated trigger=${trigger} tier=${evalRes.tier} reason=${evalRes.reason} input=${evalRes.input} idleMs=${evalRes.idleMs}`);
      if (ackPromise) {
        const acked = await ackPromise;
        return { action: 'rotated', acked, ...evalRes };
      }
      return { action: 'rotated', ...evalRes };
    } finally {
      this.inFlightChecks.delete(chatId);
    }
  }

  schedulePostTurn(bridge, chatId, ownerQQs = null) {
    if (!this.cfg.enabled || this.cfg.mode === 'off') return false;
    const owners = ownerQQs ?? bridge.ownerQQs?.() ?? bridge.cfg?.behavior?.adminUsers ?? [];
    if (!isOwnerPrivateChat(chatId, owners)) return false;
    const prev = latestEndedTurnForChat(bridge.control?.recent, chatId);
    const { input } = extractMeteredInputTokens(prev);
    if (input < this.cfg.hardTokens) return false;
    const existing = this.pendingTimers.get(chatId);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, this.cfg.postTurnSettleMs);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(chatId);
      void this.maybeRotate(bridge, chatId, { trigger: 'post_turn' }).catch((e) => {
        bridge.logger?.warn?.(`[private-window] post-turn check failed: ${e?.message ?? e}`);
      });
    }, delay);
    timer.unref?.();
    this.pendingTimers.set(chatId, timer);
    return true;
  }

  status(bridge = null, now = Date.now()) {
    if (bridge) {
      this._syncAllFromStorage(bridge, now);
    } else {
      this._pruneExpired(null, now);
    }
    const chats = [];
    if (bridge) {
      const owners = bridge.ownerQQs?.() ?? bridge.cfg?.behavior?.adminUsers ?? [];
      for (const q of owners) {
        const chatId = `private:${q}`;
        const ev = this.evaluate(bridge, chatId, { now, ownerQQs: owners });
        if (ev.eligible && (ev.input > 0 || ev.idleMs > 0 || ev.sid)) {
          chats.push({
            chatId: 'private:***',
            tier: ev.tier,
            rotate: ev.rotate,
            reason: ev.reason,
            blocked: ev.blocked,
            blockReason: ev.blockReason,
            input: ev.input,
            peakInput: ev.peakInput,
            idleMs: ev.idleMs,
            lastRotatedAt: this.lastRotatedAt.get(chatId) || 0,
          });
        }
      }
    }
    return {
      config: { ...this.cfg },
      stats: {
        evaluated: this.stats.evaluated,
        rotated: this.stats.rotated,
        observed: this.stats.observed,
        blockedByReason: { ...this.stats.blockedByReason },
      },
      rotatedSidCount: this._countActiveRotatedSids(now),
      chats,
      recentDecisions: this.recentDecisions.slice(-20),
    };
  }

  dispose() {
    for (const timer of this.pendingTimers.values()) clearTimeout(timer);
    this.pendingTimers.clear();
    for (const pending of this.pendingAcks.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingAcks.clear();
  }
}
