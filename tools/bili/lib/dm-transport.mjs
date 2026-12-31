/**
 * Programmatic Bilibili DM transport (zero shell execution).
 * Supports replaceable transports:
 *   - createBiliWebImTransport: direct HTTPS calls to Bilibili web_im send_msg & fetch_session_msgs
 *   - createMockDmTransport: offline test transport (explicitly tagged transportKind: 'mock')
 *   - createDisabledDmTransport: stop-send kill-switch transport
 *
 * Security invariants:
 *   - Never invokes child_process / shell commands.
 *   - Never logs or returns cookies, CSRF tokens, credentials, or raw reply text.
 *   - Ambiguous timeouts/network errors return status: 'unknown' so callers verify before retrying.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDmContent } from './dm-fetch.mjs';

export const BILI_ERROR_CODES = Object.freeze({
  AUTO_SEND_DISABLED: 'AUTO_SEND_DISABLED',
  CREDENTIALS_MISSING: 'CREDENTIALS_MISSING',
  INVALID_TARGET: 'INVALID_TARGET',
  INVALID_ACCOUNT: 'INVALID_ACCOUNT',
  TRANSPORT_TIMEOUT: 'TRANSPORT_TIMEOUT',
  TRANSPORT_NETWORK_UNCERTAIN: 'TRANSPORT_NETWORK_UNCERTAIN',
  RECEIPT_KEY_MISSING: 'RECEIPT_KEY_MISSING',
  BILI_AUTH_INVALID: 'BILI_AUTH_INVALID',
  BILI_RATE_LIMITED: 'BILI_RATE_LIMITED',
  BILI_API_REJECTED: 'BILI_API_REJECTED',
  VERIFY_UNAVAILABLE: 'VERIFY_UNAVAILABLE',
  VERIFY_ERROR: 'VERIFY_ERROR',
  UNKNOWN_TRANSPORT_ERROR: 'UNKNOWN_TRANSPORT_ERROR',
});

const POSITIVE_MID_RE = /^[1-9]\d*$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUTH_ERROR_CODES = new Set([-101, -111, 401, 403]);
const RATE_LIMIT_CODES = new Set([-509, 21015, 21020, 429]);
const SEND_MSG_URL = 'https://api.vc.bilibili.com/web_im/v1/web_im/send_msg';
const FETCH_MSGS_URL = 'https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function defaultCredPath() {
  const dir = process.env.BILI_CRED_DIR || path.join(os.homedir(), '.bili-ai');
  return path.join(dir, 'credentials.json');
}

function readCredentials(credPath) {
  const target = credPath || defaultCredPath();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
  const sessdata = String(raw?.sessdata ?? raw?.SESSDATA ?? '').trim();
  const biliJct = String(raw?.bili_jct ?? raw?.biliJct ?? '').trim();
  const buvid3 = String(raw?.buvid3 ?? raw?.BUVID3 ?? '').trim();
  if (!sessdata || !biliJct || !buvid3) return null;
  return { sessdata, biliJct, buvid3 };
}

function buildHeaders(cred) {
  return {
    'user-agent': USER_AGENT,
    referer: 'https://message.bilibili.com/',
    origin: 'https://message.bilibili.com',
    cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.biliJct}; buvid3=${cred.buvid3}`,
  };
}

/** Derive a deterministic RFC-4122 UUIDv4 string from an idempotency key or devId. */
export function deriveDevId(seed = '') {
  const explicit = String(seed || '').trim();
  if (UUID_V4_RE.test(explicit)) return explicit.toLowerCase();
  const hex = crypto.createHash('sha256')
    .update(explicit || crypto.randomUUID())
    .digest();
  const bytes = Buffer.from(hex.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function normalizeText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim();
}

function isAbortLikeError(err) {
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  return name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT';
}

function classifyApiCode(code) {
  const n = Number(code);
  if (AUTH_ERROR_CODES.has(n)) return BILI_ERROR_CODES.BILI_AUTH_INVALID;
  if (RATE_LIMIT_CODES.has(n)) return BILI_ERROR_CODES.BILI_RATE_LIMITED;
  return BILI_ERROR_CODES.BILI_API_REJECTED;
}

export function createBiliWebImTransport({
  credPath = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  devId = '',
  nowSec = () => Math.floor(Date.now() / 1000),
} = {}) {
  const effTimeout = Math.max(500, Number(timeoutMs) || 8000);
  const transportKind = 'bili-web-im';

  // fetch() resolves at the headers. Bound the response body with the same
  // deadline, even for a transport shim that does not honor AbortSignal.
  async function requestJson(url, options) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('response deadline exceeded'), { name: 'TimeoutError' }));
        controller.abort();
      }, effTimeout);
    });
    try {
      const res = await Promise.race([fetchImpl(url, { ...options, signal: controller.signal }), deadline]);
      const json = res?.ok ? await Promise.race([res.json(), deadline]) : null;
      return { res, json };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendText({ accountMid, targetMid, text, idempotencyKey = '' } = {}) {
    const acc = String(accountMid ?? '').trim();
    const dst = String(targetMid ?? '').trim();
    if (!POSITIVE_MID_RE.test(acc)) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.INVALID_ACCOUNT, transportKind };
    }
    if (!POSITIVE_MID_RE.test(dst) || acc === dst) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.INVALID_TARGET, transportKind };
    }
    const cred = readCredentials(credPath);
    if (!cred) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.CREDENTIALS_MISSING, transportKind };
    }
    if (typeof fetchImpl !== 'function') {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.UNKNOWN_TRANSPORT_ERROR, transportKind };
    }

    const params = new URLSearchParams({
      'msg[sender_uid]': acc,
      'msg[receiver_id]': dst,
      'msg[receiver_type]': '1',
      'msg[msg_type]': '1',
      'msg[msg_status]': '0',
      'msg[content]': JSON.stringify({ content: String(text ?? '') }),
      'msg[timestamp]': String(nowSec()),
      'msg[new_face_version]': '0',
      'msg[dev_id]': deriveDevId(devId || idempotencyKey),
      build: '0',
      mobi_app: 'web',
      csrf_token: cred.biliJct,
      csrf: cred.biliJct,
    });

    let res, json;
    try {
      ({ res, json } = await requestJson(SEND_MSG_URL, {
        method: 'POST',
        headers: {
          ...buildHeaders(cred),
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: params.toString(),
      }));
    } catch (err) {
      return {
        status: 'unknown',
        errorCode: isAbortLikeError(err) ? BILI_ERROR_CODES.TRANSPORT_TIMEOUT : BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN,
        transportKind,
      };
    }

    if (!res) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.BILI_AUTH_INVALID, transportKind };
    }
    if (res.status === 429) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.BILI_RATE_LIMITED, transportKind };
    }
    if (res.status >= 500) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind };
    }
    if (!res.ok) {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.BILI_API_REJECTED, transportKind };
    }

    if (!json || typeof json !== 'object') {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN, transportKind };
    }
    if (Number(json.code) === 0) {
      const msgKey = String(json.data?.msg_key ?? '').trim();
      if (!msgKey || msgKey === '0') {
        return { status: 'unknown', errorCode: BILI_ERROR_CODES.RECEIPT_KEY_MISSING, transportKind };
      }
      return { status: 'confirmed', msgKey, transportKind };
    }
    return { status: 'failed', errorCode: classifyApiCode(json.code), transportKind };
  }

  async function verifyReceipt({ accountMid, targetMid, text, sentAfterSec = 0, msgKey = '' } = {}) {
    const acc = String(accountMid ?? '').trim();
    const dst = String(targetMid ?? '').trim();
    if (!POSITIVE_MID_RE.test(acc)) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.INVALID_ACCOUNT, transportKind };
    }
    if (!POSITIVE_MID_RE.test(dst) || acc === dst) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.INVALID_TARGET, transportKind };
    }
    const cred = readCredentials(credPath);
    if (!cred) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.CREDENTIALS_MISSING, transportKind };
    }
    if (typeof fetchImpl !== 'function') {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_UNAVAILABLE, transportKind };
    }

    const url = `${FETCH_MSGS_URL}?talker_id=${encodeURIComponent(dst)}&session_type=1&size=30&build=0&mobi_app=web`;
    let res, body;
    try {
      ({ res, json: body } = await requestJson(url, {
        method: 'GET',
        headers: buildHeaders(cred),
      }));
    } catch (err) {
      return {
        status: 'unknown',
        errorCode: isAbortLikeError(err) ? BILI_ERROR_CODES.TRANSPORT_TIMEOUT : BILI_ERROR_CODES.VERIFY_ERROR,
        transportKind,
      };
    }

    if (!res || !res.ok) {
      return {
        status: 'unknown',
        errorCode: res && (res.status === 401 || res.status === 403)
          ? BILI_ERROR_CODES.BILI_AUTH_INVALID
          : BILI_ERROR_CODES.VERIFY_ERROR,
        transportKind,
      };
    }

    if (!body || Number(body.code) !== 0 || !Array.isArray(body.data?.messages)) {
      return {
        status: 'unknown',
        errorCode: body ? classifyApiCode(body.code) : BILI_ERROR_CODES.VERIFY_ERROR,
        transportKind,
      };
    }

    const wantKey = String(msgKey ?? '').trim();
    const wantText = normalizeText(text);
    const minTs = Number(sentAfterSec);
    if (!wantKey && (!wantText || !Number.isSafeInteger(minTs) || minTs <= 0)) {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_UNAVAILABLE, transportKind };
    }
    const maxTs = minTs + Math.min(300, Math.ceil(effTimeout / 1000));
    let candidate;

    for (const raw of body.data.messages) {
      if (!raw || typeof raw !== 'object') continue;
      const senderUid = String(raw.sender_uid ?? raw.senderUid ?? '').trim();
      const recipient = String(raw.receiver_id ?? raw.receiverId ?? '').trim();
      if (recipient && recipient !== dst) continue;
      const rawKey = String(raw.msg_key ?? raw.msgKey ?? '').trim();
      const seqno = Number(raw.msg_seqno ?? raw.seqno ?? 0);
      const ts = Number(raw.timestamp ?? raw.ts ?? 0);
      if (wantKey && rawKey && rawKey !== '0' && rawKey === wantKey && senderUid === acc) {
        return {
          status: 'confirmed',
          msgKey: rawKey,
          seqno: Number.isFinite(seqno) ? seqno : 0,
          transportKind,
        };
      }
      if (!wantKey && senderUid === acc && wantText) {
        const msgText = normalizeText(parseDmContent(raw.content ?? raw.text ?? ''));
        if (msgText === wantText && Number.isSafeInteger(ts) && ts >= minTs && ts <= maxTs) {
          // The gateway rounds the send start down to a whole second. Text
          // alone cannot prove which side of that boundary a message was on.
          if (ts === minTs || !rawKey || rawKey === '0' || (candidate && candidate.msgKey !== rawKey)) {
            return { status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_ERROR, transportKind };
          }
          candidate = {
            status: 'confirmed',
            msgKey: rawKey,
            seqno: Number.isFinite(seqno) ? seqno : 0,
            transportKind,
          };
        }
      }
    }

    return candidate || { status: 'not_found', transportKind };
  }

  return { transportKind, sendText, verifyReceipt };
}

