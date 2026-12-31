import { event, resource } from '../../platform-core/index.mjs';
import {
  DM_CODES,
  MAX_EVENT_TEXT_CHARS,
  conversationIdFor,
  normalizeMid,
  sanitizeLabel,
  sanitizeTokenSegment,
  sha256,
} from './constants.mjs';

const BV_RE = /\b(BV[0-9A-Za-z]{10})(?:\?p=(\d+))?/g;

export function parseDmText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'object') {
    if (typeof content.content === 'string') return content.content;
    if (typeof content.text === 'string') return content.text;
    if (typeof content.title === 'string') return content.title;
    return '';
  }
  const raw = String(content);
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.content === 'string') return parsed.content;
        if (typeof parsed.text === 'string') return parsed.text;
        if (typeof parsed.title === 'string') return parsed.title;
      }
    } catch { /* fall through to raw string */ }
  }
  return raw;
}

/**
 * Extract safe, validated platform-core v1 resources from a DM payload or text.
 * Never passes raw URLs, credentials, or arbitrary fields into resource objects.
 */
export function extractEmbeddedResources(raw = {}, text = '') {
  const seen = new Set();
  const out = [];

  function pushResource(kind, id, label = '') {
    if (out.length >= 16) return;
    const safeId = sanitizeTokenSegment(id, 96);
    if (!safeId || seen.has(safeId)) return;
    seen.add(safeId);
    out.push(resource({
      version: 1,
      platform: 'bili',
      kind,
      id: safeId,
      label: sanitizeLabel(label, 96),
    }));
  }

  const rawAttachments = Array.isArray(raw?.resources)
    ? raw.resources
    : Array.isArray(raw?.attachments)
      ? raw.attachments
      : [];
  for (const att of rawAttachments) {
    if (!att || typeof att !== 'object') continue;
    const kind = String(att.kind || att.type || '').trim().toLowerCase();
    const mappedKind = ['video', 'image', 'audio', 'card', 'sticker'].includes(kind) ? kind : '';
    const rawId = att.id || att.bvid || att.key || '';
    if (mappedKind && rawId) {
      pushResource(mappedKind, `${mappedKind}:${rawId}`, att.label || att.title || '');
    }
  }

  const srcText = String(text || '');
  for (const m of srcText.matchAll(BV_RE)) {
    const bvid = m[1];
    const part = m[2] ? `:p${m[2]}` : '';
    pushResource('video', `video:${bvid}${part}`, part ? `${bvid} P${m[2]}` : bvid);
  }

  return out;
}

export function buildInboundDedupKey(item) {
  const msgKey = String(item?.msgKey || '').trim();
  if (msgKey) return `k:${msgKey}`;
  const seqno = Number(item?.seqno || 0);
  if (Number.isSafeInteger(seqno) && seqno > 0) return `s:${seqno}`;
  const ts = Number(item?.ts || 0);
  const text = String(item?.text || '');
  return `h:${sha256(JSON.stringify([item?.senderMid || '', ts, text]))}`;
}

/**
 * Validate and normalize a single raw Bilibili DM item into a strictly attributed record.
 * Never relies on display nickname or recent session to determine sender or ownership.
 */
