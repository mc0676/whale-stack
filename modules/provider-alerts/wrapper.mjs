import { normalizeHttpStatus } from './sanitize.mjs';

function isPromiseLike(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function resolveContext(opts, args, self) {
  let dynamic = null;
  if (typeof opts.getContext === 'function') {
    try {
      dynamic = opts.getContext(args, self);
    } catch {
      dynamic = null;
    }
  }
  const ctx = dynamic && typeof dynamic === 'object' ? dynamic : {};
  return {
    provider: ctx.provider ?? opts.provider,
    model: ctx.model ?? opts.model ?? null,
    requestId: ctx.requestId ?? opts.requestId ?? null,
    turnId: ctx.turnId ?? opts.turnId ?? null,
  };
}

function inspectTransportResult(value, context) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return { ok: true, payload: context };
  }

  // Standard Fetch Response or plain HTTP response object.
  // Never consume or lock a readable body stream here.
  const status = normalizeHttpStatus(value.status ?? value.statusCode);
  if (status !== null) {
    const isOk = typeof value.ok === 'boolean' ? value.ok : (status >= 200 && status < 400);
    if (isOk) {
      return { ok: true, payload: { ...context, httpStatus: status } };
    }
    const safeBody = (typeof value.body === 'string' || (value.body && typeof value.body === 'object' && typeof value.body.getReader !== 'function' && typeof value.body.pipe !== 'function'))
      ? value.body
      : undefined;
    return {
      ok: false,
      payload: {
        ...context,
        httpStatus: status,
        headers: value.headers,
        body: safeBody,
        code: value.code ?? value.errorCode,
        type: value.type ?? value.errorType,
        error: value.error,
        err: value.err,
        message: value.statusText ?? value.message,
      },
    };
  }

  // Structured client envelope (e.g. SmallLlmClient / memory/llm.mjs `{ ok: false, err }`).
  if (typeof value.ok === 'boolean') {
    if (value.ok) {
      return { ok: true, payload: context };
    }
    return {
      ok: false,
      payload: {
        ...context,
        error: value.error,
        err: value.err,
        code: value.code ?? value.errorCode,
        type: value.type ?? value.errorType,
        httpStatus: value.httpStatus ?? value.status,
        message: value.message,
      },
    };
  }

  return { ok: true, payload: context };
}

/**
 * Non-intrusive wrapper around a provider transport call.
 *
 * Strictly observational:
 * - Preserves `this`, arguments, return value / exact Promise reference, and thrown errors.
 * - Never retries, never switches models, never sends chat messages, never consumes streams.
 */
export function wrapProviderCall(monitor, fn, options = {}) {
  if (!monitor || typeof monitor.recordFailure !== 'function' || typeof monitor.recordSuccess !== 'function') {
    throw new TypeError('wrapProviderCall requires a provider alert monitor instance');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('wrapProviderCall requires a function');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const customInspect = typeof opts.inspectResult === 'function' ? opts.inspectResult : null;

  function observeResult(result, context) {
    try {
      const inspected = customInspect
        ? customInspect(result, context)
        : inspectTransportResult(result, context);
      if (inspected && inspected.ok === false) {
        monitor.recordFailure(inspected.payload ?? context);
      } else {
        monitor.recordSuccess(inspected?.payload ?? context);
      }
    } catch {
      // Observation errors must never break the wrapped transport call.
    }
  }

  function observeThrow(err, context) {
    try {
      monitor.recordFailure({ ...context, error: err });
    } catch {
      // Observation errors must never mask the original transport error.
    }
  }

  return function wrappedProviderCall(...args) {
    const context = resolveContext(opts, args, this);
    let result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      observeThrow(err, context);
      throw err;
    }

    if (isPromiseLike(result)) {
      result.then(
        (resolved) => { observeResult(resolved, context); },
        (rejected) => { observeThrow(rejected, context); },
      );
      return result;
    }

    observeResult(result, context);
    return result;
  };
}
