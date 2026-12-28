import { conversationIndex } from './conversation-index.mjs';
import { calendarDayKey } from './shared-utils.mjs';

// Match literal topic fragments only. Never extract account identity from text.
function terms(text) {
  const out = new Set();
  const plain = String(text ?? '').replace(/\[[^\]]*\]|https?:\/\/\S+|@\S+/gu, ' ');
  for (const [word] of plain.toLowerCase().matchAll(/[a-z][a-z0-9_+-]+|\p{Script=Han}{2,}/gu)) {
    if (/^[a-z]/.test(word)) out.add(word);
    else for (let i = 1; i < word.length; i++) out.add(word.slice(i - 1, i + 1));
  }
  return out;
}

// Input belongs to one authenticated bot. canRead is supplied by the caller
// for this recipient; no cross-turn cache or fallback to unfiltered history.
export function memoryView(chatId, rows, mid, canRead) {
  if (mid == null || !String(mid) || typeof canRead !== 'function') return null;
  const visible = rows.filter(r => r.chat_type === 'group' && r.chat_id === chatId
    && canRead(r) === true);
  const current = visible.find(r => String(r.message_id) === String(mid));
  if (!current || current.is_bot || !/^[1-9]\d*$/.test(String(current.user_id))) return null;
  const prior = visible.filter(r => r.seq < current.seq);
  const ids = new Set(prior.filter(r => r.message_id != null).map(r => String(r.message_id)));
  const index = conversationIndex(chatId, prior.map(r => r.reply_id != null && !ids.has(String(r.reply_id))
    ? { ...r, reply_id: null } : r));
  const qq = String(current.user_id);
  const parent = current.reply_id == null ? null : index.source(current.reply_id);
  const query = terms(current.raw_text);
  const groups = new Map();
  for (const row of prior) {
    if (row.message_id == null) continue;
    const item = index.source(row.message_id);
    if (!item || row.is_bot || !/^[1-9]\d*$/.test(item.author)) continue;
    if (!groups.has(item.root)) groups.set(item.root, []);
    groups.get(item.root).push(item);
  }
  function rank(excluded = new Set()) {
    const hits = [];
    for (const [root, evidence] of groups) {
      const direct = parent?.root === root;
      const participant = evidence.some(x => x.author === qq);
      let best;
      for (const item of evidence) {
        if (!item.storedText || excluded.has(item.mid) || item.mid === parent?.mid) continue;
        const tokens = terms(item.storedText);
        const common = [...query].filter(t => tokens.has(t));
        const strong = common.length >= 2 || common.some(t => /^[a-z]/.test(t));
        if (!direct && !strong) continue;
        const topic = common.length / Math.max(1, query.size);
        const age = Number(current.ts) - Number(item.time);
        const recent = age >= 0 ? 2 ** (-age / 86400) : 0;
        // Independent recurrence needs separate conversations, unavailable here.
        const route = direct ? 'reply' : participant ? 'participant' : 'topic';
        // A different author must cover most of the query independently.
        const score = direct ? .5 + .3 * topic + .1 * participant + .1 * recent
          : participant ? .3 * topic + .15 + .1 * recent : .5 * topic + .05 * recent;
        if (!direct && score < .45) continue;
        if (!best || score > best.score || (score === best.score && item.seq > best.item.seq))
          best = { root, item, score, direct, topic, participant, recent, route };
      }
      if (best) hits.push(best);
    }
    return hits.sort((a, b) => b.direct - a.direct || b.score - a.score || b.item.seq - a.item.seq);
  }
  function pack(options = {}) {
    if (!options.countTokens || !options.budget) return packEvidence([]);
    return packEvidence(rank(options.excluded), options);
  }
  // Gateway message timestamps use Unix seconds. Calendar boundary is UTC+8.
  const today = conversationIndex(chatId, prior.filter(r => calendarDayKey(r.ts) === calendarDayKey(current.ts))
    .map(r => ({ ...r, reply_id: index.source(r.message_id)?.replyId ?? null })));
  return Object.freeze({ qq, parent, history: index.history, thread: index.thread,
    today: options => today.history(qq, options),
    source: index.source, rank, pack });
}

export function packEvidence(hits, { countTokens, budget = 0 } = {}) {
  const entries = [];
  let text = '', tokens = 0;
  if (typeof countTokens === 'function' && Number.isSafeInteger(budget) && budget > 0) {
    for (const { item } of hits) {
      const line = JSON.stringify({ qq: item.author, text: item.storedText });
      const next = text ? text + '\n' + line : line;
      const cost = countTokens(next);
      if (!Number.isSafeInteger(cost) || cost <= 0 || cost > Math.min(240, budget)) continue;
      text = next;
      tokens = cost;
      entries.push(item.mid);
      if (entries.length === 2) break;
    }
  }
  return { text, tokens, entries };
}
