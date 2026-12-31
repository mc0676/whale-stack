import { classifyError as classifyToolError } from '../tool-trace/sanitize.mjs';
import { ERROR_KINDS as TOOL_ERROR_KINDS } from '../tool-trace/constants.mjs';
import { PROVIDER_ERROR_KINDS, REASON_CODES } from './constants.mjs';
import { normalizeHttpStatus } from './sanitize.mjs';

const MAX_INSPECT_CHARS = 4096;

// Transient code sets for upstream transport classification.
const CONNECTION_REFUSED_CODES = new Set(['ECONNREFUSED']);
const CONNECTION_RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'UND_ERR_DESTROYED']);
const DNS_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME']);
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ETIME',
  'ESOCKETTIMEDOUT',
  'ERR_TIMEOUT',
  'ABORT_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'HPE_INVALID_CONSTANT',
]);
const GENERIC_NETWORK_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'ERR_NETWORK']);

const GATEWAY_HTTP_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524]);

// Explicit local/platform limits that are NOT upstream provider quota exhaustion.
const BILI_SHARE_LIMIT_RE = /\b(?:bili[_-]?share[_-]?(?:limit|quota)|share[_-]?limit[_-]?exceeded)\b|b站分享限额|bilibili\s+share\s+(?:limit|quota)/i;
const LOCAL_CIRCUIT_RE = /\b(?:circuit[_-]?open|local[_-]?circuit)\b/i;
const LOCAL_BUDGET_RE = /\b(?:origin-daily-limit|memory budget unavailable|budget unavailable or exceeded|budget exceeded|missing budget reservation|unbound request: cannot assign turn budget|local[_-]?budget)\b|^budget(?:\s|$)/i;

// Upstream quota / balance exhaustion patterns (checked before generic 429 rate-limit).
const QUOTA_PATTERNS = Object.freeze([
  [REASON_CODES.INSUFFICIENT_USER_QUOTA, /\binsufficient_user_quota\b|user\s+quota\s+is\s+not\s+enough|remain\s+quota/i],
  [REASON_CODES.INSUFFICIENT_QUOTA, /\binsufficient_quota\b|exceeded\s+your\s+current\s+quota/i],
  [REASON_CODES.INSUFFICIENT_BALANCE, /\binsufficient_balance\b|\bbalance_not_enough\b|insufficient\s+balance|余额不足|欠费|账户余额/i],
  [REASON_CODES.CREDIT_BALANCE_TOO_LOW, /\bcredit_balance_too_low\b|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits?/i],
  [REASON_CODES.BILLING_HARD_LIMIT, /\bbilling_hard_limit_reached\b|hard\s+limit\s+has\s+been\s+reached|billing\s+limit\s+reached/i],
  [REASON_CODES.QUOTA_EXCEEDED, /\b(?:quota_exceeded|user_quota_exhausted|quota_exhausted|payment_required)\b|额度不足|额度已耗尽|额度用完/i],
]);

// Upstream rate-limit patterns.
const RATE_LIMIT_PATTERNS = Object.freeze([
  [REASON_CODES.OVERLOADED, /\b(?:overloaded_error|service_overloaded|engine_overloaded)\b|overloaded/i],
  [REASON_CODES.CONCURRENCY_LIMIT, /\b(?:concurrency_limit|too_many_concurrent)\b|concurrent\s+requests?\s+limit/i],
  [REASON_CODES.RATE_LIMIT_EXCEEDED, /\b(?:rate_limit_exceeded|rate_limited|too_many_requests|throttling|throttled|rpm_limit|tpm_limit|qps_limit)\b|rate\s+limit|too\s+many\s+requests|请求过于频繁|触发限流|限流/i],
]);

// Upstream auth patterns.
const AUTH_PATTERNS = Object.freeze([
  [REASON_CODES.MISSING_KEY, /\b(?:missing-key|missing_api_key|no\s+llm\s+key)\b/i],
  [REASON_CODES.AUTH_ERROR, /\b(?:invalid_api_key|authentication_error|unauthorized|invalid_auth|api_key_invalid|permission_denied)\b/i],
]);