export function normalizeInboundItem(raw, {
  accountMid = '',
  ownerMid = '',
  now = Date.now,
} = {}) {
  const acc = normalizeMid(accountMid);
  if (!acc) {
    return { ok: false, errorCode: DM_CODES.INVALID_ACCOUNT };
  }
  const senderMid = normalizeMid(raw?.senderMid ?? raw?.sender_uid ?? raw?.senderUid ?? raw?.uid ?? raw?.mid);
  if (!senderMid) {
    return { ok: false, errorCode: DM_CODES.INVALID_SENDER };
  }
  if (senderMid === acc) {
    return { ok: false, errorCode: DM_CODES.SELF_MESSAGE_IGNORED };
  }

  const cfgOwner = normalizeMid(ownerMid);
  const claimedOwner = raw?.isOwner ?? raw?.owner;
  const actualIsOwner = Boolean(cfgOwner && senderMid === cfgOwner);
  if (claimedOwner === true && !actualIsOwner) {
    return { ok: false, errorCode: DM_CODES.OWNER_MISMATCH };
  }
  if (claimedOwner === false && actualIsOwner) {
    return { ok: false, errorCode: DM_CODES.OWNER_MISMATCH };
  }

  const conversationId = conversationIdFor({ isOwner: actualIsOwner, senderMid });
  const rawTs = Number(raw?.ts ?? raw?.timestamp ?? 0);
  const atMs = Number.isSafeInteger(rawTs) && rawTs > 0
    ? (rawTs < 1e12 ? rawTs * 1000 : rawTs)
    : Number(now());
  const seqno = Number(raw?.seqno ?? raw?.msg_seqno ?? 0);
  const safeSeqno = Number.isSafeInteger(seqno) && seqno > 0 ? seqno : 0;
  const msgKey = String(raw?.msgKey ?? raw?.msg_key ?? '').trim();
  const isRecalled = raw?.recalled === true
    || String(raw?.type || '').toLowerCase() === 'message.recalled'
    || Number(raw?.msg_type ?? raw?.msgType ?? 1) === 5;
  const text = isRecalled ? '' : parseDmText(raw?.text ?? raw?.content ?? '');
  const resources = isRecalled ? [] : extractEmbeddedResources(raw, text);
  const senderLabel = sanitizeLabel(
    raw?.senderLabel ?? raw?.senderNick ?? raw?.nick ?? (actualIsOwner ? 'Owner' : `bili-${senderMid}`),
    96,
  );
  const replyTo = raw?.replyTo ? sanitizeTokenSegment(raw.replyTo, 96) : undefined;
  const autoSendAllowed = raw?.dmAutoSend === false || raw?.autoSend === false ? false : true;

  const normalized = {
    conversationId,
    accountMid: acc,
    senderMid,
    targetMid: senderMid,
    senderLabel,
    isOwner: actualIsOwner,
    type: isRecalled ? 'message.recalled' : 'message.received',
    text,
    resources,
    msgKey,
    seqno: safeSeqno,
    ts: Math.floor(atMs / 1000),
    at: atMs,
    replyTo,
    autoSendAllowed,
    source: sanitizeLabel(raw?.source || 'bili_dm', 64),
  };
  normalized.dedupKey = buildInboundDedupKey(normalized);

  return { ok: true, item: normalized };
}

/**
 * Convert one or more attributed, chronological DM items from the SAME sender & conversation
 * into a canonical, frozen `platform-core` v1 `event`.
 */
