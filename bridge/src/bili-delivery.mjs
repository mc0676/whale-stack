/**
 * Bilibili native DM auto-delivery engine (owned by whale-gateway bridge).
 *
 * Responsibilities:
 *   1. Persist trusted inbound bindings (account, target, session, source, owner flag).
 *   2. Bind each eligible turn to an immutable delivery target with TTL (cross-restart).
 *   3. Sanitize final visible segments using existing bridge sanitizers while preserving
 *      normal URLs and newlines.
 *   4. Enforce cross-restart idempotency, verify-before-resend on unknown receipts,
 *      mutual exclusion against manual /channel/outbound sends, and strict isolation.
 *   5. Emit ONLY enum codes and numeric counters in logs and status snapshots.
 */
import crypto from 'node:crypto';
import {
  BILI_ERROR_CODES,
  createBiliWebImTransport,
  createDisabledDmTransport,
} from '../../tools/bili/lib/dm-transport.mjs';

export const BILI_DELIVERY_CODES = Object.freeze({
  ...BILI_ERROR_CODES,
  PROACTIVE_NOT_AUTO_SENT: 'PROACTIVE_NOT_AUTO_SENT',
  INVALID_SESSION: 'INVALID_SESSION',
  UNSUPPORTED_CHAT: 'UNSUPPORTED_CHAT',
  INBOUND_BINDING_MISSING: 'INBOUND_BINDING_MISSING',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
  PEER_AUTO_SEND_DISABLED: 'PEER_AUTO_SEND_DISABLED',
  ACTOR_MISMATCH: 'ACTOR_MISMATCH',
  BINDING_NOT_FOUND: 'BINDING_NOT_FOUND',
  BINDING_MISMATCH: 'BINDING_MISMATCH',
  BINDING_EXPIRED: 'BINDING_EXPIRED',
  PARALLEL_MANUAL_SEND_BLOCKED: 'PARALLEL_MANUAL_SEND_BLOCKED',
  PARALLEL_AUTO_DELIVERY_ACTIVE: 'PARALLEL_AUTO_DELIVERY_ACTIVE',
  DELIVERY_NOT_FOUND: 'DELIVERY_NOT_FOUND',
  INVALID_RECEIPT: 'INVALID_RECEIPT',
  INVALID_REQUEST: 'INVALID_REQUEST',
  ALREADY_CONFIRMED: 'ALREADY_CONFIRMED',
  IN_FLIGHT: 'IN_FLIGHT',
});

const POSITIVE_MID_RE = /^[1-9]\d*$/;
const SUBAGENT_SID_RE = /(?:^|[-_:])(?:subagent|sub-agent|worker)(?:[-_:]|$)/i;
const DEFAULT_BINDING_TTL_MS = 600_000;
const KILL_SWITCH_OFF_RE = /^(?:off|0|false|no|stop|disabled)$/i;

function isKillSwitchOff(value) {
  return value !== undefined && value !== null && KILL_SWITCH_OFF_RE.test(String(value).trim());
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeSegmentsInput(rawSegments) {
  if (!Array.isArray(rawSegments)) {
    if (typeof rawSegments === 'string' && rawSegments) {
      return [{ text: rawSegments, msgIndex: 0 }];
    }
    return [];
  }
  const out = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const item = rawSegments[i];
    if (typeof item === 'string') {
      if (item.length > 0) out.push({ text: item, msgIndex: i });
      continue;
    }
    if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.length > 0) {
      const msgIndex = Number.isInteger(item.msgIndex) ? item.msgIndex : i;
      out.push({ text: item.text, msgIndex });
    }
  }
  return out;
}

/**
 * Sanitize final visible Bilibili DM text segments by delegating directly to the
 * existing bridge segment-aware sanitizers. Preserves normal links and newlines.
 */