// Network / transport phrase patterns (used only when structured code is absent).
const NETWORK_PATTERNS = Object.freeze([
  [REASON_CODES.TIMEOUT, /\b(?:timed?\s*out|timeout|aborted\s+due\s+to\s+timeout)\b/i],
  [REASON_CODES.CONNECTION_REFUSED, /\beconnrefused\b|connection\s+refused/i],
  [REASON_CODES.CONNECTION_RESET, /\beconnreset\b|socket\s+hang\s+up|connection\s+reset|premature\s+close|other\s+side\s+closed/i],
  [REASON_CODES.DNS_ERROR, /\b(?:enotfound|eai_again|getaddrinfo)\b|dns\s+(?:lookup|error|failed)/i],
  [REASON_CODES.TLS_ERROR, /\b(?:self[- ]signed\s+certificate|certificate\s+has\s+expired|unable\s+to\s+verify|tls\s+handshake|ssl\s+error)\b/i],
  [REASON_CODES.NETWORK_ERROR, /\b(?:fetch\s+failed|network\s+error|network\s+unreachable|host\s+unreachable|enetunreach|ehostunreach)\b|^network$/i],
]);

const HTTP_STATUS_IN_TEXT_RE = /\bhttp(?:\s+status)?\s+([1-5]\d{2})\b/i;

function clipString(value) {
  if (typeof value !== 'string') return '';
  return value.length > MAX_INSPECT_CHARS ? value.slice(0, MAX_INSPECT_CHARS) : value;
}

function tryParseEmbeddedJson(rawText) {
  const s = clipString(rawText).trim();
  if (!s) return null;
  const start = s.indexOf('{');
  if (start < 0) return null;
  const candidate = s.slice(start);
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractRetryAfterMs(headers) {
  if (!headers) return null;
  let raw = null;
  if (typeof headers.get === 'function') {
    raw = headers.get('retry-after');
  } else if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'retry-after') {
        raw = v;
        break;
      }
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 1000);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return Math.round(Number(trimmed) * 1000);
    }
  }
  return null;
}

function collectSignals(input) {
  const errObj = input && typeof input === 'object'
    ? (input.error instanceof Error || (input.error && typeof input.error === 'object') ? input.error : input)
    : null;

  // Walk up to 3 levels of `.cause` safely (cycle-guarded) for Node/Undici fetch errors.
  const causeChain = [];
  const seenCauses = new Set();
  if (errObj) seenCauses.add(errObj);
  let cursor = errObj?.cause;
  while (cursor && typeof cursor === 'object' && !seenCauses.has(cursor) && causeChain.length < 3) {
    seenCauses.add(cursor);
    causeChain.push(cursor);
    cursor = cursor.cause;
  }
  const causeObj = causeChain[0] ?? null;

  let httpStatus = normalizeHttpStatus(
    input?.httpStatus
    ?? input?.status
    ?? input?.statusCode
    ?? input?.response?.status
    ?? errObj?.httpStatus
    ?? errObj?.status
    ?? errObj?.statusCode
    ?? errObj?.response?.status
    ?? causeObj?.status
    ?? causeObj?.statusCode,
  );

  const structuredCodes = [];
  const structuredTypes = [];
  const textFragments = [];
  const errorNodes = [];

  function pushText(v) {
    const clipped = clipString(v).trim();
    if (clipped) textFragments.push(clipped);
  }

  function pushCode(v) {
    const clipped = clipString(v).trim();
    if (clipped) structuredCodes.push(clipped);
  }

  function pushType(v) {
    const clipped = clipString(v).trim();
    if (clipped) structuredTypes.push(clipped);
  }

  function inspectBodyObject(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (httpStatus === null) {
      httpStatus = normalizeHttpStatus(obj.status ?? obj.statusCode ?? obj.httpStatus);
    }
    pushCode(obj.code ?? obj.errorCode ?? obj.error_code);
    pushType(obj.type ?? obj.errorType ?? obj.error_type);
    pushText(obj.message);
    pushText(obj.err);
    if (typeof obj.error === 'string') {
      pushText(obj.error);
    } else if (obj.error && typeof obj.error === 'object') {
      pushCode(obj.error.code ?? obj.error.errorCode ?? obj.error.error_code);
      pushType(obj.error.type ?? obj.error.errorType ?? obj.error.error_type);
      pushText(obj.error.message);
      pushText(obj.error.status);
    }
  }

  if (typeof input === 'string') {
    pushText(input);
    const parsed = tryParseEmbeddedJson(input);
    if (parsed) inspectBodyObject(parsed);
  } else if (input && typeof input === 'object') {
    if (input instanceof Error) errorNodes.push(input);
    if (errObj && errObj !== input) errorNodes.push(errObj);
    for (const c of causeChain) errorNodes.push(c);

    pushCode(input.code ?? input.errorCode ?? input.error_code);
    pushType(input.type ?? input.errorType ?? input.error_type);
    pushText(input.message);
    pushText(input.err);
    if (typeof input.error === 'string') {
      pushText(input.error);
      const parsed = tryParseEmbeddedJson(input.error);
      if (parsed) inspectBodyObject(parsed);
    } else if (input.error && typeof input.error === 'object') {
      inspectBodyObject(input.error);
    }

    if (typeof input.body === 'string') {
      pushText(input.body);
      const parsed = tryParseEmbeddedJson(input.body);
      if (parsed) inspectBodyObject(parsed);
    } else if (input.body && typeof input.body === 'object') {
      inspectBodyObject(input.body);
    }

    if (typeof input.response?.body === 'string') {
      pushText(input.response.body);
      const parsed = tryParseEmbeddedJson(input.response.body);
      if (parsed) inspectBodyObject(parsed);
    } else if (input.response?.body && typeof input.response.body === 'object') {
      inspectBodyObject(input.response.body);
    }

    for (const c of causeChain) {
      pushCode(c.code);
      pushType(c.name);
      pushText(c.message);
    }

    // Parse embedded JSON inside err/message strings (e.g. memory/llm.mjs `http 402: {...}`).
    for (const frag of [...textFragments]) {
      const parsed = tryParseEmbeddedJson(frag);
      if (parsed) inspectBodyObject(parsed);
    }
  }

  const combinedMeta = [...structuredCodes, ...structuredTypes].join(' ');
  const combinedText = [combinedMeta, ...textFragments].filter(Boolean).join(' ');

  if (httpStatus === null && combinedText) {
    const match = HTTP_STATUS_IN_TEXT_RE.exec(combinedText);
    if (match) {
      httpStatus = normalizeHttpStatus(match[1]);
    }
  }

  const retryAfterMs = extractRetryAfterMs(input?.headers ?? input?.response?.headers ?? errObj?.headers);

  return {
    httpStatus,
    structuredCodes,
    structuredTypes,
    combinedMeta,
    combinedText,
    errorNodes,
    retryAfterMs,
  };
}