export function buildDmEvent(itemsInput, { eventId = '' } = {}) {
  const items = Array.isArray(itemsInput) ? itemsInput : [itemsInput];
  if (!items.length) throw Object.assign(new Error(DM_CODES.EMPTY_MESSAGE), { code: DM_CODES.EMPTY_MESSAGE });

  const sorted = [...items].sort((a, b) => (a.at - b.at) || (a.seqno - b.seqno));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];

  // Hard invariant: never combine items from different conversations or senders.
  for (const item of sorted) {
    if (item.conversationId !== first.conversationId || item.senderMid !== first.senderMid) {
      throw Object.assign(new Error(DM_CODES.ACTOR_MISMATCH), { code: DM_CODES.ACTOR_MISMATCH });
    }
  }

  const isRecalled = sorted.every((x) => x.type === 'message.recalled');
  const type = isRecalled ? 'message.recalled' : 'message.received';

  const msgKeys = sorted.map((x) => x.msgKey).filter(Boolean);
  const seqnos = sorted.map((x) => x.seqno).filter((n) => n > 0);
  const idSeed = msgKeys.length
    ? [first.conversationId, first.senderMid, msgKeys]
    : seqnos.length
      ? [first.conversationId, first.senderMid, seqnos]
      : [first.conversationId, first.senderMid, last.at, sorted.map((x) => x.text)];
  const derivedId = eventId
    ? sanitizeTokenSegment(eventId, 120)
    : `dm_${sha256(JSON.stringify(idSeed)).slice(0, 32)}`;

  const content = [];
  if (type === 'message.received') {
    const joinedText = sorted
      .map((x) => String(x.text || '').trim())
      .filter(Boolean)
      .join('\n');
    const safeText = joinedText.length > MAX_EVENT_TEXT_CHARS
      ? `${joinedText.slice(0, MAX_EVENT_TEXT_CHARS)}…`
      : joinedText;

    const seenRes = new Set();
    const resources = [];
    for (const item of sorted) {
      for (const r of item.resources || []) {
        if (!r?.id || seenRes.has(r.id) || resources.length >= 16) continue;
        seenRes.add(r.id);
        resources.push(r);
      }
    }

    if (safeText) {
      content.push({ type: 'text', text: safeText });
    } else if (!resources.length) {
      content.push({ type: 'text', text: '[非文本私信]' });
    }
    for (const r of resources) {
      content.push({ type: 'resource', resource: r });
    }
  }

  const payload = {
    version: 1,
    id: derivedId,
    platform: 'bili',
    type,
    conversation: {
      id: first.conversationId,
      kind: 'dm',
    },
    sender: {
      id: first.senderMid,
      label: first.senderLabel,
    },
    at: last.at,
    content,
  };
  const replyTo = sorted.findLast((x) => x.replyTo)?.replyTo;
  if (replyTo) payload.replyTo = replyTo;

  const canonical = event(payload);
  return {
    event: canonical,
    meta: {
      conversationId: first.conversationId,
      accountMid: first.accountMid,
      senderMid: first.senderMid,
      targetMid: first.targetMid,
      isOwner: first.isOwner,
      inboundMessageId: canonical.id,
      msgKeys,
      seqnos,
      mergedCount: sorted.length,
      firstAt: first.at,
      lastAt: last.at,
      autoSendAllowed: sorted.every((x) => x.autoSendAllowed !== false),
      source: first.source || 'bili_dm',
    },
  };
}

/**
 * Compatibility & standalone entry point: validate, attribute, deduplicate, and normalize
 * one raw Bilibili DM payload (or a same-sender burst array) into a canonical `platform-core`
 * v1 `event` plus trusted attribution metadata.
 */
export function normalizeInbound(rawInput, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const isBatch = Array.isArray(rawInput);
  const rawList = isBatch ? rawInput : [rawInput];
  if (!rawList.length || (rawList.length === 1 && (!rawList[0] || typeof rawList[0] !== 'object'))) {
    return { ok: false, errorCode: DM_CODES.INVALID_REQUEST };
  }

  const normalizedItems = [];
  const seenDedupKeys = new Set();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, errorCode: DM_CODES.INVALID_REQUEST };
    }
    const accountMid = options.accountMid ?? options.selfMid ?? raw.accountMid ?? raw.selfMid ?? '';
    const ownerMid = options.ownerMid ?? raw.ownerMid ?? '';
    const res = normalizeInboundItem(raw, {
      accountMid,
      ownerMid,
      now: options.now || Date.now,
    });
    if (!res.ok) return { ok: false, errorCode: res.errorCode };
    if (normalizedItems.length > 0) {
      const first = normalizedItems[0];
      if (res.item.conversationId !== first.conversationId || res.item.senderMid !== first.senderMid) {
        return { ok: false, errorCode: DM_CODES.ACTOR_MISMATCH };
      }
    }
    if (!seenDedupKeys.has(res.item.dedupKey)) {
      seenDedupKeys.add(res.item.dedupKey);
      normalizedItems.push(res.item);
    }
  }

  const { event: canonical, meta } = buildDmEvent(normalizedItems, {
    eventId: options.eventId || '',
  });
  if (isBatch) {
    return {
      ok: true,
      event: canonical,
      meta,
      items: normalizedItems,
      dedupKeys: normalizedItems.map((x) => x.dedupKey),
    };
  }
  return {
    ok: true,
    event: canonical,
    meta,
    item: normalizedItems[0],
    dedupKey: normalizedItems[0].dedupKey,
  };
}

/**
 * QQ-aligned inbound burst coalescer for Bilibili DM.
 * Rapid consecutive messages from the SAME sender in the SAME conversation merge into
 * one chronological turn; different conversations/senders NEVER merge.
 */
