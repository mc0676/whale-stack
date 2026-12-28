export const TABLE_PREFIX = 'hh_';
export const RETENTION_MS = 30 * 24 * 3600 * 1000;
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_HEARTBEAT_GAP_MS = 90_000;

const ANON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,95}$/;
const EPHEMERAL_ID_RE = /^[tr]\d+$/i;
const PURE_DIGITS_RE = /^\d+$/;
const MODEL_RE = /^[\w./:-]{1,96}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const VALID_CHANNELS = new Set(['private', 'group', 'bili', 'other']);

const TURN_STATUS_MAP = new Map([
  // Rank 0: unknown / pending review
  ['待核', { status: '待核', rank: 0 }],
  ['unknown', { status: '待核', rank: 0 }],

  // Rank 1: prepared
  ['已准备', { status: '已准备', rank: 1 }],
  ['prepared', { status: '已准备', rank: 1 }],

  // Rank 2: adopted / active / unfinished
  ['已采用', { status: '已采用', rank: 2 }],
  ['adopted', { status: '已采用', rank: 2 }],
  ['running', { status: '已采用', rank: 2 }],
  ['in_progress', { status: '已采用', rank: 2 }],
  ['in-progress', { status: '已采用', rank: 2 }],
  ['pending', { status: '已采用', rank: 2 }],
  ['unfinished', { status: '已采用', rank: 2 }],
  ['waiting', { status: '已采用', rank: 2 }],
  ['active', { status: '已采用', rank: 2 }],
  ['open', { status: '已采用', rank: 2 }],
  ['进行中', { status: '已采用', rank: 2 }],
  ['未结束', { status: '已采用', rank: 2 }],

  // Rank 3: ended without correlated outbound
  ['结束 · 未关联出站', { status: '结束 · 未关联出站', rank: 3 }],
  ['unlinked', { status: '结束 · 未关联出站', rank: 3 }],
  ['missing_link', { status: '结束 · 未关联出站', rank: 3 }],
  ['missing_correlation', { status: '结束 · 未关联出站', rank: 3 }],
  ['uncorrelated', { status: '结束 · 未关联出站', rank: 3 }],
  ['pending_audit', { status: '结束 · 未关联出站', rank: 3 }],
  ['pending-audit', { status: '结束 · 未关联出站', rank: 3 }],
  ['needs_review', { status: '结束 · 未关联出站', rank: 3 }],
  ['未关联', { status: '结束 · 未关联出站', rank: 3 }],
  ['缺关联', { status: '结束 · 未关联出站', rank: 3 }],

  // Rank 4: terminal non-replied states
  ['主动沉默', { status: '主动沉默', rank: 4 }],
  ['active_silence', { status: '主动沉默', rank: 4 }],
  ['active-silence', { status: '主动沉默', rank: 4 }],
  ['active_silent', { status: '主动沉默', rank: 4 }],
  ['silent', { status: '主动沉默', rank: 4 }],
  ['silence', { status: '主动沉默', rank: 4 }],
  ['intentional_silence', { status: '主动沉默', rank: 4 }],
  ['ignored', { status: '主动沉默', rank: 4 }],
  ['skipped', { status: '主动沉默', rank: 4 }],

  ['等待超时', { status: '等待超时', rank: 4 }],
  ['超时静默', { status: '等待超时', rank: 4 }],
  ['timeout_silence', { status: '等待超时', rank: 4 }],
  ['timeout-silence', { status: '等待超时', rank: 4 }],
  ['silent_timeout', { status: '等待超时', rank: 4 }],
  ['timeout_silent', { status: '等待超时', rank: 4 }],
  ['idle_timeout', { status: '等待超时', rank: 4 }],
  ['timeout', { status: '等待超时', rank: 4 }],

  ['已被后续消息接替', { status: '已被后续消息接替', rank: 4 }],
  ['superseded', { status: '已被后续消息接替', rank: 4 }],

  ['已取消', { status: '已取消', rank: 4 }],
  ['cancelled', { status: '已取消', rank: 4 }],
  ['canceled', { status: '已取消', rank: 4 }],
  ['aborted', { status: '已取消', rank: 4 }],
  ['取消', { status: '已取消', rank: 4 }],

  ['请求失败', { status: '请求失败', rank: 4 }],
  ['failed', { status: '请求失败', rank: 4 }],
  ['error', { status: '请求失败', rank: 4 }],
  ['request_error', { status: '请求失败', rank: 4 }],
  ['fault', { status: '请求失败', rank: 4 }],
  ['exception', { status: '请求失败', rank: 4 }],
  ['abnormal_no_reply', { status: '请求失败', rank: 4 }],
  ['abnormal-no-reply', { status: '请求失败', rank: 4 }],
  ['异常未回复', { status: '请求失败', rank: 4 }],

  ['请求异常', { status: '请求异常', rank: 4 }],

  ['发送失败', { status: '发送失败', rank: 4 }],
  ['send_failed', { status: '发送失败', rank: 4 }],

  ['已拦截', { status: '已拦截', rank: 4 }],
  ['blocked', { status: '已拦截', rank: 4 }],

  // Rank 5: confirmed replied
  ['已回复', { status: '已回复', rank: 5 }],
  ['replied', { status: '已回复', rank: 5 }],
  ['ok', { status: '已回复', rank: 5 }],
  ['completed', { status: '已回复', rank: 5 }],
  ['finished', { status: '已回复', rank: 5 }],
  ['done', { status: '已回复', rank: 5 }],
  ['success', { status: '已回复', rank: 5 }],
  ['完成', { status: '已回复', rank: 5 }],
]);