function matchPatterns(text, patterns) {
  if (!text) return null;
  for (const [reasonCode, pattern] of patterns) {
    if (pattern.test(text)) return reasonCode;
  }
  return null;
}

function classifyNetworkCode(codes, errorNodes) {
  for (const raw of codes) {
    const code = raw.toUpperCase();
    if (TIMEOUT_CODES.has(code)) return REASON_CODES.TIMEOUT;
    if (CONNECTION_REFUSED_CODES.has(code)) return REASON_CODES.CONNECTION_REFUSED;
    if (CONNECTION_RESET_CODES.has(code)) return REASON_CODES.CONNECTION_RESET;
    if (DNS_ERROR_CODES.has(code)) return REASON_CODES.DNS_ERROR;
    if (TLS_ERROR_CODES.has(code)) return REASON_CODES.TLS_ERROR;
    if (GENERIC_NETWORK_CODES.has(code)) return REASON_CODES.NETWORK_ERROR;
  }
  // Reuse modules/tool-trace/sanitize.mjs classifyError for Error name/code timeout detection.
  for (const node of errorNodes) {
    const toolKind = classifyToolError(node);
    if (toolKind === TOOL_ERROR_KINDS.TIMEOUT) return REASON_CODES.TIMEOUT;
  }
  return null;
}

function makeClassification({ kind, reasonCode, httpStatus = null, retryAfterMs = null }) {
  const isQuota = kind === PROVIDER_ERROR_KINDS.QUOTA;
  const isRateLimit = kind === PROVIDER_ERROR_KINDS.RATE_LIMIT;
  const isNetwork = kind === PROVIDER_ERROR_KINDS.NETWORK;
  const isUpstream = kind !== PROVIDER_ERROR_KINDS.LOCAL_LIMIT && kind !== PROVIDER_ERROR_KINDS.UNKNOWN;
  const retryable = isRateLimit || isNetwork || kind === PROVIDER_ERROR_KINDS.SERVER;

  return Object.freeze({
    kind,
    reasonCode,
    httpStatus,
    retryAfterMs,
    isQuota,
    isRateLimit,
    isNetwork,
    isUpstream,
    retryable,
  });
}

/**
 * Pure, transient upstream model-provider error classifier.
 *
 * Inspects structured fields and optional raw error strings in memory ONLY,
 * returning strictly fixed enum/scalar fields. Never returns raw messages,
 * response bodies, headers, URLs, API keys, or stack traces.
 */