export class DmInboundCoalescer {
  constructor({
    initialDelayMs = 1_500,
    extendMs = 800,
    capMs = 4_000,
    maxWaitMs = 8_000,
    now = Date.now,
    onBatch = async () => {},
  } = {}) {
    this.initialDelayMs = Math.max(0, Number(initialDelayMs) || 0);
    this.extendMs = Math.max(0, Number(extendMs) || 0);
    this.capMs = Math.max(this.initialDelayMs, Number(capMs) || this.initialDelayMs);
    this.maxWaitMs = Math.max(this.capMs, Number(maxWaitMs) || this.capMs);
    this.now = now;
    this.onBatch = onBatch;
    this.slots = new Map(); // slotKey -> { items, seenKeys, waiters, timer, firstAt, deadline }
  }

  slotKey(item) {
    return `${item.conversationId}\0${item.senderMid}`;
  }

  push(item, { immediate = false } = {}) {
    const key = this.slotKey(item);

    // If a recall arrives while the recalled message is still buffered, drop it from the pending slot.
    if (item.type === 'message.recalled') {
      const slot = this.slots.get(key);
      if (slot && item.msgKey) {
        const beforeLen = slot.items.length;
        slot.items = slot.items.filter((x) => x.msgKey !== item.msgKey);
        if (slot.items.length < beforeLen) {
          if (slot.items.length === 0) {
            if (slot.timer !== null) clearTimeout(slot.timer);
            this.slots.delete(key);
            for (const w of slot.waiters) w.resolve(null);
          }
          return Promise.resolve({ recalledInBuffer: true, flushed: false });
        }
      }
      return Promise.resolve(this.onBatch([item]));
    }

    if (immediate || this.initialDelayMs === 0) {
      return Promise.resolve(this.onBatch([item]));
    }

    const nowTs = this.now();
    let slot = this.slots.get(key);
    if (!slot) {
      slot = {
        items: [],
        seenKeys: new Set(),
        waiters: [],
        timer: null,
        firstAt: nowTs,
        deadline: undefined,
      };
      this.slots.set(key, slot);
    }

    if (!slot.seenKeys.has(item.dedupKey)) {
      slot.seenKeys.add(item.dedupKey);
      slot.items.push(item);
    }

    const done = new Promise((resolve, reject) => slot.waiters.push({ resolve, reject }));

    if (slot.timer !== null) clearTimeout(slot.timer);
    const elapsed = Math.max(0, nowTs - slot.firstAt);
    const remaining = slot.deadline === undefined
      ? this.initialDelayMs
      : Math.min(this.capMs, Math.max(0, slot.deadline - nowTs) + this.extendMs);
    const wait = Math.max(0, Math.min(remaining, Math.max(0, this.maxWaitMs - elapsed)));
    slot.deadline = nowTs + wait;
    slot.timer = setTimeout(() => { void this.flushSlot(key); }, wait);
    slot.timer.unref?.();

    return done;
  }

  async flushSlot(key) {
    const slot = this.slots.get(key);
    if (!slot) return null;
    this.slots.delete(key);
    if (slot.timer !== null) clearTimeout(slot.timer);
    const waiters = slot.waiters;
    slot.waiters = [];
    if (!slot.items.length) {
      for (const w of waiters) w.resolve(null);
      return null;
    }
    try {
      const res = await this.onBatch(slot.items);
      for (const w of waiters) w.resolve(res);
      return res;
    } catch (err) {
      for (const w of waiters) w.reject(err);
      throw err;
    }
  }

  async flushAll() {
    const keys = [...this.slots.keys()];
    const results = [];
    for (const k of keys) {
      const r = await this.flushSlot(k);
      if (r !== null) results.push(r);
    }
    return results;
  }

  hasPending(conversationId, senderMid = '') {
    if (senderMid) return this.slots.has(`${conversationId}\0${senderMid}`);
    for (const k of this.slots.keys()) {
      if (k.startsWith(`${conversationId}\0`)) return true;
    }
    return false;
  }

  stop() {
    for (const slot of this.slots.values()) {
      if (slot.timer !== null) clearTimeout(slot.timer);
      for (const w of slot.waiters) w.resolve(null);
    }
    this.slots.clear();
  }
}
