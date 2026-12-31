import {
  ALERTABLE_KINDS,
  DEFAULT_ALERT_THRESHOLDS,
  DEFAULT_MAX_PROVIDERS,
  DEFAULT_RECOVERY_SUCCESS_THRESHOLD,
  PROVIDER_ERROR_KINDS,
  REASON_CODES,
  classifyProviderError,
  createProviderAlertMonitor,
  normalizeHttpStatus,
} from '../../modules/provider-alerts/index.mjs';

const DEFAULT_MAX_RECENT_EVENTS = 32;
const MAX_RECENT_EVENTS_CAP = 512;

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSY_ENV_VALUES = new Set(['0', 'false', 'no', 'off']);

// Maps pre-classified REASON_CODES enums (e.g. from classifyStreamErrorTransient)
// into signals recognized losslessly by classifyProviderError without passing raw text.
const REASON_CODE_SIGNAL_MAP = Object.freeze({
  [REASON_CODES.BILLING_HARD_LIMIT]: Object.freeze({ code: 'billing_hard_limit_reached' }),
  [REASON_CODES.HTTP_402]: Object.freeze({ httpStatus: 402 }),
  [REASON_CODES.HTTP_429]: Object.freeze({ httpStatus: 429 }),
  [REASON_CODES.CONNECTION_REFUSED]: Object.freeze({ code: 'ECONNREFUSED' }),
  [REASON_CODES.CONNECTION_RESET]: Object.freeze({ code: 'ECONNRESET' }),
  [REASON_CODES.DNS_ERROR]: Object.freeze({ code: 'ENOTFOUND' }),
  [REASON_CODES.TLS_ERROR]: Object.freeze({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
  [REASON_CODES.SOCKET_ERROR]: Object.freeze({ code: 'ECONNRESET' }),
  [REASON_CODES.HTTP_GATEWAY_ERROR]: Object.freeze({ httpStatus: 502 }),
  [REASON_CODES.NETWORK_ERROR]: Object.freeze({ message: 'network error' }),
  [REASON_CODES.AUTH_ERROR]: Object.freeze({ code: 'unauthorized' }),
  [REASON_CODES.MISSING_KEY]: Object.freeze({ code: 'missing_api_key' }),
  [REASON_CODES.SERVER_ERROR]: Object.freeze({ httpStatus: 500 }),
  [REASON_CODES.CLIENT_ERROR]: Object.freeze({ httpStatus: 400 }),
  [REASON_CODES.LOCAL_BUDGET_LIMIT]: Object.freeze({ code: 'local_budget' }),
  [REASON_CODES.LOCAL_CIRCUIT_OPEN]: Object.freeze({ code: 'circuit_open' }),
});

function positiveInt(value, fallback, max = Infinity) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
    return Math.min(value, max);
  }
  return fallback;
}

function parseEnabledFlag(cfgValue, envValue) {
  if (typeof envValue === 'string' && envValue.trim() !== '') {
    const normalized = envValue.trim().toLowerCase();
    if (TRUTHY_ENV_VALUES.has(normalized)) return true;
    if (FALSY_ENV_VALUES.has(normalized)) return false;
    return false;
  }
  return cfgValue === true;
}

function formatEnumOnlyWarn(event) {
  const parts = [
    '[provider-alerts]',
    `event=${event.eventType}`,
    `provider=${event.provider}`,
    `kind=${event.kind}`,
    `reason=${event.reasonCode}`,
    `severity=${event.severity}`,
    `incident=${event.incidentId}`,
    `failures=${event.failureCount}`,
    `suppressed=${event.suppressedCount}`,
  ];
  if (event.httpStatus !== null) parts.push(`httpStatus=${event.httpStatus}`);
  if (event.model) parts.push(`model=${event.model}`);
  if (event.durationMs !== null) parts.push(`durationMs=${event.durationMs}`);
  return parts.join(' ');
}

function detectLocalLimitCode(reason, err, httpStatus) {
  const texts = [];
  if (typeof reason === 'string' && reason.trim()) texts.push(reason.trim());
  if (typeof err === 'string' && err.trim()) texts.push(err.trim());
  for (const s of texts) {
    if (/^circuit[_-]?open$/i.test(s)) return 'circuit_open';
    if (httpStatus === null) {
      if (/^origin-daily-limit$/i.test(s)) return 'origin-daily-limit';
      if (/^budget(?:\s|$)/i.test(s)) return 'local_budget';
    }
  }
  return null;
}

