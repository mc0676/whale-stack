/**
 * Hardened read-only SQLite adapter for offline anonymized memory auditing.
 * NEVER selects content, context, raw_text, text_summary, recall text body, receipt tokens,
 * nick, title, summary, topic, author, user_id, privacy terms, or console turn bodies.
 * Missing tables/columns and open failures are explicitly recorded as unknown without echoing host paths.
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { anonymizeId, anonymizeRef, anonymizeScope } from './anonymize.mjs';
import { classifySkipReason } from './sanitize.mjs';

function classifyOpenError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  if (code === 'ENOENT' || msg.includes('no such file') || msg.includes('unable to open database file')) {
    return 'missing';
  }
  if (code === 'EACCES' || code === 'EPERM' || msg.includes('permission denied') || msg.includes('readonly')) {
    return 'permission_denied';
  }
  return 'unreadable';
}

function safeOpenReadOnly(dbPath, role, caps) {
  if (!dbPath) {
    caps.databases[role] = 'not_provided';
    return null;
  }
  try {
    fs.accessSync(dbPath, fs.constants.R_OK);
  } catch (err) {
    caps.databases[role] = classifyOpenError(err);
    return null;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;');
    // Force a tiny read so non-SQLite/corrupted files fail immediately here
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1").all();
    caps.databases[role] = 'open_ro';
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    caps.databases[role] = classifyOpenError(err);
    return null;
  }
}

function listTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  return new Set(rows.map((r) => String(r.name)));
}

function listColumns(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((r) => String(r.name)));
}

function listIndexes(db, table) {
  try {
    const rows = db.prepare(`PRAGMA index_list(${table})`).all();
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function markTable(caps, role, table, present) {
  const key = `${role}.${table}`;
  caps.tables[key] = present ? 'present' : 'missing_table';
  if (!present) caps.missingTables.push(key);
}

function extractEvidenceMeta(payloadStr, defaultDomain, opts, salt) {
  if (!payloadStr) return [];
  try {
    const obj = JSON.parse(payloadStr);
    const list = Array.isArray(obj?.evidence) ? obj.evidence : [];
    return list.map((ev) => ({
      domain: anonymizeScope(ev?.scope || ev?.chat_id || defaultDomain, opts),
      mid: ev?.mid !== undefined && ev?.mid !== null && String(ev.mid) !== ''
        ? anonymizeId(ev.mid, 'mid', salt)
        : '',
      seq: ev?.seq !== undefined && ev?.seq !== null ? Number(ev.seq) : null,
      ts: ev?.ts ?? ev?.stamp ?? null,
      legacy: ev?.legacy !== undefined && ev?.legacy !== null ? Number(ev.legacy) : null,
    }));
  } catch {
    return [];
  }
}

function safeScalarCount(db, sql, params = []) {
  try {
    const row = db.prepare(sql).get(...params);
    return Number(row?.cnt ?? 0);
  } catch {
    return null;
  }
}

/**
 * Load strictly anonymized scalar/structural metrics from memory.db, gateway.db, p1-formation.db,
 * and optional legacy_background.db.
 */
