import crypto from 'node:crypto';
import { logicalDayKey, logicalDayStart, isCommandText } from './shared-utils.mjs';
import { sanitizeSyncText } from './window-sync.mjs';

export { logicalDayKey as dayKeyOf };

const bytes = (s) => Buffer.byteLength(String(s || ''), 'utf8');

const NUMERIC_QQ_RE = /^[1-9]\d{3,19}$/;

function primaryOwnerOf(ownerQQs = []) {
  for (const raw of Array.isArray(ownerQQs) ? ownerQQs : []) {
    const q = String(raw ?? '').trim();
    if (NUMERIC_QQ_RE.test(q)) return q;
  }
  return '';
}

function bigrams(str) {
  const s = String(str || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function similarTopic(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return false;
  if (sa.includes(sb) || sb.includes(sa)) return true;
  const ga = bigrams(sa);
  const gb = bigrams(sb);
  if (!ga.size || !gb.size) return false;
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter++;
  return inter / Math.min(ga.size, gb.size) >= 0.6;
}

function clipText(str, maxChars) {
  const s = String(str || '').replace(/\s+/g, ' ').trim();
  return s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
}

// 凌晨 04:00 CST 日切键，统一自 shared-utils.mjs
const dayKeyOf = logicalDayKey;

export function parseDigestJson(out) {
  if (out?.json && typeof out.json === 'object') return out.json;
  const raw = String(out?.content || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const extractField = (key) => {
      const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`, 's'));
      if (!m) return '';
      return m[1]
        .replace(/\\$/, '')
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .trim();
    };
    const extractArr = (key) => {
      const m = raw.match(new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`, 's'));
      if (!m) return [];
      const items = [];
      for (const sm of m[1].matchAll(/"((?:\\.|[^"\\])*)"/g)) {
        const val = sm[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
        if (val) items.push(val);
      }
      return items;
    };
    const summary = extractField('summary');
    const publicSummary = extractField('publicSummary');
    const newLoops = extractArr('newLoops').slice(0, 2);
    const closeIds = extractArr('closeIds');
    return summary ? { summary, publicSummary, newLoops, closeIds } : null;
  }
}

function chatTypeOf(chatId) {
  if (String(chatId).startsWith('group:')) return 'group';
  if (String(chatId).startsWith('bili:')) return 'bili';
  return 'private';
}

function fmtHHMM(tsSec) {
  return new Date((Number(tsSec) + 28800) * 1000).toISOString().slice(11, 16);
}

