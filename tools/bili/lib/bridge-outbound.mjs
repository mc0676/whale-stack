import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Deterministic, idempotent outbound reporter for B站 CLI commands (`dm.mjs`, `dm-reply.mjs`, etc.).
 * Forwards explicit sessionId / traceId when available and deduplicates retries via msgKey/messageId.
 */
export function buildBiliOutboundMessageId({ messageId = '', msgKey = '', dedupKey = '', chatId = '', text = '', ts = 0 } = {}) {
  const explicit = String(messageId || '').trim();
  if (explicit) return explicit;
  const key = String(msgKey || '').trim();
  if (key) return `bili-${key}`;
  const dedup = String(dedupKey || '').trim();
  if (dedup) return `dedup-${dedup}`;
  const bucket = Math.floor((Number(ts) || Math.floor(Date.now() / 1000)) / 30);
  const digest = crypto.createHash('sha256')
    .update(`${chatId}\0${bucket}\0${String(text || '').trim()}`)
    .digest('hex')
    .slice(0, 16);
  return `bili-auto-${digest}`;
}

export function resolveBridgeAuthToken(explicitToken = '', cfgPath = process.env.WHALE_GATEWAY_CONFIG || '/root/whale-gateway/config.json') {
  if (explicitToken) return String(explicitToken);
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return String(
      cfg?.downstream?.httpAccessToken
      || cfg?.downstream?.accessToken
      || cfg?.http?.token
      || cfg?.http?.accessToken
      || cfg?.accessToken
      || ''
    );
  } catch {
    return '';
  }
}

export async function reportBiliOutbound({
  chatId,
  text,
  botId = '',
  nick = '洄',
  ts = Math.floor(Date.now() / 1000),
  msgKey = '',
  messageId = '',
  dedupKey = '',
  replyTo = '',
  sessionId = process.env.WHALE_SESSION_ID || '',
  traceId = process.env.WHALE_TRACE_ID || '',
  bridgeUrl = process.env.WHALE_BRIDGE_URL || 'http://127.0.0.1:3010/bridge',
  token = '',
  retries = 2,
  timeoutMs = 1200,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!chatId || !String(text || '').trim() || typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true };
  }
  const outMid = buildBiliOutboundMessageId({ messageId, msgKey, dedupKey, chatId, text, ts });
  const payload = {
    chatId,
    text: String(text),
    botId: String(botId || ''),
    nick: String(nick || '洄'),
    ts: Number(ts) || Math.floor(Date.now() / 1000),
    messageId: outMid,
  };
  if (msgKey) payload.msgKey = String(msgKey);
  if (dedupKey) payload.dedupKey = String(dedupKey);
  if (replyTo) payload.replyTo = String(replyTo);
  if (sessionId) payload.sessionId = String(sessionId).trim();
  if (traceId) payload.traceId = String(traceId).trim();

  const headers = { 'Content-Type': 'application/json' };
  const auth = resolveBridgeAuthToken(token);
  if (auth) headers.Authorization = `Bearer ${auth}`;

  const url = `${String(bridgeUrl).replace(/\/+$/, '')}/channel/outbound`;
  let lastErr = null;
  const maxAttempts = Math.max(1, Number(retries) + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res?.ok) {
        const body = await res.json().catch(() => ({ ok: true }));
        return { ok: true, attempts: attempt + 1, messageId: outMid, response: body };
      }
      lastErr = new Error(`HTTP ${res?.status ?? 'unknown'}`);
      if (res && res.status >= 400 && res.status < 500) break;
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, attempts: maxAttempts, messageId: outMid, error: String(lastErr?.message ?? lastErr ?? 'failed') };
}
