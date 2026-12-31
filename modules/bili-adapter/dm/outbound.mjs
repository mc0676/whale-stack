import { DM_CODES } from './constants.mjs';

const DELIVERABLE_REASONS = new Set(['completed', 'max-tokens']);
const BOUNDARY_RESIDUAL_RE = /<\/?user_message(?=$|[\s/>])/i;
const BOUNDARY_META_RE = /^[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding model-visible message:).*\r?\n?/gm;
const BOUNDARY_USER_LINE_RE = /^[ \t]*<\/?user>[ \t]*\r?\n?/gm;
const BOUNDARY_USER_TAIL_RE = /(\S)(<\/user>[ \t]*)$/gm;
const THINK_RESIDUAL_RE = /<\/?(?:think|thinking)(?=$|[\s/>])/i;
const RECALL_TOMBSTONE_RE = /^\[the message was recalled by the sender\]$/i;

function mergeRanges(ranges, len) {
  const clipped = [];
  for (const [rawA, rawB] of ranges) {
    const a = Math.max(0, Math.min(len, rawA));
    const b = Math.max(0, Math.min(len, rawB));
    if (b > a) clipped.push([a, b]);
  }
  if (clipped.length <= 1) return clipped;
  clipped.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged = [clipped[0]];
  for (let i = 1; i < clipped.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = clipped[i];
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
    else merged.push(cur);
  }
  return merged;
}

function findTagRanges(text, openRe, residualBrokenRe) {
  if (typeof text !== 'string' || !text) return [];
  const ranges = [];
  let depth = 0;
  let openStart = 0;
  for (const m of text.matchAll(openRe)) {
    const end = m.index + m[0].length;
    if (m[0].startsWith('</')) {
      if (depth === 0) ranges.push([0, end]);
      else if (--depth === 0) ranges.push([openStart, end]);
    } else if (m[1] === '/') {
      if (depth === 0) ranges.push([m.index, end]);
    } else if (depth++ === 0) {
      openStart = m.index;
    }
  }
  if (depth > 0) ranges.push([openStart, text.length]);
  if (residualBrokenRe) {
    for (const m of text.matchAll(residualBrokenRe)) {
      const idx = m.index;
      if (ranges.some(([a, e]) => a <= idx && idx < e)) continue;
      if (m[0].startsWith('</')) ranges.push([0, text.length]);
      else ranges.push([idx, text.length]);
      break;
    }
  }
  return mergeRanges(ranges, text.length);
}

function findBoundaryRanges(text) {
  const ranges = findTagRanges(
    text,
    /<user_message(?:\s[^>]*?)?(\/?)>|<\/user_message\s*>/gi,
    /<\/?user_message(?=$|[\s/])(?![^>]*>)/gi,
  );
  for (const m of text.matchAll(BOUNDARY_META_RE)) ranges.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(BOUNDARY_USER_LINE_RE)) ranges.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(BOUNDARY_USER_TAIL_RE)) ranges.push([m.index + m[1].length, m.index + m[0].length]);
  return mergeRanges(ranges, text.length);
}

function findThinkRanges(text) {
  return findTagRanges(
    text,
    /<(?:think|thinking)(?:\s[^>]*?)?(\/?)>|<\/(?:think|thinking)\s*>/gi,
    /<\/?(?:think|thinking)(?=$|[\s/])(?![^>]*>)/gi,
  );
}

function stripSegmentsByRanges(segments, findRanges, hasResidual) {
  let cur = segments;
  let anyChanged = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const spans = [];
    let combined = '';
    for (let i = 0; i < cur.length; i += 1) {
      const seg = cur[i];
      if (seg?.type === 'text' && typeof seg.data?.text === 'string') {
        const start = combined.length;
        combined += seg.data.text;
        spans.push({ idx: i, start, end: combined.length });
      }
    }
    const ranges = findRanges(combined);
    if (!ranges.length) break;
    anyChanged = true;
    const next = cur.slice();
    let rCursor = 0;
    for (const sp of spans) {
      while (rCursor < ranges.length && ranges[rCursor][1] <= sp.start) rCursor += 1;
      let out = '';
      let pos = sp.start;
      let j = rCursor;
      while (j < ranges.length && ranges[j][0] < sp.end) {
        const [a, b] = ranges[j];
        if (a > pos) out += combined.slice(pos, a);
        pos = Math.max(pos, b);
        if (b <= sp.end) j += 1;
        else break;
      }
      if (pos < sp.end) out += combined.slice(pos, sp.end);
      if (out !== cur[sp.idx].data.text) {
        next[sp.idx] = { ...cur[sp.idx], data: { ...cur[sp.idx].data, text: out } };
      }
    }
    cur = next.filter((seg) => !(seg?.type === 'text' && !seg.data?.text));
  }
  const finalCombined = cur
    .filter((s) => s?.type === 'text' && typeof s.data?.text === 'string')
    .map((s) => s.data.text)
    .join('');
  if (typeof hasResidual === 'function' && hasResidual(finalCombined)) {
    return { message: [], changed: true };
  }
  return { message: cur, changed: anyChanged };
}