export class DayDigest {
  constructor(store, { runLlm = null, labelOf = null, logger = null, botQQ = '' } = {}) {
    this.db = store.db;
    this.runLlm = runLlm;
    this.labelOf = labelOf;
    this.logger = logger;
    this.botQQ = String(botQQ || '');
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.queued = new Set();
    this.lastPrunedDay = null;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS day_digests (
        day_key INTEGER NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        public_summary TEXT NOT NULL DEFAULT '',
        last_seq INTEGER NOT NULL DEFAULT 0,
        msg_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day_key, chat_id)
      );
      CREATE TABLE IF NOT EXISTS day_digest_seen (
        sid TEXT NOT NULL,
        day_key INTEGER NOT NULL,
        chat_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (sid, day_key, chat_id)
      );
      CREATE TABLE IF NOT EXISTS open_loops (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        mentioned_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_open_loops_chat_status ON open_loops(chat_id, status, expires_at);
    `);
  }

  prune(nowSec = Math.floor(Date.now() / 1000)) {
    const dk = dayKeyOf(nowSec);
    if (this.lastPrunedDay === dk) return;
    this.db.prepare('DELETE FROM day_digests WHERE day_key < ?').run(dk - 2);
    this.db.prepare('DELETE FROM day_digest_seen WHERE day_key < ?').run(dk - 2);
    this.db.prepare('DELETE FROM open_loops WHERE expires_at < ?').run((nowSec - 7 * 86400) * 1000);
    this.lastPrunedDay = dk;
  }

  resolveLabel(chatId) {
    const raw = String(this.labelOf?.(chatId) || '').trim();
    if (raw) return raw.slice(0, 32);
    if (chatId.startsWith('private:')) {
      const row = this.db.prepare(
        "SELECT nick FROM messages WHERE chat_id=? AND is_bot=0 AND nick IS NOT NULL AND nick<>'' ORDER BY seq DESC LIMIT 1"
      ).get(chatId);
      if (row?.nick) return String(row.nick).slice(0, 32);
      return chatId.slice(8);
    }
    if (chatId === 'bili:owner' || chatId === 'bili:chat') return '开发者私信';
    return chatId.replace(/^group:/, '群');
  }

  upsertDigest({ dayKey, chatId, chatType, label, summary, publicSummary, lastSeq, msgCount, updatedAt }) {
    this.db.prepare(`
      INSERT INTO day_digests (day_key, chat_id, chat_type, label, summary, public_summary, last_seq, msg_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day_key, chat_id) DO UPDATE SET
        chat_type = excluded.chat_type,
        label = excluded.label,
        summary = excluded.summary,
        public_summary = excluded.public_summary,
        last_seq = excluded.last_seq,
        msg_count = excluded.msg_count,
        updated_at = excluded.updated_at
    `).run(
      dayKey,
      String(chatId),
      String(chatType || chatTypeOf(chatId)),
      String(label || ''),
      String(summary || ''),
      String(publicSummary || ''),
      Number(lastSeq) || 0,
      Number(msgCount) || 0,
      Number(updatedAt) || Date.now()
    );
  }

  listToday(now = Date.now()) {
    const nowSec = Math.floor(now / 1000);
    this.prune(nowSec);
    return this.db.prepare('SELECT * FROM day_digests WHERE day_key = ? ORDER BY updated_at DESC').all(dayKeyOf(nowSec));
  }

  listRecent(now = Date.now(), days = 3) {
    const nowSec = Math.floor(now / 1000);
    this.prune(nowSec);
    const dk = dayKeyOf(nowSec);
    const minDay = dk - Math.max(0, Number(days) - 1);
    return this.db.prepare('SELECT * FROM day_digests WHERE day_key >= ? ORDER BY day_key DESC, updated_at DESC').all(minDay);
  }

  listOpenLoops(chatId = '', now = Date.now()) {
    if (chatId) {
      return this.db.prepare(
        "SELECT * FROM open_loops WHERE chat_id = ? AND status = 'open' AND expires_at > ? ORDER BY updated_at DESC"
      ).all(String(chatId), Number(now));
    }
    return this.db.prepare(
      "SELECT * FROM open_loops WHERE status = 'open' AND expires_at > ? ORDER BY updated_at DESC"
    ).all(Number(now));
  }

  applyLoops(chatId, { newLoops = [], closeIds = [] } = {}, now = Date.now()) {
    const cid = String(chatId || '');
    if (!cid) return;
    const closeStmt = this.db.prepare("UPDATE open_loops SET status = 'done', updated_at = ? WHERE id = ? AND chat_id = ? AND status = 'open'");
    for (const rawId of (Array.isArray(closeIds) ? closeIds : [])) {
      const id = String(rawId || '').trim();
      if (id) closeStmt.run(now, id, cid);
    }
    const active = this.db.prepare(
      "SELECT * FROM open_loops WHERE chat_id = ? AND status = 'open' AND expires_at > ? ORDER BY updated_at DESC"
    ).all(cid, now);
    const expiresAt = now + 48 * 3600_000;
    for (const rawTopic of (Array.isArray(newLoops) ? newLoops : []).slice(0, 2)) {
      const topic = clipText(rawTopic, 24);
      if (topic.length < 2) continue;
      const dup = active.find((lp) => similarTopic(lp.topic, topic));
      if (dup) {
        this.db.prepare('UPDATE open_loops SET updated_at = ?, expires_at = ? WHERE id = ?').run(now, expiresAt, dup.id);
        dup.updated_at = now;
        continue;
      }
      const id = 'lp-' + crypto.randomUUID().slice(0, 8);
      this.db.prepare(
        "INSERT INTO open_loops (id, chat_id, topic, status, created_at, expires_at, updated_at, mentioned_count) VALUES (?, ?, ?, 'open', ?, ?, ?, 0)"
      ).run(id, cid, topic, now, expiresAt, now);
      active.unshift({ id, chat_id: cid, topic, status: 'open', updated_at: now });
    }
    if (active.length > 3) {
      active.sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
      const dropStmt = this.db.prepare("UPDATE open_loops SET status = 'dropped', updated_at = ? WHERE id = ? AND chat_id = ?");
      for (const extra of active.slice(3)) {
        dropStmt.run(now, extra.id, cid);
      }
    }
  }

  async refreshChat(chatId, { now = Date.now(), force = false } = {}) {
    if (!this.runLlm || !chatId) return { ok: false, skipped: 'disabled' };
    const nowSec = Math.floor(now / 1000);
    const dk = dayKeyOf(nowSec);
    const dayStartSec = logicalDayStart(dk);
    this.prune(nowSec);

    const prev = this.db.prepare('SELECT * FROM day_digests WHERE day_key = ? AND chat_id = ?').get(dk, chatId);
    const sinceSeq = prev?.last_seq || 0;
    const hasRevoked = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='whale_revoked'").get());
    const hasWindowTurns = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='whale_window_turns'").get());
    const extraFilters = [
      hasRevoked ? 'AND NOT EXISTS (SELECT 1 FROM whale_revoked rv WHERE rv.scope = m.chat_id AND rv.mid = m.message_id)' : '',
      hasWindowTurns ? 'AND (m.is_bot = 0 OR NOT EXISTS (SELECT 1 FROM whale_window_turns wt WHERE wt.chat_id = m.chat_id AND wt.seq = m.seq AND wt.confirmed = 0))' : '',
    ].filter(Boolean).join(' ');
    const rawRows = prev
      ? this.db.prepare(
        `SELECT m.seq, m.ts, m.user_id, m.nick, m.is_bot, m.raw_text FROM messages m WHERE m.chat_id = ? AND m.ts >= ? AND m.seq > ? ${extraFilters} ORDER BY m.seq ASC LIMIT 80`
      ).all(chatId, dayStartSec, sinceSeq)
      : this.db.prepare(
        `SELECT m.seq, m.ts, m.user_id, m.nick, m.is_bot, m.raw_text FROM messages m WHERE m.chat_id = ? AND m.ts >= ? ${extraFilters} ORDER BY m.seq DESC LIMIT 80`
      ).all(chatId, dayStartSec).reverse();
    const rows = rawRows
      .map((r) => ({ ...r, clean_text: sanitizeSyncText(r.raw_text) }))
      .filter((r) => r.clean_text && !isCommandText(r.raw_text));
    if (!rows.length) return { ok: true, skipped: 'no-new', chatId };

    if (!force) {
      const hasBot = rows.some((r) => Number(r.is_bot) === 1);
      if (!hasBot && rows.length < 6) return { ok: true, skipped: 'idle-chatter', chatId };
      if (prev && rows.length < 4 && !(hasBot && now - Number(prev.updated_at) >= 120_000)) {
        return { ok: true, skipped: 'throttled', chatId };
      }
    }

    const selectedRows = [];
    let totalChars = 0;
    const charBudget = prev ? 3200 : 2600;
    const ordered = prev ? rows : [...rows].reverse();
    for (const r of ordered) {
      const who = Number(r.is_bot) === 1 ? '我' : (String(r.nick || '').trim() || String(r.user_id || '对方'));
      const txt = r.clean_text.slice(0, 160);
      const line = `[${fmtHHMM(r.ts)} ${who}] ${txt}`;
      if (totalChars + line.length > charBudget) break;
      selectedRows.push({ row: r, line });
      totalChars += line.length + 1;
    }
    if (!prev) selectedRows.reverse();
    const lines = selectedRows.map((x) => x.line);
    if (!lines.length) return { ok: true, skipped: 'empty-lines', chatId };

    const chatType = chatTypeOf(chatId);
    const label = this.resolveLabel(chatId);
    const activeLoops = this.db.prepare(
      "SELECT id, topic FROM open_loops WHERE chat_id = ? AND status = 'open' AND expires_at > ? ORDER BY updated_at DESC LIMIT 3"
    ).all(chatId, now);
    const prompt = [
      '你是会话今日便签整理器，只输出严格 JSON：{"summary":"...","publicSummary":"...","newLoops":[],"closeIds":[]}，禁止输出多余文字。',
      '规则：',
      '1. summary（不超过110字）：把【已有今日便签】与【新增对话】自然合并成简练的今日脉络，保留关键事件、涉及人物昵称、明确结论或约定和具体细节；跳过纯水话、表情刷屏与指令；严禁编造。对话行里标为“我”的是你本人，总结时保持第一人称“我”或自然省略主语，绝不可把“我”改写成“对方”；其他参与者一律用其昵称，仅在对方无昵称时才称“对方”，不要自行猜测性别改写为“她/他”。',
      '2. publicSummary（不超过55字，若全为私密事可为空串""）：供其他群聊/他人作模糊背景参考的脱敏版本。严禁出现手机号、住址、真实姓名、密钥/密码/Token、账号资金、隐私细节、感情/身体隐私或别人嘱咐保密的话；只保留可自然聊起的非私密话题。',
      '3. newLoops（最多2条字符串，每条不超过24字）：仅记录明确未完且值得后续自然惦记的具体事项/约定/悬念，水话或已完成的绝不写；没有则输出[]。',
      '4. closeIds（字符串数组）：若新增对话表明 activeLoops 中某条已完成、已取消或不再相关，输出其 id 关闭；没有则输出[]。',
      JSON.stringify({
        chatId,
        chatType,
        label,
        prevSummary: prev?.summary || '',
        activeLoops,
        newLines: lines,
      }),
    ].join('\n');

    const out = await this.runLlm({
      prompt,
      jsonMode: true,
      maxTokens: 260,
      retry: 2,
      timeout: 15,
    }, { origin: 'day_digest', turnId: `digest-${chatId}-${now}`, chatId });

    const parsed = out?.ok ? parseDigestJson(out) : null;
    if (!out?.ok || !parsed) {
      return { ok: false, error: out?.err || out?.parseError || 'llm-failed', chatId };
    }

    const summary = String(parsed.summary || prev?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 360);
    const publicSummary = String(parsed.publicSummary || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!summary) return { ok: true, skipped: 'empty-summary', chatId };

    const maxSeq = selectedRows[selectedRows.length - 1].row.seq;
    const msgCount = (prev?.msg_count || 0) + selectedRows.length;
    this.upsertDigest({
      dayKey: dk,
      chatId,
      chatType,
      label,
      summary,
      publicSummary,
      lastSeq: maxSeq,
      msgCount,
      updatedAt: now,
    });
    this.applyLoops(chatId, {
      newLoops: Array.isArray(parsed.newLoops) ? parsed.newLoops : [],
      closeIds: Array.isArray(parsed.closeIds) ? parsed.closeIds : [],
    }, now);
    return { ok: true, updated: true, chatId, label, msgCount, lastSeq: maxSeq };
  }

  schedule(chatId, opts = {}) {
    if (!this.runLlm || !chatId || this.queued.has(chatId)) return;
    this.queued.add(chatId);
    this.queue = this.queue
      .catch(() => {})
      .then(async () => {
        this.queued.delete(chatId);
        return this.refreshChat(chatId, opts);
      })
      .catch((e) => {
        this.logger?.warn?.(`dayDigest refresh failed (${chatId}): ${e.message}`);
      });
  }

  async warmToday({ now = Date.now(), force = false } = {}) {
    if (!this.runLlm) return { ok: false, error: 'llm disabled', results: [] };
    const nowSec = Math.floor(now / 1000);
    const dk = dayKeyOf(nowSec);
    const dayStartSec = logicalDayStart(dk);
    this.prune(nowSec);

    const chats = this.db.prepare(
      'SELECT chat_id, MAX(seq) AS max_seq FROM messages WHERE ts >= ? GROUP BY chat_id HAVING SUM(is_bot) > 0 ORDER BY max_seq DESC'
    ).all(dayStartSec);

    const results = [];
    for (const c of chats) {
      const r = await this.refreshChat(c.chat_id, { now, force });
      results.push(r);
    }
    return { ok: true, dayKey: dk, count: results.length, results };
  }

  selectForTurn({ chatId, sid, fresh = false, now = Date.now(), ownerQQs = [], maxBytes = 1200, skipOwnTodaySummary = false, allowUpdatedOwnSummary = false } = {}) {
    if (!chatId || !sid) return { text: '', items: [], bytes: 0, yesterdayCount: 0, openLoopCount: 0 };
    const nowSec = Math.floor(now / 1000);
    const dk = dayKeyOf(nowSec);
    this.prune(nowSec);

    const rows = this.db.prepare(
      'SELECT * FROM day_digests WHERE day_key BETWEEN ? AND ? ORDER BY day_key DESC, updated_at DESC'
    ).all(dk - 2, dk);
    const seenRows = this.db.prepare(
      'SELECT day_key, chat_id, updated_at FROM day_digest_seen WHERE sid = ? AND day_key BETWEEN ? AND ?'
    ).all(sid, dk - 2, dk);
    const seen = new Map(seenRows.map((r) => [`${r.day_key}|${r.chat_id}`, Number(r.updated_at)]));

    const ownerSet = new Set((ownerQQs || []).map(String).filter(Boolean));
    const primaryOwner = primaryOwnerOf(ownerQQs);
    const isOwnerPrivChat = (cid) => cid === 'bili:owner'
      || cid === 'bili:chat'
      || (Boolean(primaryOwner) && cid === `private:${primaryOwner}`);
    const isSecondaryChat = (cid) => {
      const s = String(cid || '');
      if (!s.startsWith('private:')) return false;
      const qq = s.slice(8);
      return ownerSet.has(qq) && qq !== primaryOwner;
    };
    const isOwnerPriv = isOwnerPrivChat(chatId);
    const isSecondary = isSecondaryChat(chatId);
    const isGroup = chatId.startsWith('group:');

    const candidates = [];
    for (const r of rows) {
      const rDay = Number(r.day_key);
      const seenKey = `${rDay}|${r.chat_id}`;
      const label = r.label || r.chat_id;

      if (rDay === dk - 1) {
        // 昨日便签：仅新窗口注入且严格同域（私聊昨日不入群，群与群隔离）
        if (!fresh || seen.has(seenKey)) continue;
        let yText = '';
        let yTag = '';
        if (isGroup) {
          if (r.chat_id !== chatId) continue;
          yText = clipText(r.summary, 120);
          yTag = '[本群·昨日]';
        } else if (isOwnerPriv) {
          if (r.chat_id === chatId) {
            yText = clipText(r.summary, 120);
            yTag = '[本私聊·昨日]';
          } else if (isOwnerPrivChat(r.chat_id)) {
            yText = clipText(r.summary, 120);
            yTag = r.chat_type === 'bili' ? '[B站·昨日]' : '[私聊·昨日]';
          } else continue;
        } else {
          if (r.chat_id !== chatId) continue;
          yText = clipText(r.summary, 120);
          yTag = '[本私聊·昨日]';
        }
        if (!yText) continue;
        candidates.push({
          dayKey: rDay,
          chatId: r.chat_id,
          loopId: null,
          updatedAt: Number(r.updated_at),
          priority: 1.5,
          kind: 'yesterday',
          hasPrivacyOverlay: false,
          line: `${yTag} ${yText}`,
        });
        continue;
      }

      if (rDay !== dk) continue;
      // 群与群之间严格隔离
      if (isGroup && r.chat_type === 'group' && r.chat_id !== chatId) continue;
      // 跨窗口增量已完整覆盖本私聊未读原文时，跳过本会话当日重复摘要
      if (skipOwnTodaySummary && r.chat_id === chatId) continue;
      // 非新窗口里不再重复塞入本对话已经见过的同源摘要（预算溢出时可由调用方显式允许更新后的摘要）
      if (!fresh && r.chat_id === chatId && seen.has(seenKey) && !allowUpdatedOwnSummary) continue;
      // 非新窗口仅注入本窗口还没见过的新增/更新便签
      if (!fresh && (seen.get(seenKey) || 0) >= Number(r.updated_at)) continue;

      let text = '';
      let priority = 3;
      let tag = '';
      let hasPrivacyOverlay = false;

      if (isOwnerPriv) {
        text = String(r.summary || '').trim();
        const isSelfOwner = isOwnerPrivChat(r.chat_id);
        priority = r.chat_id === chatId ? 0 : isSelfOwner ? 1 : r.chat_type !== 'group' ? 2 : 3;
        tag = r.chat_id === chatId
          ? '[本私聊]'
          : r.chat_type === 'group'
            ? `[群·${label}]`
            : r.chat_type === 'bili'
              ? `[B站·${label}]`
              : `[私聊·${label}]`;
      } else if (isGroup) {
        if (r.chat_id === chatId) {
          text = String(r.summary || '').trim();
          priority = 0;
          tag = '[本群]';
        } else {
          text = String(r.public_summary || '').trim();
          priority = 1;
          tag = '[私聊概览·群内勿提隐私]';
          hasPrivacyOverlay = true;
        }
      } else {
        if (isSecondary && (isOwnerPrivChat(r.chat_id) || (isSecondaryChat(r.chat_id) && r.chat_id !== chatId))) continue;
        if (r.chat_id === chatId) {
          text = String(r.summary || '').trim();
          priority = 0;
          tag = '[本私聊]';
        } else if (r.chat_type === 'group') {
          text = String(r.public_summary || r.summary || '').trim();
          priority = 1;
          tag = `[群·${label}]`;
        } else {
          text = String(r.public_summary || '').trim();
          priority = 2;
          tag = '[其他对话概览·勿提隐私]';
          hasPrivacyOverlay = true;
        }
      }

      if (!text) continue;
      candidates.push({
        dayKey: rDay,
        chatId: r.chat_id,
        loopId: null,
        updatedAt: Number(r.updated_at),
        priority,
        kind: 'today',
        hasPrivacyOverlay,
        line: `${tag} ${text}`,
      });
    }

    // 同域未完事项（openLoops）：最多 2 条、mentioned_count < 2、本窗口未注入过
    const domains = isOwnerPriv
      ? ['bili:owner', 'bili:chat', ...(primaryOwner ? [`private:${primaryOwner}`] : [])]
      : [chatId];
    const allOpen = this.db.prepare(
      `SELECT * FROM open_loops WHERE chat_id IN (${domains.map(() => '?').join(',')})
       AND status = 'open' AND expires_at > ? AND mentioned_count < 2 ORDER BY updated_at DESC, id DESC`
    ).all(...domains, now);
    let addedLoops = 0;
    for (const lp of allOpen) {
      if (addedLoops >= 2) break;
      const sameDomain = lp.chat_id === chatId || (isOwnerPriv && isOwnerPrivChat(lp.chat_id));
      if (!sameDomain) continue;
      const loopKey = `loop:${lp.id}`;
      if (seen.has(`${dk}|${loopKey}`)) continue;
      candidates.push({
        dayKey: dk,
        chatId: loopKey,
        loopId: lp.id,
        updatedAt: Number(lp.updated_at),
        priority: 0.5,
        kind: 'loop',
        hasPrivacyOverlay: false,
        line: `[未完事项] ${lp.topic}`,
      });
      addedLoops++;
    }

    if (!candidates.length) return { text: '', items: [], bytes: 0, yesterdayCount: 0, openLoopCount: 0 };
    candidates.sort((a, b) => a.priority - b.priority || b.dayKey - a.dayKey || b.updatedAt - a.updatedAt);

    const hasPrivHint = candidates.some((c) => c.hasPrivacyOverlay);
    const plainHeader = '[今日便签]';
    const privHeader = '[今日便签]（跨对话概览仅作背景参考，严禁泄露他人私人信息）';
    const reserveHeader = hasPrivHint ? privHeader : plainHeader;
    const cap = Math.max(0, Number(maxBytes) || 0);
    if (cap <= bytes(plainHeader) + 32) return { text: '', items: [], bytes: 0, yesterdayCount: 0, openLoopCount: 0 };

    let used = bytes(reserveHeader);
    const picked = [];
    for (const c of candidates) {
      const n = bytes(c.line) + 1;
      if (used + n <= cap) {
        picked.push(c);
        used += n;
      }
    }
    if (!picked.length) return { text: '', items: [], bytes: 0, yesterdayCount: 0, openLoopCount: 0 };

    const header = picked.some((p) => p.hasPrivacyOverlay) ? privHeader : plainHeader;
    const fullText = [header, ...picked.map((p) => p.line)].join('\n');
    return {
      text: fullText,
      items: picked.map((p) => ({ dayKey: p.dayKey, chatId: p.chatId, updatedAt: p.updatedAt, loopId: p.loopId })),
      bytes: bytes(fullText),
      yesterdayCount: picked.filter((p) => p.kind === 'yesterday').length,
      openLoopCount: picked.filter((p) => p.kind === 'loop').length,
    };
  }

  stage(traceId, sid, dayKey, items = []) {
    if (!traceId || !sid || !Array.isArray(items) || !items.length) return;
    this.pending.set(traceId, { sid, dayKey, items });
    if (this.pending.size > 128) this.pending.delete(this.pending.keys().next().value);
  }

  ack(traceId) {
    const p = this.pending.get(traceId);
    if (!p) return;
    const stmt = this.db.prepare(
      'INSERT INTO day_digest_seen (sid, day_key, chat_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(sid, day_key, chat_id) DO UPDATE SET updated_at = excluded.updated_at'
    );
    const bumpLoop = this.db.prepare('UPDATE open_loops SET mentioned_count = mentioned_count + 1, updated_at = ? WHERE id = ?');
    const now = Date.now();
    for (const item of p.items) {
      stmt.run(p.sid, item.dayKey ?? p.dayKey, item.chatId, item.updatedAt);
      if (item.loopId) bumpLoop.run(now, item.loopId);
    }
    this.pending.delete(traceId);
  }
}