/**
 * Offline replaceable mock transport. Always reports transportKind: 'mock'
 * so offline proofs can never be confused with live Bilibili delivery.
 */
export function createMockDmTransport(handler = {}) {
  const sendFn = typeof handler === 'function' ? handler : handler?.sendText;
  const verifyFn = typeof handler === 'object' ? handler?.verifyReceipt : null;
  const transportKind = 'mock';

  return {
    transportKind,
    async sendText(req) {
      if (typeof sendFn !== 'function') {
        return { status: 'failed', errorCode: BILI_ERROR_CODES.UNKNOWN_TRANSPORT_ERROR, transportKind };
      }
      const res = await sendFn(req);
      return { ...(res || {}), transportKind };
    },
    async verifyReceipt(req) {
      if (typeof verifyFn !== 'function') {
        return { status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_UNAVAILABLE, transportKind };
      }
      const res = await verifyFn(req);
      return { ...(res || {}), transportKind };
    },
  };
}

/** Stop-send kill-switch transport. Never performs any network call or send. */
export function createDisabledDmTransport() {
  const transportKind = 'disabled';
  return {
    transportKind,
    async sendText() {
      return { status: 'failed', errorCode: BILI_ERROR_CODES.AUTO_SEND_DISABLED, transportKind };
    },
    async verifyReceipt() {
      return { status: 'unknown', errorCode: BILI_ERROR_CODES.VERIFY_UNAVAILABLE, transportKind };
    },
  };
}