const REQUEST_STATE_MAP = new Map([
  ['started', { state: 'started', rank: 1 }],
  ['running', { state: 'started', rank: 1 }],
  ['pending', { state: 'started', rank: 1 }],
  ['in_progress', { state: 'started', rank: 1 }],

  ['finished', { state: 'finished', rank: 2 }],
  ['ok', { state: 'finished', rank: 2 }],
  ['completed', { state: 'finished', rank: 2 }],
  ['done', { state: 'finished', rank: 2 }],
  ['success', { state: 'finished', rank: 2 }],

  ['interrupted', { state: 'interrupted', rank: 2 }],
  ['aborted', { state: 'interrupted', rank: 2 }],
  ['cancelled', { state: 'interrupted', rank: 2 }],
  ['canceled', { state: 'interrupted', rank: 2 }],

  ['failed', { state: 'failed', rank: 2 }],
  ['error', { state: 'failed', rank: 2 }],
  ['timeout', { state: 'failed', rank: 2 }],

  ['blocked', { state: 'blocked', rank: 2 }],
  ['accounting-error', { state: 'accounting-error', rank: 2 }],
]);

const TOOL_STATE_MAP = new Map([
  ['unobservable', { state: 'unobservable', rank: 1 }],
  ['running', { state: 'running', rank: 1 }],
  ['pending', { state: 'running', rank: 1 }],
  ['in_progress', { state: 'running', rank: 1 }],
  ['in-progress', { state: 'running', rank: 1 }],
  ['unfinished', { state: 'running', rank: 1 }],
  ['waiting', { state: 'running', rank: 1 }],
  ['started', { state: 'running', rank: 1 }],
  ['进行中', { state: 'running', rank: 1 }],
  ['未结束', { state: 'running', rank: 1 }],

  ['ok', { state: 'ok', rank: 2 }],
  ['success', { state: 'ok', rank: 2 }],
  ['succeeded', { state: 'ok', rank: 2 }],
  ['done', { state: 'ok', rank: 2 }],
  ['finished', { state: 'ok', rank: 2 }],
  ['completed', { state: 'ok', rank: 2 }],
  ['成功', { state: 'ok', rank: 2 }],
  ['完成', { state: 'ok', rank: 2 }],

  ['error', { state: 'error', rank: 2 }],
  ['failed', { state: 'error', rank: 2 }],
  ['fail', { state: 'error', rank: 2 }],
  ['exception', { state: 'error', rank: 2 }],
  ['失败', { state: 'error', rank: 2 }],
  ['异常', { state: 'error', rank: 2 }],

  ['blocked', { state: 'blocked', rank: 2 }],
  ['已拦截', { state: 'blocked', rank: 2 }],

  ['timeout', { state: 'timeout', rank: 2 }],
  ['超时', { state: 'timeout', rank: 2 }],

  ['cancelled', { state: 'cancelled', rank: 2 }],
  ['canceled', { state: 'cancelled', rank: 2 }],
  ['aborted', { state: 'cancelled', rank: 2 }],
  ['已取消', { state: 'cancelled', rank: 2 }],
  ['取消', { state: 'cancelled', rank: 2 }],
]);

