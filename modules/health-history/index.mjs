import {
  TABLE_PREFIX,
  RETENTION_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_GAP_MS,
  initSchema,
  normalizeAnonId,
  normalizeChannel,
  normalizeModel,
  normalizeMetric,
  normalizeTs,
  normalizeTurnStatus,
  normalizeRequestState,
  normalizeToolName,
  normalizeToolState,
} from './schema.mjs';
import { buildCoverage } from './coverage.mjs';

export {
  TABLE_PREFIX,
  RETENTION_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_GAP_MS,
  buildCoverage,
};

function mergeTsMin(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function mergeTsMax(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function errorCode(err) {
  if (!err) return 'unknown_error';
  return String(err.errstr || err.code || err.name || err.message || 'error').slice(0, 64);
}

/**
 * Create a 30-day rolling health history store backed by a caller-owned
 * `node:sqlite` DatabaseSync instance.
 *
 * - Creates only `hh_`-prefixed scalar-only tables and indexes (no JSON blobs).
 * - Never opens DB paths, never closes the caller's DB, never creates timers,
 *   and never mutates global state.
 * - Write failures never throw so live chat flows remain unaffected.
 */
export function createHealthHistory({ db, now = Date.now } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('createHealthHistory requires a valid node:sqlite DatabaseSync instance in { db }');
  }
  const clock = typeof now === 'function' ? now : Date.now;
  const safeNow = () => {
    try {
      const t = clock();
      if (Number.isSafeInteger(t) && t >= 0) return t;
      if (typeof t === 'number' && Number.isFinite(t) && t >= 0) return Math.trunc(t);
    } catch {
      // Fallback to Date.now() when injected clock fails.
    }
    return Date.now();
  };

  initSchema(db);

  let closed = false;
  let stmts = {
    getTurn: db.prepare('SELECT id, channel, at, ended_at, status, status_rank, reply_count FROM hh_turns WHERE id = ?'),
    upsertTurn: db.prepare(`
      INSERT INTO hh_turns (id, channel, at, ended_at, status, status_rank, reply_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        channel = excluded.channel,
        at = excluded.at,
        ended_at = excluded.ended_at,
        status = excluded.status,
        status_rank = excluded.status_rank,
        reply_count = excluded.reply_count,
        updated_at = excluded.updated_at
    `),
    getRequest: db.prepare('SELECT id, turn_id, model, state, state_rank, input, cached, output, micro_cny, started_at, finished_at, event_at FROM hh_requests WHERE id = ?'),
    upsertRequest: db.prepare(`
      INSERT INTO hh_requests (id, turn_id, model, state, state_rank, input, cached, output, micro_cny, started_at, finished_at, event_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        turn_id = excluded.turn_id,
        model = excluded.model,
        state = excluded.state,
        state_rank = excluded.state_rank,
        input = excluded.input,
        cached = excluded.cached,
        output = excluded.output,
        micro_cny = excluded.micro_cny,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at,
        event_at = excluded.event_at,
        updated_at = excluded.updated_at
    `),
    getTool: db.prepare('SELECT id, turn_id, name, state, state_rank, started_at, finished_at, retry_of, event_at FROM hh_tools WHERE id = ?'),
    upsertTool: db.prepare(`
      INSERT INTO hh_tools (id, turn_id, name, state, state_rank, started_at, finished_at, retry_of, event_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        turn_id = excluded.turn_id,
        name = excluded.name,
        state = excluded.state,
        state_rank = excluded.state_rank,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at,
        retry_of = excluded.retry_of,
        event_at = excluded.event_at,
        updated_at = excluded.updated_at
    `),
    insertHeartbeat: db.prepare('INSERT OR IGNORE INTO hh_heartbeats (at) VALUES (?)'),
    hasAnyTool: db.prepare('SELECT 1 AS present FROM hh_tools LIMIT 1'),
    selectTurns: db.prepare('SELECT id, channel, at, ended_at, status, reply_count FROM hh_turns WHERE at >= ? AND at < ? ORDER BY at DESC, id ASC'),
    selectRequestsForWindow: db.prepare(`
      SELECT r.id, r.turn_id, r.model, r.state, r.input, r.cached, r.output, r.micro_cny, r.started_at, r.finished_at
      FROM hh_requests r
      INNER JOIN hh_turns t ON t.id = r.turn_id
      WHERE t.at >= ? AND t.at < ?
      ORDER BY COALESCE(r.started_at, r.event_at) ASC, r.id ASC
    `),
    selectTools: db.prepare(`
      SELECT id, turn_id, name, state, started_at, finished_at, retry_of
      FROM hh_tools
      WHERE event_at >= ? AND event_at < ?
      ORDER BY event_at DESC, id ASC
    `),
    selectHeartbeats: db.prepare('SELECT at FROM hh_heartbeats WHERE at >= ? AND at <= ? ORDER BY at ASC'),
    pruneTurns: db.prepare('DELETE FROM hh_turns WHERE at < ?'),
    pruneRequests: db.prepare(`
      DELETE FROM hh_requests
      WHERE event_at < ? OR NOT EXISTS (SELECT 1 FROM hh_turns t WHERE t.id = hh_requests.turn_id)
    `),
    pruneTools: db.prepare(`
      DELETE FROM hh_tools
      WHERE event_at < ? OR (turn_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM hh_turns t WHERE t.id = hh_tools.turn_id))
    `),
    pruneHeartbeats: db.prepare('DELETE FROM hh_heartbeats WHERE at < ?'),
  };

  function withSavepoint(fn) {
    db.exec('SAVEPOINT hh_sp');
    try {
      const result = fn();
      db.exec('RELEASE SAVEPOINT hh_sp');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK TO SAVEPOINT hh_sp'); } catch { /* ignore */ }
      try { db.exec('RELEASE SAVEPOINT hh_sp'); } catch { /* ignore */ }
      throw err;
    }
  }

  function recordTurn(turn) {
    if (closed || !stmts) return { ok: false, error: 'closed' };
    if (!isPlainObject(turn)) return { ok: false, error: 'invalid_turn' };

    const id = normalizeAnonId(turn.id);
    const at = normalizeTs(turn.at);
    if (!id || at === null) return { ok: false, error: 'invalid_turn_id_or_at' };

    const channel = normalizeChannel(turn.channel);
    let endedAt = normalizeTs(turn.endedAt);
    if (endedAt !== null && endedAt < at) endedAt = null;
    const statusInfo = normalizeTurnStatus(turn.status);
    const replyCount = normalizeMetric(turn.replyCount);
    const nowMs = safeNow();
    const rawRequests = Array.isArray(turn.requests) ? turn.requests : [];

    try {
      const requestsRecorded = withSavepoint(() => {
        const existing = stmts.getTurn.get(id);
        const mergedAt = existing ? mergeTsMin(existing.at, at) : at;
        let mergedEndedAt = existing
          ? mergeTsMax(existing.ended_at ?? null, endedAt)
          : endedAt;
        if (mergedEndedAt !== null && mergedEndedAt < mergedAt) mergedEndedAt = null;

        const useIncomingStatus = !existing || statusInfo.rank >= existing.status_rank;
        const mergedStatus = useIncomingStatus ? statusInfo.status : existing.status;
        const mergedRank = useIncomingStatus ? statusInfo.rank : existing.status_rank;

        let mergedReplyCount;
        if (!existing || existing.reply_count === null || existing.reply_count === undefined) {
          mergedReplyCount = replyCount;
        } else if (replyCount === null) {
          mergedReplyCount = existing.reply_count;
        } else {
          mergedReplyCount = Math.max(existing.reply_count, replyCount);
        }

        const mergedChannel = channel !== 'other'
          ? channel
          : (existing ? existing.channel : 'other');

        stmts.upsertTurn.run(
          id,
          mergedChannel,
          mergedAt,
          mergedEndedAt,
          mergedStatus,
          mergedRank,
          mergedReplyCount,
          nowMs,
        );

        let count = 0;
        for (const r of rawRequests) {
          if (!isPlainObject(r)) continue;
          const reqId = normalizeAnonId(r.id);
          if (!reqId) continue;

          const model = normalizeModel(r.model);
          const reqState = normalizeRequestState(r.state);
          const input = normalizeMetric(r.input);
          const cached = normalizeMetric(r.cached);
          const output = normalizeMetric(r.output);
          // Unknown cost stays null (never estimated); known zero (0) is preserved.
          const microCny = normalizeMetric(r.microCny);
          const startedAt = normalizeTs(r.startedAt);
          let finishedAt = normalizeTs(r.finishedAt);
          if (startedAt !== null && finishedAt !== null && finishedAt < startedAt) finishedAt = null;

          const prev = stmts.getRequest.get(reqId);
          const allowOverwrite = !prev || reqState.rank >= prev.state_rank;

          const mTurnId = prev ? prev.turn_id : id;
          const mState = allowOverwrite && reqState.rank >= (prev?.state_rank ?? 0)
            ? (reqState.state ?? (prev?.state ?? null))
            : (prev?.state ?? null);
          const mStateRank = prev ? Math.max(prev.state_rank, reqState.rank) : reqState.rank;

          const pickField = (prevVal, nextVal) => {
            if (prevVal === null || prevVal === undefined) return nextVal;
            if (nextVal === null || nextVal === undefined) return prevVal;
            return allowOverwrite ? nextVal : prevVal;
          };

          const mModel = pickField(prev?.model ?? null, model);
          const mInput = pickField(prev?.input ?? null, input);
          const mCached = pickField(prev?.cached ?? null, cached);
          const mOutput = pickField(prev?.output ?? null, output);
          const mMicroCny = pickField(prev?.micro_cny ?? null, microCny);

          const mStartedAt = prev ? mergeTsMin(prev.started_at ?? null, startedAt) : startedAt;
          let mFinishedAt = prev ? mergeTsMax(prev.finished_at ?? null, finishedAt) : finishedAt;
          if (mStartedAt !== null && mFinishedAt !== null && mFinishedAt < mStartedAt) {
            mFinishedAt = prev?.finished_at !== null && prev?.finished_at !== undefined && prev.finished_at >= mStartedAt
              ? prev.finished_at
              : null;
          }
          const mEventAt = mStartedAt ?? mFinishedAt ?? (prev ? prev.event_at : mergedAt);

          stmts.upsertRequest.run(
            reqId,
            mTurnId,
            mModel,
            mState,
            mStateRank,
            mInput,
            mCached,
            mOutput,
            mMicroCny,
            mStartedAt,
            mFinishedAt,
            mEventAt,
            nowMs,
          );
          count += 1;
        }
        return count;
      });
      return { ok: true, id, requestsRecorded };
    } catch (err) {
      return { ok: false, error: errorCode(err) };
    }
  }

  function recordTool(tool) {
    if (closed || !stmts) return { ok: false, error: 'closed' };
    if (!isPlainObject(tool)) return { ok: false, error: 'invalid_tool' };

    // Strict whitelist: only metadata fields are ever read.
    const id = normalizeAnonId(tool.id);
    const name = normalizeToolName(tool.name);
    if (!id || !name) return { ok: false, error: 'invalid_tool_id_or_name' };

    const turnId = normalizeAnonId(tool.turnId);
    const stateInfo = normalizeToolState(tool.state);
    const startedAt = normalizeTs(tool.startedAt);
    let finishedAt = normalizeTs(tool.finishedAt);
    if (startedAt !== null && finishedAt !== null && finishedAt < startedAt) finishedAt = null;
    let retryOf = normalizeAnonId(tool.retryOf);
    if (retryOf === id) retryOf = null;
    const nowMs = safeNow();

    try {
      withSavepoint(() => {
        const existing = stmts.getTool.get(id);
        const keepExistingState = existing && existing.state_rank > stateInfo.rank;
        const mState = keepExistingState ? existing.state : stateInfo.state;
        const mStateRank = keepExistingState ? existing.state_rank : stateInfo.rank;

        const mTurnId = existing?.turn_id ?? turnId;
        const mName = existing && keepExistingState ? existing.name : name;
        const mRetryOf = existing?.retry_of ?? retryOf;

        const mStartedAt = existing ? mergeTsMin(existing.started_at ?? null, startedAt) : startedAt;
        let mFinishedAt = existing ? mergeTsMax(existing.finished_at ?? null, finishedAt) : finishedAt;
        if (mStartedAt !== null && mFinishedAt !== null && mFinishedAt < mStartedAt) {
          mFinishedAt = existing?.finished_at !== null && existing?.finished_at !== undefined && existing.finished_at >= mStartedAt
            ? existing.finished_at
            : null;
        }
        const mEventAt = mStartedAt ?? mFinishedAt ?? (existing ? existing.event_at : nowMs);

        stmts.upsertTool.run(
          id,
          mTurnId,
          mName,
          mState,
          mStateRank,
          mStartedAt,
          mFinishedAt,
          mRetryOf,
          mEventAt,
          nowMs,
        );
      });
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: errorCode(err) };
    }
  }

  function heartbeat(at) {
    if (closed || !stmts) return { ok: false, error: 'closed' };
    const ts = at === undefined ? safeNow() : normalizeTs(at);
    if (ts === null) return { ok: false, error: 'invalid_timestamp' };
    try {
      stmts.insertHeartbeat.run(ts);
      return { ok: true, at: ts };
    } catch (err) {
      return { ok: false, error: errorCode(err) };
    }
  }

  function snapshot({ from, to } = {}) {
    const resolvedTo = to === undefined ? safeNow() : normalizeTs(to);
    const resolvedFrom = from === undefined
      ? (resolvedTo !== null ? Math.max(0, resolvedTo - 86_400_000) : null)
      : normalizeTs(from);

    if (closed || !stmts) {
      return { version: 1, from: resolvedFrom, to: resolvedTo, coverage: null, turns: [], tools: null };
    }

    try {
      const hasTools = Boolean(stmts.hasAnyTool.get());
      if (resolvedFrom === null || resolvedTo === null || resolvedTo <= resolvedFrom) {
        return {
          version: 1,
          from: resolvedFrom,
          to: resolvedTo,
          coverage: [],
          turns: [],
          tools: hasTools ? [] : null,
        };
      }

      const turnRows = stmts.selectTurns.all(resolvedFrom, resolvedTo);
      const reqRows = stmts.selectRequestsForWindow.all(resolvedFrom, resolvedTo);
      const reqsByTurn = new Map();
      for (const r of reqRows) {
        let list = reqsByTurn.get(r.turn_id);
        if (!list) {
          list = [];
          reqsByTurn.set(r.turn_id, list);
        }
        list.push({
          id: r.id,
          model: r.model ?? null,
          state: r.state ?? null,
          input: r.input ?? null,
          cached: r.cached ?? null,
          output: r.output ?? null,
          microCny: r.micro_cny ?? null,
          startedAt: r.started_at ?? null,
          finishedAt: r.finished_at ?? null,
        });
      }

      const turns = turnRows.map((t) => ({
        id: t.id,
        channel: t.channel,
        at: t.at,
        endedAt: t.ended_at ?? null,
        status: t.status,
        replyCount: t.reply_count ?? null,
        requests: reqsByTurn.get(t.id) ?? [],
      }));

      const hbFrom = Math.max(0, resolvedFrom - MAX_HEARTBEAT_GAP_MS);
      const hbTo = resolvedTo + MAX_HEARTBEAT_GAP_MS;
      const hbRows = stmts.selectHeartbeats.all(hbFrom, hbTo);
      const coverage = buildCoverage(hbRows.map((r) => r.at), resolvedFrom, resolvedTo, MAX_HEARTBEAT_GAP_MS);

      let tools = null;
      if (hasTools) {
        const toolRows = stmts.selectTools.all(resolvedFrom, resolvedTo);
        tools = toolRows.map((row) => ({
          id: row.id,
          turnId: row.turn_id ?? null,
          name: row.name,
          state: row.state,
          startedAt: row.started_at ?? null,
          finishedAt: row.finished_at ?? null,
          retryOf: row.retry_of ?? null,
        }));
      }

      return { version: 1, from: resolvedFrom, to: resolvedTo, coverage, turns, tools };
    } catch {
      return { version: 1, from: resolvedFrom, to: resolvedTo, coverage: null, turns: [], tools: null };
    }
  }

  function prune() {
    if (closed || !stmts) return { ok: false, error: 'closed' };
    const cutoff = Math.max(0, safeNow() - RETENTION_MS);
    try {
      const deleted = withSavepoint(() => {
        const turns = Number(stmts.pruneTurns.run(cutoff).changes ?? 0);
        const requests = Number(stmts.pruneRequests.run(cutoff).changes ?? 0);
        const tools = Number(stmts.pruneTools.run(cutoff).changes ?? 0);
        const heartbeats = Number(stmts.pruneHeartbeats.run(cutoff).changes ?? 0);
        return { turns, requests, tools, heartbeats };
      });
      return { ok: true, cutoff, deleted };
    } catch (err) {
      return { ok: false, error: errorCode(err) };
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    stmts = null;
    // Intentionally does NOT close the caller-owned `db`.
  }

  return { recordTurn, recordTool, heartbeat, snapshot, prune, close };
}