export function classifyProviderError(input) {
  const {
    httpStatus,
    structuredCodes,
    combinedMeta,
    combinedText,
    errorNodes,
    retryAfterMs,
  } = collectSignals(input);

  // 1. Local / non-upstream limits MUST be separated before upstream quota/rate-limit checks.
  if (BILI_SHARE_LIMIT_RE.test(combinedText)) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.LOCAL_LIMIT,
      reasonCode: REASON_CODES.BILI_SHARE_LIMIT,
      httpStatus,
    });
  }
  if (LOCAL_CIRCUIT_RE.test(combinedText)) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.LOCAL_LIMIT,
      reasonCode: REASON_CODES.LOCAL_CIRCUIT_OPEN,
      httpStatus,
    });
  }
  if (httpStatus === null && LOCAL_BUDGET_RE.test(combinedText)) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.LOCAL_LIMIT,
      reasonCode: REASON_CODES.LOCAL_BUDGET_LIMIT,
      httpStatus: null,
    });
  }

  // 2. Upstream quota / balance exhaustion (HTTP 402 or explicit quota/balance code even on 429/400).
  const quotaReason = matchPatterns(combinedMeta, QUOTA_PATTERNS)
    ?? matchPatterns(combinedText, QUOTA_PATTERNS);
  if (quotaReason) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.QUOTA,
      reasonCode: quotaReason,
      httpStatus,
    });
  }
  if (httpStatus === 402) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.QUOTA,
      reasonCode: REASON_CODES.HTTP_402,
      httpStatus: 402,
    });
  }

  // 3. Upstream rate limiting (HTTP 429 / 529 or explicit rate-limit code).
  const rateReason = matchPatterns(combinedMeta, RATE_LIMIT_PATTERNS)
    ?? matchPatterns(combinedText, RATE_LIMIT_PATTERNS);
  if (httpStatus === 429 || httpStatus === 529 || rateReason) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.RATE_LIMIT,
      reasonCode: rateReason ?? (httpStatus === 529 ? REASON_CODES.OVERLOADED : REASON_CODES.HTTP_429),
      httpStatus,
      retryAfterMs,
    });
  }

  // 4. Network / transport / timeout / gateway errors.
  const netCodeReason = classifyNetworkCode(structuredCodes, errorNodes);
  if (netCodeReason) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.NETWORK,
      reasonCode: netCodeReason,
      httpStatus,
    });
  }
  if (httpStatus !== null && GATEWAY_HTTP_STATUSES.has(httpStatus)) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.NETWORK,
      reasonCode: REASON_CODES.HTTP_GATEWAY_ERROR,
      httpStatus,
    });
  }
  if (httpStatus === null) {
    const netTextReason = matchPatterns(combinedText, NETWORK_PATTERNS);
    if (netTextReason) {
      return makeClassification({
        kind: PROVIDER_ERROR_KINDS.NETWORK,
        reasonCode: netTextReason,
        httpStatus: null,
      });
    }
  }

  // 5. Upstream auth errors (401/403 or explicit auth/missing-key code).
  const authReason = matchPatterns(combinedMeta, AUTH_PATTERNS)
    ?? matchPatterns(combinedText, AUTH_PATTERNS);
  if (httpStatus === 401 || httpStatus === 403 || authReason) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.AUTH,
      reasonCode: authReason ?? REASON_CODES.AUTH_ERROR,
      httpStatus,
    });
  }

  // 6. Upstream server errors (500 / 503 / other 5xx not already matched as gateway/overloaded).
  if (httpStatus !== null && httpStatus >= 500 && httpStatus <= 599) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.SERVER,
      reasonCode: REASON_CODES.SERVER_ERROR,
      httpStatus,
    });
  }

  // 7. Client / request validation errors (4xx other than 401/402/403/429).
  if (httpStatus !== null && httpStatus >= 400 && httpStatus <= 499) {
    return makeClassification({
      kind: PROVIDER_ERROR_KINDS.CLIENT,
      reasonCode: REASON_CODES.CLIENT_ERROR,
      httpStatus,
    });
  }

  // 8. Fallback: AbortError without explicit timeout message (e.g. fetch timeout via AbortController)
  //    is distinguished from explicit cancellation only when timeout/network signal is present;
  //    otherwise classify as unknown so caller-initiated aborts do not falsely open network alerts.
  return makeClassification({
    kind: PROVIDER_ERROR_KINDS.UNKNOWN,
    reasonCode: REASON_CODES.UNKNOWN_ERROR,
    httpStatus,
  });
}
