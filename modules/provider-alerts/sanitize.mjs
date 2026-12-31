import { isValidTs, sanitizeAnonymousId } from '../tool-trace/sanitize.mjs';
import {
  SCHEMA_VERSION,
  OPS_CHANNEL,
  PROVIDER_ERROR_KINDS,
  ALERT_EVENT_TYPES,
  KIND_SEVERITIES,
  ALERT_SEVERITIES,
  REASON_CODES,
  UNKNOWN_PROVIDER,
  SAFE_USER_NOTICES,
  SAFE_CHAT_FALLBACK_NOTICE,
} from './constants.mjs';

const VALID_ERROR_KIND_SET = new Set(Object.values(PROVIDER_ERROR_KINDS));
const VALID_REASON_CODE_SET = new Set(Object.values(REASON_CODES));

const PROVIDER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;
const RAW_NUMERIC_ACCOUNT_RE = /^\d{5,}$/;
const UNSAFE_ENTITY_PREFIX_RE = /^(?:onebot|group|private|qq|bili|user|uid|peer|nick|chat)[-_:.]/i;
const SECRET_TOKEN_RE = /^(?:sk-|rk-|pk-|bearer\b|ghp_|xox[baprs]-|AIza)/i;

const KIND_OPEN_LABELS_ZH = Object.freeze({
  [PROVIDER_ERROR_KINDS.QUOTA]: '额度不足',
  [PROVIDER_ERROR_KINDS.RATE_LIMIT]: '触发限流',
  [PROVIDER_ERROR_KINDS.NETWORK]: '网络异常',
});

const KIND_RECOVERED_LABELS_ZH = Object.freeze({
  [PROVIDER_ERROR_KINDS.QUOTA]: '额度已恢复',
  [PROVIDER_ERROR_KINDS.RATE_LIMIT]: '限流已恢复',
  [PROVIDER_ERROR_KINDS.NETWORK]: '网络已恢复',
});

