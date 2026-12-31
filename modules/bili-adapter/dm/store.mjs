import { DatabaseSync } from 'node:sqlite';

const MAX_SEEN_IN_MEMORY = 10_000;

function clone(obj) {
  return obj ? { ...obj } : null;
}

/**
 * In-memory DM state store for unit tests and ephemeral runs.
 * Mirrors the exact contract of createSqliteDmStore so both are interchangeable.
 */
export function createMemoryDmStore() {
  const cursors = new Map();
  const seenKeys = new Map(); // conversationId -> Map<dedupKey, ts>
  const inboundBindings = new Map(); // `${conversationId}\0${inboundMessageId}` -> row
  const turnBindings = new Map(); // turnId -> row
  const deliveries = new Map(); // idempotencyKey -> row
  const sessions = new Map(); // conversationId -> { activeSid, archivedSids: Set, rotatedAt, lastActivityAt }
  const history = new Map(); // conversationId -> Array<entry>

  function seenMapFor(conversationId) {
    let map = seenKeys.get(conversationId);
    if (!map) {
      map = new Map();
      seenKeys.set(conversationId, map);
    }
    return map;
  }

  return {
    kind: 'memory',

    getCursor(conversationId) {
      return clone(cursors.get(conversationId)) || { conversationId, lastSeqno: 0, lastTs: 0, updatedAt: 0 };
    },

    updateCursor(conversationId, { lastSeqno = 0, lastTs = 0, updatedAt = Date.now() }) {
      const prev = cursors.get(conversationId) || { conversationId, lastSeqno: 0, lastTs: 0, updatedAt: 0 };
      const next = {
        conversationId,
        lastSeqno: Math.max(prev.lastSeqno, Number(lastSeqno) || 0),
        lastTs: Math.max(prev.lastTs, Number(lastTs) || 0),
        updatedAt: Number(updatedAt) || Date.now(),
      };
      cursors.set(conversationId, next);
      return clone(next);
    },

    hasSeenInbound(conversationId, dedupKey) {
      return seenMapFor(conversationId).has(String(dedupKey));
    },

    markSeenInbound(conversationId, dedupKey, seenAt = Date.now()) {
      const map = seenMapFor(conversationId);
      const key = String(dedupKey);
      if (map.has(key)) return false;
      map.set(key, Number(seenAt) || Date.now());
      while (map.size > MAX_SEEN_IN_MEMORY) {
        map.delete(map.keys().next().value);
      }
      return true;
    },

    getInboundBinding(conversationId, inboundMessageId) {
      return clone(inboundBindings.get(`${conversationId}\0${inboundMessageId}`));
    },

    insertInboundBinding(row) {
      const k = `${row.conversationId}\0${row.inboundMessageId}`;
      if (inboundBindings.has(k)) return false;
      inboundBindings.set(k, { ...row });
      return true;
    },

    disableInboundAutoSend(conversationId, inboundMessageId) {
      const k = `${conversationId}\0${inboundMessageId}`;
      const row = inboundBindings.get(k);
      if (row) row.autoSendAllowed = false;
    },

    getTurnBinding(turnId) {
      return clone(turnBindings.get(String(turnId)));
    },

    insertTurnBinding(row) {
      const k = String(row.turnId);
      if (turnBindings.has(k)) return false;
      turnBindings.set(k, { ...row });
      return true;
    },

    updateTurnBindingStatus(turnId, status, { onlyIfNotConfirmed = false } = {}) {
      const row = turnBindings.get(String(turnId));
      if (!row) return false;
      if (onlyIfNotConfirmed && row.status === 'confirmed') return false;
      row.status = status;
      return true;
    },

    getDelivery(idempotencyKey) {
      return clone(deliveries.get(String(idempotencyKey)));
    },

    getDeliveryByTurn(turnId) {
      let latest = null;
      for (const row of deliveries.values()) {
        if (row.turnId !== String(turnId)) continue;
        if (!latest || row.createdAt >= latest.createdAt) latest = row;
      }
      return clone(latest);
    },

    getDeliveryByReceiptId(conversationId, receiptId) {
      const target = String(receiptId);
      for (const row of deliveries.values()) {
        if (row.conversationId !== conversationId) continue;
        if (row.receiptId === target || row.idempotencyKey === target || row.messageId === target) {
          return clone(row);
        }
      }
      return null;
    },

    findActiveOrConfirmedDeliveryByTurn(turnId) {
      for (const row of deliveries.values()) {
        if (row.turnId === String(turnId) && (row.status === 'sending' || row.status === 'unknown' || row.status === 'confirmed')) {
          return clone(row);
        }
      }
      return null;
    },

    upsertDeliverySending(row) {
      const k = String(row.idempotencyKey);
      const prev = deliveries.get(k);
      if (prev) {
        deliveries.set(k, {
          ...prev,
          status: 'sending',
          textHash: row.textHash,
          errorCode: '',
          transportKind: row.transportKind,
          attempts: (prev.attempts || 0) + 1,
          updatedAt: row.updatedAt,
        });
      } else {
        deliveries.set(k, {
          ...row,
          status: 'sending',
          attempts: 1,
          confirmedAt: 0,
        });
      }
      return clone(deliveries.get(k));
    },

    updateDeliveryStatus(idempotencyKey, patch, { onlyIfNotConfirmed = false } = {}) {
      const k = String(idempotencyKey);
      const prev = deliveries.get(k);
      if (!prev) return false;
      if (onlyIfNotConfirmed && prev.status === 'confirmed') return false;
      deliveries.set(k, { ...prev, ...patch });
      return true;
    },

    listPendingDeliveries(limit = 50) {
      const out = [];
      for (const row of deliveries.values()) {
        if (row.status === 'unknown' || row.status === 'sending') out.push({ ...row });
      }
      out.sort((a, b) => a.createdAt - b.createdAt);
      return out.slice(0, Math.max(1, limit));
    },

    listDeliveriesForConversation(conversationId, limit = 20) {
      const out = [];
      for (const row of deliveries.values()) {
        if (row.conversationId === conversationId) out.push({ ...row });
      }
      out.sort((a, b) => b.createdAt - a.createdAt);
      return out.slice(0, Math.max(1, limit));
    },

    countDeliveriesByStatus() {
      const counts = {};
      for (const row of deliveries.values()) {
        counts[row.status] = (counts[row.status] || 0) + 1;
      }
      return counts;
    },

    getSessionState(conversationId) {
      const s = sessions.get(conversationId);
      if (!s) return null;
      return {
        conversationId,
        activeSid: s.activeSid,
        archivedSids: [...s.archivedSids],
        rotatedAt: s.rotatedAt,
        lastActivityAt: s.lastActivityAt,
      };
    },

    saveSessionState(conversationId, state) {
      sessions.set(conversationId, {
        activeSid: String(state.activeSid || ''),
        archivedSids: new Set(Array.isArray(state.archivedSids) ? state.archivedSids : []),
        rotatedAt: Number(state.rotatedAt) || 0,
        lastActivityAt: Number(state.lastActivityAt) || 0,
      });
    },

    appendHistory(conversationId, entry) {
      let list = history.get(conversationId);
      if (!list) {
        list = [];
        history.set(conversationId, list);
      }
      const seq = list.length ? list[list.length - 1].seq + 1 : 1;
      const item = { ...entry, seq };
      list.push(item);
      if (list.length > 500) list.shift();
      return { ...item };
    },

    getHistory(conversationId, { limit = 20, beforeSeq = 0 } = {}) {
      const list = history.get(conversationId) || [];
      const filtered = beforeSeq > 0 ? list.filter((x) => x.seq < beforeSeq) : list;
      const cap = Math.max(1, Math.min(50, Number(limit) || 20));
      return filtered.slice(-cap).map((x) => ({ ...x }));
    },

    close() {},
  };
}

