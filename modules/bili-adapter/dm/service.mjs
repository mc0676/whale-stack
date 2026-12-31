import { DM_CODES } from './constants.mjs';

/**
 * Offline replaceable mock DM service.
 * Explicitly tagged `transportKind: 'mock'` so offline tests can never be confused with live delivery.
 * Zero network calls, zero shell execution, zero credential access.
 */
export function createMockDmService(handlers = {}) {
  const sendFn = typeof handlers === 'function' ? handlers : handlers?.sendText;
  const verifyFn = typeof handlers === 'object' ? handlers?.verifyReceipt : null;
  const historyFn = typeof handlers === 'object' ? handlers?.fetchHistory : null;
  const recentFn = typeof handlers === 'object' ? handlers?.recent : null;
  const transportKind = 'mock';
  const sent = [];
  const verified = [];
  const recentCalls = [];

  return {
    transportKind,
    sent,
    verified,
    recentCalls,

    async sendText(req) {
      sent.push({
        accountMid: String(req?.accountMid || ''),
        targetMid: String(req?.targetMid || ''),
        text: String(req?.text || ''),
        idempotencyKey: String(req?.idempotencyKey || ''),
      });
      if (typeof sendFn !== 'function') {
        return { status: 'confirmed', msgKey: `mock-mk-${sent.length}`, transportKind };
      }
      const res = await sendFn(req);
      return { ...(res || {}), transportKind };
    },

    async verifyReceipt(req) {
      verified.push({
        accountMid: String(req?.accountMid || ''),
        targetMid: String(req?.targetMid || ''),
        msgKey: String(req?.msgKey || ''),
        sentAfterSec: Number(req?.sentAfterSec || 0),
      });
      if (typeof verifyFn !== 'function') {
        return { status: 'unknown', errorCode: DM_CODES.VERIFY_UNAVAILABLE, transportKind };
      }
      const res = await verifyFn(req);
      return { ...(res || {}), transportKind };
    },

    async fetchHistory(req) {
      if (typeof historyFn !== 'function') return [];
      const rows = await historyFn(req);
      return Array.isArray(rows) ? rows : [];
    },

    async recent(req) {
      recentCalls.push({
        conversationId: String(req?.conversationId || ''),
        senderId: String(req?.senderId || ''),
        turnId: String(req?.turnId || ''),
      });
      if (typeof recentFn === 'function') {
        return recentFn(req);
      }
      if (typeof historyFn === 'function') {
        const rows = await historyFn(req);
        return Array.isArray(rows) ? rows : [];
      }
      return [];
    },
  };
}

/**
 * Stop-send kill-switch DM service.
 * Never invokes any network or delivery backend.
 */
export function createDisabledDmService() {
  const transportKind = 'disabled';
  return {
    transportKind,
    async sendText() {
      return { status: 'failed', errorCode: DM_CODES.AUTO_SEND_DISABLED, transportKind };
    },
    async verifyReceipt() {
      return { status: 'unknown', errorCode: DM_CODES.VERIFY_UNAVAILABLE, transportKind };
    },
    async fetchHistory() {
      return [];
    },
    async recent() {
      return [];
    },
  };
}

/**
 * Normalize an external service send result into strict status/enum fields
 * without forwarding raw secrets or arbitrary payloads.
 */
export function normalizeSendResult(raw, fallbackKind = 'external') {
  const transportKind = String(raw?.transportKind || fallbackKind || 'external');
  const status = String(raw?.status || '').trim().toLowerCase();
  if (status === 'confirmed') {
    const msgKey = String(raw?.msgKey || '').trim();
    if (!msgKey || msgKey === '0') {
      return { status: 'unknown', errorCode: DM_CODES.RECEIPT_KEY_MISSING, transportKind };
    }
    return { status: 'confirmed', msgKey, transportKind };
  }
  if (status === 'unknown') {
    return {
      status: 'unknown',
      errorCode: String(raw?.errorCode || DM_CODES.TRANSPORT_NETWORK_UNCERTAIN),
      transportKind,
    };
  }
  return {
    status: 'failed',
    errorCode: String(raw?.errorCode || DM_CODES.UNKNOWN_TRANSPORT_ERROR),
    transportKind,
  };
}

export function normalizeVerifyResult(raw, fallbackKind = 'external') {
  const transportKind = String(raw?.transportKind || fallbackKind || 'external');
  const status = String(raw?.status || '').trim().toLowerCase();
  if (status === 'confirmed') {
    const msgKey = String(raw?.msgKey || '').trim();
    return {
      status: 'confirmed',
      msgKey,
      seqno: Number.isFinite(Number(raw?.seqno)) ? Number(raw.seqno) : 0,
      transportKind,
    };
  }
  if (status === 'not_found') {
    return { status: 'not_found', errorCode: '', transportKind };
  }
  return {
    status: 'unknown',
    errorCode: String(raw?.errorCode || DM_CODES.VERIFY_ERROR),
    transportKind,
  };
}
