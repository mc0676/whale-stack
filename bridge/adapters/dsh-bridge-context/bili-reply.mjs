/**
 * Host adapter forwarder for Bilibili native DM final assistant output.
 *
 * Keeps its own per-(sessionId, turn) buffer independent of turn lifecycle
 * tracking so `agent/turn-stopping` never drops pending output before `turn/end`.
 * Never reads raw secrets, never invokes shell commands, and never emits raw
 * reply text in error logs.
 */

const DELIVERABLE_REASONS = new Set(['completed', 'max-tokens']);

function turnKey(sessionId, turn) {
  return `${String(sessionId ?? '')}#${String(turn ?? '')}`;
}

function defaultDeliver({ base, accessToken, timeoutMs }) {
  const url = `${String(base || '').replace(/\/+$/, '')}/channel/bili/deliver`;
  return async (payload) => {
    const headers = { 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      return { ok: false, errorCode: String(body?.errorCode || `HTTP_${res.status}`) };
    }
    return body || { ok: true };
  };
}

function extractTextBlocks(content) {
  if (!Array.isArray(content)) return [];
  const texts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      texts.push(block.text);
    }
  }
  return texts;
}

function hasToolCallBlock(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && (block.type === 'tool-call' || block.type === 'tool_call'));
}

function isValidDeliveryBinding(sessionId, delivery) {
  if (!delivery || delivery.enabled !== true) return false;
  if (String(delivery.sessionId || '') !== String(sessionId || '')) return false;
  return Boolean(
    delivery.traceId
    && delivery.chatId
    && delivery.mid
    && delivery.accountMid
    && delivery.targetMid,
  );
}

function compareEntries(a, b) {
  return (a.step - b.step)
    || (a.segmentIndex - b.segmentIndex)
    || (a.eventSeq - b.eventSeq)
    || (a.arrivalIndex - b.arrivalIndex);
}

function isAfterToolActivity(entry, state) {
  if (entry.hasToolCall) return false;
  if (state.lastToolStep === null && state.lastToolArrival === null) return true;
  if (state.lastToolStep !== null) {
    if (entry.step > state.lastToolStep) return true;
    if (entry.step < state.lastToolStep) return false;
  }
  if (state.lastToolEventSeq !== null && entry.eventSeq !== Number.MAX_SAFE_INTEGER) {
    return entry.eventSeq > state.lastToolEventSeq;
  }
  if (state.lastToolArrival !== null) {
    return entry.arrivalIndex > state.lastToolArrival;
  }
  return false;
}