function builtinStripIntrospect(segments) {
  const textOf = (p) => (p?.type === 'text' && typeof p.data?.text === 'string' ? p.data.text : '');
  const text = segments.map(textOf).join('');
  const tag = /[<＜]\s*([/／]?)\s*内\s*省\s*[>＞]/gu;
  const hidden = [];
  let depth = 0;
  let start = 0;
  let body = 0;
  const notes = [];
  for (const m of text.matchAll(tag)) {
    const end = m.index + m[0].length;
    if (!m[1]) {
      if (depth++ === 0) { start = m.index; body = end; }
    } else if (!depth) {
      hidden.push([0, end]);
    } else if (--depth === 0) {
      notes.push(text.slice(body, m.index).trim());
      hidden.push([start, end]);
    }
  }
  if (depth) {
    notes.push(text.slice(body).trim());
    hidden.push([start, text.length]);
  }
  const broken = /[<＜]\s*[/／]?\s*内\s*省(?!\s*[>＞])/u.exec(text);
  if (broken) hidden.push([broken.index, text.length]);
  if (!hidden.length) return { message: segments, introspect: '', changed: false };
  const merged = mergeRanges(hidden, text.length);

  let offset = 0;
  let cursor = 0;
  let until = 0;
  const kept = [];
  for (const p of segments) {
    const s = textOf(p);
    if (!s) continue;
    let value = '';
    for (let i = 0; i < s.length; i += 1, offset += 1) {
      while (cursor < merged.length && merged[cursor][0] <= offset) {
        until = Math.max(until, merged[cursor][1]);
        cursor += 1;
      }
      if (offset >= until) value += s[i];
    }
    if (value) kept.push({ ...p, data: { ...p.data, text: value } });
  }
  const unsafe = /[<＜]\s*[/／]?\s*内\s*省/u.test(kept.map(textOf).join(''));
  return {
    message: unsafe ? [] : kept,
    introspect: notes.filter(Boolean).join('\n'),
    changed: true,
  };
}

function builtinCleanOutbound(segments) {
  return stripSegmentsByRanges(segments, findBoundaryRanges, (s) => BOUNDARY_RESIDUAL_RE.test(s));
}