function buildTurnStageFailurePayload({ provider, model, providerError, turnId, at }) {
  if (typeof providerError === 'string') {
    return { provider, model, turnId, at, err: providerError };
  }
  if (providerError instanceof Error) {
    return { provider, model, turnId, at, error: providerError };
  }
  const src = providerError;
  const effectiveProvider = provider ?? src.provider;
  const effectiveModel = model ?? src.model;
  const mappedSignal = typeof src.reasonCode === 'string'
    ? (REASON_CODE_SIGNAL_MAP[src.reasonCode] ?? null)
    : null;

  let httpStatus = normalizeHttpStatus(
    src.httpStatus ?? src.status ?? src.statusCode ?? src.response?.status ?? mappedSignal?.httpStatus,
  );
  let code = src.code ?? src.errorCode ?? src.error_code ?? mappedSignal?.code ?? null;
  let message = src.message ?? mappedSignal?.message ?? null;

  // Preserve known reasonCode directly when not remapped (e.g. insufficient_user_quota, timeout).
  if (!code && typeof src.reasonCode === 'string' && src.reasonCode.trim()) {
    code = src.reasonCode.trim();
  }

  // Fallback when caller supplied only { kind } without code/status.
  if (httpStatus === null && !code && !message && !src.err && !src.error && !src.body) {
    if (src.kind === PROVIDER_ERROR_KINDS.QUOTA) httpStatus = 402;
    else if (src.kind === PROVIDER_ERROR_KINDS.RATE_LIMIT) httpStatus = 429;
    else if (src.kind === PROVIDER_ERROR_KINDS.NETWORK) message = 'network error';
    else if (src.kind === PROVIDER_ERROR_KINDS.LOCAL_LIMIT) code = 'local_budget';
  }

  return {
    provider: effectiveProvider,
    model: effectiveModel,
    turnId,
    at,
    httpStatus,
    code,
    type: src.type ?? src.errorType ?? src.error_type,
    message,
    err: src.err,
    error: src.error,
    body: src.body,
    headers: src.headers,
    response: src.response,
  };
}

/**
 * Normalizes bridge provider-alerts configuration from config object and environment.
 * Defaults to disabled (`enabled: false`); invalid env values fail closed to `false`.
 */
export function normalizeProviderAlertsConfig(cfg, env = process.env) {
  const raw = cfg?.providerAlerts && typeof cfg.providerAlerts === 'object'
    ? cfg.providerAlerts
    : {};
  const enabled = parseEnabledFlag(raw.enabled, env?.WHALE_PROVIDER_ALERTS);

  const thresholds = {
    [PROVIDER_ERROR_KINDS.QUOTA]: DEFAULT_ALERT_THRESHOLDS[PROVIDER_ERROR_KINDS.QUOTA],
    [PROVIDER_ERROR_KINDS.RATE_LIMIT]: DEFAULT_ALERT_THRESHOLDS[PROVIDER_ERROR_KINDS.RATE_LIMIT],
    [PROVIDER_ERROR_KINDS.NETWORK]: DEFAULT_ALERT_THRESHOLDS[PROVIDER_ERROR_KINDS.NETWORK],
  };
  if (raw.thresholds && typeof raw.thresholds === 'object') {
    for (const kind of ALERTABLE_KINDS) {
      if (!Object.hasOwn(raw.thresholds, kind)) continue;
      const val = raw.thresholds[kind];
      if (val === null || val === false || val === Infinity) {
        thresholds[kind] = null;
      } else if (typeof val === 'number' && Number.isInteger(val) && val >= 1) {
        thresholds[kind] = val;
      }
    }
  }

  return Object.freeze({
    enabled,
    thresholds: Object.freeze(thresholds),
    recoverySuccessThreshold: positiveInt(
      raw.recoverySuccessThreshold,
      DEFAULT_RECOVERY_SUCCESS_THRESHOLD,
    ),
    maxRecentEvents: positiveInt(
      raw.maxRecentEvents,
      DEFAULT_MAX_RECENT_EVENTS,
      MAX_RECENT_EVENTS_CAP,
    ),
    maxProviders: positiveInt(raw.maxProviders, DEFAULT_MAX_PROVIDERS, 256),
  });
}

/**
 * Pure transient stream/HTTP error classifier for request-meter.mjs.
 * Returns strictly fixed enum/scalar fields; never retains raw text, headers, or bodies.
 */