/**
 * Cross-restart SQLite DM state store backed by Node's built-in `node:sqlite`.
 * Accepts a file path, ':memory:', or an existing DatabaseSync instance.
 */
export function createSqliteDmStore(dbOrPath = ':memory:') {
  const ownsDb = typeof dbOrPath === 'string';
  const db = ownsDb ? new DatabaseSync(dbOrPath) : dbOrPath;

  if (ownsDb && dbOrPath !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* ignore */ }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS bili_dm_cursors (
      conversation_id TEXT PRIMARY KEY,
      last_seqno INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bili_dm_inbound_seen (
      conversation_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, dedup_key)
    );
    CREATE TABLE IF NOT EXISTS bili_dm_inbound_bindings (
      conversation_id TEXT NOT NULL,
      inbound_message_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      account_mid TEXT NOT NULL,
      target_mid TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      is_owner INTEGER NOT NULL DEFAULT 0,
      auto_send_allowed INTEGER NOT NULL DEFAULT 1,
      msg_keys_json TEXT NOT NULL DEFAULT '[]',
      seqnos_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, inbound_message_id)
    );
    CREATE TABLE IF NOT EXISTS bili_dm_turn_bindings (
      turn_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      inbound_message_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      account_mid TEXT NOT NULL,
      target_mid TEXT NOT NULL,
      is_owner INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'bound'
    );
    CREATE TABLE IF NOT EXISTS bili_dm_deliveries (
      idempotency_key TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      inbound_message_id TEXT NOT NULL,
      account_mid TEXT NOT NULL,
      target_mid TEXT NOT NULL,
      status TEXT NOT NULL,
      msg_key TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      text_hash TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT '',
      transport_kind TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bili_dm_deliveries_turn ON bili_dm_deliveries(turn_id);
    CREATE INDEX IF NOT EXISTS idx_bili_dm_deliveries_conv ON bili_dm_deliveries(conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bili_dm_deliveries_status ON bili_dm_deliveries(status);
    CREATE TABLE IF NOT EXISTS bili_dm_sessions (
      conversation_id TEXT PRIMARY KEY,
      active_sid TEXT NOT NULL,
      archived_sids_json TEXT NOT NULL DEFAULT '[]',
      rotated_at INTEGER NOT NULL DEFAULT 0,
      last_activity_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bili_dm_history (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_label TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      resources_json TEXT NOT NULL DEFAULT '[]',
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bili_dm_history_conv ON bili_dm_history(conversation_id, seq DESC);
  `);

  function mapInbound(r) {
    if (!r) return null;
    return {
      conversationId: r.conversation_id,
      inboundMessageId: r.inbound_message_id,
      source: r.source,
      accountMid: r.account_mid,
      targetMid: r.target_mid,
      sessionId: r.session_id,
      isOwner: Boolean(r.is_owner),
      autoSendAllowed: Number(r.auto_send_allowed) !== 0,
      msgKeys: JSON.parse(r.msg_keys_json || '[]'),
      seqnos: JSON.parse(r.seqnos_json || '[]'),
      createdAt: Number(r.created_at),
    };
  }

  function mapTurn(r) {
    if (!r) return null;
    return {
      turnId: r.turn_id,
      conversationId: r.conversation_id,
      sessionId: r.session_id,
      inboundMessageId: r.inbound_message_id,
      source: r.source,
      accountMid: r.account_mid,
      targetMid: r.target_mid,
      isOwner: Boolean(r.is_owner),
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
      status: r.status,
    };
  }

  function mapDelivery(r) {
    if (!r) return null;
    return {
      idempotencyKey: r.idempotency_key,
      receiptId: r.receipt_id,
      turnId: r.turn_id,
      conversationId: r.conversation_id,
      sessionId: r.session_id,
      inboundMessageId: r.inbound_message_id,
      accountMid: r.account_mid,
      targetMid: r.target_mid,
      status: r.status,
      msgKey: r.msg_key,
      messageId: r.message_id,
      textHash: r.text_hash,
      errorCode: r.error_code,
      transportKind: r.transport_kind,
      attempts: Number(r.attempts),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      confirmedAt: Number(r.confirmed_at),
    };
  }

  return {
    kind: 'sqlite',

    getCursor(conversationId) {
      const r = db.prepare('SELECT * FROM bili_dm_cursors WHERE conversation_id=?').get(conversationId);
      if (!r) return { conversationId, lastSeqno: 0, lastTs: 0, updatedAt: 0 };
      return {
        conversationId: r.conversation_id,
        lastSeqno: Number(r.last_seqno),
        lastTs: Number(r.last_ts),
        updatedAt: Number(r.updated_at),
      };
    },

    updateCursor(conversationId, { lastSeqno = 0, lastTs = 0, updatedAt = Date.now() }) {
      const prev = this.getCursor(conversationId);
      const nextSeq = Math.max(prev.lastSeqno, Number(lastSeqno) || 0);
      const nextTs = Math.max(prev.lastTs, Number(lastTs) || 0);
      const ts = Number(updatedAt) || Date.now();
      db.prepare(`
        INSERT INTO bili_dm_cursors (conversation_id, last_seqno, last_ts, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          last_seqno = MAX(bili_dm_cursors.last_seqno, excluded.last_seqno),
          last_ts = MAX(bili_dm_cursors.last_ts, excluded.last_ts),
          updated_at = excluded.updated_at
      `).run(conversationId, nextSeq, nextTs, ts);
      return { conversationId, lastSeqno: nextSeq, lastTs: nextTs, updatedAt: ts };
    },

    hasSeenInbound(conversationId, dedupKey) {
      const r = db.prepare('SELECT 1 FROM bili_dm_inbound_seen WHERE conversation_id=? AND dedup_key=?')
        .get(conversationId, String(dedupKey));
      return Boolean(r);
    },

    markSeenInbound(conversationId, dedupKey, seenAt = Date.now()) {
      const res = db.prepare(
        'INSERT OR IGNORE INTO bili_dm_inbound_seen (conversation_id, dedup_key, seen_at) VALUES (?, ?, ?)',
      ).run(conversationId, String(dedupKey), Number(seenAt) || Date.now());
      return Number(res.changes) > 0;
    },

    getInboundBinding(conversationId, inboundMessageId) {
      return mapInbound(
        db.prepare('SELECT * FROM bili_dm_inbound_bindings WHERE conversation_id=? AND inbound_message_id=?')
          .get(conversationId, String(inboundMessageId)),
      );
    },

    insertInboundBinding(row) {
      const res = db.prepare(`
        INSERT OR IGNORE INTO bili_dm_inbound_bindings (
          conversation_id, inbound_message_id, source, account_mid, target_mid, session_id,
          is_owner, auto_send_allowed, msg_keys_json, seqnos_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.conversationId,
        String(row.inboundMessageId),
        String(row.source || ''),
        String(row.accountMid),
        String(row.targetMid),
        String(row.sessionId || ''),
        row.isOwner ? 1 : 0,
        row.autoSendAllowed === false ? 0 : 1,
        JSON.stringify(Array.isArray(row.msgKeys) ? row.msgKeys : []),
        JSON.stringify(Array.isArray(row.seqnos) ? row.seqnos : []),
        Number(row.createdAt) || Date.now(),
      );
      return Number(res.changes) > 0;
    },

    disableInboundAutoSend(conversationId, inboundMessageId) {
      db.prepare('UPDATE bili_dm_inbound_bindings SET auto_send_allowed=0 WHERE conversation_id=? AND inbound_message_id=?')
        .run(conversationId, String(inboundMessageId));
    },

    getTurnBinding(turnId) {
      return mapTurn(db.prepare('SELECT * FROM bili_dm_turn_bindings WHERE turn_id=?').get(String(turnId)));
    },

    insertTurnBinding(row) {
      const res = db.prepare(`
        INSERT OR IGNORE INTO bili_dm_turn_bindings (
          turn_id, conversation_id, session_id, inbound_message_id, source,
          account_mid, target_mid, is_owner, created_at, expires_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(row.turnId),
        row.conversationId,
        String(row.sessionId),
        String(row.inboundMessageId),
        String(row.source || ''),
        String(row.accountMid),
        String(row.targetMid),
        row.isOwner ? 1 : 0,
        Number(row.createdAt) || Date.now(),
        Number(row.expiresAt) || Date.now(),
        String(row.status || 'bound'),
      );
      return Number(res.changes) > 0;
    },

    updateTurnBindingStatus(turnId, status, { onlyIfNotConfirmed = false } = {}) {
      const sql = onlyIfNotConfirmed
        ? "UPDATE bili_dm_turn_bindings SET status=? WHERE turn_id=? AND status!='confirmed'"
        : 'UPDATE bili_dm_turn_bindings SET status=? WHERE turn_id=?';
      const res = db.prepare(sql).run(String(status), String(turnId));
      return Number(res.changes) > 0;
    },

    getDelivery(idempotencyKey) {
      return mapDelivery(db.prepare('SELECT * FROM bili_dm_deliveries WHERE idempotency_key=?').get(String(idempotencyKey)));
    },

    getDeliveryByTurn(turnId) {
      return mapDelivery(
        db.prepare('SELECT * FROM bili_dm_deliveries WHERE turn_id=? ORDER BY created_at DESC LIMIT 1')
          .get(String(turnId)),
      );
    },

    getDeliveryByReceiptId(conversationId, receiptId) {
      const t = String(receiptId);
      return mapDelivery(
        db.prepare(
          'SELECT * FROM bili_dm_deliveries WHERE conversation_id=? AND (receipt_id=? OR idempotency_key=? OR message_id=?) LIMIT 1',
        ).get(conversationId, t, t, t),
      );
    },

    findActiveOrConfirmedDeliveryByTurn(turnId) {
      return mapDelivery(
        db.prepare(
          "SELECT * FROM bili_dm_deliveries WHERE turn_id=? AND status IN ('sending','unknown','confirmed') LIMIT 1",
        ).get(String(turnId)),
      );
    },

    upsertDeliverySending(row) {
      const existing = this.getDelivery(row.idempotencyKey);
      if (existing) {
        db.prepare(`
          UPDATE bili_dm_deliveries
          SET status='sending', text_hash=?, error_code='', transport_kind=?, attempts=attempts+1, updated_at=?
          WHERE idempotency_key=?
        `).run(String(row.textHash || ''), String(row.transportKind || ''), Number(row.updatedAt), String(row.idempotencyKey));
      } else {
        db.prepare(`
          INSERT INTO bili_dm_deliveries (
            idempotency_key, receipt_id, turn_id, conversation_id, session_id, inbound_message_id,
            account_mid, target_mid, status, msg_key, message_id, text_hash, error_code,
            transport_kind, attempts, created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', '', '', ?, '', ?, 1, ?, ?, 0)
        `).run(
          String(row.idempotencyKey),
          String(row.receiptId),
          String(row.turnId),
          row.conversationId,
          String(row.sessionId),
          String(row.inboundMessageId),
          String(row.accountMid),
          String(row.targetMid),
          String(row.textHash || ''),
          String(row.transportKind || ''),
          Number(row.createdAt),
          Number(row.updatedAt),
        );
      }
      return this.getDelivery(row.idempotencyKey);
    },

    updateDeliveryStatus(idempotencyKey, patch, { onlyIfNotConfirmed = false } = {}) {
      const prev = this.getDelivery(idempotencyKey);
      if (!prev) return false;
      if (onlyIfNotConfirmed && prev.status === 'confirmed') return false;
      const next = { ...prev, ...patch };
      const sql = onlyIfNotConfirmed
        ? `UPDATE bili_dm_deliveries
           SET status=?, msg_key=?, message_id=?, error_code=?, transport_kind=?, confirmed_at=?, updated_at=?
           WHERE idempotency_key=? AND status!='confirmed'`
        : `UPDATE bili_dm_deliveries
           SET status=?, msg_key=?, message_id=?, error_code=?, transport_kind=?, confirmed_at=?, updated_at=?
           WHERE idempotency_key=?`;
      const res = db.prepare(sql).run(
        String(next.status),
        String(next.msgKey || ''),
        String(next.messageId || ''),
        String(next.errorCode || ''),
        String(next.transportKind || ''),
        Number(next.confirmedAt || 0),
        Number(next.updatedAt || Date.now()),
        String(idempotencyKey),
      );
      return Number(res.changes) > 0;
    },

    listPendingDeliveries(limit = 50) {
      return db.prepare(
        "SELECT * FROM bili_dm_deliveries WHERE status IN ('unknown','sending') ORDER BY created_at ASC LIMIT ?",
      ).all(Math.max(1, Number(limit) || 50)).map(mapDelivery);
    },

    listDeliveriesForConversation(conversationId, limit = 20) {
      return db.prepare(
        'SELECT * FROM bili_dm_deliveries WHERE conversation_id=? ORDER BY created_at DESC LIMIT ?',
      ).all(conversationId, Math.max(1, Number(limit) || 20)).map(mapDelivery);
    },

    countDeliveriesByStatus() {
      const counts = {};
      for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM bili_dm_deliveries GROUP BY status').all()) {
        counts[r.status] = Number(r.n || 0);
      }
      return counts;
    },

    getSessionState(conversationId) {
      const r = db.prepare('SELECT * FROM bili_dm_sessions WHERE conversation_id=?').get(conversationId);
      if (!r) return null;
      return {
        conversationId: r.conversation_id,
        activeSid: r.active_sid,
        archivedSids: JSON.parse(r.archived_sids_json || '[]'),
        rotatedAt: Number(r.rotated_at),
        lastActivityAt: Number(r.last_activity_at),
      };
    },

    saveSessionState(conversationId, state) {
      db.prepare(`
        INSERT INTO bili_dm_sessions (conversation_id, active_sid, archived_sids_json, rotated_at, last_activity_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          active_sid = excluded.active_sid,
          archived_sids_json = excluded.archived_sids_json,
          rotated_at = excluded.rotated_at,
          last_activity_at = excluded.last_activity_at
      `).run(
        conversationId,
        String(state.activeSid || ''),
        JSON.stringify(Array.isArray(state.archivedSids) ? state.archivedSids : []),
        Number(state.rotatedAt) || 0,
        Number(state.lastActivityAt) || 0,
      );
    },

    appendHistory(conversationId, entry) {
      const res = db.prepare(`
        INSERT INTO bili_dm_history (
          conversation_id, direction, sender_id, sender_label, message_id, text, resources_json, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        conversationId,
        String(entry.direction || 'in'),
        String(entry.senderId || ''),
        String(entry.senderLabel || ''),
        String(entry.messageId || ''),
        String(entry.text || ''),
        JSON.stringify(Array.isArray(entry.resources) ? entry.resources : []),
        Number(entry.at) || Date.now(),
      );
      return { ...entry, seq: Number(res.lastInsertRowid) };
    },

    getHistory(conversationId, { limit = 20, beforeSeq = 0 } = {}) {
      const cap = Math.max(1, Math.min(50, Number(limit) || 20));
      const rows = beforeSeq > 0
        ? db.prepare(
          'SELECT * FROM bili_dm_history WHERE conversation_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
        ).all(conversationId, Number(beforeSeq), cap)
        : db.prepare(
          'SELECT * FROM bili_dm_history WHERE conversation_id=? ORDER BY seq DESC LIMIT ?',
        ).all(conversationId, cap);
      return rows.reverse().map((r) => ({
        seq: Number(r.seq),
        conversationId: r.conversation_id,
        direction: r.direction,
        senderId: r.sender_id,
        senderLabel: r.sender_label,
        messageId: r.message_id,
        text: r.text,
        resources: JSON.parse(r.resources_json || '[]'),
        at: Number(r.at),
      }));
    },

    close() {
      if (ownsDb) db.close();
    },
  };
}