function builtinSanitizeLeak(segments) {
  const res = stripSegmentsByRanges(segments, findThinkRanges, (s) => THINK_RESIDUAL_RE.test(s));
  const plain = res.message
    .filter((s) => s?.type === 'text' && typeof s.data?.text === 'string')
    .map((s) => s.data.text)
    .join('')
    .trim();
  if (RECALL_TOMBSTONE_RE.test(plain)) {
    return { message: [], changed: true, drop: true, reason: 'recall_placeholder' };
  }
  if (res.changed && !plain) {
    return { message: [], changed: true, drop: true, reason: 'empty_after_think_strip' };
  }
  return { message: res.message, changed: res.changed, drop: false, reason: '' };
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
 * Sanitize final visible Bilibili DM segments with QQ-parity rules:
 * strips `<user_message>` boundary leakage, `<内省>`, `<think>`, recall tombstones, and `...`
 * while preserving normal URLs and intentional newlines.
 */
export function sanitizeDmSegments(rawSegments, externalSanitizers = {}) {
  const normalized = normalizeSegmentsInput(rawSegments);
  if (!normalized.length) {
    return { text: '', introspect: '', drop: true, dropReason: 'empty_message', code: DM_CODES.EMPTY_MESSAGE, changed: false };
  }

  let cur = normalized.map((s) => ({
    type: 'text',
    data: { text: s.text },
    _msgIndex: s.msgIndex,
  }));
  let changed = false;
  let introspect = '';

  const cleanFn = typeof externalSanitizers?.cleanOutboundMessage === 'function'
    ? externalSanitizers.cleanOutboundMessage
    : builtinCleanOutbound;
  const cleaned = cleanFn(cur);
  if (cleaned?.changed) {
    cur = Array.isArray(cleaned.message) ? cleaned.message : [];
    changed = true;
  }

  const introspectFn = typeof externalSanitizers?.stripIntrospect === 'function'
    ? externalSanitizers.stripIntrospect
    : builtinStripIntrospect;
  const ir = introspectFn(cur);
  if (ir?.changed) {
    cur = Array.isArray(ir.message) ? ir.message : [];
    introspect = String(ir.introspect || '').trim();
    changed = true;
  }

  const leakFn = typeof externalSanitizers?.sanitizeOutboundLeak === 'function'
    ? externalSanitizers.sanitizeOutboundLeak
    : builtinSanitizeLeak;
  const leak = leakFn(cur, { chatType: 'bili' });
  if (leak?.changed) {
    cur = Array.isArray(leak.message) ? leak.message : [];
    changed = true;
  }
  if (leak?.drop) {
    const reason = String(leak.reason || 'empty_after_think_strip');
    return {
      text: '',
      introspect,
      drop: true,
      dropReason: reason,
      code: reason === 'recall_placeholder' ? DM_CODES.RECALL_PLACEHOLDER : DM_CODES.EMPTY_AFTER_THINK_STRIP,
      changed: true,
    };
  }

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
    if (introspect) {
      return { text: '', introspect, drop: true, dropReason: 'silent_introspect', code: DM_CODES.SILENT_INTROSPECT, changed };
    }
    if (changed) {
      return { text: '', introspect, drop: true, dropReason: 'empty_after_boundary_strip', code: DM_CODES.EMPTY_AFTER_BOUNDARY_STRIP, changed };
    }
    return { text: '', introspect, drop: true, dropReason: 'empty_message', code: DM_CODES.EMPTY_MESSAGE, changed };
  }
  if (finalText === '...') {
    return { text: '', introspect, drop: true, dropReason: 'tool_placeholder', code: DM_CODES.TOOL_PLACEHOLDER, changed };
  }
  return { text: finalText, introspect, drop: false, dropReason: '', code: DM_CODES.OK, changed };
}

function turnKey(sessionId, turnId) {
  return `${String(sessionId ?? '')}#${String(turnId ?? '')}`;
}

function extractTextBlocks(content) {
  if (typeof content === 'string' && content.length > 0) return [content];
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

/**
 * Host-independent final-reply collector for Bilibili DM turns.
 * Aligns with QQ behavior: zero-tool replies deliver automatically; pre-tool chatter,
 * interrupted segments, duplicates, and aborted/error/disposed turns are dropped.
 */
export function createTurnOutputCollector({
  onDeliver = async () => ({ ok: true }),
  log = () => {},
} = {}) {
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

  function bindTurn(binding) {
    if (disposed || !binding || binding.enabled !== true) return false;
    const sid = String(binding.sessionId || '').trim();
    const tid = String(binding.turnId || '').trim();
    if (!sid || !tid || !binding.conversationId || !binding.inboundMessageId || !binding.accountMid || !binding.targetMid) {
      return false;
    }
    const key = turnKey(sid, tid);
    supersedeSession(sid, key);
    if (pendingByTurn.has(key)) return true;
    pendingByTurn.set(key, {
      sessionId: sid,
      turnId: tid,
      binding: {
        turnId: tid,
        conversationId: String(binding.conversationId),
        sessionId: sid,
        inboundMessageId: String(binding.inboundMessageId),
        accountMid: String(binding.accountMid),
        targetMid: String(binding.targetMid),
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
    const turnId = event.data?.turnId ?? event.data?.turn;
    if (turnId === undefined || turnId === null) return;
    const key = turnKey(session.id, turnId);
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
      const texts = extractTextBlocks(msg?.content ?? event.data?.text);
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
      const reasonKind = String(event.data?.reason?.kind || event.data?.reason || '');
      if (!DELIVERABLE_REASONS.has(reasonKind)) {
        log('turn_not_deliverable', DM_CODES.TURN_NOT_DELIVERABLE);
        return;
      }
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
        ...state.binding,
        segments,
        reasonKind,
      };
      const task = Promise.resolve()
        .then(() => onDeliver(payload))
        .catch(() => {
          log('deliver_forward_error', DM_CODES.UNKNOWN_TRANSPORT_ERROR);
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    }
  }

  function onSessionDisposed(sessionId) {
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
    onSessionDisposed,
    flush,
    dispose,
    get pendingCount() { return pendingByTurn.size; },
  };
}
