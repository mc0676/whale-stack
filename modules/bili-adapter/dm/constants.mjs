import crypto from 'node:crypto';

export const DM_CODES = Object.freeze({
  OK: 'OK',
  AUTO_SEND_DISABLED: 'AUTO_SEND_DISABLED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INVALID_ACCOUNT: 'INVALID_ACCOUNT',
  INVALID_TARGET: 'INVALID_TARGET',
  INVALID_SENDER: 'INVALID_SENDER',
  SELF_MESSAGE_IGNORED: 'SELF_MESSAGE_IGNORED',
  OWNER_MISMATCH: 'OWNER_MISMATCH',
  ACTOR_MISMATCH: 'ACTOR_MISMATCH',
  UNSUPPORTED_CONVERSATION: 'UNSUPPORTED_CONVERSATION',
  INVALID_SESSION: 'INVALID_SESSION',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
  SESSION_STALE: 'SESSION_STALE',
  PEER_AUTO_SEND_DISABLED: 'PEER_AUTO_SEND_DISABLED',
  PROACTIVE_NOT_AUTO_SENT: 'PROACTIVE_NOT_AUTO_SENT',
  INBOUND_BINDING_MISSING: 'INBOUND_BINDING_MISSING',
  BINDING_NOT_FOUND: 'BINDING_NOT_FOUND',
  BINDING_MISMATCH: 'BINDING_MISMATCH',
  BINDING_EXPIRED: 'BINDING_EXPIRED',
  DUPLICATE_INBOUND: 'DUPLICATE_INBOUND',
  ALREADY_CONFIRMED: 'ALREADY_CONFIRMED',
  IN_FLIGHT: 'IN_FLIGHT',
  PARALLEL_MANUAL_SEND_BLOCKED: 'PARALLEL_MANUAL_SEND_BLOCKED',
  PARALLEL_AUTO_DELIVERY_ACTIVE: 'PARALLEL_AUTO_DELIVERY_ACTIVE',
  DELIVERY_NOT_FOUND: 'DELIVERY_NOT_FOUND',
  INVALID_RECEIPT: 'INVALID_RECEIPT',
  INVALID_REQUEST: 'INVALID_REQUEST',
  TRANSPORT_TIMEOUT: 'TRANSPORT_TIMEOUT',
  TRANSPORT_NETWORK_UNCERTAIN: 'TRANSPORT_NETWORK_UNCERTAIN',
  RECEIPT_KEY_MISSING: 'RECEIPT_KEY_MISSING',
  AUTH_INVALID: 'AUTH_INVALID',
  RATE_LIMITED: 'RATE_LIMITED',
  API_REJECTED: 'API_REJECTED',
  VERIFY_UNAVAILABLE: 'VERIFY_UNAVAILABLE',
  VERIFY_ERROR: 'VERIFY_ERROR',
  UNKNOWN_TRANSPORT_ERROR: 'UNKNOWN_TRANSPORT_ERROR',
  EMPTY_MESSAGE: 'EMPTY_MESSAGE',
  SILENT_INTROSPECT: 'SILENT_INTROSPECT',
  EMPTY_AFTER_THINK_STRIP: 'EMPTY_AFTER_THINK_STRIP',
  EMPTY_AFTER_BOUNDARY_STRIP: 'EMPTY_AFTER_BOUNDARY_STRIP',
  TOOL_PLACEHOLDER: 'TOOL_PLACEHOLDER',
  RECALL_PLACEHOLDER: 'RECALL_PLACEHOLDER',
  TURN_NOT_DELIVERABLE: 'TURN_NOT_DELIVERABLE',
});

export const DM_TOOL_NAMES = Object.freeze({
  RECENT: 'bili.dm_recent',
  HISTORY: 'bili.dm_history',
  STATUS: 'bili.dm_status',
  RECEIPT: 'bili.dm_receipt',
});

export const POSITIVE_MID_RE = /^[1-9]\d*$/;
export const SUBAGENT_SID_RE = /(?:^|[-_:])(?:subagent|sub-agent|worker)(?:[-_:]|$)/i;
export const OWNER_CONVERSATION_ID = 'bili:owner';
export const PEER_CONVERSATION_PREFIX = 'bili:peer:';
export const DEFAULT_OWNER_SESSION_PREFIX = 'bili-whale-chat';
export const DEFAULT_PEER_SESSION_PREFIX = 'bili-whale-peer-';
export const DEFAULT_BINDING_TTL_MS = 600_000;
export const MAX_EVENT_TEXT_CHARS = 8_000;

export function isPositiveMid(value) {
  return POSITIVE_MID_RE.test(String(value ?? '').trim());
}

export function normalizeMid(value) {
  const s = String(value ?? '').trim();
  return POSITIVE_MID_RE.test(s) ? s : '';
}

export function isSubagentSessionId(sid) {
  return SUBAGENT_SID_RE.test(String(sid ?? '').trim());
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

export function sanitizeLabel(value, maxLen = 96) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const limit = Math.max(1, Math.min(120, Number(maxLen) || 96));
  return cleaned.length <= limit ? cleaned : cleaned.slice(0, limit).trimEnd();
}

export function sanitizeTokenSegment(value, maxLen = 64) {
  const raw = String(value ?? '').trim().replace(/[^a-zA-Z0-9_.:-]/g, '_');
  const trimmed = raw.replace(/^[^a-zA-Z0-9_-]+/, '');
  const base = trimmed || 'item';
  return base.slice(0, Math.max(1, Math.min(128, Number(maxLen) || 64)));
}

export function conversationIdFor({ isOwner, senderMid }) {
  const mid = normalizeMid(senderMid);
  if (!mid) return '';
  return isOwner === true ? OWNER_CONVERSATION_ID : `${PEER_CONVERSATION_PREFIX}${mid}`;
}

export function parseConversationId(conversationId) {
  const cid = String(conversationId ?? '').trim();
  if (cid === OWNER_CONVERSATION_ID) {
    return { valid: true, isOwner: true, peerMid: '' };
  }
  if (cid.startsWith(PEER_CONVERSATION_PREFIX)) {
    const peerMid = cid.slice(PEER_CONVERSATION_PREFIX.length);
    if (POSITIVE_MID_RE.test(peerMid)) {
      return { valid: true, isOwner: false, peerMid };
    }
  }
  return { valid: false, isOwner: false, peerMid: '' };
}

export function isValidDmSessionId(conversationId, sessionId, { ownerSessionPrefix = DEFAULT_OWNER_SESSION_PREFIX } = {}) {
  const cid = String(conversationId ?? '').trim();
  const sid = String(sessionId ?? '').trim();
  if (!cid || !sid || isSubagentSessionId(sid)) return false;
  const parsed = parseConversationId(cid);
  if (!parsed.valid) return false;
  if (parsed.isOwner) {
    const prefix = String(ownerSessionPrefix || DEFAULT_OWNER_SESSION_PREFIX);
    return sid === prefix || sid.startsWith(`${prefix}-`);
  }
  const peerPrefix = `${DEFAULT_PEER_SESSION_PREFIX}${parsed.peerMid}`;
  return sid === peerPrefix || sid.startsWith(`${peerPrefix}-`);
}

export function codedError(code, detail = '') {
  return Object.assign(new Error(detail ? `${code}: ${detail}` : String(code)), { code: String(code) });
}