const TECH_LOG_LEAK_CHECKS = Object.freeze([
  ['secret_credential', /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{10,}|api[_-]?key\s*[:=]\s*[^\s,;]+)/i],
  ['provider_error_code', /\b(?:insufficient_user_quota|insufficient_quota|insufficient_balance|billing_hard_limit_reached|credit_balance_too_low|rate_limit_exceeded|invalid_api_key|new_api_error|one_api_error)\b/i],
  ['http_status_error', /\bhttp\s*(?:status\s*)?(?:401|402|403|429|500|502|503|504|522|524|529)\b(?:\s*[:\-（(]|\s+(?:error|failed|payment|quota|rate|bad\s+gateway|gateway|service|internal))/i],
  ['network_errno', /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ECONNABORTED|UND_ERR_[A-Z_]+|ERR_TLS_[A-Z_]+)\b/],
  ['stack_trace', /(?:^|\n)\s+at\s+(?:async\s+)?[^\n]+\((?:file:\/\/|\/|[A-Za-z]:\\|node:)[^)\n]+:\d+:\d+\)|Traceback \(most recent call last\):/],
  ['json_error_envelope', /\{\s*"error"\s*:\s*\{[^}]{0,300}"(?:code|type|message)"\s*:/i],
  ['upstream_endpoint_url', /https?:\/\/[^\s"'<>]+(?:\/v\d+\/|\/chat\/completions|\/responses|\/messages)/i],
  ['runtime_log_prefix', /^\d{2}:\d{2}:\d{2}\.\d{3}\s+\[(?:DEBUG|INFO|WARN|ERROR)\]\s+|^\[(?:whale|health|bridge|provider-alerts|llm)\]/m],
]);

export { isValidTs, sanitizeAnonymousId };

export function sanitizeProviderId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return null;
  if (!PROVIDER_SLUG_RE.test(trimmed)) return null;
  if (RAW_NUMERIC_ACCOUNT_RE.test(trimmed)) return null;
  if (UNSAFE_ENTITY_PREFIX_RE.test(trimmed)) return null;
  if (SECRET_TOKEN_RE.test(trimmed)) return null;
  if (/^https?$/i.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function sanitizeModelId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return null;
  if (!MODEL_SLUG_RE.test(trimmed)) return null;
  if (trimmed.includes('://') || trimmed.includes('..')) return null;
  if (RAW_NUMERIC_ACCOUNT_RE.test(trimmed)) return null;
  if (UNSAFE_ENTITY_PREFIX_RE.test(trimmed)) return null;
  if (SECRET_TOKEN_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeHttpStatus(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

export function normalizePositiveMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

export function formatOpsSummary({ eventType, provider, kind, failureCount, suppressedCount }) {
  const safeProvider = sanitizeProviderId(provider) ?? UNKNOWN_PROVIDER;
  if (eventType === ALERT_EVENT_TYPES.RECOVERED) {
    const recoveredLabel = KIND_RECOVERED_LABELS_ZH[kind] ?? '接口已恢复';
    const failures = Number.isInteger(failureCount) && failureCount >= 1 ? failureCount : 1;
    const suppressed = Number.isInteger(suppressedCount) && suppressedCount >= 0 ? suppressedCount : 0;
    return `上游 ${safeProvider} ${recoveredLabel}（累计异常 ${failures} 次，去重 ${suppressed} 次）`;
  }
  const openLabel = KIND_OPEN_LABELS_ZH[kind] ?? '接口异常';
  return `上游 ${safeProvider} ${openLabel}（首次告警，后续连续同类异常已去重）`;
}

// Strict whitelist construction of sanitized ops events.
// Never accepts or forwards raw error messages, stacks, bodies, headers, URLs, keys, or chat IDs.
export function buildOpsEvent({
  eventType,
  incidentId,
  provider,
  model = null,
  kind,
  reasonCode,
  httpStatus = null,
  at,
  openedAt,
  recoveredAt = null,
  durationMs = null,
  failureCount = 1,
  suppressedCount = 0,
  recoveredAfterSuccesses = 0,
  requestId = null,
  turnId = null,
} = {}) {
  const safeEventType = eventType === ALERT_EVENT_TYPES.RECOVERED
    ? ALERT_EVENT_TYPES.RECOVERED
    : ALERT_EVENT_TYPES.ALERT;
  const safeProvider = sanitizeProviderId(provider) ?? UNKNOWN_PROVIDER;
  const safeModel = sanitizeModelId(model);
  const safeKind = VALID_ERROR_KIND_SET.has(kind) ? kind : PROVIDER_ERROR_KINDS.UNKNOWN;
  const safeReasonCode = VALID_REASON_CODE_SET.has(reasonCode) ? reasonCode : REASON_CODES.UNKNOWN_ERROR;
  const safeStatus = normalizeHttpStatus(httpStatus);
  const safeIncidentId = sanitizeAnonymousId(incidentId) ?? 'pa-inc-0';
  const safeAt = isValidTs(at) ? at : null;
  const safeOpenedAt = isValidTs(openedAt) ? openedAt : safeAt;
  const safeRecoveredAt = safeEventType === ALERT_EVENT_TYPES.RECOVERED && isValidTs(recoveredAt)
    ? recoveredAt
    : null;

  let safeDurationMs = null;
  if (safeEventType === ALERT_EVENT_TYPES.RECOVERED) {
    if (normalizePositiveMs(durationMs) !== null) {
      safeDurationMs = normalizePositiveMs(durationMs);
    } else if (safeOpenedAt !== null && safeRecoveredAt !== null && safeRecoveredAt >= safeOpenedAt) {
      safeDurationMs = Math.round(safeRecoveredAt - safeOpenedAt);
    }
  }

  const safeFailureCount = Number.isInteger(failureCount) && failureCount >= 1 ? failureCount : 1;
  const safeSuppressedCount = Number.isInteger(suppressedCount) && suppressedCount >= 0 ? suppressedCount : 0;
  const safeRecoveredAfter = safeEventType === ALERT_EVENT_TYPES.RECOVERED
    && Number.isInteger(recoveredAfterSuccesses) && recoveredAfterSuccesses >= 1
    ? recoveredAfterSuccesses
    : 0;

  const severity = safeEventType === ALERT_EVENT_TYPES.RECOVERED
    ? ALERT_SEVERITIES.INFO
    : (KIND_SEVERITIES[safeKind] ?? ALERT_SEVERITIES.WARNING);

  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    channel: OPS_CHANNEL,
    deliverToChat: false,
    eventType: safeEventType,
    incidentId: safeIncidentId,
    provider: safeProvider,
    model: safeModel,
    kind: safeKind,
    severity,
    reasonCode: safeReasonCode,
    httpStatus: safeStatus,
    at: safeAt,
    openedAt: safeOpenedAt,
    recoveredAt: safeRecoveredAt,
    durationMs: safeDurationMs,
    failureCount: safeFailureCount,
    suppressedCount: safeSuppressedCount,
    recoveredAfterSuccesses: safeRecoveredAfter,
    requestId: sanitizeAnonymousId(requestId),
    turnId: sanitizeAnonymousId(turnId),
    summary: formatOpsSummary({
      eventType: safeEventType,
      provider: safeProvider,
      kind: safeKind,
      failureCount: safeFailureCount,
      suppressedCount: safeSuppressedCount,
    }),
  });
}

// Fixed non-technical notice for chat surfaces if a caller needs a user-facing fallback.
// This module never sends chat messages itself.
export function safeUserNoticeFor(kind) {
  return SAFE_USER_NOTICES[kind] ?? SAFE_CHAT_FALLBACK_NOTICE;
}

// Transient in-memory leakage guard to verify outbound chat text never carries provider tech logs.
// Returns only fixed enum reasons — never echoes input text, snippets, or hashes.
export function detectProviderTechLogLeak(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return Object.freeze({ leaked: false, reasons: Object.freeze([]) });
  }
  const reasons = [];
  for (const [reason, pattern] of TECH_LOG_LEAK_CHECKS) {
    if (pattern.test(text)) {
      reasons.push(reason);
    }
  }
  return Object.freeze({
    leaked: reasons.length > 0,
    reasons: Object.freeze(reasons),
  });
}
