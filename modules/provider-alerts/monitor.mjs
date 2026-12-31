import {
  ALERTABLE_KINDS,
  ALERT_EVENT_TYPES,
  DEFAULT_ALERT_THRESHOLDS,
  DEFAULT_MAX_PROVIDERS,
  DEFAULT_RECOVERY_SUCCESS_THRESHOLD,
  EMIT_ERROR_REASONS,
  INCIDENT_ID_PREFIX,
  PROVIDER_ERROR_KINDS,
  REASON_CODES,
} from './constants.mjs';
import { classifyProviderError } from './classify.mjs';
import {
  buildOpsEvent,
  isValidTs,
  normalizeHttpStatus,
  sanitizeAnonymousId,
  sanitizeModelId,
  sanitizeProviderId,
} from './sanitize.mjs';
import { wrapProviderCall } from './wrapper.mjs';

function positiveInt(v, fallback) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
}

function normalizeThresholds(raw) {
  const result = Object.create(null);
  for (const kind of ALERTABLE_KINDS) {
    result[kind] = DEFAULT_ALERT_THRESHOLDS[kind];
  }
  if (!raw || typeof raw !== 'object') return result;

  for (const kind of ALERTABLE_KINDS) {
    if (!Object.hasOwn(raw, kind)) continue;
    const val = raw[kind];
    if (val === null || val === false || val === Infinity) {
      result[kind] = null; // Explicitly disabled
    } else if (typeof val === 'number' && Number.isInteger(val) && val >= 1) {
      result[kind] = val;
    }
  }
  return result;
}

function isMoreSpecificReason(nextReason, prevReason) {
  const generic = new Set([
    REASON_CODES.HTTP_402,
    REASON_CODES.HTTP_429,
    REASON_CODES.NETWORK_ERROR,
    REASON_CODES.UNKNOWN_ERROR,
  ]);
  return generic.has(prevReason) && !generic.has(nextReason);
}

