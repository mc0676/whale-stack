export const SCHEMA_VERSION = 1;

export const OPS_CHANNEL = 'ops';

export const PROVIDER_ERROR_KINDS = Object.freeze({
  QUOTA: 'quota',
  RATE_LIMIT: 'rate_limit',
  NETWORK: 'network',
  AUTH: 'auth',
  SERVER: 'server',
  CLIENT: 'client',
  LOCAL_LIMIT: 'local_limit',
  UNKNOWN: 'unknown',
});

export const ALERTABLE_KINDS = Object.freeze([
  PROVIDER_ERROR_KINDS.QUOTA,
  PROVIDER_ERROR_KINDS.RATE_LIMIT,
  PROVIDER_ERROR_KINDS.NETWORK,
]);

export const ALERT_EVENT_TYPES = Object.freeze({
  ALERT: 'provider_alert',
  RECOVERED: 'provider_recovered',
});

export const ALERT_SEVERITIES = Object.freeze({
  CRITICAL: 'critical',
  WARNING: 'warning',
  INFO: 'info',
});

export const KIND_SEVERITIES = Object.freeze({
  [PROVIDER_ERROR_KINDS.QUOTA]: ALERT_SEVERITIES.CRITICAL,
  [PROVIDER_ERROR_KINDS.RATE_LIMIT]: ALERT_SEVERITIES.WARNING,
  [PROVIDER_ERROR_KINDS.NETWORK]: ALERT_SEVERITIES.WARNING,
});

export const REASON_CODES = Object.freeze({
  // Quota / balance exhaustion
  INSUFFICIENT_USER_QUOTA: 'insufficient_user_quota',
  INSUFFICIENT_QUOTA: 'insufficient_quota',
  INSUFFICIENT_BALANCE: 'insufficient_balance',
  CREDIT_BALANCE_TOO_LOW: 'credit_balance_too_low',
  BILLING_HARD_LIMIT: 'billing_hard_limit',
  QUOTA_EXCEEDED: 'quota_exceeded',
  HTTP_402: 'http_402',

  // Rate limiting
  RATE_LIMIT_EXCEEDED: 'rate_limit_exceeded',
  OVERLOADED: 'overloaded',
  CONCURRENCY_LIMIT: 'concurrency_limit',
  HTTP_429: 'http_429',

  // Network / transport / gateway
  TIMEOUT: 'timeout',
  CONNECTION_REFUSED: 'connection_refused',
  CONNECTION_RESET: 'connection_reset',
  DNS_ERROR: 'dns_error',
  TLS_ERROR: 'tls_error',
  SOCKET_ERROR: 'socket_error',
  HTTP_GATEWAY_ERROR: 'http_gateway_error',
  NETWORK_ERROR: 'network_error',

  // Non-alertable / distinct upstream & local categories
  AUTH_ERROR: 'auth_error',
  MISSING_KEY: 'missing_key',
  SERVER_ERROR: 'server_error',
  CLIENT_ERROR: 'client_error',
  LOCAL_BUDGET_LIMIT: 'local_budget_limit',
  LOCAL_CIRCUIT_OPEN: 'local_circuit_open',
  BILI_SHARE_LIMIT: 'bili_share_limit',
  UNKNOWN_ERROR: 'unknown_error',
});

export const EMIT_ERROR_REASONS = Object.freeze({
  THREW: 'emit_threw',
  REJECTED: 'emit_rejected',
});

export const UNKNOWN_PROVIDER = 'unknown_provider';
export const INCIDENT_ID_PREFIX = 'pa-inc-';

// Default consecutive failure thresholds before opening an alert per (provider, kind).
// Quota exhaustion alerts immediately on the 1st occurrence; transient rate-limit and network
// errors require consecutive failures by default to avoid single-request noise.
export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  [PROVIDER_ERROR_KINDS.QUOTA]: 1,
  [PROVIDER_ERROR_KINDS.RATE_LIMIT]: 3,
  [PROVIDER_ERROR_KINDS.NETWORK]: 3,
});

export const DEFAULT_RECOVERY_SUCCESS_THRESHOLD = 1;
export const DEFAULT_MAX_PROVIDERS = 64;

// Aligned with bridge/src/delivery-audit-classifier.mjs SAFE_FIXED_NOTICES.
// Never expose HTTP status codes, quota/balance status, provider names, or error traces to chat.
export const SAFE_CHAT_FALLBACK_NOTICE = '这次处理出错了，没能继续。';

export const SAFE_USER_NOTICES = Object.freeze({
  [PROVIDER_ERROR_KINDS.QUOTA]: SAFE_CHAT_FALLBACK_NOTICE,
  [PROVIDER_ERROR_KINDS.RATE_LIMIT]: '这句没能回答，请再试一次。',
  [PROVIDER_ERROR_KINDS.NETWORK]: '这句没能回答，请再试一次。',
  [PROVIDER_ERROR_KINDS.AUTH]: SAFE_CHAT_FALLBACK_NOTICE,
  [PROVIDER_ERROR_KINDS.SERVER]: '这句没能回答，请再试一次。',
  [PROVIDER_ERROR_KINDS.CLIENT]: SAFE_CHAT_FALLBACK_NOTICE,
  [PROVIDER_ERROR_KINDS.LOCAL_LIMIT]: SAFE_CHAT_FALLBACK_NOTICE,
  [PROVIDER_ERROR_KINDS.UNKNOWN]: SAFE_CHAT_FALLBACK_NOTICE,
});