export function sanitizeBiliSegments(rawSegments, { cleanOutboundMessage, stripIntrospect, sanitizeOutboundLeak } = {}) {
  const normalized = normalizeSegmentsInput(rawSegments);
  if (!normalized.length) {
    return { text: '', introspect: '', drop: true, dropReason: 'empty_message', changed: false };
  }

  let cur = normalized.map((s) => ({
    type: 'text',
    data: { text: s.text },
    _msgIndex: s.msgIndex,
  }));
  let changed = false;
  let introspect = '';

  if (typeof cleanOutboundMessage === 'function') {
    const res = cleanOutboundMessage(cur);
    if (res?.changed) {
      cur = Array.isArray(res.message) ? res.message : [];
      changed = true;
    }
  }

  if (typeof stripIntrospect === 'function') {
    const ir = stripIntrospect(cur);
    if (ir?.changed) {
      cur = Array.isArray(ir.message) ? ir.message : [];
      introspect = String(ir.introspect || '').trim();
      changed = true;
    }
  }

  if (typeof sanitizeOutboundLeak === 'function') {
    const leak = sanitizeOutboundLeak(cur, { chatType: 'bili' });
    if (leak?.changed) {
      cur = Array.isArray(leak.message) ? leak.message : [];
      changed = true;
    }
    if (leak?.drop) {
      return {
        text: '',
        introspect,
        drop: true,
        dropReason: String(leak.reason || 'empty_after_think_strip'),
        changed: true,
      };
    }
  }

  // Rejoin surviving segments with '\n' only across distinct msgIndex boundaries
  // that do not already end/start with a newline.
  let joined = '';
  let prevMsgIndex = null;
  let prevEndedWithNl = false;
  for (const seg of cur) {
    if (seg?.type !== 'text' || typeof seg.data?.text !== 'string') continue;
    const chunk = seg.data.text;
    if (!chunk) continue;
    const idx = Number.isInteger(seg._msgIndex) ? seg._msgIndex : null;
    if (joined && prevMsgIndex !== null && idx !== null && idx !== prevMsgIndex
      && !prevEndedWithNl && !chunk.startsWith('\n')) {
      joined += '\n';
    }
    joined += chunk;
    prevMsgIndex = idx;
    prevEndedWithNl = chunk.endsWith('\n');
  }

  const finalText = joined.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!finalText) {
    const dropReason = introspect
      ? 'silent_introspect'
      : changed
        ? 'empty_after_boundary_strip'
        : 'empty_message';
    return { text: '', introspect, drop: true, dropReason, changed };
  }
  if (finalText === '...') {
    return { text: '', introspect, drop: true, dropReason: 'tool_placeholder', changed };
  }
  return { text: finalText, introspect, drop: false, dropReason: '', changed };
}

export class BiliDeliveryManager {
  constructor(db, {
    transport = null,
    config = {},
    logger = null,
    now = Date.now,
    bindingTtlMs = DEFAULT_BINDING_TTL_MS,
  } = {}) {
    this.db = db;
    this.config = config || {};
    this.logger = logger;
    this.now = now;
    this.bindingTtlMs = Math.max(1000, Number(bindingTtlMs) || DEFAULT_BINDING_TTL_MS);
    this.inFlight = new Set();
    this.counters = {
      total: 0,
      confirmed: 0,
      failed: 0,
      unknown: 0,
      suppressed: 0,
      duplicate: 0,
      rejected: 0,
    };
    this.byCode = new Map();

    if (transport) {
      this.transport = transport;
    } else if (this.config.autoSend === false || isKillSwitchOff(process.env.WHALE_BILI_AUTO_SEND)) {
      this.transport = createDisabledDmTransport();
    } else {
      this.transport = createBiliWebImTransport({
        credPath: this.config.credPath || '',
        timeoutMs: this.config.timeoutMs || 8000,
      });
    }

    this.ensureSchema();
  }