export function loadFromSqlite({
  memoryDb = '',
  gatewayDb = '',
  formationDb = '',
  backgroundDb = '',
  nowMs = Date.now(),
  trustedQQs = [],
  salt = 'whale-memory-audit',
} = {}) {
  const anonOpts = { trustedQQs, salt };
  const anon = (v) => anonymizeScope(v, anonOpts);
  const anonMid = (v) => anonymizeId(v, 'mid', salt);
  const anonRev = (v) => anonymizeId(v, 'rev', salt);
  const nowSec = Math.floor(nowMs / 1000);

  const capabilities = {
    databases: {},
    tables: {},
    indexes: {},
    missingTables: [],
    missingColumns: [],
  };

  const out = {
    schema: 'whale-memory-audit-sqlite/v2',
    nowMs,
    capabilities,
    memories: [],
    edges: [],
    scoped: [],
    quotes: [],
    quoteSignals: {},
    evidence: [],
    revoked: [],
    revisions: [],
    historyRows: [],
    lifecycleRows: [],
    formationQueue: [],
    formationMeta: {},
    legacyBackgroundRows: [],
    toolReadStats: [],
    toolUsageRows: [],
    readReceipts: [],
    readReceiptStats: { activeCount: null, expiredCount: null, confirmedActiveCount: null, confirmedExpiredCount: null },
    openLoops: [],
    dayDigests: [],
    dayReviewStats: {},
    messageKeys: undefined,
    messagesStats: null,
    turnStats: null,
    memoryGraphMeta: {},
    autoRecallEvents: [],
    turnRecallTelemetry: [],
    toolQueryEvents: [],
  };

  // ── 1. memory.db ──────────────────────────────────────────────────────────
  const memDb = safeOpenReadOnly(memoryDb, 'memory', capabilities);
  if (memDb) {
    try {
      const tables = listTables(memDb);

      const memPresent = tables.has('memories');
      markTable(capabilities, 'memory', 'memories', memPresent);
      if (memPresent) {
        const cols = listColumns(memDb, 'memories');
        const idxSet = listIndexes(memDb, 'memories');
        capabilities.indexes.whale_active_origin = idxSet.has('whale_active_origin');

        const trackedCols = [
          'kind', 'importance', 'created_at', 'source', 'origin_chat', 'origin_seq',
          'privacy', 'retired', 'is_active', 'superseded_by',
          'hits_retrieved', 'hits_injected', 'hits_used', 'weight', 'last_recalled_at',
        ];
        for (const c of trackedCols) {
          if (!cols.has(c)) capabilities.missingColumns.push(`memories.${c}`);
        }

        const sel = [
          'id',
          cols.has('kind') ? 'kind' : 'NULL AS kind',
          cols.has('importance') ? 'importance' : 'NULL AS importance',
          cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
          cols.has('source') ? 'source' : 'NULL AS source',
          cols.has('origin_chat') ? 'origin_chat' : 'NULL AS origin_chat',
          cols.has('origin_seq') ? 'origin_seq' : 'NULL AS origin_seq',
          cols.has('privacy') ? 'privacy' : 'NULL AS privacy',
          cols.has('retired') ? 'retired' : 'NULL AS retired',
          cols.has('is_active') ? 'is_active' : 'NULL AS is_active',
          cols.has('superseded_by') ? 'superseded_by' : 'NULL AS superseded_by',
          cols.has('hits_retrieved') ? 'hits_retrieved' : 'NULL AS hits_retrieved',
          cols.has('hits_injected') ? 'hits_injected' : 'NULL AS hits_injected',
          cols.has('hits_used') ? 'hits_used' : 'NULL AS hits_used',
          cols.has('weight') ? 'weight' : 'NULL AS weight',
          cols.has('last_recalled_at') ? 'last_recalled_at' : 'NULL AS last_recalled_at',
        ];
        // Never SELECT content or context columns
        const rows = memDb.prepare(`SELECT ${sel.join(', ')} FROM memories`).all();
        out.memories = rows.map((r) => ({
          id: String(r.id),
          kind: r.kind !== null && r.kind !== undefined ? String(r.kind) : 'other',
          importance: r.importance !== null && r.importance !== undefined ? String(r.importance) : 'normal',
          createdAt: r.created_at ?? null,
          originDomain: anon(r.origin_chat || r.source),
          originSeq: r.origin_seq !== null && r.origin_seq !== undefined ? Number(r.origin_seq) : null,
          privacy: cols.has('privacy') && r.privacy !== null && r.privacy !== undefined ? Number(r.privacy) : null,
          retired: cols.has('retired') && r.retired !== null && r.retired !== undefined ? Number(r.retired) : null,
          isActive: cols.has('is_active') && r.is_active !== null && r.is_active !== undefined ? Number(r.is_active) : null,
          supersededBy: r.superseded_by !== null && r.superseded_by !== undefined ? String(r.superseded_by) : null,
          hitsRetrieved: cols.has('hits_retrieved') && r.hits_retrieved !== null && r.hits_retrieved !== undefined ? Number(r.hits_retrieved) : null,
          hitsInjected: cols.has('hits_injected') && r.hits_injected !== null && r.hits_injected !== undefined ? Number(r.hits_injected) : null,
          hitsUsed: cols.has('hits_used') && r.hits_used !== null && r.hits_used !== undefined ? Number(r.hits_used) : null,
          weight: cols.has('weight') && r.weight !== null && r.weight !== undefined ? Number(r.weight) : null,
          lastRecalledAt: r.last_recalled_at ?? null,
        }));
      }

      if (tables.has('entities')) {
        out.memoryGraphMeta.entitiesCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM entities');
      }
      if (tables.has('aliases')) {
        out.memoryGraphMeta.aliasesCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM aliases');
      }
      if (tables.has('whale_batch')) {
        out.memoryGraphMeta.batchCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_batch');
      }
      if (tables.has('whale_privacy_terms')) {
        // Count only — never read privacy term text
        out.memoryGraphMeta.privacyTermsCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_privacy_terms');
      }
      if (tables.has('whale_repeat')) {
        out.memoryGraphMeta.repeatCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_repeat');
      }
      if (tables.has('memory_mentions')) {
        try {
          // Never read user_id
          const mRows = memDb.prepare('SELECT chat_id, match_type, COUNT(*) AS cnt FROM memory_mentions GROUP BY chat_id, match_type').all();
          const byType = {};
          let total = 0;
          for (const mr of mRows) {
            const mt = String(mr.match_type || 'unknown');
            const c = Number(mr.cnt || 0);
            byType[mt] = (byType[mt] || 0) + c;
            total += c;
          }
          out.memoryGraphMeta.mentionsTotal = total;
          out.memoryGraphMeta.mentionsByType = byType;
        } catch {
          out.memoryGraphMeta.mentionsTotal = null;
        }
      }

      markTable(capabilities, 'memory', 'edges', tables.has('edges'));
      if (tables.has('edges')) {
        const cols = listColumns(memDb, 'edges');
        const confCol = cols.has('confidence') ? 'confidence' : '0 AS confidence';
        out.edges = memDb.prepare(`SELECT src_kind, src_id, relation, dst_kind, dst_id, ${confCol} FROM edges`).all()
          .map((e) => ({
            srcKind: String(e.src_kind),
            srcId: String(e.src_id),
            relation: String(e.relation),
            dstKind: String(e.dst_kind),
            dstId: String(e.dst_id),
            confidence: Number(e.confidence ?? 0),
          }));
      }

      markTable(capabilities, 'memory', 'whale_scoped', tables.has('whale_scoped'));
      if (tables.has('whale_scoped')) {
        out.scoped = memDb.prepare('SELECT legacy, scope, seq FROM whale_scoped').all()
          .map((s) => ({ legacy: String(s.legacy), domain: anon(s.scope), seq: Number(s.seq) }));
      }

      markTable(capabilities, 'memory', 'whale_quote', tables.has('whale_quote'));
      if (tables.has('whale_quote')) {
        // Never read author
        out.quotes = memDb.prepare('SELECT scope, mid, seq, stamp, legacy, fingerprint FROM whale_quote').all()
          .map((q) => ({
            domain: anon(q.scope),
            mid: anonMid(q.mid),
            seq: Number(q.seq),
            stamp: Number(q.stamp),
            legacy: String(q.legacy),
            fingerprint: String(q.fingerprint || ''),
          }));
      }

      if (tables.has('whale_quote_signal')) {
        try {
          // Never read occurrence
          const rows = memDb.prepare('SELECT reason, COUNT(*) AS cnt FROM whale_quote_signal GROUP BY reason').all();
          for (const r of rows) {
            out.quoteSignals[String(r.reason || 'unknown')] = Number(r.cnt || 0);
          }
        } catch { /* optional */ }
      }

      markTable(capabilities, 'memory', 'whale_revision', tables.has('whale_revision'));
      if (tables.has('whale_revision')) {
        const cols = listColumns(memDb, 'whale_revision');
        const recCol = cols.has('recorded_at') ? 'recorded_at' : 'NULL AS recorded_at';
        const payCol = cols.has('payload') ? 'payload' : 'NULL AS payload';
        // Extract only structural evidence pointers from payload, never prose/qq/who/topic
        const rows = memDb.prepare(`SELECT scope, key, version, kind, active, ${recCol}, ${payCol} FROM whale_revision`).all();
        const maxVer = new Map();
        const rawRevs = rows.map((r) => {
          const domain = anon(r.scope);
          const key = anonRev(r.key);
          const version = Number(r.version);
          const gk = `${domain}|${key}`;
          if (!maxVer.has(gk) || version > maxVer.get(gk)) maxVer.set(gk, version);
          return {
            domain,
            key,
            version,
            kind: String(r.kind || 'other'),
            active: Number(r.active ?? 1),
            recordedAt: r.recorded_at ?? null,
            evidence: extractEvidenceMeta(r.payload, r.scope, anonOpts, salt),
          };
        });
        out.revisions = rawRevs.map((r) => ({
          ...r,
          isHead: r.version === maxVer.get(`${r.domain}|${r.key}`),
        }));
      }

      if (tables.has('whale_history')) {
        // Never read prior or current snapshots
        const cols = listColumns(memDb, 'whale_history');
        const recCol = cols.has('recorded_at') ? 'recorded_at' : 'NULL AS recorded_at';
        out.historyRows = memDb.prepare(`SELECT revision, mid, action, ${recCol} FROM whale_history`).all()
          .map((h) => ({
            revision: Number(h.revision),
            mid: String(h.mid),
            action: String(h.action || ''),
            recordedAt: h.recorded_at ?? null,
          }));
      }

      if (tables.has('whale_life')) {
        try {
          out.lifecycleRows = memDb.prepare('SELECT legacy, stamp, last_seen, phase, strength FROM whale_life').all()
            .map((l) => ({
              legacy: String(l.legacy),
              stamp: l.stamp ?? null,
              lastSeen: l.last_seen ?? null,
              phase: String(l.phase || 'unknown'),
              strength: Number(l.strength ?? 0),
            }));
        } catch { /* optional */ }
      }

      markTable(capabilities, 'memory', 'whale_read_stats', tables.has('whale_read_stats'));
      if (tables.has('whale_read_stats')) {
        out.toolReadStats = memDb.prepare('SELECT ref, returned, used, last_read, last_used FROM whale_read_stats').all()
          .map((r) => {
            const mapped = anonymizeRef(r.ref, salt);
            return {
              ref: mapped.ref,
              refKind: mapped.refKind,
              returned: Number(r.returned ?? 0),
              used: Number(r.used ?? 0),
              lastRead: r.last_read ?? null,
              lastUsed: r.last_used ?? null,
            };
          });
      }

      if (tables.has('whale_read_receipt')) {
        // Never read token, session_hash, or turn_hash
        const activeCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_read_receipt WHERE expires > ?', [nowSec]);
        const expiredCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_read_receipt WHERE expires <= ?', [nowSec]);
        out.readReceiptStats.activeCount = activeCount;
        out.readReceiptStats.expiredCount = expiredCount;
        if (expiredCount !== null && expiredCount > 0) {
          out.readReceipts.push({ expires: nowMs - 1000, count: expiredCount });
        }
      }

      if (tables.has('whale_read_confirmed')) {
        // Never read turn_hash
        out.readReceiptStats.confirmedActiveCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_read_confirmed WHERE expires > ?', [nowSec]);
        out.readReceiptStats.confirmedExpiredCount = safeScalarCount(memDb, 'SELECT COUNT(*) AS cnt FROM whale_read_confirmed WHERE expires <= ?', [nowSec]);
      }

      if (tables.has('whale_tool_usage')) {
        try {
          out.toolUsageRows = memDb.prepare('SELECT scope, mid, used, calls, ts FROM whale_tool_usage').all()
            .map((u) => ({
              domain: anon(u.scope),
              mid: anonMid(u.mid),
              usedBytes: Number(u.used ?? 0),
              calls: Number(u.calls ?? 0),
              ts: u.ts ?? null,
            }));
        } catch { /* optional */ }
      }
    } finally {
      memDb.close();
    }
  }

  // ── 2. gateway.db ─────────────────────────────────────────────────────────
  const gwDb = safeOpenReadOnly(gatewayDb, 'gateway', capabilities);
  if (gwDb) {
    try {
      const tables = listTables(gwDb);

      markTable(capabilities, 'gateway', 'whale_evidence', tables.has('whale_evidence'));
      if (tables.has('whale_evidence')) {
        // Never read author
        out.evidence = gwDb.prepare('SELECT seq, scope, mid, stamp, admin, fingerprint FROM whale_evidence').all()
          .map((e) => ({
            seq: Number(e.seq),
            domain: anon(e.scope),
            mid: anonMid(e.mid),
            stamp: Number(e.stamp),
            admin: Number(e.admin ?? 0),
            fingerprint: String(e.fingerprint || ''),
          }));
      }

      markTable(capabilities, 'gateway', 'whale_revoked', tables.has('whale_revoked'));
      if (tables.has('whale_revoked')) {
        out.revoked = gwDb.prepare('SELECT scope, mid FROM whale_revoked').all()
          .map((r) => ({ domain: anon(r.scope), mid: anonMid(r.mid) }));
      }

      markTable(capabilities, 'gateway', 'messages', tables.has('messages'));
      if (tables.has('messages')) {
        const cols = listColumns(gwDb, 'messages');
        // Never read raw_text, text_summary, nick, title, or user_id
        const rows = gwDb.prepare('SELECT chat_id, message_id FROM messages WHERE message_id IS NOT NULL').all();
        out.messageKeys = rows.map((r) => `${anon(r.chat_id)}|${anonMid(r.message_id)}`);
        if (cols.has('ts')) {
          const statRow = gwDb.prepare('SELECT COUNT(*) AS cnt, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM messages').get();
          out.messagesStats = {
            total: Number(statRow?.cnt ?? 0),
            minTs: statRow?.min_ts ?? null,
            maxTs: statRow?.max_ts ?? null,
          };
        } else {
          out.messagesStats = { total: safeScalarCount(gwDb, 'SELECT COUNT(*) AS cnt FROM messages'), minTs: null, maxTs: null };
        }
      }

      markTable(capabilities, 'gateway', 'memory_recalls', tables.has('memory_recalls'));
      if (tables.has('memory_recalls')) {
        const cols = listColumns(gwDb, 'memory_recalls');
        const hasSkipCol = cols.has('skipped_reason');
        const hasDegradedCol = cols.has('degraded');
        const hasHitCountCol = cols.has('hit_count');
        if (!hasSkipCol) capabilities.missingColumns.push('memory_recalls.skipped_reason');
        if (!hasDegradedCol) capabilities.missingColumns.push('memory_recalls.degraded');
        if (!hasHitCountCol) capabilities.missingColumns.push('memory_recalls.hit_count');

        const sel = [
          'ts',
          'chat_id',
          cols.has('text') ? 'CASE WHEN length(text) > 0 THEN 1 ELSE 0 END AS has_text' : '0 AS has_text',
          hasSkipCol ? 'skipped_reason' : 'NULL AS skipped_reason',
          hasDegradedCol ? 'degraded' : '0 AS degraded',
          hasHitCountCol ? 'hit_count' : 'NULL AS hit_count',
        ];
        // Never read recall prose text body or session_id
        const rows = gwDb.prepare(`SELECT ${sel.join(', ')} FROM memory_recalls ORDER BY ts ASC`).all();
        out.autoRecallEvents = rows.map((r) => {
          const hasText = Number(r.has_text || 0) > 0;
          const skip = hasSkipCol ? classifySkipReason(r.skipped_reason) : { code: 'none', category: 'none' };
          const degraded = Boolean(hasDegradedCol && Number(r.degraded || 0) > 0) || skip.category === 'degraded';
          const intentionalSkip = skip.category === 'intentional_skip';
          const hitCount = hasHitCountCol && r.hit_count !== null ? Number(r.hit_count) : (hasText ? 1 : 0);
          return {
            ts: Number(r.ts),
            domain: anon(r.chat_id),
            hitCount,
            injected: hasText || hitCount > 0,
            hitIds: [],
            usedIds: [],
            degraded,
            intentionalSkip,
            skippedReason: skip.code === 'none' ? '' : skip.code,
            skipCategory: skip.category,
            itemLinkage: false,
            onlyHitsRecorded: !hasSkipCol,
            source: 'memory_recalls',
          };
        });
      }

      if (tables.has('console_turns')) {
        try {
          // Never SELECT body — extract only whitelisted recall status scalars
          const rows = gwDb.prepare(`
            SELECT at, chat,
              json_extract(body, '$.recallSkip') AS skip_raw,
              CASE WHEN length(coalesce(json_extract(body, '$.sections.recall'), '')) > 0 THEN 1 ELSE 0 END AS has_recall
            FROM console_turns ORDER BY at ASC
          `).all();
          out.turnRecallTelemetry = rows.map((r) => {
            const skip = classifySkipReason(r.skip_raw);
            return {
              ts: Number(r.at),
              domain: anon(r.chat),
              hasRecall: Number(r.has_recall || 0) > 0,
              skipCode: skip.code,
              skipCategory: skip.category,
            };
          });
        } catch {
          // json1 unavailable or schema drift — leave empty (unknown)
        }
      }

      if (tables.has('turn_injections')) {
        try {
          const row = gwDb.prepare('SELECT COUNT(*) AS cnt, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM turn_injections').get();
          out.turnStats = {
            ...(out.turnStats || {}),
            injectionsTotal: Number(row?.cnt ?? 0),
            injectionsMinTs: row?.min_ts ?? null,
            injectionsMaxTs: row?.max_ts ?? null,
          };
        } catch { /* optional */ }
      }
      if (tables.has('turn_annotations')) {
        try {
          // Never read flags_json or meta_json
          const row = gwDb.prepare(`
            SELECT COUNT(*) AS cnt,
              SUM(CASE WHEN consumed_at IS NULL THEN 1 ELSE 0 END) AS unconsumed,
              SUM(CASE WHEN consumed_at IS NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired
            FROM turn_annotations
          `).get(nowMs);
          out.turnStats = {
            ...(out.turnStats || {}),
            annotationsTotal: Number(row?.cnt ?? 0),
            annotationsUnconsumed: Number(row?.unconsumed ?? 0),
            annotationsExpired: Number(row?.expired ?? 0),
          };
        } catch { /* optional */ }
      }

      if (tables.has('day_digests')) {
        try {
          // Never read summary, public_summary, or label
          const cols = listColumns(gwDb, 'day_digests');
          const sumExpr = cols.has('summary') ? 'CASE WHEN length(summary) > 0 THEN 1 ELSE 0 END' : '0';
          const pubExpr = cols.has('public_summary') ? 'CASE WHEN length(public_summary) > 0 THEN 1 ELSE 0 END' : '0';
          const rows = gwDb.prepare(`
            SELECT day_key, chat_id, chat_type, msg_count, updated_at,
              ${sumExpr} AS has_summary,
              ${pubExpr} AS has_public_summary
            FROM day_digests
          `).all();
          out.dayDigests = rows.map((d) => ({
            dayKey: Number(d.day_key),
            domain: anon(d.chat_id),
            chatType: String(d.chat_type || 'unknown'),
            msgCount: Number(d.msg_count ?? 0),
            updatedAt: d.updated_at ?? null,
            hasSummary: Number(d.has_summary || 0) > 0,
            hasPublicSummary: Number(d.has_public_summary || 0) > 0,
          }));
        } catch { /* optional */ }
      }

      if (tables.has('day_digest_seen')) {
        out.dayReviewStats.digestSeenCount = safeScalarCount(gwDb, 'SELECT COUNT(*) AS cnt FROM day_digest_seen');
      }
      if (tables.has('whale_participation')) {
        try {
          const row = gwDb.prepare('SELECT COUNT(*) AS cnt, SUM(CASE WHEN direct=1 THEN 1 ELSE 0 END) AS direct_cnt, SUM(CASE WHEN sent=1 THEN 1 ELSE 0 END) AS sent_cnt FROM whale_participation').get();
          out.dayReviewStats.participationTotal = Number(row?.cnt ?? 0);
          out.dayReviewStats.participationDirect = Number(row?.direct_cnt ?? 0);
          out.dayReviewStats.participationSent = Number(row?.sent_cnt ?? 0);
        } catch { /* optional */ }
      }
      if (tables.has('whale_seen')) {
        out.dayReviewStats.whaleSeenCount = safeScalarCount(gwDb, 'SELECT COUNT(*) AS cnt FROM whale_seen');
      }
      if (tables.has('whale_window_turns')) {
        try {
          const row = gwDb.prepare('SELECT COUNT(*) AS cnt, SUM(CASE WHEN confirmed=1 THEN 1 ELSE 0 END) AS confirmed_cnt FROM whale_window_turns').get();
          out.dayReviewStats.windowSyncTurns = Number(row?.cnt ?? 0);
          out.dayReviewStats.windowSyncConfirmedTurns = Number(row?.confirmed_cnt ?? 0);
        } catch { /* optional */ }
      }
      if (tables.has('whale_window_state')) {
        try {
          const row = gwDb.prepare('SELECT COUNT(*) AS cnt, SUM(CASE WHEN compacted_at>0 THEN 1 ELSE 0 END) AS compacted_cnt FROM whale_window_state').get();
          out.dayReviewStats.windowSyncStates = Number(row?.cnt ?? 0);
          out.dayReviewStats.windowSyncCompacted = Number(row?.compacted_cnt ?? 0);
        } catch { /* optional */ }
      }
      if (tables.has('whale_window_seen')) {
        out.dayReviewStats.windowSyncSeenCount = safeScalarCount(gwDb, 'SELECT COUNT(*) AS cnt FROM whale_window_seen');
      }

      if (tables.has('open_loops')) {
        const cols = listColumns(gwDb, 'open_loops');
        const sel = [
          'chat_id',
          'status',
          cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
          'expires_at',
          cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
          cols.has('mentioned_count') ? 'mentioned_count' : '0 AS mentioned_count',
        ];
        // Never read topic
        out.openLoops = gwDb.prepare(`SELECT ${sel.join(', ')} FROM open_loops`).all()
          .map((l) => ({
            domain: anon(l.chat_id),
            status: String(l.status || 'open'),
            createdAt: l.created_at ?? null,
            expiresAt: l.expires_at ?? null,
            updatedAt: l.updated_at ?? null,
            mentionedCount: Number(l.mentioned_count ?? 0),
          }));
      }
    } finally {
      gwDb.close();
    }
  }

  // ── 3. p1-formation.db ────────────────────────────────────────────────────
  const fmDb = safeOpenReadOnly(formationDb, 'formation', capabilities);
  if (fmDb) {
    try {
      const tables = listTables(fmDb);
      markTable(capabilities, 'formation', 'formation_queue', tables.has('formation_queue'));
      if (tables.has('formation_queue')) {
        const cols = listColumns(fmDb, 'formation_queue');
        const sel = [
          'scope',
          'seq',
          cols.has('mid') ? 'mid' : 'NULL AS mid',
          cols.has('stamp') ? 'stamp' : 'NULL AS stamp',
          cols.has('legacy') ? 'legacy' : 'NULL AS legacy',
          'state',
        ];
        out.formationQueue = fmDb.prepare(`SELECT ${sel.join(', ')} FROM formation_queue`).all()
          .map((q) => ({
            domain: anon(q.scope),
            seq: Number(q.seq),
            mid: q.mid !== null && q.mid !== undefined ? anonMid(q.mid) : null,
            stamp: q.stamp ?? null,
            legacy: q.legacy !== null && q.legacy !== undefined ? Number(q.legacy) : null,
            state: String(q.state || 'waiting'),
          }));
      }
      if (tables.has('formation_start')) {
        out.formationMeta.startScopes = safeScalarCount(fmDb, 'SELECT COUNT(*) AS cnt FROM formation_start');
      }
      if (tables.has('formation_intake')) {
        out.formationMeta.intakeScopes = safeScalarCount(fmDb, 'SELECT COUNT(*) AS cnt FROM formation_intake');
      }
      if (tables.has('formation_claim')) {
        out.formationMeta.activeClaims = safeScalarCount(fmDb, 'SELECT COUNT(*) AS cnt FROM formation_claim');
      }
      if (tables.has('formation_review')) {
        try {
          const rows = fmDb.prepare('SELECT decision, COUNT(*) AS cnt FROM formation_review GROUP BY decision').all();
          const byDecision = {};
          for (const r of rows) byDecision[String(r.decision || 'unknown')] = Number(r.cnt || 0);
          out.formationMeta.reviewsByDecision = byDecision;
        } catch { /* optional */ }
      }
      if (tables.has('local_job')) {
        try {
          const rows = fmDb.prepare('SELECT state, COUNT(*) AS cnt, SUM(coalesce(failures,0)) AS fail_sum FROM local_job GROUP BY state').all();
          const byState = {};
          let totalFailures = 0;
          for (const r of rows) {
            byState[String(r.state || 'unknown')] = Number(r.cnt || 0);
            totalFailures += Number(r.fail_sum || 0);
          }
          out.formationMeta.localJobsByState = byState;
          out.formationMeta.localJobFailures = totalFailures;
        } catch { /* optional */ }
      }
    } finally {
      fmDb.close();
    }
  }

  // ── 4. Optional legacy_background.db ──────────────────────────────────────
  const bgDb = safeOpenReadOnly(backgroundDb, 'background', capabilities);
  if (bgDb) {
    try {
      const tables = listTables(bgDb);
      markTable(capabilities, 'background', 'legacy_background', tables.has('legacy_background'));
      if (tables.has('legacy_background')) {
        const cols = listColumns(bgDb, 'legacy_background');
        const evExpr = cols.has('evidence') ? 'json_array_length(evidence)' : '0';
        const stampCol = cols.has('stamp') ? 'stamp' : 'NULL AS stamp';
        // Never read result text or raw evidence contents
        const rows = bgDb.prepare(`SELECT scope, state, ${stampCol}, ${evExpr} AS ev_len FROM legacy_background`).all();
        out.legacyBackgroundRows = rows.map((r) => ({
          domain: anon(r.scope),
          state: String(r.state || 'unknown'),
          stamp: r.stamp ?? null,
          evidenceCount: Number(r.ev_len ?? 0),
        }));
      }
    } catch {
      capabilities.tables['background.legacy_background'] = 'unreadable';
    } finally {
      bgDb.close();
    }
  }

  return out;
}
