import crypto from 'node:crypto';
import {
  DEFAULT_BINDING_TTL_MS,
  DEFAULT_OWNER_SESSION_PREFIX,
  DEFAULT_PEER_SESSION_PREFIX,
  DM_CODES,
  isValidDmSessionId,
  normalizeMid,
  parseConversationId,
  sanitizeLabel,
  sha256,
} from './constants.mjs';
import { createMemoryDmStore } from './store.mjs';
import { createDisabledDmService, normalizeSendResult, normalizeVerifyResult } from './service.mjs';
import { DmInboundCoalescer, buildDmEvent, normalizeInboundItem } from './inbound.mjs';
import { createTurnOutputCollector, sanitizeDmSegments } from './outbound.mjs';

const MAX_ARCHIVED_SIDS = 64;
const DEFAULT_SESSION_IDLE_MS = 12 * 3_600_000;

function makeSessionId(conversationId, ownerSessionPrefix) {
  const parsed = parseConversationId(conversationId);
  const suffix = crypto.randomUUID().replaceAll('-', '');
  if (parsed.isOwner) {
    return `${ownerSessionPrefix}-w-${suffix}`;
  }
  return `${DEFAULT_PEER_SESSION_PREFIX}${parsed.peerMid}-w-${suffix}`;
}

export function createBiliDmEngine({
  accountMid = '',
  ownerMid = '',
  store = null,
  service = null,
  config = {},
  hooks = {},
  logger = null,
  now = Date.now,
} = {}) {
  const cfg = config || {};
  const dmStore = store || createMemoryDmStore();
  let dmService = service || createDisabledDmService();
  let autoSendConfig = cfg.autoSend !== false;
  const allowPeerAutoSend = cfg.allowPeerAutoSend === true;
  const bindingTtlMs = Math.max(1_000, Number(cfg.bindingTtlMs) || DEFAULT_BINDING_TTL_MS);
  const ownerSessionPrefix = String(cfg.ownerSessionPrefix || DEFAULT_OWNER_SESSION_PREFIX).trim() || DEFAULT_OWNER_SESSION_PREFIX;
  const sessionIdleMs = Math.max(1_000, Number(cfg.sessionIdleMs) || DEFAULT_SESSION_IDLE_MS);
  const configuredAccount = normalizeMid(accountMid || cfg.accountMid);
  const configuredOwner = normalizeMid(ownerMid || cfg.ownerMid);

  const inFlight = new Set();
  const byCode = new Map();
  const counters = {
    inboundReceived: 0,
    inboundDuplicate: 0,
    inboundRejected: 0,
    inboundRecalled: 0,
    turnsBound: 0,
    totalDeliveries: 0,
    confirmed: 0,
    failed: 0,
    unknown: 0,
    suppressed: 0,
    duplicateDeliveries: 0,
    rejected: 0,
    sessionsRotated: 0,
  };

  function bumpCode(code) {
    if (!code) return;
    const k = String(code);
    byCode.set(k, (byCode.get(k) || 0) + 1);
  }

  function logEnum(level, eventName, code, extraCount = null) {
    const safeEvent = String(eventName || 'bili_dm').replace(/[^a-z0-9_]/gi, '_');
    const safeCode = String(code || 'NONE').replace(/[^A-Z0-9_]/gi, '_');
    const suffix = Number.isFinite(extraCount) ? ` count=${extraCount}` : '';
    const line = `[bili-dm] event=${safeEvent} code=${safeCode}${suffix}`;
    try {
      if (level === 'warn' && typeof logger?.warn === 'function') logger.warn(line);
      else if (typeof logger?.info === 'function') logger.info(line);
    } catch { /* never break DM flow on log error */ }
  }

  function isAutoSendEnabled() {
    if (!autoSendConfig) return false;
    if (!dmService || dmService.transportKind === 'disabled') return false;
    return true;
  }

  function setAutoSend(enabled) {
    autoSendConfig = Boolean(enabled);
    logEnum('info', 'auto_send_mode', autoSendConfig ? 'ENABLED' : DM_CODES.AUTO_SEND_DISABLED);
  }

  function setService(nextService) {
    dmService = nextService || createDisabledDmService();
  }

  function ensureSession(conversationId, { tsNow = now(), forceRotate = false } = {}) {
    const parsed = parseConversationId(conversationId);
    if (!parsed.valid) return null;
    const prev = dmStore.getSessionState(conversationId);
    const archivedList = Array.isArray(prev?.archivedSids) ? [...prev.archivedSids] : [];
    const archivedSet = new Set(archivedList);
    const currentSid = prev?.activeSid || '';
    const externallyArchived = Boolean(currentSid && hooks.isSessionArchived?.(currentSid));
    const idleExpired = Boolean(
      currentSid && prev?.lastActivityAt > 0 && tsNow - prev.lastActivityAt >= sessionIdleMs,
    );

    if (!currentSid || forceRotate || externallyArchived || idleExpired) {
      if (currentSid && !archivedSet.has(currentSid)) {
        archivedList.push(currentSid);
        while (archivedList.length > MAX_ARCHIVED_SIDS) archivedList.shift();
      }
      const nextSid = makeSessionId(conversationId, ownerSessionPrefix);
      dmStore.saveSessionState(conversationId, {
        activeSid: nextSid,
        archivedSids: archivedList,
        rotatedAt: tsNow,
        lastActivityAt: tsNow,
      });
      if (currentSid) {
        counters.sessionsRotated += 1;
        logEnum('info', 'session_rotated', 'ROTATED', counters.sessionsRotated);
      }
      return { sessionId: nextSid, rotated: Boolean(currentSid), previousSid: currentSid };
    }

    dmStore.saveSessionState(conversationId, {
      activeSid: currentSid,
      archivedSids: archivedList,
      rotatedAt: prev.rotatedAt,
      lastActivityAt: tsNow,
    });
    return { sessionId: currentSid, rotated: false, previousSid: '' };
  }

  function rotateSession(conversationId, { tsNow = now() } = {}) {
    const res = ensureSession(conversationId, { tsNow, forceRotate: true });
    if (!res) return { ok: false, errorCode: DM_CODES.UNSUPPORTED_CONVERSATION };
    if (res.previousSid) collector.onSessionDisposed(res.previousSid);
    return { ok: true, sessionId: res.sessionId, previousSid: res.previousSid };
  }

  function validateSession(conversationId, sessionId) {
    if (!isValidDmSessionId(conversationId, sessionId, { ownerSessionPrefix })) {
      return { ok: false, errorCode: DM_CODES.INVALID_SESSION };
    }
    if (hooks.isSessionArchived?.(sessionId)) {
      return { ok: false, errorCode: DM_CODES.SESSION_STALE };
    }
    const state = dmStore.getSessionState(conversationId);
    if (state) {
      if (Array.isArray(state.archivedSids) && state.archivedSids.includes(sessionId)) {
        return { ok: false, errorCode: DM_CODES.SESSION_STALE };
      }
      if (state.activeSid && state.activeSid !== sessionId) {
        return { ok: false, errorCode: DM_CODES.SESSION_MISMATCH };
      }
    }
    return { ok: true, errorCode: '' };
  }

  async function commitInboundBatch(items) {
    if (!Array.isArray(items) || !items.length) return null;
    const first = items[0];
    const tsNow = now();
    const { event, meta } = buildDmEvent(items);

    if (event.type === 'message.recalled') {
      counters.inboundRecalled += 1;
      logEnum('info', 'inbound_recalled', 'RECALLED', counters.inboundRecalled);
      if (typeof hooks.onInboundBatch === 'function') {
        await hooks.onInboundBatch({ event, meta, sessionId: dmStore.getSessionState(meta.conversationId)?.activeSid || '' });
      }
      return { ok: true, duplicate: false, recalled: true, event, meta };
    }

    const sessionRes = ensureSession(meta.conversationId, { tsNow });
    const sessionId = sessionRes.sessionId;

    const existing = dmStore.getInboundBinding(meta.conversationId, meta.inboundMessageId);
    if (existing) {
      const conflict = existing.accountMid !== meta.accountMid
        || existing.targetMid !== meta.targetMid
        || existing.isOwner !== meta.isOwner
        || (existing.sessionId && existing.sessionId !== sessionId);
      if (conflict) {
        counters.inboundRejected += 1;
        bumpCode(DM_CODES.BINDING_MISMATCH);
        logEnum('warn', 'inbound_binding_conflict', DM_CODES.BINDING_MISMATCH);
        return { ok: false, errorCode: DM_CODES.BINDING_MISMATCH };
      }
      if (!meta.autoSendAllowed && existing.autoSendAllowed) {
        dmStore.disableInboundAutoSend(meta.conversationId, meta.inboundMessageId);
      }
      counters.inboundDuplicate += 1;
      bumpCode(DM_CODES.DUPLICATE_INBOUND);
      return { ok: true, duplicate: true, event, meta, sessionId: existing.sessionId || sessionId };
    }

    dmStore.insertInboundBinding({
      conversationId: meta.conversationId,
      inboundMessageId: meta.inboundMessageId,
      source: meta.source,
      accountMid: meta.accountMid,
      targetMid: meta.targetMid,
      sessionId,
      isOwner: meta.isOwner,
      autoSendAllowed: meta.autoSendAllowed,
      msgKeys: meta.msgKeys,
      seqnos: meta.seqnos,
      createdAt: tsNow,
    });

    const textParts = event.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const resources = event.content.filter((c) => c.type === 'resource').map((c) => c.resource);
    dmStore.appendHistory(meta.conversationId, {
      direction: 'in',
      senderId: meta.senderMid,
      senderLabel: event.sender.label,
      messageId: meta.inboundMessageId,
      text: textParts,
      resources,
      at: event.at,
    });

    counters.inboundReceived += 1;
    logEnum('info', 'inbound_committed', DM_CODES.OK, counters.inboundReceived);
    const out = { ok: true, duplicate: false, event, meta, sessionId };
    if (typeof hooks.onInboundBatch === 'function') {
      await hooks.onInboundBatch(out);
    }
    return out;
  }

  const coalesceCfg = cfg.coalesce || {};
  const coalescer = new DmInboundCoalescer({
    initialDelayMs: Number(coalesceCfg.initialDelayMs) || 0,
    extendMs: Number(coalesceCfg.extendMs) || 0,
    capMs: Number(coalesceCfg.capMs) || 0,
    maxWaitMs: Number(coalesceCfg.maxWaitMs) || 0,
    now,
    onBatch: (items) => commitInboundBatch(items),
  });

  async function receiveInbound(raw, { immediate = false } = {}) {
    const norm = normalizeInboundItem(raw, {
      accountMid: configuredAccount,
      ownerMid: configuredOwner,
      now,
    });
    if (!norm.ok) {
      counters.inboundRejected += 1;
      bumpCode(norm.errorCode);
      logEnum('warn', 'inbound_rejected', norm.errorCode);
      return { ok: false, errorCode: norm.errorCode };
    }

    const item = norm.item;
    const dedupKey = item.type === 'message.recalled' ? `recall:${item.dedupKey}` : item.dedupKey;
    if (dmStore.hasSeenInbound(item.conversationId, dedupKey)) {
      counters.inboundDuplicate += 1;
      bumpCode(DM_CODES.DUPLICATE_INBOUND);
      return { ok: true, duplicate: true, code: DM_CODES.DUPLICATE_INBOUND, conversationId: item.conversationId };
    }

    if (item.type !== 'message.recalled' && item.seqno > 0) {
      const cursor = dmStore.getCursor(item.conversationId);
      if (cursor.lastSeqno > 0 && item.seqno <= cursor.lastSeqno) {
        counters.inboundDuplicate += 1;
        bumpCode(DM_CODES.DUPLICATE_INBOUND);
        return { ok: true, duplicate: true, code: DM_CODES.DUPLICATE_INBOUND, conversationId: item.conversationId };
      }
    }

    const tsNow = now();
    dmStore.markSeenInbound(item.conversationId, dedupKey, tsNow);
    if (item.type !== 'message.recalled') {
      dmStore.updateCursor(item.conversationId, {
        lastSeqno: item.seqno,
        lastTs: item.ts,
        updatedAt: tsNow,
      });
    }

    return coalescer.push(item, { immediate });
  }

  /**
   * Process a raw poll batch (e.g. newest-first from fetch_session_msgs) safely:
   * partitions strictly by (conversationId, senderMid), sorts chronologically,
   * deduplicates against seen keys and monotonic cursors, and commits each sender separately.
   */
  async function receiveInboundBatch(rawList = [], { immediate = true } = {}) {
    if (!Array.isArray(rawList) || !rawList.length) {
      return { ok: true, results: [], rejected: [] };
    }
    const grouped = new Map();
    const rejected = [];
    for (const raw of rawList) {
      const norm = normalizeInboundItem(raw, {
        accountMid: configuredAccount,
        ownerMid: configuredOwner,
        now,
      });
      if (!norm.ok) {
        counters.inboundRejected += 1;
        bumpCode(norm.errorCode);
        logEnum('warn', 'inbound_rejected', norm.errorCode);
        rejected.push({ ok: false, errorCode: norm.errorCode });
        continue;
      }
      const key = `${norm.item.conversationId}\0${norm.item.senderMid}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(norm.item);
    }

    const results = [];
    const tsNow = now();
    for (const group of grouped.values()) {
      group.sort((a, b) => (a.at - b.at) || (a.seqno - b.seqno));
      const fresh = [];
      const recalled = [];
      for (const item of group) {
        const dedupKey = item.type === 'message.recalled' ? `recall:${item.dedupKey}` : item.dedupKey;
        if (dmStore.hasSeenInbound(item.conversationId, dedupKey)) {
          counters.inboundDuplicate += 1;
          bumpCode(DM_CODES.DUPLICATE_INBOUND);
          continue;
        }
        if (item.type !== 'message.recalled' && item.seqno > 0) {
          const cursor = dmStore.getCursor(item.conversationId);
          if (cursor.lastSeqno > 0 && item.seqno <= cursor.lastSeqno) {
            counters.inboundDuplicate += 1;
            bumpCode(DM_CODES.DUPLICATE_INBOUND);
            continue;
          }
        }
        dmStore.markSeenInbound(item.conversationId, dedupKey, tsNow);
        if (item.type === 'message.recalled') {
          recalled.push(item);
        } else {
          dmStore.updateCursor(item.conversationId, {
            lastSeqno: item.seqno,
            lastTs: item.ts,
            updatedAt: tsNow,
          });
          fresh.push(item);
        }
      }

      if (fresh.length) {
        if (immediate || (Number(coalesceCfg.initialDelayMs) || 0) === 0) {
          results.push(await commitInboundBatch(fresh));
        } else {
          let lastPromise = null;
          for (const item of fresh) lastPromise = coalescer.push(item, { immediate: false });
          results.push(await lastPromise);
        }
      }
      for (const rec of recalled) {
        results.push(await coalescer.push(rec, { immediate: true }));
      }
    }
    return { ok: true, results: results.filter(Boolean), rejected };
  }

  function bindTurn({
    turnId,
    event = null,
    conversationId = '',
    inboundMessageId = '',
    sessionId = '',
    syntheticAnchor = false,
    tsNow = now(),
  } = {}) {
    const tid = String(turnId || '').trim();
    const cid = String(conversationId || event?.conversation?.id || '').trim();
    const mid = String(inboundMessageId || event?.id || '').trim();
    const sid = String(sessionId || dmStore.getSessionState(cid)?.activeSid || '').trim();

    if (!isAutoSendEnabled()) {
      return { enabled: false, mode: 'stopped', reason: DM_CODES.AUTO_SEND_DISABLED };
    }
    if (syntheticAnchor || !mid) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.PROACTIVE_NOT_AUTO_SENT };
    }
    const parsed = parseConversationId(cid);
    if (!parsed.valid) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.UNSUPPORTED_CONVERSATION };
    }
    if (!parsed.isOwner && !allowPeerAutoSend) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.PEER_AUTO_SEND_DISABLED };
    }
    if (!tid) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.INVALID_REQUEST };
    }
    const sessCheck = validateSession(cid, sid);
    if (!sessCheck.ok) {
      return { enabled: false, mode: 'disabled', reason: sessCheck.errorCode };
    }

    const inbound = dmStore.getInboundBinding(cid, mid);
    if (!inbound) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.INBOUND_BINDING_MISSING };
    }
    if (!inbound.autoSendAllowed) {
      return { enabled: false, mode: 'stopped', reason: DM_CODES.AUTO_SEND_DISABLED };
    }
    if (inbound.sessionId && inbound.sessionId !== sid) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.SESSION_MISMATCH };
    }
    if (configuredAccount && inbound.accountMid !== configuredAccount) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.ACTOR_MISMATCH };
    }
    if (parsed.isOwner && (!inbound.isOwner || (configuredOwner && inbound.targetMid !== configuredOwner))) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.ACTOR_MISMATCH };
    }
    if (!parsed.isOwner && (inbound.isOwner || inbound.targetMid !== parsed.peerMid)) {
      return { enabled: false, mode: 'disabled', reason: DM_CODES.ACTOR_MISMATCH };
    }
    if (event) {
      if (event.platform !== 'bili' || event.conversation?.id !== cid || event.sender?.id !== inbound.targetMid) {
        return { enabled: false, mode: 'disabled', reason: DM_CODES.ACTOR_MISMATCH };
      }
    }

    const existing = dmStore.getTurnBinding(tid);
    if (existing) {
      const same = existing.conversationId === cid
        && existing.sessionId === sid
        && existing.inboundMessageId === mid
        && existing.accountMid === inbound.accountMid
        && existing.targetMid === inbound.targetMid;
      if (!same) {
        counters.rejected += 1;
        bumpCode(DM_CODES.BINDING_MISMATCH);
        return { enabled: false, mode: 'disabled', reason: DM_CODES.BINDING_MISMATCH };
      }
      const binding = {
        enabled: true,
        mode: 'auto',
        turnId: tid,
        conversationId: cid,
        sessionId: sid,
        inboundMessageId: mid,
        accountMid: inbound.accountMid,
        targetMid: inbound.targetMid,
        isOwner: inbound.isOwner,
        expiresAt: existing.expiresAt,
      };
      collector.bindTurn(binding);
      return binding;
    }

    const expiresAt = Number(tsNow) + bindingTtlMs;
    dmStore.insertTurnBinding({
      turnId: tid,
      conversationId: cid,
      sessionId: sid,
      inboundMessageId: mid,
      source: inbound.source,
      accountMid: inbound.accountMid,
      targetMid: inbound.targetMid,
      isOwner: inbound.isOwner,
      createdAt: Number(tsNow),
      expiresAt,
      status: 'bound',
    });
    counters.turnsBound += 1;

    const binding = {
      enabled: true,
      mode: 'auto',
      turnId: tid,
      conversationId: cid,
      sessionId: sid,
      inboundMessageId: mid,
      accountMid: inbound.accountMid,
      targetMid: inbound.targetMid,
      isOwner: inbound.isOwner,
      expiresAt,
    };
    collector.bindTurn(binding);
    return binding;
  }

  function buildIdempotencyKey({ turnId, conversationId, sessionId, inboundMessageId, accountMid, targetMid }) {
    return sha256(JSON.stringify([turnId, conversationId, sessionId, inboundMessageId, accountMid, targetMid]));
  }

  function buildReceiptId(idempotencyKey) {
    return `rcpt_${String(idempotencyKey).slice(0, 24)}`;
  }

  function buildMessageId(msgKey, idempotencyKey) {
    const mk = String(msgKey || '').trim();
    return mk ? `bili-${mk}` : `bili-auto-${String(idempotencyKey).slice(0, 16)}`;
  }

  async function finalizeConfirmed(row, { msgKey, text, transportKind, confirmedAt }) {
    const finalMsgKey = String(msgKey || row.msgKey || '').trim();
    const messageId = buildMessageId(finalMsgKey, row.idempotencyKey);
    const updated = dmStore.updateDeliveryStatus(
      row.idempotencyKey,
      {
        status: 'confirmed',
        msgKey: finalMsgKey,
        messageId,
        errorCode: '',
        transportKind: String(transportKind || row.transportKind || ''),
        confirmedAt,
        updatedAt: confirmedAt,
      },
      { onlyIfNotConfirmed: true },
    );
    if (!updated) {
      return {
        promoted: false,
        msgKey: row.msgKey,
        messageId: row.messageId,
        receiptId: row.receiptId,
      };
    }
    dmStore.updateTurnBindingStatus(row.turnId, 'confirmed');
    counters.confirmed += 1;
    if (text) {
      dmStore.appendHistory(row.conversationId, {
        direction: 'out',
        senderId: row.accountMid,
        senderLabel: 'bot',
        messageId,
        text,
        resources: [],
        at: confirmedAt,
      });
    }
    if (typeof hooks.onConfirmed === 'function') {
      await hooks.onConfirmed({
        conversationId: row.conversationId,
        sessionId: row.sessionId,
        turnId: row.turnId,
        inboundMessageId: row.inboundMessageId,
        accountMid: row.accountMid,
        targetMid: row.targetMid,
        receiptId: row.receiptId,
        idempotencyKey: row.idempotencyKey,
        messageId,
        msgKey: finalMsgKey,
        text: String(text || ''),
        transportKind: String(transportKind || row.transportKind || ''),
        ts: Math.floor(confirmedAt / 1000),
        confirmedAt,
      });
    }
    return { promoted: true, msgKey: finalMsgKey, messageId, receiptId: row.receiptId };
  }

  async function verifyDeliveryRow(row, text = '') {
    if (typeof dmService?.verifyReceipt !== 'function') {
      return { status: 'unknown', errorCode: DM_CODES.VERIFY_UNAVAILABLE };
    }
    let raw;
    try {
      raw = await dmService.verifyReceipt({
        accountMid: row.accountMid,
        targetMid: row.targetMid,
        text,
        sentAfterSec: Math.floor((Number(row.createdAt) || now()) / 1000),
        msgKey: row.msgKey || '',
        idempotencyKey: row.idempotencyKey,
      });
    } catch {
      return { status: 'unknown', errorCode: DM_CODES.VERIFY_ERROR };
    }
    const verified = normalizeVerifyResult(raw, dmService.transportKind || 'external');
    if (verified.status === 'confirmed') {
      const confirmedAt = now();
      const fin = await finalizeConfirmed(row, {
        msgKey: verified.msgKey,
        text,
        transportKind: verified.transportKind,
        confirmedAt,
      });
      logEnum('info', 'receipt_verified', 'CONFIRMED', counters.confirmed);
      return {
        status: 'confirmed',
        msgKey: fin.msgKey,
        messageId: fin.messageId,
        receiptId: fin.receiptId,
        transportKind: verified.transportKind,
      };
    }
    return {
      status: verified.status,
      errorCode: verified.errorCode || DM_CODES.VERIFY_ERROR,
    };
  }

  async function deliverTurnReply(payload = {}) {
    const tsNow = now();
    counters.totalDeliveries += 1;

    if (!isAutoSendEnabled()) {
      counters.rejected += 1;
      bumpCode(DM_CODES.AUTO_SEND_DISABLED);
      logEnum('warn', 'deliver_blocked', DM_CODES.AUTO_SEND_DISABLED);
      return { ok: false, status: 'stopped', errorCode: DM_CODES.AUTO_SEND_DISABLED, sendCount: 0 };
    }

    const turnId = String(payload.turnId || '').trim();
    const conversationId = String(payload.conversationId || '').trim();
    const sessionId = String(payload.sessionId || '').trim();
    const inboundMessageId = String(payload.inboundMessageId || '').trim();
    const accountMid = String(payload.accountMid || '').trim();
    const targetMid = String(payload.targetMid || '').trim();

    if (!turnId || !conversationId || !sessionId || !inboundMessageId || !accountMid || !targetMid) {
      counters.rejected += 1;
      bumpCode(DM_CODES.INVALID_REQUEST);
      return { ok: false, status: 'rejected', errorCode: DM_CODES.INVALID_REQUEST, sendCount: 0 };
    }

    const binding = dmStore.getTurnBinding(turnId);
    if (!binding) {
      counters.rejected += 1;
      bumpCode(DM_CODES.BINDING_NOT_FOUND);
      logEnum('warn', 'deliver_rejected', DM_CODES.BINDING_NOT_FOUND);
      return { ok: false, status: 'rejected', errorCode: DM_CODES.BINDING_NOT_FOUND, sendCount: 0 };
    }
    if (binding.conversationId !== conversationId
      || binding.sessionId !== sessionId
      || binding.inboundMessageId !== inboundMessageId
      || binding.accountMid !== accountMid
      || binding.targetMid !== targetMid) {
      counters.rejected += 1;
      bumpCode(DM_CODES.BINDING_MISMATCH);
      logEnum('warn', 'deliver_rejected', DM_CODES.BINDING_MISMATCH);
      return { ok: false, status: 'rejected', errorCode: DM_CODES.BINDING_MISMATCH, sendCount: 0 };
    }
    if (tsNow > binding.expiresAt) {
      counters.rejected += 1;
      bumpCode(DM_CODES.BINDING_EXPIRED);
      logEnum('warn', 'deliver_rejected', DM_CODES.BINDING_EXPIRED);
      return { ok: false, status: 'rejected', errorCode: DM_CODES.BINDING_EXPIRED, sendCount: 0 };
    }
    const sessCheck = validateSession(conversationId, sessionId);
    if (!sessCheck.ok) {
      counters.rejected += 1;
      bumpCode(sessCheck.errorCode);
      logEnum('warn', 'deliver_rejected', sessCheck.errorCode);
      return { ok: false, status: 'rejected', errorCode: sessCheck.errorCode, sendCount: 0 };
    }
    const inboundRow = dmStore.getInboundBinding(conversationId, inboundMessageId);
    if (inboundRow && !inboundRow.autoSendAllowed) {
      counters.rejected += 1;
      bumpCode(DM_CODES.AUTO_SEND_DISABLED);
      logEnum('warn', 'deliver_blocked', DM_CODES.AUTO_SEND_DISABLED);
      return { ok: false, status: 'stopped', errorCode: DM_CODES.AUTO_SEND_DISABLED, sendCount: 0 };
    }

    const sanitized = sanitizeDmSegments(payload.segments ?? payload.text, hooks.sanitizers || {});
    if (sanitized.introspect && typeof hooks.onIntrospect === 'function') {
      hooks.onIntrospect({ conversationId, sessionId, turnId, text: sanitized.introspect });
    }
    if (sanitized.drop) {
      counters.suppressed += 1;
      bumpCode(sanitized.code);
      logEnum('info', 'deliver_suppressed', sanitized.code, counters.suppressed);
      return {
        ok: true,
        suppressed: true,
        dropReason: sanitized.dropReason,
        code: sanitized.code,
        sendCount: 0,
      };
    }

    const idempotencyKey = buildIdempotencyKey({ turnId, conversationId, sessionId, inboundMessageId, accountMid, targetMid });
    const receiptId = buildReceiptId(idempotencyKey);
    const textHash = sha256(sanitized.text);
    const existing = dmStore.getDelivery(idempotencyKey);

    if (existing) {
      if (existing.status === 'confirmed') {
        counters.duplicateDeliveries += 1;
        bumpCode(DM_CODES.ALREADY_CONFIRMED);
        return {
          ok: true,
          duplicate: true,
          status: 'confirmed',
          msgKey: existing.msgKey,
          messageId: existing.messageId,
          receiptId: existing.receiptId,
          idempotencyKey,
          transportKind: existing.transportKind,
          sendCount: 0,
        };
      }
      if (existing.status === 'sending' && inFlight.has(idempotencyKey)) {
        counters.duplicateDeliveries += 1;
        bumpCode(DM_CODES.IN_FLIGHT);
        return {
          ok: true,
          duplicate: true,
          status: 'in_flight',
          receiptId: existing.receiptId,
          idempotencyKey,
          sendCount: 0,
        };
      }
      if (existing.status === 'unknown' || existing.status === 'sending') {
        // Verify before doing anything else — never blindly resend an unknown or crashed delivery.
        const v = await verifyDeliveryRow(existing, sanitized.text);
        if (v.status === 'confirmed') {
          counters.duplicateDeliveries += 1;
          return {
            ok: true,
            duplicate: true,
            reconciled: true,
            status: 'confirmed',
            msgKey: v.msgKey,
            messageId: v.messageId,
            receiptId: v.receiptId,
            idempotencyKey,
            transportKind: v.transportKind,
            sendCount: 0,
          };
        }
        counters.duplicateDeliveries += 1;
        logEnum('warn', 'deliver_held_unknown', existing.errorCode || v.errorCode);
        return {
          ok: false,
          duplicate: true,
          status: 'unknown',
          errorCode: existing.errorCode || v.errorCode,
          receiptId: existing.receiptId,
          idempotencyKey,
          transportKind: existing.transportKind,
          sendCount: 0,
        };
      }
      if (existing.status === 'failed' && payload.retry !== true) {
        counters.duplicateDeliveries += 1;
        return {
          ok: false,
          duplicate: true,
          status: 'failed',
          errorCode: existing.errorCode,
          receiptId: existing.receiptId,
          idempotencyKey,
          transportKind: existing.transportKind,
          sendCount: 0,
        };
      }
    }

    if (typeof hooks.hasExternalConfirmedOutbound === 'function'
      && hooks.hasExternalConfirmedOutbound(turnId, existing?.messageId || '')) {
      counters.rejected += 1;
      bumpCode(DM_CODES.PARALLEL_MANUAL_SEND_BLOCKED);
      logEnum('warn', 'deliver_blocked', DM_CODES.PARALLEL_MANUAL_SEND_BLOCKED);
      return {
        ok: false,
        status: 'blocked',
        errorCode: DM_CODES.PARALLEL_MANUAL_SEND_BLOCKED,
        receiptId,
        idempotencyKey,
        sendCount: 0,
      };
    }

    const transportKind = String(dmService?.transportKind || 'external');
    const row = dmStore.upsertDeliverySending({
      idempotencyKey,
      receiptId,
      turnId,
      conversationId,
      sessionId,
      inboundMessageId,
      accountMid,
      targetMid,
      textHash,
      transportKind,
      createdAt: tsNow,
      updatedAt: tsNow,
    });

    inFlight.add(idempotencyKey);
    let rawSend;
    try {
      if (typeof dmService?.sendText !== 'function') {
        rawSend = { status: 'failed', errorCode: DM_CODES.SERVICE_UNAVAILABLE, transportKind };
      } else {
        rawSend = await dmService.sendText({
          accountMid,
          targetMid,
          text: sanitized.text,
          idempotencyKey,
        });
      }
    } catch {
      rawSend = { status: 'unknown', errorCode: DM_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind };
    } finally {
      inFlight.delete(idempotencyKey);
    }

    const sendRes = normalizeSendResult(rawSend, transportKind);
    const finishedAt = now();

    if (sendRes.status === 'confirmed') {
      const fin = await finalizeConfirmed(row, {
        msgKey: sendRes.msgKey,
        text: sanitized.text,
        transportKind: sendRes.transportKind,
        confirmedAt: finishedAt,
      });
      logEnum('info', 'deliver_confirmed', DM_CODES.OK, counters.confirmed);
      return {
        ok: true,
        duplicate: false,
        status: 'confirmed',
        msgKey: fin.msgKey,
        messageId: fin.messageId,
        receiptId: fin.receiptId,
        idempotencyKey,
        transportKind: sendRes.transportKind,
        sendCount: 1,
      };
    }

    if (sendRes.status === 'unknown') {
      dmStore.updateDeliveryStatus(
        idempotencyKey,
        { status: 'unknown', errorCode: sendRes.errorCode, transportKind: sendRes.transportKind, updatedAt: finishedAt },
        { onlyIfNotConfirmed: true },
      );
      dmStore.updateTurnBindingStatus(turnId, 'unknown', { onlyIfNotConfirmed: true });
      bumpCode(sendRes.errorCode);
      const latestRow = dmStore.getDelivery(idempotencyKey);
      const verified = await verifyDeliveryRow(latestRow, sanitized.text);
      if (verified.status === 'confirmed') {
        return {
          ok: true,
          duplicate: false,
          reconciled: true,
          status: 'confirmed',
          msgKey: verified.msgKey,
          messageId: verified.messageId,
          receiptId: verified.receiptId,
          idempotencyKey,
          transportKind: verified.transportKind,
          sendCount: 1,
        };
      }
      counters.unknown += 1;
      logEnum('warn', 'deliver_unknown', sendRes.errorCode, counters.unknown);
      return {
        ok: false,
        duplicate: false,
        status: 'unknown',
        errorCode: sendRes.errorCode,
        receiptId,
        idempotencyKey,
        transportKind: sendRes.transportKind,
        sendCount: 1,
      };
    }

    dmStore.updateDeliveryStatus(
      idempotencyKey,
      { status: 'failed', errorCode: sendRes.errorCode, transportKind: sendRes.transportKind, updatedAt: finishedAt },
      { onlyIfNotConfirmed: true },
    );
    dmStore.updateTurnBindingStatus(turnId, 'failed', { onlyIfNotConfirmed: true });
    counters.failed += 1;
    bumpCode(sendRes.errorCode);
    if (typeof hooks.onFailed === 'function') {
      hooks.onFailed({
        conversationId,
        sessionId,
        turnId,
        receiptId,
        idempotencyKey,
        errorCode: sendRes.errorCode,
        ts: finishedAt,
      });
    }
    logEnum('warn', 'deliver_failed', sendRes.errorCode, counters.failed);
    return {
      ok: false,
      duplicate: false,
      status: 'failed',
      errorCode: sendRes.errorCode,
      receiptId,
      idempotencyKey,
      transportKind: sendRes.transportKind,
      sendCount: 1,
    };
  }

  async function confirmReceipt(body = {}) {
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    const turnId = String(body.turnId || '').trim();
    const receiptId = String(body.receiptId || '').trim();
    const conversationId = String(body.conversationId || '').trim();
    const status = String(body.status || 'confirmed').trim().toLowerCase();
    const msgKey = String(body.msgKey || '').trim();
    const text = String(body.text || '');

    const row = idempotencyKey
      ? dmStore.getDelivery(idempotencyKey)
      : turnId
        ? dmStore.getDeliveryByTurn(turnId)
        : (conversationId && receiptId)
          ? dmStore.getDeliveryByReceiptId(conversationId, receiptId)
          : null;
    if (!row) {
      return { ok: false, errorCode: DM_CODES.DELIVERY_NOT_FOUND };
    }
    if (conversationId && conversationId !== row.conversationId) {
      return { ok: false, errorCode: DM_CODES.BINDING_MISMATCH };
    }
    if (body.sessionId && String(body.sessionId) !== row.sessionId) {
      return { ok: false, errorCode: DM_CODES.BINDING_MISMATCH };
    }
    if (row.status === 'confirmed') {
      // Confirmed is terminal and monotonic — never downgrade.
      return {
        ok: true,
        duplicate: true,
        status: 'confirmed',
        msgKey: row.msgKey,
        messageId: row.messageId,
        receiptId: row.receiptId,
        idempotencyKey: row.idempotencyKey,
      };
    }

    const tsNow = now();
    if (status === 'confirmed' || status === 'sent' || status === 'delivered') {
      const fin = await finalizeConfirmed(row, {
        msgKey,
        text,
        transportKind: row.transportKind,
        confirmedAt: tsNow,
      });
      logEnum('info', 'receipt_delayed_confirmed', 'CONFIRMED', counters.confirmed);
      return {
        ok: true,
        status: 'confirmed',
        msgKey: fin.msgKey,
        messageId: fin.messageId,
        receiptId: fin.receiptId,
        idempotencyKey: row.idempotencyKey,
      };
    }
    if (status === 'failed' || status === 'error') {
      const errorCode = String(body.errorCode || DM_CODES.API_REJECTED);
      dmStore.updateDeliveryStatus(
        row.idempotencyKey,
        { status: 'failed', errorCode, updatedAt: tsNow },
        { onlyIfNotConfirmed: true },
      );
      dmStore.updateTurnBindingStatus(row.turnId, 'failed', { onlyIfNotConfirmed: true });
      counters.failed += 1;
      bumpCode(errorCode);
      if (typeof hooks.onFailed === 'function') {
        hooks.onFailed({
          conversationId: row.conversationId,
          sessionId: row.sessionId,
          turnId: row.turnId,
          receiptId: row.receiptId,
          idempotencyKey: row.idempotencyKey,
          errorCode,
          ts: tsNow,
        });
      }
      logEnum('warn', 'receipt_delayed_failed', errorCode, counters.failed);
      return { ok: true, status: 'failed', errorCode, receiptId: row.receiptId, idempotencyKey: row.idempotencyKey };
    }
    return { ok: false, errorCode: DM_CODES.INVALID_RECEIPT };
  }

  async function reconcilePending(entries = []) {
    const textsByKey = new Map();
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e?.idempotencyKey && typeof e.text === 'string') {
          textsByKey.set(String(e.idempotencyKey), e.text);
        }
      }
    }
    const rows = dmStore.listPendingDeliveries(50);
    let confirmed = 0;
    let stillUnknown = 0;
    for (const row of rows) {
      if (inFlight.has(row.idempotencyKey)) {
        stillUnknown += 1;
        continue;
      }
      const res = await verifyDeliveryRow(row, textsByKey.get(row.idempotencyKey) || '');
      if (res.status === 'confirmed') confirmed += 1;
      else stillUnknown += 1;
    }
    logEnum('info', 'reconcile_done', confirmed > 0 ? 'CONFIRMED' : 'NO_CHANGE', confirmed);
    return { ok: true, checked: rows.length, confirmed, stillUnknown };
  }

  function hasActiveOrConfirmedDelivery(turnId) {
    return dmStore.findActiveOrConfirmedDeliveryByTurn(turnId);
  }

  function status() {
    return {
      mode: isAutoSendEnabled() ? 'auto' : 'stopped',
      transportKind: String(dmService?.transportKind || 'disabled'),
      allowPeerAutoSend,
      storeKind: String(dmStore.kind || 'custom'),
      counters: { ...counters },
      persistedByStatus: dmStore.countDeliveriesByStatus(),
      byCode: Object.fromEntries(byCode),
    };
  }

  const collector = createTurnOutputCollector({
    onDeliver: (payload) => deliverTurnReply(payload),
    log: (eventName, code) => logEnum('warn', eventName, code),
  });

  /**
   * Builds a strictly scoped read-only service view for `modules/bili-adapter/dm/index.mjs#install`.
   * Every method requires `conversationId` and NEVER crosses conversation boundaries.
   */
  function createPluginService() {
    async function fetchHistory({ conversationId, senderId, limit = 20, beforeSeq = 0, signal }) {
      const parsed = parseConversationId(conversationId);
      if (!parsed.valid) return [];
      if (parsed.isOwner && configuredOwner && senderId && String(senderId) !== configuredOwner) return [];
      if (!parsed.isOwner && senderId && String(senderId) !== parsed.peerMid) return [];

      const localRows = dmStore.getHistory(conversationId, { limit, beforeSeq });
      if (localRows.length) {
        return localRows;
      }
      if (typeof dmService?.recent === 'function' && beforeSeq === 0) {
        const recentRows = await dmService.recent({
          conversationId,
          senderId,
          targetMid: parsed.isOwner ? configuredOwner : parsed.peerMid,
          limit,
          signal,
        });
        if (Array.isArray(recentRows)) return recentRows;
        if (Array.isArray(recentRows?.items)) return recentRows.items;
        if (Array.isArray(recentRows?.messages)) return recentRows.messages;
      }
      if (typeof dmService?.fetchHistory !== 'function') {
        return localRows;
      }
      const remote = await dmService.fetchHistory({
        conversationId,
        targetMid: parsed.isOwner ? configuredOwner : parsed.peerMid,
        limit,
        beforeSeq,
        signal,
      });
      return Array.isArray(remote) ? remote : [];
    }

    return Object.freeze({
      fetchHistory,

      async recent({ conversationId, senderId, turnId, scene, signal } = {}) {
        return fetchHistory({ conversationId, senderId, turnId, scene, limit: 20, beforeSeq: 0, signal });
      },

      async getConversationStatus({ conversationId, senderId }) {
        const parsed = parseConversationId(conversationId);
        if (!parsed.valid) return null;
        if (parsed.isOwner && configuredOwner && senderId && String(senderId) !== configuredOwner) return null;
        if (!parsed.isOwner && senderId && String(senderId) !== parsed.peerMid) return null;

        const deliveries = dmStore.listDeliveriesForConversation(conversationId, 10);
        const counts = { confirmed: 0, unknown: 0, failed: 0, sending: 0 };
        for (const d of deliveries) {
          if (Object.hasOwn(counts, d.status)) counts[d.status] += 1;
        }
        const autoSendForConv = isAutoSendEnabled() && (parsed.isOwner || allowPeerAutoSend);
        return {
          mode: autoSendForConv ? 'auto' : 'stopped',
          autoSendEnabled: autoSendForConv,
          counts,
          recentReceipts: deliveries.map((d) => ({
            receiptId: d.receiptId,
            status: d.status,
            errorCode: d.errorCode,
            attempts: d.attempts,
            updatedAt: d.updatedAt,
            label: sanitizeLabel(`${d.status} ${d.messageId || d.receiptId}`, 96),
          })),
        };
      },

      async getReceipt({ conversationId, senderId, receiptId }) {
        const parsed = parseConversationId(conversationId);
        if (!parsed.valid) return null;
        if (parsed.isOwner && configuredOwner && senderId && String(senderId) !== configuredOwner) return null;
        if (!parsed.isOwner && senderId && String(senderId) !== parsed.peerMid) return null;

        const row = dmStore.getDeliveryByReceiptId(conversationId, receiptId);
        if (!row) return null;
        return {
          receiptId: row.receiptId,
          status: row.status,
          messageId: row.messageId,
          msgKey: row.msgKey,
          errorCode: row.errorCode,
          transportKind: row.transportKind,
          attempts: row.attempts,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          confirmedAt: row.confirmedAt,
        };
      },
    });
  }

  function dispose() {
    coalescer.stop();
    collector.dispose();
  }

  return Object.freeze({
    receiveInbound,
    receiveInboundBatch,
    flushInbound: () => coalescer.flushAll(),
    ensureSession,
    rotateSession,
    validateSession,
    bindTurn,
    deliverTurnReply,
    confirmReceipt,
    reconcilePending,
    hasActiveOrConfirmedDelivery,
    setAutoSend,
    setService,
    isAutoSendEnabled,
    status,
    collector,
    coalescer,
    store: dmStore,
    createPluginService,
    dispose,
  });
}

/**
 * Compatibility & high-level reply router facade over `createBiliDmEngine`.
 *
 * Accepts either an existing `{ engine }` or engine options (`{ accountMid, ownerMid, store, service, config, hooks }`).
 * Routes normal visible model replies strictly to the bound conversation/recipient for `turnId`,
 * enforcing immutable attribution, tamper rejection, sanitization, deduplication, and receipts.
 */
export function createReplyRouter(opts = {}) {
  const ownsEngine = !opts?.engine;
  const engine = opts?.engine || createBiliDmEngine(opts);

  async function routeReply(payload = {}) {
    if (!engine.isAutoSendEnabled()) {
      return { ok: false, status: 'stopped', errorCode: DM_CODES.AUTO_SEND_DISABLED, sendCount: 0 };
    }
    const turnId = String(payload?.turnId || '').trim();
    if (!turnId) {
      return { ok: false, status: 'rejected', errorCode: DM_CODES.INVALID_REQUEST, sendCount: 0 };
    }
    const binding = engine.store.getTurnBinding(turnId);
    if (!binding) {
      return { ok: false, status: 'rejected', errorCode: DM_CODES.BINDING_NOT_FOUND, sendCount: 0 };
    }
    const merged = {
      turnId,
      conversationId: payload.conversationId !== undefined ? String(payload.conversationId) : binding.conversationId,
      sessionId: payload.sessionId !== undefined ? String(payload.sessionId) : binding.sessionId,
      inboundMessageId: payload.inboundMessageId !== undefined ? String(payload.inboundMessageId) : binding.inboundMessageId,
      accountMid: payload.accountMid !== undefined ? String(payload.accountMid) : binding.accountMid,
      targetMid: payload.targetMid !== undefined ? String(payload.targetMid) : binding.targetMid,
      segments: payload.segments,
      text: payload.text,
      retry: payload.retry,
    };
    return engine.deliverTurnReply(merged);
  }

  return Object.freeze({
    engine,
    receiveInbound: (raw, rOpts) => engine.receiveInbound(raw, rOpts),
    receiveInboundBatch: (list, rOpts) => engine.receiveInboundBatch(list, rOpts),
    flushInbound: () => engine.flushInbound(),
    bindTurn: (bOpts) => engine.bindTurn(bOpts),
    bind: (bOpts) => engine.bindTurn(bOpts),
    routeReply,
    deliver: routeReply,
    confirmReceipt: (body) => engine.confirmReceipt(body),
    reconcilePending: (entries) => engine.reconcilePending(entries),
    hasActiveOrConfirmedDelivery: (turnId) => engine.hasActiveOrConfirmedDelivery(turnId),
    ensureSession: (cid, sOpts) => engine.ensureSession(cid, sOpts),
    rotateSession: (cid, sOpts) => engine.rotateSession(cid, sOpts),
    validateSession: (cid, sid) => engine.validateSession(cid, sid),
    setAutoSend: (enabled) => engine.setAutoSend(enabled),
    isAutoSendEnabled: () => engine.isAutoSendEnabled(),
    status: () => engine.status(),
    onSessionEvent: (session, ev) => engine.collector.onSessionEvent(session, ev),
    onSessionDisposed: (sid) => engine.collector.onSessionDisposed(sid),
    flush: () => engine.collector.flush(),
    createPluginService: () => engine.createPluginService(),
    dispose() {
      if (ownsEngine) engine.dispose();
    },
  });
}