  ensureSchema() {
    if (!this.db?.exec) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_inbound_bindings (
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        account_mid TEXT NOT NULL DEFAULT '',
        target_mid TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        auto_send_allowed INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS bili_turn_bindings (
        trace_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        inbound_message_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        account_mid TEXT NOT NULL,
        target_mid TEXT NOT NULL,
        is_owner INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'auto',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'bound'
      );
      CREATE TABLE IF NOT EXISTS bili_dm_deliveries (
        idempotency_key TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        inbound_message_id TEXT NOT NULL,
        account_mid TEXT NOT NULL,
        target_mid TEXT NOT NULL,
        status TEXT NOT NULL,
        msg_key TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        text_hash TEXT NOT NULL DEFAULT '',
        error_code TEXT NOT NULL DEFAULT '',
        transport_kind TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        confirmed_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_bili_deliveries_trace ON bili_dm_deliveries(trace_id);
      CREATE INDEX IF NOT EXISTS idx_bili_deliveries_status ON bili_dm_deliveries(status);
    `);
    try {
      const cols = this.db.prepare('PRAGMA table_info(bili_inbound_bindings)').all();
      if (Array.isArray(cols) && !cols.some((c) => c?.name === 'auto_send_allowed')) {
        this.db.exec('ALTER TABLE bili_inbound_bindings ADD COLUMN auto_send_allowed INTEGER NOT NULL DEFAULT 1');
      }
    } catch { /* ignore schema migration probe errors on mock db */ }
  }

  isAutoSendEnabled() {
    if (isKillSwitchOff(process.env.WHALE_BILI_AUTO_SEND)) return false;
    if (this.config.autoSend === false) return false;
    if (this.transport?.transportKind === 'disabled') return false;
    return true;
  }

  get allowPeerAutoSend() {
    return this.config.allowPeerAutoSend === true || process.env.WHALE_BILI_ALLOW_PEER_AUTO_SEND === '1';
  }

  configuredOwnerMid() {
    const mid = String(this.config.ownerMid ?? process.env.WHALE_BILI_OWNER_MID ?? '').trim();
    return POSITIVE_MID_RE.test(mid) ? mid : '';
  }

  configuredAccountMid() {
    const mid = String(this.config.accountMid ?? process.env.WHALE_BILI_ACCOUNT_MID ?? '').trim();
    return POSITIVE_MID_RE.test(mid) ? mid : '';
  }

  bumpCode(code) {
    if (!code) return;
    const key = String(code);
    this.byCode.set(key, (this.byCode.get(key) || 0) + 1);
  }

  logEnum(level, event, code, extraCount = null) {
    const safeEvent = String(event || 'bili_delivery').replace(/[^a-z0-9_]/gi, '_');
    const safeCode = String(code || '').replace(/[^A-Z0-9_]/gi, '_');
    const suffix = Number.isFinite(extraCount) ? ` count=${extraCount}` : '';
    const line = `[bili-delivery] event=${safeEvent} code=${safeCode || 'NONE'}${suffix}`;
    try {
      if (level === 'warn' && typeof this.logger?.warn === 'function') this.logger.warn(line);
      else if (typeof this.logger?.info === 'function') this.logger.info(line);
    } catch { /* never break delivery on log error */ }
  }

  recordInboundBinding({
    chatId,
    messageId,
    source = 'bili_dm_plugin',
    accountMid = '',
    targetMid = '',
    sessionId = '',
    isOwner = false,
    dmAutoSend = true,
    autoSend = undefined,
    now = this.now(),
  } = {}) {
    const autoSendAllowed = (dmAutoSend === false || autoSend === false) ? 0 : 1;
    const cid = String(chatId || '').trim();
    const mid = String(messageId || '').trim();
    const src = String(source || '').trim();
    const acc = String(accountMid || this.configuredAccountMid() || '').trim();
    const dst = String(targetMid || '').trim();
    const sid = String(sessionId || '').trim();
    const ownerFlag = isOwner === true;

    if (!mid || !(cid === 'bili:owner' || /^bili:peer:[1-9]\d*$/.test(cid))) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.UNSUPPORTED_CHAT);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.UNSUPPORTED_CHAT };
    }
    if (!POSITIVE_MID_RE.test(acc)) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.INVALID_ACCOUNT);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.INVALID_ACCOUNT };
    }
    if (!POSITIVE_MID_RE.test(dst) || acc === dst) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.INVALID_TARGET);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.INVALID_TARGET };
    }
    const cfgAcc = this.configuredAccountMid();
    if (cfgAcc && acc !== cfgAcc) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
      return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }
    if (cid.startsWith('bili:peer:')) {
      const peerUid = cid.slice(10);
      if (dst !== peerUid || ownerFlag) {
        this.counters.rejected += 1;
        this.bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
      }
    } else {
      const cfgOwner = this.configuredOwnerMid();
      if (!ownerFlag || (cfgOwner && dst !== cfgOwner)) {
        this.counters.rejected += 1;
        this.bumpCode(BILI_DELIVERY_CODES.ACTOR_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
      }
    }

    if (!this.db?.prepare) return { ok: false, errorCode: BILI_DELIVERY_CODES.UNKNOWN_TRANSPORT_ERROR };
    const existing = this.db.prepare(
      'SELECT * FROM bili_inbound_bindings WHERE chat_id=? AND message_id=?',
    ).get(cid, mid);
    if (existing) {
      const conflict = existing.account_mid !== acc
        || existing.target_mid !== dst
        || Boolean(existing.is_owner) !== ownerFlag
        || (existing.session_id && sid && existing.session_id !== sid);
      if (conflict) {
        this.counters.rejected += 1;
        this.bumpCode(BILI_DELIVERY_CODES.BINDING_MISMATCH);
        this.logEnum('warn', 'inbound_binding_conflict', BILI_DELIVERY_CODES.BINDING_MISMATCH);
        return { ok: false, errorCode: BILI_DELIVERY_CODES.BINDING_MISMATCH };
      }
      if (autoSendAllowed === 0 && Number(existing.auto_send_allowed ?? 1) !== 0) {
        this.db.prepare('UPDATE bili_inbound_bindings SET auto_send_allowed=0 WHERE chat_id=? AND message_id=?').run(cid, mid);
      }
      const effectiveAllowed = autoSendAllowed === 1 && Number(existing.auto_send_allowed ?? 1) !== 0;
      return {
        ok: true,
        duplicate: true,
        accountMid: acc,
        targetMid: dst,
        sessionId: existing.session_id || sid,
        autoSendAllowed: effectiveAllowed,
      };
    }

    this.db.prepare(`
      INSERT INTO bili_inbound_bindings (chat_id, message_id, source, account_mid, target_mid, session_id, is_owner, auto_send_allowed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(cid, mid, src, acc, dst, sid, ownerFlag ? 1 : 0, autoSendAllowed, Number(now) || this.now());
    return {
      ok: true,
      duplicate: false,
      accountMid: acc,
      targetMid: dst,
      sessionId: sid,
      autoSendAllowed: autoSendAllowed === 1,
    };
  }

  prepareTurnDelivery({
    chatId,
    mid,
    sid,
    traceId,
    syntheticAnchor = false,
    isValidChannelSid = () => true,
    now = this.now(),
  } = {}) {
    const cid = String(chatId || '').trim();
    const messageId = String(mid || '').trim();
    const sessionId = String(sid || '').trim();
    const trace = String(traceId || '').trim();

    if (!this.isAutoSendEnabled()) {
      return { enabled: false, mode: 'stopped', reason: BILI_DELIVERY_CODES.AUTO_SEND_DISABLED };
    }
    if (syntheticAnchor || !messageId) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.PROACTIVE_NOT_AUTO_SENT };
    }
    if (!(cid === 'bili:owner' || /^bili:peer:[1-9]\d*$/.test(cid))) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.UNSUPPORTED_CHAT };
    }
    if (!trace || !sessionId || SUBAGENT_SID_RE.test(sessionId) || !isValidChannelSid(cid, sessionId)) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.INVALID_SESSION };
    }
    if (cid.startsWith('bili:peer:') && !this.allowPeerAutoSend) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.PEER_AUTO_SEND_DISABLED };
    }
    if (!this.db?.prepare) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.INBOUND_BINDING_MISSING };
    }

    const inbound = this.db.prepare(
      'SELECT * FROM bili_inbound_bindings WHERE chat_id=? AND message_id=?',
    ).get(cid, messageId);
    if (!inbound) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.INBOUND_BINDING_MISSING };
    }
    if (Number(inbound.auto_send_allowed ?? 1) === 0) {
      return { enabled: false, mode: 'stopped', reason: BILI_DELIVERY_CODES.AUTO_SEND_DISABLED };
    }
    if (inbound.session_id && inbound.session_id !== sessionId) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.SESSION_MISMATCH };
    }
    if (!POSITIVE_MID_RE.test(inbound.account_mid) || !POSITIVE_MID_RE.test(inbound.target_mid)
      || inbound.account_mid === inbound.target_mid) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }
    const cfgAcc = this.configuredAccountMid();
    const cfgOwner = this.configuredOwnerMid();
    if (cfgAcc && inbound.account_mid !== cfgAcc) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }
    if (cid === 'bili:owner' && (!inbound.is_owner || (cfgOwner && inbound.target_mid !== cfgOwner))) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }
    if (cid.startsWith('bili:peer:') && (inbound.is_owner || inbound.target_mid !== cid.slice(10))) {
      return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.ACTOR_MISMATCH };
    }

    const existingTurn = this.db.prepare('SELECT * FROM bili_turn_bindings WHERE trace_id=?').get(trace);
    if (existingTurn) {
      const same = existingTurn.chat_id === cid
        && existingTurn.session_id === sessionId
        && existingTurn.inbound_message_id === messageId
        && existingTurn.account_mid === inbound.account_mid
        && existingTurn.target_mid === inbound.target_mid;
      if (!same) {
        this.counters.rejected += 1;
        this.bumpCode(BILI_DELIVERY_CODES.BINDING_MISMATCH);
        return { enabled: false, mode: 'disabled', reason: BILI_DELIVERY_CODES.BINDING_MISMATCH };
      }
      return {
        enabled: true,
        mode: 'auto',
        traceId: trace,
        chatId: cid,
        sessionId,
        mid: messageId,
        accountMid: inbound.account_mid,
        targetMid: inbound.target_mid,
        source: inbound.source,
      };
    }

    const tsNow = Number(now) || this.now();
    this.db.prepare(`
      INSERT INTO bili_turn_bindings (
        trace_id, chat_id, session_id, inbound_message_id, source, account_mid, target_mid,
        is_owner, mode, created_at, expires_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'bound')
    `).run(
      trace,
      cid,
      sessionId,
      messageId,
      inbound.source || '',
      inbound.account_mid,
      inbound.target_mid,
      inbound.is_owner ? 1 : 0,
      tsNow,
      tsNow + this.bindingTtlMs,
    );

    return {
      enabled: true,
      mode: 'auto',
      traceId: trace,
      chatId: cid,
      sessionId,
      mid: messageId,
      accountMid: inbound.account_mid,
      targetMid: inbound.target_mid,
      source: inbound.source,
    };
  }

  buildIdempotencyKey({ traceId, chatId, sessionId, mid, accountMid, targetMid }) {
    return sha256(JSON.stringify([traceId, chatId, sessionId, mid, accountMid, targetMid]));
  }

  buildMessageId(msgKey, idempotencyKey) {
    const mk = String(msgKey || '').trim();
    return mk ? `bili-${mk}` : `bili-auto-${String(idempotencyKey).slice(0, 16)}`;
  }

  hasActiveOrConfirmedAutoDelivery(traceId) {
    const trace = String(traceId || '').trim();
    if (!trace || !this.db?.prepare) return null;
    const row = this.db.prepare(
      "SELECT idempotency_key, status, message_id FROM bili_dm_deliveries WHERE trace_id=? AND status IN ('sending','unknown','confirmed') LIMIT 1",
    ).get(trace);
    return row || null;
  }

  async verifyRow(row, text, hooks = {}) {
    if (typeof this.transport?.verifyReceipt !== 'function') {
      return { status: 'unknown', errorCode: BILI_DELIVERY_CODES.VERIFY_UNAVAILABLE };
    }
    let verified;
    try {
      verified = await this.transport.verifyReceipt({
        accountMid: row.account_mid,
        targetMid: row.target_mid,
        text,
        sentAfterSec: Math.floor((Number(row.created_at) || this.now()) / 1000),
        msgKey: row.msg_key || '',
      });
    } catch {
      return { status: 'unknown', errorCode: BILI_DELIVERY_CODES.VERIFY_ERROR };
    }
    if (verified?.status === 'confirmed') {
      const now = this.now();
      const msgKey = String(verified.msgKey || row.msg_key || '').trim();
      const messageId = this.buildMessageId(msgKey, row.idempotency_key);
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='confirmed', msg_key=?, message_id=?, error_code='', confirmed_at=?, updated_at=?
        WHERE idempotency_key=? AND status!='confirmed'
      `).run(msgKey, messageId, now, now, row.idempotency_key);
      this.db.prepare("UPDATE bili_turn_bindings SET status='confirmed' WHERE trace_id=?").run(row.trace_id);
      this.counters.confirmed += 1;
      if (typeof hooks.recordConfirmed === 'function') {
        await hooks.recordConfirmed({
          chatId: row.chat_id,
          sessionId: row.session_id,
          traceId: row.trace_id,
          inboundMessageId: row.inbound_message_id,
          accountMid: row.account_mid,
          targetMid: row.target_mid,
          messageId,
          msgKey,
          text,
          ts: Math.floor(now / 1000),
        });
      }
      this.logEnum('info', 'receipt_verified', 'CONFIRMED');
      return {
        status: 'confirmed',
        msgKey,
        messageId,
        transportKind: verified.transportKind || this.transport.transportKind || 'unknown',
      };
    }
    return {
      status: verified?.status === 'not_found' ? 'not_found' : 'unknown',
      errorCode: String(verified?.errorCode || BILI_DELIVERY_CODES.VERIFY_ERROR),
    };
  }

  async deliverTurnReply(payload = {}, hooks = {}) {
    const now = this.now();
    this.counters.total += 1;

    if (!this.isAutoSendEnabled()) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
      this.logEnum('warn', 'deliver_blocked', BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
      return { ok: false, status: 'stopped', errorCode: BILI_DELIVERY_CODES.AUTO_SEND_DISABLED, sendCount: 0 };
    }

    const traceId = String(payload.traceId || '').trim();
    const chatId = String(payload.chatId || '').trim();
    const sessionId = String(payload.sessionId || '').trim();
    const mid = String(payload.mid || '').trim();
    const accountMid = String(payload.accountMid || '').trim();
    const targetMid = String(payload.targetMid || '').trim();

    if (!traceId || !chatId || !sessionId || !mid || !accountMid || !targetMid) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.INVALID_REQUEST);
      return { ok: false, status: 'rejected', errorCode: BILI_DELIVERY_CODES.INVALID_REQUEST, sendCount: 0 };
    }

    const binding = this.db?.prepare
      ? this.db.prepare('SELECT * FROM bili_turn_bindings WHERE trace_id=?').get(traceId)
      : null;
    if (!binding) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.BINDING_NOT_FOUND);
      this.logEnum('warn', 'deliver_rejected', BILI_DELIVERY_CODES.BINDING_NOT_FOUND);
      return { ok: false, status: 'rejected', errorCode: BILI_DELIVERY_CODES.BINDING_NOT_FOUND, sendCount: 0 };
    }
    if (binding.chat_id !== chatId
      || binding.session_id !== sessionId
      || binding.inbound_message_id !== mid
      || binding.account_mid !== accountMid
      || binding.target_mid !== targetMid) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.BINDING_MISMATCH);
      this.logEnum('warn', 'deliver_rejected', BILI_DELIVERY_CODES.BINDING_MISMATCH);
      return { ok: false, status: 'rejected', errorCode: BILI_DELIVERY_CODES.BINDING_MISMATCH, sendCount: 0 };
    }
    if (now > Number(binding.expires_at)) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.BINDING_EXPIRED);
      this.logEnum('warn', 'deliver_rejected', BILI_DELIVERY_CODES.BINDING_EXPIRED);
      return { ok: false, status: 'rejected', errorCode: BILI_DELIVERY_CODES.BINDING_EXPIRED, sendCount: 0 };
    }
    const inboundRow = this.db?.prepare
      ? this.db.prepare('SELECT auto_send_allowed FROM bili_inbound_bindings WHERE chat_id=? AND message_id=?').get(chatId, mid)
      : null;
    if (inboundRow && Number(inboundRow.auto_send_allowed ?? 1) === 0) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
      this.logEnum('warn', 'deliver_blocked', BILI_DELIVERY_CODES.AUTO_SEND_DISABLED);
      return { ok: false, status: 'stopped', errorCode: BILI_DELIVERY_CODES.AUTO_SEND_DISABLED, sendCount: 0 };
    }

    const sanitized = sanitizeBiliSegments(payload.segments ?? payload.text, hooks.sanitizers || {});
    if (sanitized.introspect && typeof hooks.recordIntrospect === 'function') {
      hooks.recordIntrospect({ chatId, sessionId, traceId, text: sanitized.introspect });
    }
    if (sanitized.drop) {
      this.counters.suppressed += 1;
      this.bumpCode(sanitized.dropReason.toUpperCase());
      this.logEnum('info', 'deliver_suppressed', sanitized.dropReason.toUpperCase());
      return {
        ok: true,
        suppressed: true,
        dropReason: sanitized.dropReason,
        sendCount: 0,
      };
    }

    const idempotencyKey = this.buildIdempotencyKey({ traceId, chatId, sessionId, mid, accountMid, targetMid });
    const textHash = sha256(sanitized.text);
    const existing = this.db.prepare('SELECT * FROM bili_dm_deliveries WHERE idempotency_key=?').get(idempotencyKey);

    if (existing) {
      if (existing.status === 'confirmed') {
        this.counters.duplicate += 1;
        this.bumpCode(BILI_DELIVERY_CODES.ALREADY_CONFIRMED);
        return {
          ok: true,
          duplicate: true,
          status: 'confirmed',
          msgKey: existing.msg_key,
          messageId: existing.message_id,
          idempotencyKey,
          transportKind: existing.transport_kind,
          sendCount: 0,
        };
      }
      if (existing.status === 'sending' && this.inFlight.has(idempotencyKey)) {
        this.counters.duplicate += 1;
        this.bumpCode(BILI_DELIVERY_CODES.IN_FLIGHT);
        return {
          ok: true,
          duplicate: true,
          status: 'in_flight',
          idempotencyKey,
          sendCount: 0,
        };
      }
      if (existing.status === 'unknown' || existing.status === 'sending') {
        // Verify before doing anything else — never blindly resend an unknown delivery.
        const v = await this.verifyRow(existing, sanitized.text, hooks);
        if (v.status === 'confirmed') {
          this.counters.duplicate += 1;
          return {
            ok: true,
            duplicate: true,
            reconciled: true,
            status: 'confirmed',
            msgKey: v.msgKey,
            messageId: v.messageId,
            idempotencyKey,
            transportKind: v.transportKind,
            sendCount: 0,
          };
        }
        this.counters.duplicate += 1;
        this.logEnum('warn', 'deliver_held_unknown', existing.error_code || v.errorCode);
        return {
          ok: false,
          duplicate: true,
          status: 'unknown',
          errorCode: existing.error_code || v.errorCode,
          idempotencyKey,
          transportKind: existing.transport_kind,
          sendCount: 0,
        };
      }
      if (existing.status === 'failed' && payload.retry !== true) {
        this.counters.duplicate += 1;
        return {
          ok: false,
          duplicate: true,
          status: 'failed',
          errorCode: existing.error_code,
          idempotencyKey,
          transportKind: existing.transport_kind,
          sendCount: 0,
        };
      }
    }

    // Mutual exclusion: never auto-send if a manual/external outbound already confirmed this turn.
    if (typeof hooks.hasExternalConfirmedOutbound === 'function'
      && hooks.hasExternalConfirmedOutbound(traceId, existing?.message_id || '')) {
      this.counters.rejected += 1;
      this.bumpCode(BILI_DELIVERY_CODES.PARALLEL_MANUAL_SEND_BLOCKED);
      this.logEnum('warn', 'deliver_blocked', BILI_DELIVERY_CODES.PARALLEL_MANUAL_SEND_BLOCKED);
      return {
        ok: false,
        status: 'blocked',
        errorCode: BILI_DELIVERY_CODES.PARALLEL_MANUAL_SEND_BLOCKED,
        idempotencyKey,
        sendCount: 0,
      };
    }

    const transportKind = String(this.transport?.transportKind || 'unknown');
    if (existing) {
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='sending', text_hash=?, error_code='', transport_kind=?, attempts=attempts+1, updated_at=?
        WHERE idempotency_key=?
      `).run(textHash, transportKind, now, idempotencyKey);
    } else {
      this.db.prepare(`
        INSERT INTO bili_dm_deliveries (
          idempotency_key, trace_id, chat_id, session_id, inbound_message_id, account_mid, target_mid,
          status, msg_key, message_id, text_hash, error_code, transport_kind, attempts, created_at, updated_at, confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', '', '', ?, '', ?, 1, ?, ?, 0)
      `).run(idempotencyKey, traceId, chatId, sessionId, mid, accountMid, targetMid, textHash, transportKind, now, now);
    }

    this.inFlight.add(idempotencyKey);
    let sendRes;
    try {
      sendRes = await this.transport.sendText({
        accountMid,
        targetMid,
        text: sanitized.text,
        idempotencyKey,
      });
    } catch {
      sendRes = { status: 'unknown', errorCode: BILI_DELIVERY_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind };
    } finally {
      this.inFlight.delete(idempotencyKey);
    }

    const finishedAt = this.now();
    const resKind = String(sendRes?.transportKind || transportKind);

    if (sendRes?.status === 'confirmed') {
      const msgKey = String(sendRes.msgKey || '').trim();
      const messageId = this.buildMessageId(msgKey, idempotencyKey);
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='confirmed', msg_key=?, message_id=?, error_code='', transport_kind=?, confirmed_at=?, updated_at=?
        WHERE idempotency_key=? AND status!='confirmed'
      `).run(msgKey, messageId, resKind, finishedAt, finishedAt, idempotencyKey);
      this.db.prepare("UPDATE bili_turn_bindings SET status='confirmed' WHERE trace_id=?").run(traceId);
      this.counters.confirmed += 1;
      if (typeof hooks.recordConfirmed === 'function') {
        await hooks.recordConfirmed({
          chatId,
          sessionId,
          traceId,
          inboundMessageId: mid,
          accountMid,
          targetMid,
          messageId,
          msgKey,
          text: sanitized.text,
          ts: Math.floor(finishedAt / 1000),
        });
      }
      this.logEnum('info', 'deliver_confirmed', 'OK', this.counters.confirmed);
      return {
        ok: true,
        duplicate: false,
        status: 'confirmed',
        msgKey,
        messageId,
        idempotencyKey,
        transportKind: resKind,
        sendCount: 1,
      };
    }

    if (sendRes?.status === 'unknown') {
      const errorCode = String(sendRes.errorCode || BILI_DELIVERY_CODES.TRANSPORT_NETWORK_UNCERTAIN);
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='unknown', error_code=?, transport_kind=?, updated_at=?
        WHERE idempotency_key=? AND status!='confirmed'
      `).run(errorCode, resKind, finishedAt, idempotencyKey);
      this.db.prepare("UPDATE bili_turn_bindings SET status='unknown' WHERE trace_id=? AND status!='confirmed'").run(traceId);
      this.bumpCode(errorCode);
      const rowNow = this.db.prepare('SELECT * FROM bili_dm_deliveries WHERE idempotency_key=?').get(idempotencyKey);
      const verified = await this.verifyRow(rowNow, sanitized.text, hooks);
      if (verified.status === 'confirmed') {
        return {
          ok: true,
          duplicate: false,
          reconciled: true,
          status: 'confirmed',
          msgKey: verified.msgKey,
          messageId: verified.messageId,
          idempotencyKey,
          transportKind: verified.transportKind,
          sendCount: 1,
        };
      }
      this.counters.unknown += 1;
      this.logEnum('warn', 'deliver_unknown', errorCode, this.counters.unknown);
      return {
        ok: false,
        duplicate: false,
        status: 'unknown',
        errorCode,
        idempotencyKey,
        transportKind: resKind,
        sendCount: 1,
      };
    }

    const errorCode = String(sendRes?.errorCode || BILI_DELIVERY_CODES.UNKNOWN_TRANSPORT_ERROR);
    this.db.prepare(`
      UPDATE bili_dm_deliveries
      SET status='failed', error_code=?, transport_kind=?, updated_at=?
      WHERE idempotency_key=? AND status!='confirmed'
    `).run(errorCode, resKind, finishedAt, idempotencyKey);
    this.db.prepare("UPDATE bili_turn_bindings SET status='failed' WHERE trace_id=? AND status!='confirmed'").run(traceId);
    this.counters.failed += 1;
    this.bumpCode(errorCode);
    if (typeof hooks.recordFailed === 'function') {
      hooks.recordFailed({ chatId, traceId, idempotencyKey, errorCode, ts: finishedAt });
    }
    this.logEnum('warn', 'deliver_failed', errorCode, this.counters.failed);
    return {
      ok: false,
      duplicate: false,
      status: 'failed',
      errorCode,
      idempotencyKey,
      transportKind: resKind,
      sendCount: 1,
    };
  }

  async confirmReceipt(body = {}, hooks = {}) {
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    const traceId = String(body.traceId || '').trim();
    const status = String(body.status || 'confirmed').trim().toLowerCase();
    const msgKey = String(body.msgKey || '').trim();
    const text = String(body.text || '');

    const row = idempotencyKey
      ? this.db.prepare('SELECT * FROM bili_dm_deliveries WHERE idempotency_key=?').get(idempotencyKey)
      : traceId
        ? this.db.prepare('SELECT * FROM bili_dm_deliveries WHERE trace_id=? ORDER BY created_at DESC LIMIT 1').get(traceId)
        : null;
    if (!row) {
      return { ok: false, errorCode: BILI_DELIVERY_CODES.DELIVERY_NOT_FOUND };
    }
    if (body.chatId && String(body.chatId) !== row.chat_id) {
      return { ok: false, errorCode: BILI_DELIVERY_CODES.BINDING_MISMATCH };
    }
    if (body.sessionId && String(body.sessionId) !== row.session_id) {
      return { ok: false, errorCode: BILI_DELIVERY_CODES.BINDING_MISMATCH };
    }
    if (row.status === 'confirmed') {
      // Never downgrade an already confirmed delivery.
      return {
        ok: true,
        duplicate: true,
        status: 'confirmed',
        msgKey: row.msg_key,
        messageId: row.message_id,
        idempotencyKey: row.idempotency_key,
      };
    }

    const now = this.now();
    if (status === 'confirmed' || status === 'sent' || status === 'delivered') {
      const finalMsgKey = msgKey || row.msg_key || '';
      const messageId = this.buildMessageId(finalMsgKey, row.idempotency_key);
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='confirmed', msg_key=?, message_id=?, error_code='', confirmed_at=?, updated_at=?
        WHERE idempotency_key=? AND status!='confirmed'
      `).run(finalMsgKey, messageId, now, now, row.idempotency_key);
      this.db.prepare("UPDATE bili_turn_bindings SET status='confirmed' WHERE trace_id=?").run(row.trace_id);
      this.counters.confirmed += 1;
      if (typeof hooks.recordConfirmed === 'function') {
        await hooks.recordConfirmed({
          chatId: row.chat_id,
          sessionId: row.session_id,
          traceId: row.trace_id,
          inboundMessageId: row.inbound_message_id,
          accountMid: row.account_mid,
          targetMid: row.target_mid,
          messageId,
          msgKey: finalMsgKey,
          text,
          ts: Math.floor(now / 1000),
        });
      }
      this.logEnum('info', 'receipt_delayed_confirmed', 'CONFIRMED');
      return { ok: true, status: 'confirmed', msgKey: finalMsgKey, messageId, idempotencyKey: row.idempotency_key };
    }
    if (status === 'failed' || status === 'error') {
      const errorCode = String(body.errorCode || BILI_DELIVERY_CODES.BILI_API_REJECTED);
      this.db.prepare(`
        UPDATE bili_dm_deliveries
        SET status='failed', error_code=?, updated_at=?
        WHERE idempotency_key=? AND status!='confirmed'
      `).run(errorCode, now, row.idempotency_key);
      this.db.prepare("UPDATE bili_turn_bindings SET status='failed' WHERE trace_id=? AND status!='confirmed'").run(row.trace_id);
      this.counters.failed += 1;
      this.bumpCode(errorCode);
      if (typeof hooks.recordFailed === 'function') {
        hooks.recordFailed({ chatId: row.chat_id, traceId: row.trace_id, idempotencyKey: row.idempotency_key, errorCode, ts: now });
      }
      this.logEnum('warn', 'receipt_delayed_failed', errorCode);
      return { ok: true, status: 'failed', errorCode, idempotencyKey: row.idempotency_key };
    }
    return { ok: false, errorCode: BILI_DELIVERY_CODES.INVALID_RECEIPT };
  }

  async reconcilePending(entries = [], hooks = {}) {
    if (!this.db?.prepare) return { ok: true, checked: 0, confirmed: 0, stillUnknown: 0 };
    const textsByKey = new Map();
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e?.idempotencyKey && typeof e.text === 'string') textsByKey.set(String(e.idempotencyKey), e.text);
      }
    }
    const rows = this.db.prepare(
      "SELECT * FROM bili_dm_deliveries WHERE status IN ('unknown','sending') ORDER BY created_at ASC LIMIT 50",
    ).all();
    let confirmed = 0;
    let stillUnknown = 0;
    for (const row of rows) {
      if (this.inFlight.has(row.idempotency_key)) {
        stillUnknown += 1;
        continue;
      }
      const res = await this.verifyRow(row, textsByKey.get(row.idempotency_key) || '', hooks);
      if (res.status === 'confirmed') confirmed += 1;
      else stillUnknown += 1;
    }
    this.logEnum('info', 'reconcile_done', confirmed > 0 ? 'CONFIRMED' : 'NO_CHANGE', confirmed);
    return { ok: true, checked: rows.length, confirmed, stillUnknown };
  }

  stats() {
    const countsByStatus = {};
    if (this.db?.prepare) {
      try {
        for (const row of this.db.prepare('SELECT status, COUNT(*) AS n FROM bili_dm_deliveries GROUP BY status').all()) {
          countsByStatus[row.status] = Number(row.n || 0);
        }
      } catch { /* ignore */ }
    }
    return {
      mode: this.isAutoSendEnabled() ? 'auto' : 'stopped',
      transportKind: String(this.transport?.transportKind || 'unknown'),
      allowPeerAutoSend: this.allowPeerAutoSend,
      counters: { ...this.counters },
      persistedByStatus: countsByStatus,
      byCode: Object.fromEntries(this.byCode),
    };
  }
}