export function createProviderAlertMonitor(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const emit = typeof opts.emit === 'function' ? opts.emit : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const thresholds = normalizeThresholds(opts.thresholds);
  const recoverySuccessThreshold = positiveInt(
    opts.recoverySuccessThreshold,
    DEFAULT_RECOVERY_SUCCESS_THRESHOLD,
  );
  const maxProviders = positiveInt(opts.maxProviders, DEFAULT_MAX_PROVIDERS);
  const onEmitError = typeof opts.onEmitError === 'function' ? opts.onEmitError : null;

  const providers = new Map();
  let incidentSeq = 0;
  let closed = false;

  const counters = {
    recordedFailures: 0,
    recordedSuccesses: 0,
    alertsOpened: 0,
    alertsSuppressed: 0,
    alertsRecovered: 0,
    ignoredLocalLimits: 0,
    invalidProviderCalls: 0,
    droppedProviders: 0,
    emitErrors: 0,
  };

  function safeNow() {
    try {
      const ts = nowFn();
      return isValidTs(ts) ? ts : null;
    } catch {
      return null;
    }
  }

  function reportEmitError(reasonEnum) {
    counters.emitErrors += 1;
    if (onEmitError) {
      try {
        onEmitError(reasonEnum);
      } catch {
        // Observer callback failures must never propagate into business calls.
      }
    }
  }

  function safeEmit(event) {
    if (!emit) return;
    try {
      const maybePromise = emit(event);
      if (maybePromise !== null
        && (typeof maybePromise === 'object' || typeof maybePromise === 'function')
        && typeof maybePromise.then === 'function') {
        maybePromise.then(
          undefined,
          () => { reportEmitError(EMIT_ERROR_REASONS.REJECTED); },
        );
      }
    } catch {
      reportEmitError(EMIT_ERROR_REASONS.THREW);
    }
  }

  function getOrCreateProvider(provider) {
    let st = providers.get(provider);
    if (st) return st;
    if (providers.size >= maxProviders) return null;
    st = {
      provider,
      totalFailures: 0,
      totalSuccesses: 0,
      consecutiveSuccesses: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      lastFailureKind: null,
      lastReasonCode: null,
      streaks: Object.create(null),
      active: new Map(),
    };
    providers.set(provider, st);
    return st;
  }

  function recordFailure(input) {
    if (closed) {
      return Object.freeze({
        accepted: false,
        reason: 'closed',
        provider: null,
        classification: null,
        action: 'ignored',
        incidentId: null,
        activeAlert: false,
        event: null,
      });
    }

    const payload = input && typeof input === 'object' ? input : {};
    const provider = sanitizeProviderId(payload.provider);
    if (!provider) {
      counters.invalidProviderCalls += 1;
      return Object.freeze({
        accepted: false,
        reason: 'invalid_provider',
        provider: null,
        classification: null,
        action: 'ignored',
        incidentId: null,
        activeAlert: false,
        event: null,
      });
    }

    const classification = classifyProviderError(payload);
    if (classification.kind === PROVIDER_ERROR_KINDS.LOCAL_LIMIT) {
      counters.ignoredLocalLimits += 1;
      const existing = providers.get(provider);
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        classification,
        action: 'ignored_local_limit',
        incidentId: null,
        activeAlert: Boolean(existing && existing.active.size > 0),
        event: null,
      });
    }

    const st = getOrCreateProvider(provider);
    if (!st) {
      counters.droppedProviders += 1;
      return Object.freeze({
        accepted: false,
        reason: 'max_providers_exceeded',
        provider,
        classification,
        action: 'dropped',
        incidentId: null,
        activeAlert: false,
        event: null,
      });
    }

    const at = isValidTs(payload.at) ? payload.at : safeNow();
    const model = sanitizeModelId(payload.model);
    const requestId = sanitizeAnonymousId(payload.requestId);
    const turnId = sanitizeAnonymousId(payload.turnId);

    st.totalFailures += 1;
    st.consecutiveSuccesses = 0;
    st.lastFailureAt = at;
    st.lastFailureKind = classification.kind;
    st.lastReasonCode = classification.reasonCode;
    counters.recordedFailures += 1;

    const kind = classification.kind;
    const threshold = thresholds[kind] ?? null;
    if (threshold === null) {
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        classification,
        action: 'observed',
        incidentId: null,
        activeAlert: st.active.size > 0,
        event: null,
      });
    }

    st.streaks[kind] = (st.streaks[kind] || 0) + 1;

    const existingIncident = st.active.get(kind);
    if (existingIncident) {
      existingIncident.failureCount += 1;
      existingIncident.suppressedCount += 1;
      existingIncident.lastSeenAt = at;
      if (isMoreSpecificReason(classification.reasonCode, existingIncident.reasonCode)) {
        existingIncident.reasonCode = classification.reasonCode;
      }
      if (existingIncident.httpStatus === null && classification.httpStatus !== null) {
        existingIncident.httpStatus = classification.httpStatus;
      }
      counters.alertsSuppressed += 1;
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        classification,
        action: 'alert_suppressed',
        incidentId: existingIncident.incidentId,
        activeAlert: true,
        event: null,
      });
    }

    if (st.streaks[kind] < threshold) {
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        classification,
        action: 'below_threshold',
        incidentId: null,
        activeAlert: st.active.size > 0,
        event: null,
      });
    }

    const incidentId = `${INCIDENT_ID_PREFIX}${++incidentSeq}`;
    const incident = {
      incidentId,
      kind,
      reasonCode: classification.reasonCode,
      httpStatus: classification.httpStatus,
      model,
      openedAt: at,
      lastSeenAt: at,
      failureCount: st.streaks[kind],
      suppressedCount: 0,
    };
    st.active.set(kind, incident);
    counters.alertsOpened += 1;

    const event = buildOpsEvent({
      eventType: ALERT_EVENT_TYPES.ALERT,
      incidentId,
      provider,
      model,
      kind,
      reasonCode: incident.reasonCode,
      httpStatus: incident.httpStatus,
      at,
      openedAt: at,
      failureCount: incident.failureCount,
      suppressedCount: 0,
      requestId,
      turnId,
    });
    safeEmit(event);

    return Object.freeze({
      accepted: true,
      reason: null,
      provider,
      classification,
      action: 'alert_opened',
      incidentId,
      activeAlert: true,
      event,
    });
  }

  function recordSuccess(input) {
    if (closed) {
      return Object.freeze({
        accepted: false,
        reason: 'closed',
        provider: null,
        action: 'ignored',
        recovered: Object.freeze([]),
        events: Object.freeze([]),
      });
    }

    const payload = typeof input === 'string'
      ? { provider: input }
      : (input && typeof input === 'object' ? input : {});
    const provider = sanitizeProviderId(payload.provider);
    if (!provider) {
      counters.invalidProviderCalls += 1;
      return Object.freeze({
        accepted: false,
        reason: 'invalid_provider',
        provider: null,
        action: 'ignored',
        recovered: Object.freeze([]),
        events: Object.freeze([]),
      });
    }

    const st = getOrCreateProvider(provider);
    if (!st) {
      counters.droppedProviders += 1;
      return Object.freeze({
        accepted: false,
        reason: 'max_providers_exceeded',
        provider,
        action: 'dropped',
        recovered: Object.freeze([]),
        events: Object.freeze([]),
      });
    }

    const at = isValidTs(payload.at) ? payload.at : safeNow();
    const model = sanitizeModelId(payload.model);
    const requestId = sanitizeAnonymousId(payload.requestId);
    const turnId = sanitizeAnonymousId(payload.turnId);

    st.totalSuccesses += 1;
    st.consecutiveSuccesses += 1;
    st.lastSuccessAt = at;
    counters.recordedSuccesses += 1;

    // A success breaks consecutive streaks for non-active kinds on THIS provider only.
    for (const kind of Object.keys(st.streaks)) {
      if (!st.active.has(kind)) {
        st.streaks[kind] = 0;
      }
    }

    if (st.active.size === 0) {
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        action: 'steady_ok',
        recovered: Object.freeze([]),
        events: Object.freeze([]),
      });
    }

    if (st.consecutiveSuccesses < recoverySuccessThreshold) {
      return Object.freeze({
        accepted: true,
        reason: null,
        provider,
        action: 'recovering',
        recovered: Object.freeze([]),
        events: Object.freeze([]),
      });
    }

    const recoveredKinds = [];
    const events = [];
    const activeEntries = Array.from(st.active.entries());
    st.active.clear();

    for (const [kind, incident] of activeEntries) {
      st.streaks[kind] = 0;
      const durationMs = incident.openedAt !== null && at !== null && at >= incident.openedAt
        ? Math.round(at - incident.openedAt)
        : null;
      const event = buildOpsEvent({
        eventType: ALERT_EVENT_TYPES.RECOVERED,
        incidentId: incident.incidentId,
        provider,
        model: model ?? incident.model,
        kind,
        reasonCode: incident.reasonCode,
        httpStatus: incident.httpStatus,
        at,
        openedAt: incident.openedAt,
        recoveredAt: at,
        durationMs,
        failureCount: incident.failureCount,
        suppressedCount: incident.suppressedCount,
        recoveredAfterSuccesses: st.consecutiveSuccesses,
        requestId,
        turnId,
      });
      counters.alertsRecovered += 1;
      recoveredKinds.push(kind);
      events.push(event);
      safeEmit(event);
    }

    return Object.freeze({
      accepted: true,
      reason: null,
      provider,
      action: 'recovered',
      recovered: Object.freeze(recoveredKinds),
      events: Object.freeze(events),
    });
  }

  function recordOutcome(input) {
    const payload = input && typeof input === 'object' ? input : {};
    const status = normalizeHttpStatus(payload.httpStatus ?? payload.status ?? payload.statusCode);
    const hasErrorField = payload.error !== undefined && payload.error !== null && payload.error !== ''
      || (typeof payload.err === 'string' && payload.err.trim().length > 0);
    const isOk = (payload.ok === true && !hasErrorField)
      || (payload.ok !== false && !hasErrorField && status !== null && status >= 200 && status < 400);
    return isOk ? recordSuccess(payload) : recordFailure(payload);
  }

  function serializeProvider(st) {
    const activeAlerts = Array.from(st.active.values()).map((inc) => Object.freeze({
      incidentId: inc.incidentId,
      provider: st.provider,
      kind: inc.kind,
      reasonCode: inc.reasonCode,
      httpStatus: inc.httpStatus,
      model: inc.model,
      openedAt: inc.openedAt,
      lastSeenAt: inc.lastSeenAt,
      failureCount: inc.failureCount,
      suppressedCount: inc.suppressedCount,
    }));

    return Object.freeze({
      provider: st.provider,
      status: activeAlerts.length > 0 ? 'alerting' : 'healthy',
      activeKinds: Object.freeze(activeAlerts.map((a) => a.kind)),
      activeAlerts: Object.freeze(activeAlerts),
      totalFailures: st.totalFailures,
      totalSuccesses: st.totalSuccesses,
      consecutiveSuccesses: st.consecutiveSuccesses,
      lastFailureAt: st.lastFailureAt,
      lastSuccessAt: st.lastSuccessAt,
      lastFailureKind: st.lastFailureKind,
      lastReasonCode: st.lastReasonCode,
    });
  }

  function getProviderState(provider) {
    const clean = sanitizeProviderId(provider);
    if (!clean) return null;
    const st = providers.get(clean);
    return st ? serializeProvider(st) : null;
  }

  function isAlerting(provider, kind = null) {
    const clean = sanitizeProviderId(provider);
    if (!clean) return false;
    const st = providers.get(clean);
    if (!st) return false;
    return kind ? st.active.has(kind) : st.active.size > 0;
  }

  function snapshot() {
    const providerList = [];
    const activeAlerts = [];
    for (const st of providers.values()) {
      const view = serializeProvider(st);
      providerList.push(view);
      for (const alert of view.activeAlerts) {
        activeAlerts.push(alert);
      }
    }
    return Object.freeze({
      closed,
      activeAlerts: Object.freeze(activeAlerts),
      providers: Object.freeze(providerList),
      counters: Object.freeze({ ...counters }),
    });
  }

  function stats() {
    let activeAlertCount = 0;
    for (const st of providers.values()) {
      activeAlertCount += st.active.size;
    }
    return Object.freeze({
      ...counters,
      trackedProviders: providers.size,
      activeAlerts: activeAlertCount,
      closed,
    });
  }

  function close() {
    if (closed) return false;
    closed = true;
    providers.clear();
    return true;
  }

  const api = {
    recordFailure,
    recordSuccess,
    recordOutcome,
    getProviderState,
    isAlerting,
    snapshot,
    stats,
    close,
    wrap(fn, wrapOptions) {
      return wrapProviderCall(api, fn, wrapOptions);
    },
  };

  return api;
}
