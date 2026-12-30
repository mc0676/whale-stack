/**
 * Output whitelist, skip-reason classification, and strict redaction helpers.
 * Never allows raw chat text, tokens, raw numeric IDs, or host filesystem paths to leave qa/memory-audit.
 */

export const FORBIDDEN_SQL_COLUMNS = new Set([
  'content',
  'context',
  'raw_text',
  'text_summary',
  'text',
  'nick',
  'title',
  'prompt',
  'raw_output',
  'parsed',
  'applied',
  'token',
  'prior',
  'current',
  'summary',
  'public_summary',
  'topic',
  'label',
  'local_path',
  'url',
  'user_id',
  'author',
  'term',
  'result',
  'meta_json',
  'flags_json',
  'body',
]);

export const FORBIDDEN_OUTPUT_KEYS = new Set([
  'content',
  'context',
  'raw_text',
  'rawText',
  'text',
  'token',
  'secret',
  'password',
  'apiKey',
  'dbPath',
  'memoryDb',
  'gatewayDb',
  'formationDb',
  'backgroundDb',
  'user_id',
  'author',
  'qq',
  'rawScope',
  'body',
  'payload',
]);

const SKIP_REASON_MAP = new Map([
  ['查询过短(<4字)', { code: 'short_query', category: 'intentional_skip' }],
  ['陌生私聊跳过群记忆', { code: 'stranger_private', category: 'intentional_skip' }],
  ['记忆检索降级', { code: 'recall_degraded', category: 'degraded' }],
  ['相关性过滤未命中', { code: 'relevance_filtered', category: 'zero_hit' }],
  ['图谱无命中', { code: 'graph_zero_hit', category: 'zero_hit' }],
]);

/**
 * Strictly classify recall skip reason through an explicit whitelist.
 * Unknown strings never echo their raw content.
 */
export function classifySkipReason(rawReason) {
  if (rawReason === null || rawReason === undefined) {
    return { code: 'none', category: 'none' };
  }
  const s = String(rawReason).trim();
  if (!s) return { code: 'none', category: 'none' };
  const hit = SKIP_REASON_MAP.get(s);
  if (hit) return { ...hit };
  return { code: 'other_unclassified_skip', category: 'unknown' };
}

const WIN_PATH_RE = /[A-Za-z]:\\[^\s"'`<>|]+/g;
const POSIX_PATH_RE = /(?:^|(?<=[\s"'`=(]))\/(?:root|home|Users|var|tmp|etc|opt)\/[^\s"'`<>|]+/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const RAW_GROUP_RE = /\bgroup:\d+\b/gi;
const RAW_PRIVATE_RE = /\bprivate:\d+\b/gi;
const RAW_ONEBOT_RE = /\bonebot-(?:group|private)-\d+(?:-[A-Za-z0-9_-]+)?\b/gi;
const RAW_BILI_PEER_RE = /\bbili:peer:[^\s"'`,;)}\]]+/gi;
const LONG_HEX_TOKEN_RE = /\b[a-f0-9]{32,}\b/gi;

/**
 * Redact accidental filesystem paths, bearer headers, raw chat scopes, and >=32-char hex tokens.
 * Preserves short anonymized hashes (e.g. group_a1b2c3d4, mid_a1b2c3d4, v:aaaa111122223333).
 */
export function sanitizeString(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(WIN_PATH_RE, '[REDACTED_PATH]')
    .replace(POSIX_PATH_RE, '[REDACTED_PATH]')
    .replace(BEARER_RE, 'Bearer [REDACTED_TOKEN]')
    .replace(RAW_ONEBOT_RE, '[REDACTED_SCOPE]')
    .replace(RAW_GROUP_RE, '[REDACTED_SCOPE]')
    .replace(RAW_PRIVATE_RE, '[REDACTED_SCOPE]')
    .replace(RAW_BILI_PEER_RE, '[REDACTED_SCOPE]')
    .replace(LONG_HEX_TOKEN_RE, '[REDACTED_TOKEN]');
}

/**
 * Recursively drop forbidden output keys and redact sensitive string patterns.
 */
export function sanitizeOutput(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeOutput(item, seen));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_OUTPUT_KEYS.has(k)) continue;
      const cleaned = sanitizeOutput(v, seen);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const STRICT_PATTERNS = [
  ['win_path', /[A-Za-z]:\\[^\s"'`<>|]+/],
  ['posix_path', /(?:^|[\s"'`=(])\/(?:root|home|Users|var|tmp|etc|opt)\/[^\s"'`<>|]+/],
  ['raw_group_scope', /\bgroup:\d+\b/i],
  ['raw_private_scope', /\bprivate:\d+\b/i],
  ['raw_onebot_scope', /\bonebot-(?:group|private)-\d+/i],
  ['raw_bili_peer', /\bbili:peer:/i],
];

/**
 * Assert serialized output contains no extra forbidden tokens, raw scopes, or host paths.
 */
export function assertStrictSanitized(serialized, extraForbidden = []) {
  const hay = String(serialized || '');
  const leaked = [];
  for (const tok of extraForbidden) {
    if (tok !== '' && tok !== null && tok !== undefined && hay.includes(String(tok))) {
      leaked.push('forbidden_token');
      break;
    }
  }
  for (const [label, re] of STRICT_PATTERNS) {
    if (re.test(hay)) leaked.push(label);
  }
  if (leaked.length > 0) {
    throw new Error(`strict sanitization check failed: ${leaked.join(', ')}`);
  }
  return true;
}
