// One short-lived index per authenticated conversation and bot account.
// Input is already visibility-filtered. Never infer authors or reply IDs from rendered text.
export function conversationIndex(chatId, visibleRows) {
  if (!/^group:[0-9]+$/.test(chatId)) throw new Error('Group scope required');
  const byId = new Map();
  const byAuthor = new Map();
  const byRoot = new Map();
  const rows = [...visibleRows].sort((a, b) => a.seq - b.seq);
  let lastSeq = 0;
  for (const r of rows) {
    if (r.chat_type !== 'group' || r.chat_id !== chatId) throw new Error('Scope mismatch');
    if (!Number.isSafeInteger(r.seq) || r.seq <= lastSeq) throw new Error('Invalid source sequence');
    lastSeq = r.seq;
    const mid = String(r.message_id ?? '');
    if (!mid) continue;
    if (byId.has(mid)) throw new Error('Duplicate message ID');
    const author = String(r.user_id ?? '');
    const replyId = r.reply_id == null ? null : String(r.reply_id);
    const parent = replyId ? byId.get(replyId) : null;
    const root = parent?.root ?? mid;
    const item = Object.freeze({
      seq: r.seq, mid, author, time: r.ts, root, replyId,
      replyAuthor: parent?.author ?? null,
      // A historical bridge row is a text projection, not a raw OneBot event.
      storedText: r.raw_text, hasReplyMetadata: Object.hasOwn(r, 'reply_id'),
    });
    byId.set(mid, item);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(item);
    if (!r.is_bot && /^[1-9][0-9]*$/.test(author)) {
      if (!byAuthor.has(author)) byAuthor.set(author, []);
      byAuthor.get(author).push(item);
    }
  }

  function page(items = [], { before = Infinity, limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Invalid page size');
    const eligible = items.filter(x => x.seq < before);
    const entries = eligible.slice(-limit);
    return { total: items.length, entries, nextBefore: eligible.length > limit ? entries[0].seq : null };
  }
  return Object.freeze({
    // Use only evidence preceding this occurrence, even in retrospective replay.
    speakerBefore(mid) {
      const current = byId.get(String(mid));
      if (!current) return null;
      const prior = (byAuthor.get(current.author) ?? []).filter(x => x.seq < current.seq);
      return { qq: current.author, previousCount: prior.length, last: prior.at(-1) ?? null };
    },
    history(qq, options) { return page(byAuthor.get(String(qq)), options); },
    thread(mid, options) { return page(byRoot.get(byId.get(String(mid))?.root), options); },
    source(mid) { return byId.get(String(mid)) ?? null; },
  });
}