export function createBiliReplyForwarder({
  base,
  accessToken = '',
  deliverFn = null,
  timeoutMs = 15_000,
  log = (code) => {
    try { console.warn(`[bili-reply] code=${String(code).replace(/[^A-Z0-9_]/gi, '_')}`); } catch {}
  },
} = {}) {
  const send = typeof deliverFn === 'function'
    ? deliverFn
    : defaultDeliver({ base, accessToken, timeoutMs: Math.max(1000, Number(timeoutMs) || 15_000) });

  const pendingByTurn = new Map();
  const inFlight = new Set();
  let disposed = false;

  function supersedeSession(sessionId, keepKey = '') {
    const sid = String(sessionId ?? '');
    for (const [k, st] of pendingByTurn) {
      if (st.sessionId === sid && k !== keepKey) {
        pendingByTurn.delete(k);
      }
    }
  }

  function bindTurn(sessionId, turn, delivery) {
    if (disposed || turn === undefined || turn === null) return false;
    const sid = String(sessionId ?? '');
    if (!isValidDeliveryBinding(sid, delivery)) return false;
    const key = turnKey(sid, turn);
    supersedeSession(sid, key);
    if (pendingByTurn.has(key)) return true;
    pendingByTurn.set(key, {
      sessionId: sid,
      turn,
      delivery: {
        traceId: String(delivery.traceId),
        chatId: String(delivery.chatId),
        sessionId: sid,
        mid: String(delivery.mid),
        accountMid: String(delivery.accountMid),
        targetMid: String(delivery.targetMid),
      },
      entries: [],
      seenSeqs: new Set(),
      seenMsgIds: new Set(),
      arrivalSeq: 0,
      lastToolStep: null,
      lastToolEventSeq: null,
      lastToolArrival: null,
    });
    return true;
  }

  function recordToolActivity(state, event) {
    const step = Number.isInteger(event?.data?.step) ? event.data.step : null;
    const evSeq = Number.isSafeInteger(event?.seq) ? event.seq : null;
    const arrival = ++state.arrivalSeq;
    if (step !== null && (state.lastToolStep === null || step >= state.lastToolStep)) {
      state.lastToolStep = step;
    }
    if (evSeq !== null && (state.lastToolEventSeq === null || evSeq >= state.lastToolEventSeq)) {
      state.lastToolEventSeq = evSeq;
    }
    state.lastToolArrival = arrival;
  }

  function onSessionEvent(session, event) {
    if (disposed || !session?.id || !event?.type) return;
    const turn = event.data?.turn;
    if (turn === undefined || turn === null) return;
    const key = turnKey(session.id, turn);
    const state = pendingByTurn.get(key);
    if (!state) return;

    if (event.type === 'tool/call' || event.type === 'tool/result') {
      recordToolActivity(state, event);
      return;
    }

    if (event.type === 'assistant/message') {
      if (event.data?.interrupted === true) return;
      const evSeq = Number.isSafeInteger(event.seq) ? event.seq : null;
      if (evSeq !== null) {
        if (state.seenSeqs.has(evSeq)) return;
        state.seenSeqs.add(evSeq);
      }
      const msg = event.data?.message;
      const msgId = typeof msg?.id === 'string' && msg.id ? msg.id : '';
      if (msgId) {
        if (state.seenMsgIds.has(msgId)) return;
        state.seenMsgIds.add(msgId);
      }
      const hasTool = hasToolCallBlock(msg?.content);
      const texts = extractTextBlocks(msg?.content);
      const arrival = ++state.arrivalSeq;
      const step = Number.isInteger(event.data?.step) ? event.data.step : 0;
      const segmentIndex = Number.isInteger(event.data?.segmentIndex)
        ? event.data.segmentIndex
        : Number.isInteger(event.data?.index)
          ? event.data.index
          : 0;
      if (hasTool) {
        if (state.lastToolStep === null || step >= state.lastToolStep) state.lastToolStep = step;
        if (evSeq !== null && (state.lastToolEventSeq === null || evSeq >= state.lastToolEventSeq)) {
          state.lastToolEventSeq = evSeq;
        }
        state.lastToolArrival = arrival;
      }
      if (!texts.length) return;
      state.entries.push({
        step,
        segmentIndex,
        eventSeq: evSeq !== null ? evSeq : Number.MAX_SAFE_INTEGER,
        arrivalIndex: arrival,
        hasToolCall: hasTool,
        texts,
      });
      return;
    }

    if (event.type === 'turn/end') {
      pendingByTurn.delete(key);
      const reasonKind = String(event.data?.reason?.kind || '');
      if (!DELIVERABLE_REASONS.has(reasonKind)) return;
      if (!state.entries.length) return;

      const sorted = [...state.entries].sort(compareEntries);
      const finalEntries = sorted.filter((entry) => isAfterToolActivity(entry, state));
      if (!finalEntries.length) return;

      const segments = [];
      for (let i = 0; i < finalEntries.length; i += 1) {
        for (const text of finalEntries[i].texts) {
          segments.push({ text, msgIndex: i });
        }
      }
      if (!segments.length) return;

      const payload = {
        ...state.delivery,
        segments,
        reasonKind,
      };
      const task = Promise.resolve()
        .then(() => send(payload))
        .then((res) => {
          if (res && res.ok === false) {
            log(res.errorCode || 'DELIVER_FAILED');
          }
        })
        .catch(() => {
          log('FORWARD_ERROR');
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    }
  }

  function onAgentDisposed(sessionId) {
    supersedeSession(sessionId, '');
  }

  async function flush() {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  }

  function dispose() {
    disposed = true;
    pendingByTurn.clear();
  }

  return {
    bindTurn,
    onSessionEvent,
    onAgentDisposed,
    flush,
    dispose,
    get pendingCount() { return pendingByTurn.size; },
  };
}
