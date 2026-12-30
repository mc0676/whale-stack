import {
  TOOL_STATES,
  UNKNOWN_TOOL_NAME,
} from './constants.mjs';
import { detectUnobservableReturn } from './sanitize.mjs';

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function safeFinish(trace, payload) {
  try {
    trace.finish(payload);
  } catch {
    // 计量异常不得中断业务调用
  }
}

export function wrapToolCall(trace, fn, options = {}) {
  if (!trace || typeof trace.start !== 'function' || typeof trace.finish !== 'function') {
    throw new TypeError('wrapToolCall(trace, fn, options): trace must expose start() and finish()');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('wrapToolCall(trace, fn, options): fn must be a function');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const getContext = typeof opts.getContext === 'function' ? opts.getContext : null;
  const onUnobservable = typeof opts.onUnobservable === 'function' ? opts.onUnobservable : null;

  // 使用普通函数以完整保留 this 与参数语义，且绝不修改 fn 或全局原型。
  return function wrappedTool(...args) {
    let started = null;
    let signal = null;

    try {
      const ctx = getContext ? getContext(args, this) : null;
      const callName = typeof opts.name === 'function'
        ? opts.name(args, this)
        : (ctx && ctx.name !== undefined ? ctx.name : opts.name);
      const turnId = ctx && ctx.turnId !== undefined ? ctx.turnId : opts.turnId;
      signal = ctx && ctx.signal && typeof ctx.signal.addEventListener === 'function'
        ? ctx.signal
        : null;

      started = trace.start({
        id: ctx ? ctx.id : undefined,
        turnId,
        name: callName,
        retryOf: ctx ? ctx.retryOf : undefined,
      });
    } catch {
      started = null;
      signal = null;
    }

    const activeId = started && started.accepted ? started.id : null;
    let result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      if (activeId) {
        safeFinish(trace, { id: activeId, error: err });
      }
      // 失败绝不重试原调用，原样抛出异常
      throw err;
    }

    // 在判断 thenable 前检测流与生成器，避免消费异步流或误锁读取器
    const unobsKind = detectUnobservableReturn(result);
    if (unobsKind) {
      if (activeId) {
        safeFinish(trace, { id: activeId, state: TOOL_STATES.UNOBSERVABLE, finishedAt: null });
      }
      if (onUnobservable) {
        try {
          onUnobservable({
            id: activeId,
            name: started && started.name ? started.name : UNKNOWN_TOOL_NAME,
            kind: unobsKind,
          });
        } catch {
          // 回调错误不得中断业务
        }
      }
      return result;
    }

    if (!isThenable(result)) {
      if (activeId) {
        safeFinish(trace, { id: activeId, state: TOOL_STATES.OK });
      }
      return result;
    }

    let settled = false;
    let onAbort = null;
    const cleanupSignal = () => {
      if (signal && onAbort && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
      }
      onAbort = null;
    };

    if (activeId && signal) {
      if (signal.aborted) {
        settled = true;
        safeFinish(trace, { id: activeId, state: TOOL_STATES.CANCELLED });
      } else {
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanupSignal();
          safeFinish(trace, { id: activeId, state: TOOL_STATES.CANCELLED });
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          onAbort = null;
        }
      }
    }

    const notifyUnobservable = (kind) => {
      if (!onUnobservable) return;
      try {
        onUnobservable({
          id: activeId,
          name: started && started.name ? started.name : UNKNOWN_TOOL_NAME,
          kind,
        });
      } catch {
        // 回调错误不得中断业务
      }
    };

    const markOk = (value) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const resolvedUnobs = detectUnobservableReturn(value);
      if (resolvedUnobs) {
        if (activeId) {
          safeFinish(trace, { id: activeId, state: TOOL_STATES.UNOBSERVABLE, finishedAt: null });
        }
        notifyUnobservable(resolvedUnobs);
        return;
      }
      if (activeId) {
        safeFinish(trace, { id: activeId, state: TOOL_STATES.OK });
      }
    };

    const markErr = (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      if (activeId) {
        safeFinish(trace, { id: activeId, error: err });
      }
    };

    if (result instanceof Promise) {
      // 挂载旁路观测，直接返回原始 Promise 实例，保持引用与拒绝语义完全一致
      result.then(markOk, markErr);
      return result;
    }

    // 自定义非 Promise thenable：透明透传返回值与异常
    return result.then(
      (value) => {
        markOk(value);
        return value;
      },
      (err) => {
        markErr(err);
        throw err;
      },
    );
  };
}