export function classifyStreamErrorTransient(err) {
  const classified = classifyProviderError(err);
  return Object.freeze({
    kind: classified.kind,
    reasonCode: classified.reasonCode,
    httpStatus: classified.httpStatus,
  });
}

/**
 * Creates the bridge provider-alerts observability facade.
 * Disabled by default (returns lightweight no-op facade).
 * Ops-only channel (`deliverToChat: false`): never sends chat messages or logs raw payloads.
 */
export function createBridgeProviderAlerts({ cfg, env = process.env, logger = null, now } = {}) {
  const config = normalizeProviderAlertsConfig(cfg, env);

  if (!config.enabled) {
    return Object.freeze({
      enabled: false,
      config,
      recordSmallLlmOutcome() { return null; },
      recordTurnStageOutcome() { return null; },
      classifyStreamErrorTransient,
      snapshot() { return null; },
      recentEvents() { return Object.freeze([]); },
      close() { return false; },
    });
  }

  const events = [];

  const monitor = createProviderAlertMonitor({
    thresholds: config.thresholds,
    recoverySuccessThreshold: config.recoverySuccessThreshold,
    maxProviders: config.maxProviders,
    now,
    emit(event) {
      if (!event || typeof event !== 'object') return;
      const safeEvent = event.deliverToChat === false
        ? (Object.isFrozen(event) ? event : Object.freeze({ ...event }))
        : Object.freeze({ ...event, deliverToChat: false });
      events.push(safeEvent);
      while (events.length > config.maxRecentEvents) {
        events.shift();
      }
      try {
        logger?.warn?.(formatEnumOnlyWarn(safeEvent));
      } catch {
        // Logger failures must never affect business flow.
      }
    },
  });

  function recordSmallLlmOutcome({
    provider,
    model,
    ok,
    reason,
    err,
    httpStatus,
    turnId,
    at,
  } = {}) {
    if (ok === true) {
      return monitor.recordSuccess({ provider, model, turnId, at });
    }
    const normalizedStatus = normalizeHttpStatus(httpStatus);
    const localCode = detectLocalLimitCode(reason, err, normalizedStatus);
    const payload = {
      provider,
      model,
      turnId,
      at,
      httpStatus: normalizedStatus,
    };
    if (localCode) payload.code = localCode;
    if (typeof err === 'string' && err.trim()) {
      payload.err = err;
    } else if (err && typeof err === 'object') {
      payload.error = err;
    }
    if (typeof reason === 'string' && reason.trim()) {
      payload.message = reason;
    }
    return monitor.recordFailure(payload);
  }

  function recordTurnStageOutcome({
    provider,
    model,
    state,
    providerError,
    turnId,
    at,
  } = {}) {
    const normalizedState = typeof state === 'string' ? state.trim().toLowerCase() : '';
    if (
      normalizedState === 'aborted'
      || normalizedState === 'cancelled'
      || normalizedState === 'canceled'
    ) {
      return Object.freeze({
        accepted: true,
        reason: 'skipped_cancelled',
        provider: null,
        action: 'skipped',
        event: null,
      });
    }
    if (normalizedState === 'finished') {
      return monitor.recordSuccess({ provider, model, turnId, at });
    }
    if (normalizedState === 'failed' || normalizedState === 'interrupted') {
      if (
        !providerError
        || (typeof providerError === 'string' && !providerError.trim())
        || (typeof providerError !== 'string' && typeof providerError !== 'object')
      ) {
        return Object.freeze({
          accepted: true,
          reason: 'no_provider_error',
          provider: null,
          action: 'skipped',
          event: null,
        });
      }
      const payload = buildTurnStageFailurePayload({
        provider,
        model,
        providerError,
        turnId,
        at,
      });
      return monitor.recordFailure(payload);
    }
    return Object.freeze({
      accepted: true,
      reason: 'ignored_stage',
      provider: null,
      action: 'skipped',
      event: null,
    });
  }

  function snapshot() {
    const snap = monitor.snapshot();
    return Object.freeze({
      enabled: true,
      ...snap,
      recentEventCount: events.length,
    });
  }

  function recentEvents(limit) {
    if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 0) {
      if (limit === 0) return Object.freeze([]);
      return Object.freeze(events.slice(-limit));
    }
    return Object.freeze([...events]);
  }

  function close() {
    return monitor.close();
  }

  return Object.freeze({
    enabled: true,
    config,
    recordSmallLlmOutcome,
    recordTurnStageOutcome,
    classifyStreamErrorTransient,
    snapshot,
    recentEvents,
    close,
  });
}