/**
 * Accept only stable anonymous IDs (3..96 chars, alphanumeric/underscore/hyphen).
 * Rejects ephemeral snapshot aliases (t1/r1), pure numeric IDs (QQ/message IDs),
 * and any strings containing colons, slashes, @, whitespace, or control chars.
 */
export function normalizeAnonId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ANON_ID_RE.test(trimmed)) return null;
  if (EPHEMERAL_ID_RE.test(trimmed)) return null;
  if (PURE_DIGITS_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeChannel(value) {
  if (typeof value !== 'string') return 'other';
  const normalized = value.trim().toLowerCase();
  return VALID_CHANNELS.has(normalized) ? normalized : 'other';
}

export function normalizeModel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return MODEL_RE.test(trimmed) ? trimmed : null;
}

export function normalizeMetric(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function normalizeTs(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function normalizeTurnStatus(value) {
  if (typeof value !== 'string') return { status: '待核', rank: 0 };
  const trimmed = value.trim();
  return TURN_STATUS_MAP.get(trimmed) ?? TURN_STATUS_MAP.get(trimmed.toLowerCase()) ?? { status: '待核', rank: 0 };
}

export function normalizeRequestState(value) {
  if (typeof value !== 'string') return { state: null, rank: 0 };
  const key = value.trim().toLowerCase();
  return REQUEST_STATE_MAP.get(key) ?? { state: null, rank: 0 };
}

export function normalizeToolName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return TOOL_NAME_RE.test(trimmed) ? trimmed : null;
}

export function normalizeToolState(value) {
  if (typeof value !== 'string') return { state: 'unknown', rank: 0 };
  const trimmed = value.trim();
  return TOOL_STATE_MAP.get(trimmed) ?? TOOL_STATE_MAP.get(trimmed.toLowerCase()) ?? { state: 'unknown', rank: 0 };
}

/**
 * Create isolated `hh_`-prefixed scalar-only tables and indexes.
 * Zero JSON columns are created.
 */
export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hh_turns (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      at INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT NOT NULL,
      status_rank INTEGER NOT NULL,
      reply_count INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hh_turns_at ON hh_turns(at);

    CREATE TABLE IF NOT EXISTS hh_requests (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      model TEXT,
      state TEXT,
      state_rank INTEGER NOT NULL,
      input INTEGER,
      cached INTEGER,
      output INTEGER,
      micro_cny INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      event_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hh_requests_turn_id ON hh_requests(turn_id);
    CREATE INDEX IF NOT EXISTS idx_hh_requests_event_at ON hh_requests(event_at);

    CREATE TABLE IF NOT EXISTS hh_tools (
      id TEXT PRIMARY KEY,
      turn_id TEXT,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      state_rank INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      retry_of TEXT,
      event_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hh_tools_turn_id ON hh_tools(turn_id);
    CREATE INDEX IF NOT EXISTS idx_hh_tools_event_at ON hh_tools(event_at);

    CREATE TABLE IF NOT EXISTS hh_heartbeats (
      at INTEGER PRIMARY KEY
    );
  `);
}
