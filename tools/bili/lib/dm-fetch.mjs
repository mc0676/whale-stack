/**
 * Bilibili DM multi-message fetching helpers (pure, zero side effects).
 * Falls back safely to the session summary message when fetch_session_msgs fails.
 */

export function parseDmContent(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'object') return String(content.content ?? content.text ?? JSON.stringify(content));
  const raw = String(content);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return String(parsed.content ?? parsed.text ?? raw);
    }
    return String(parsed ?? raw);
  } catch {
    return raw;
  }
}

export function normalizeMsgItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const senderUid = String(raw.sender_uid ?? raw.senderUid ?? '');
  const ts = Number(raw.timestamp ?? raw.ts ?? 0);
  const seqno = Number(raw.msg_seqno ?? raw.seqno ?? 0);
  const msgKey = String(raw.msg_key ?? raw.msgKey ?? '');
  const text = parseDmContent(raw.content ?? raw.text ?? '');
  return {
    senderUid,
    ts: Number.isFinite(ts) ? ts : 0,
    seqno: Number.isFinite(seqno) ? seqno : 0,
    msgKey,
    text,
  };
}

/**
 * Filter, sort chronologically, deduplicate, and cap unread messages from one sender.
 * Never mixes self-sent messages or messages from another sender.
 */
export function selectUnreadMessages(messages, { senderUid, selfUid = '', sinceTs = 0, sinceSeqno = 0, limit = 20 } = {}) {
  const target = String(senderUid ?? '').trim();
  const self = String(selfUid ?? '').trim();
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  if (!Array.isArray(messages) || !/^[1-9]\d*$/.test(target)) return [];

  const minTs = Number(sinceTs) || 0;
  const minSeq = Number(sinceSeqno) || 0;
  const seen = new Set();
  const filtered = [];

  for (const item of messages) {
    const m = normalizeMsgItem(item);
    if (!m) continue;
    if (m.senderUid !== target) continue;
    if (self && m.senderUid === self) continue;
    const isNew = minSeq > 0 && m.seqno > 0 ? m.seqno > minSeq : m.ts > minTs;
    if (!isNew) continue;
    const dedupKey = m.msgKey
      ? `k:${m.msgKey}`
      : m.seqno > 0
        ? `s:${m.seqno}`
        : `t:${m.ts}:${m.text}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    filtered.push({ ts: m.ts, seqno: m.seqno, msgKey: m.msgKey, text: m.text });
  }

  filtered.sort((a, b) => (a.ts - b.ts) || (a.seqno - b.seqno));
  return filtered.slice(-cap);
}

/**
 * Fetch unread messages in chronological order from Bilibili fetch_session_msgs.
 * If the API fails or returns empty while fallbackMsg is provided, degrades safely to [fallbackMsg].
 */
export async function fetchSessionMessages({
  talkerId,
  selfUid = '',
  headers = {},
  fetchFn = fetch,
  sinceTs = 0,
  sinceSeqno = 0,
  limit = 20,
  fallbackMsg = null,
} = {}) {
  const tid = String(talkerId ?? '').trim();
  if (!/^[1-9]\d*$/.test(tid)) {
    return { messages: [], degraded: true, error: 'invalid-talker' };
  }
  const size = Math.max(1, Math.min(50, Number(limit) || 20));
  const url = `https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs?talker_id=${encodeURIComponent(tid)}&session_type=1&size=${size}&build=0&mobi_app=web`;
  try {
    const res = await fetchFn(url, { headers });
    const body = await res.json().catch(() => null);
    if (!body || body.code !== 0 || !Array.isArray(body.data?.messages)) {
      const fb = fallbackMsg ? selectUnreadMessages([fallbackMsg], { senderUid: tid, selfUid, sinceTs, sinceSeqno, limit: size }) : [];
      return { messages: fb, degraded: true, error: body ? `api-code-${body.code}` : 'bad-json' };
    }
    const msgs = selectUnreadMessages(body.data.messages, { senderUid: tid, selfUid, sinceTs, sinceSeqno, limit: size });
    if (!msgs.length && fallbackMsg) {
      const fb = selectUnreadMessages([fallbackMsg], { senderUid: tid, selfUid, sinceTs, sinceSeqno, limit: size });
      return { messages: fb, degraded: fb.length > 0, error: '' };
    }
    return { messages: msgs, degraded: false, error: '' };
  } catch (err) {
    const fb = fallbackMsg ? selectUnreadMessages([fallbackMsg], { senderUid: tid, selfUid, sinceTs, sinceSeqno, limit: size }) : [];
    return { messages: fb, degraded: true, error: String(err?.code || err?.name || 'fetch-error') };
  }
}
