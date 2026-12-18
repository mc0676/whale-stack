import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { formatSpeaker } from './turn-context.mjs';

const CHAT_RE = /^(?:(?:group|private):[1-9][0-9]*|bili:(?:owner|chat|public|comment|live|peer:[1-9][0-9]*))$/;
const QQ_RE = /^[1-9][0-9]{3,19}$/;

function atom(value) {
  return String(value ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim();
}

export function formatRecentLines(rows, { botQQ = '', withTime = false, mediaByMid = new Map() } = {}) {
  const bot = /^[1-9]\d*$/.test(String(botQQ ?? '')) ? String(botQQ) : '';
  return rows.map((r) => {
    const uid = /^[1-9]\d*$/.test(String(r.user_id ?? '')) ? String(r.user_id) : '';
    const isBot = Boolean(r.is_bot);
    const speaker = formatSpeaker({ title: r.title, nick: r.nick, qq: uid || (isBot ? bot : ''), isBot });
    const content = atom(r.text_summary || r.raw_text);
    const refs = r.message_id ? (mediaByMid.get(String(r.message_id)) || []) : [];
    const mediaTags = refs.map((ref) => {
      const livePath = ref.local_path && fs.existsSync(ref.local_path) ? ref.local_path : '';
      const sum = atom(ref.summary);
      if (sum && livePath) return `[图:${sum}|${livePath}]`;
      if (livePath) return `[图:${livePath}]`;
      if (sum) return `[图:${sum}]`;
      return '';
    }).filter(Boolean).join(' ');
    const fullContent = mediaTags ? `${content} ${mediaTags}` : content;
    const prefix = withTime
      ? `${new Date((Number(r.ts) || 0) * 1000 + 28800_000).toISOString().slice(11, 16)} `
      : '';
    return `${prefix}${speaker}：${fullContent}`;
  });
}

export function fetchRecentMessages(db, { chatId, limit = 30, beforeSeq = 0, qq = '', botQQ = '', withTime = false, groupName = '' } = {}) {
  const scope = String(chatId ?? '');
  if (!CHAT_RE.test(scope)) {
    throw new Error('invalid chatId');
  }
  const n = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 30));
  const cursor = Number.isFinite(Number(beforeSeq)) && Number(beforeSeq) > 0 ? Math.trunc(Number(beforeSeq)) : 0;
  const filterQQ = String(qq ?? '').trim();
  if (filterQQ && !QQ_RE.test(filterQQ)) {
    throw new Error('invalid qq');
  }

  const clauses = ['chat_id = ?'];
  const params = [scope];
  if (cursor > 0) {
    clauses.push('seq < ?');
    params.push(cursor);
  }
  if (filterQQ) {
    clauses.push('CAST(user_id AS TEXT) = ?');
    params.push(filterQQ);
  }
  params.push(n);

  const hasTitle = db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'title');
  const titleSel = hasTitle ? 'title' : "'' AS title";
  const rawRows = db.prepare(`
    SELECT seq, user_id, nick, ${titleSel}, is_bot, message_id, ts, text_summary, raw_text
    FROM messages
    WHERE ${clauses.join(' AND ')}
    ORDER BY seq DESC
    LIMIT ?
  `).all(...params);

  const rows = rawRows.reverse();
  const mediaByMid = new Map();
  const hasMediaTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_refs'").get();
  if (hasMediaTable && rows.length) {
    const mids = [...new Set(rows.map((r) => String(r.message_id || '')).filter(Boolean))];
    if (mids.length) {
      const qs = mids.map(() => '?').join(',');
      const refs = db.prepare(`SELECT message_id, local_path, summary FROM media_refs WHERE chat_id = ? AND message_id IN (${qs}) ORDER BY id ASC`).all(scope, ...mids);
      for (const ref of refs) {
        const key = String(ref.message_id);
        if (!mediaByMid.has(key)) mediaByMid.set(key, []);
        mediaByMid.get(key).push(ref);
      }
    }
  }
  const lines = formatRecentLines(rows, { botQQ, withTime, mediaByMid });
  const firstSeq = rows.length ? Number(rows[0].seq) : null;
  const lastSeq = rows.length ? Number(rows[rows.length - 1].seq) : null;
  const cleanGroup = atom(groupName).slice(0, 48);
  const scopeLabel = cleanGroup ? `${cleanGroup}(${scope})` : scope;
  const header = rows.length
    ? `[近期聊天记录] ${scopeLabel} · 共 ${rows.length} 条（seq ${firstSeq}–${lastSeq}，继续往前传 beforeSeq=${firstSeq}）：`
    : `[近期聊天记录] ${scopeLabel} · 无更早记录`;
  return {
    chatId: scope,
    count: rows.length,
    firstSeq,
    lastSeq,
    text: rows.length ? `${header}\n${lines.join('\n')}` : header,
    rows,
  };
}

function parseCliArgs(argv) {
  const out = { limit: 30, beforeSeq: 0, qq: '', chatId: '', dbPath: '', withTime: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--chat' || a === '-c') out.chatId = argv[++i] || '';
    else if (a === '--limit' || a === '-n') out.limit = Number(argv[++i] || 30);
    else if (a === '--before-seq' || a === '--before') out.beforeSeq = Number(argv[++i] || 0);
    else if (a === '--qq') out.qq = argv[++i] || '';
    else if (a === '--db') out.dbPath = argv[++i] || '';
    else if (a === '--with-time') out.withTime = true;
    else if (a === '--json') out.json = true;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!CHAT_RE.test(opts.chatId)) {
    console.error('用法: node fetch-recent.mjs --chat <group:ID|private:QQ> [--limit 30] [--before-seq N] [--qq QQ] [--with-time] [--json] [--db path]');
    process.exit(2);
  }
  const dbFile = opts.dbPath || process.env.WHALE_GATEWAY_DB || '/root/whale-gateway/data/gateway.db';
  const db = new DatabaseSync(dbFile, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60');
  try {
    const res = fetchRecentMessages(db, opts);
    if (opts.json) {
      const { rows: _omit, ...summary } = res;
      console.log(JSON.stringify(summary));
    } else {
      console.log(res.text);
    }
  } finally {
    db.close();
  }
}
