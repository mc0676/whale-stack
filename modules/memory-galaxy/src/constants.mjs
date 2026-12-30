export const SNAPSHOT_VERSION = 1;
export const UNKNOWN_TEXT = '未知';
export const UNKNOWN_SCOPE_KEY = '__unknown__';
export const ALL_SCOPES_KEY = '__all__';
export const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const VALID_KINDS = Object.freeze([
  'person',
  'event',
  'place',
  'preference',
  'knowledge',
]);

export const KIND_SET = new Set(VALID_KINDS);

export const KIND_META = Object.freeze({
  person: Object.freeze({ label: '人物', color: '#66dece', glow: 'rgba(102, 222, 206, 0.34)' }),
  event: Object.freeze({ label: '事件', color: '#f6ba66', glow: 'rgba(246, 186, 102, 0.34)' }),
  place: Object.freeze({ label: '地点', color: '#82b8ff', glow: 'rgba(130, 184, 255, 0.34)' }),
  preference: Object.freeze({ label: '偏好', color: '#f48fb1', glow: 'rgba(244, 143, 177, 0.34)' }),
  knowledge: Object.freeze({ label: '知识', color: '#b996ff', glow: 'rgba(185, 150, 255, 0.34)' }),
  unknown: Object.freeze({ label: UNKNOWN_TEXT, color: '#8899ac', glow: 'rgba(136, 153, 172, 0.24)' }),
});

export function getKindMeta(kind) {
  return KIND_META[kind] || KIND_META.unknown;
}

export function isValidTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function formatCount(value) {
  return isNonNegativeFinite(value) ? String(value) : UNKNOWN_TEXT;
}

export function formatStrength(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? value.toFixed(2)
    : UNKNOWN_TEXT;
}

function pad2(num) {
  return num < 10 ? `0${num}` : String(num);
}

/**
 * 按 UTC+8 格式化 Unix 毫秒时间戳为 YYYY-MM-DD HH:mm。
 * 无效或缺失返回“未知”。
 */
export function formatTimestamp(ms) {
  if (!isValidTimestamp(ms)) return UNKNOWN_TEXT;
  const shifted = new Date(ms + UTC8_OFFSET_MS);
  if (Number.isNaN(shifted.getTime())) return UNKNOWN_TEXT;
  const y = shifted.getUTCFullYear();
  const m = pad2(shifted.getUTCMonth() + 1);
  const d = pad2(shifted.getUTCDate());
  const hh = pad2(shifted.getUTCHours());
  const mm = pad2(shifted.getUTCMinutes());
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * 按 UTC+8 格式化 Unix 毫秒时间戳为 YYYY-MM-DD 日键。
 * 无效或缺失返回 null。
 */
export function toDateKey(ms) {
  if (!isValidTimestamp(ms)) return null;
  const shifted = new Date(ms + UTC8_OFFSET_MS);
  if (Number.isNaN(shifted.getTime())) return null;
  const y = shifted.getUTCFullYear();
  const m = pad2(shifted.getUTCMonth() + 1);
  const d = pad2(shifted.getUTCDate());
  return `${y}-${m}-${d}`;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDateKeyParts(key) {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  const match = DATE_KEY_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const utc = Date.UTC(y, m - 1, d);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() !== m - 1
    || check.getUTCDate() !== d
  ) {
    return null;
  }
  return utc - UTC8_OFFSET_MS;
}

/**
 * 将 YYYY-MM-DD 转为 UTC+8 当日 00:00:00.000 的 Unix 毫秒。
 */
export function parseDateKeyStart(key) {
  return parseDateKeyParts(key);
}

export const DISPLAY_METRICS = Object.freeze(['hitsUsed', 'degree']);

export const NODE_CATEGORIES = Object.freeze([
  'all',
  'daily_digest',
  'open_loop',
  'long_term',
  'person_hub',
]);

export const CATEGORY_META = Object.freeze({
  person_hub: Object.freeze({ label: '人物枢纽', shortLabel: '人物', color: '#66dece' }),
  daily_digest: Object.freeze({ label: '当日回顾', shortLabel: '回顾', color: '#7cc4ff' }),
  open_loop: Object.freeze({ label: '未完事项', shortLabel: '未完', color: '#ffb86b' }),
  long_term: Object.freeze({ label: '长期记忆', shortLabel: '长期', color: '#c4b5fd' }),
});

export function getCategoryMeta(category) {
  return CATEGORY_META[category] || CATEGORY_META.long_term;
}

/**
 * 将 YYYY-MM-DD 转为 UTC+8 当日 23:59:59.999 的 Unix 毫秒（闭区间兼容）。
 */
export function parseDateKeyEnd(key) {
  const start = parseDateKeyParts(key);
  return start == null ? null : start + DAY_MS - 1;
}

/**
 * 将 YYYY-MM-DD 转为 UTC+8 次日 00:00:00.000 的 Unix 毫秒（左闭右开上界）。
 */
export function parseDateKeyEndExclusive(key) {
  const start = parseDateKeyParts(key);
  return start == null ? null : start + DAY_MS;
}

/**
 * 按北京时间（UTC+8）格式化左闭右开区间 [startMs, endExclusiveMs)。
 */
export function formatDateRangeHalfOpen(startMs, endExclusiveMs) {
  if (!isValidTimestamp(startMs) || !isValidTimestamp(endExclusiveMs)) return UNKNOWN_TEXT;
  const s = toDateKey(startMs);
  const e = toDateKey(endExclusiveMs);
  if (!s || !e) return UNKNOWN_TEXT;
  return `[${s}, ${e})`;
}

/**
 * 使用次数对数映射亮度：
 * - hitsUsed 为 null/undefined（未知）时返回暗态（known: false, value: 0.16）。
 * - hitsUsed 为合法非负数（含 0）时返回 log1p 归一化亮度 [0.22, 1.0]。
 */
export function computeBrightness(hitsUsed, maxHitsUsed) {
  if (!isNonNegativeFinite(hitsUsed)) {
    return { value: 0.16, norm: 0, logScore: null, known: false };
  }
  const logScore = Math.log1p(hitsUsed);
  const denom = isNonNegativeFinite(maxHitsUsed) && maxHitsUsed > 0
    ? Math.log1p(maxHitsUsed)
    : 0;
  const norm = denom > 0 ? Math.min(1, Math.max(0, logScore / denom)) : 0;
  const value = 0.22 + 0.78 * norm;
  return { value, norm, logScore, known: true };
}

/**
 * 连接数量对数映射亮度（仅表示有效关联边数，不代表亲密度）。
 * 0 连接仍清晰可见（value: 0.28）。
 */
export function computeDegreeBrightness(degree, maxDegree) {
  const d = isNonNegativeFinite(degree) ? degree : 0;
  const logScore = Math.log1p(d);
  const denom = isNonNegativeFinite(maxDegree) && maxDegree > 0
    ? Math.log1p(maxDegree)
    : 0;
  const norm = denom > 0 ? Math.min(1, Math.max(0, logScore / denom)) : 0;
  const value = 0.28 + 0.72 * norm;
  return { value, norm, logScore, known: true };
}

/**
 * 边强度（0..1）映射到绘制线宽。强度未知时返回细线基准 0.7。
 */
export function computeEdgeWidth(strength) {
  if (typeof strength !== 'number' || !Number.isFinite(strength)) return 0.7;
  const clamped = Math.min(1, Math.max(0, strength));
  return 0.7 + 3.1 * clamped;
}

export function normalizeTextField(value) {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}
