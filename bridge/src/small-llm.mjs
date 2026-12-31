import { spawn } from 'node:child_process';
import { calendarDayKey } from './shared-utils.mjs';

export const DEFAULT_ORIGIN_LIMITS = Object.freeze({
  mood_judge: { maxDailyCalls: 200, maxTokens: 320, circuitFailures: 3, circuitCooldownMs: 300_000 },
  day_digest: { maxDailyCalls: 120, maxTokens: 320, circuitFailures: 3, circuitCooldownMs: 300_000 },
  wake_gate: { maxDailyCalls: 240, maxTokens: 120, circuitFailures: 3, circuitCooldownMs: 300_000 },
  unknown: { maxDailyCalls: 100, maxTokens: 320, circuitFailures: 3, circuitCooldownMs: 300_000 },
});

/**
 * Unified stateless gateway for auxiliary small-model calls (mood judge, day digest, wake gate).
 * Final user-visible replies are ALWAYS produced by the core model, never by this client.
 */
export class SmallLlmClient {
  constructor({
    llmPath = '',
    logger = null,
    now = Date.now,
    spawnFn = spawn,
    runner = null,
    env = process.env,
    limits = {},
    defaultTimeoutMs = 30_000,
    providerAlerts = null,
    defaultProvider = '',
  } = {}) {
    this.llmPath = llmPath;
    this.logger = logger;
    this.now = now;
    this.spawnFn = spawnFn;
    this.runner = runner;
    this.env = env;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.providerAlerts = providerAlerts;
    this.defaultProvider = String(defaultProvider || env?.WHALE_LLM_PROVIDER || 'deepseek').trim() || 'deepseek';
    this.limits = Object.create(null);
    for (const [k, def] of Object.entries(DEFAULT_ORIGIN_LIMITS)) {
      this.limits[k] = { ...def, ...(limits[k] || {}) };
    }
    for (const [k, val] of Object.entries(limits || {})) {
      if (!this.limits[k]) this.limits[k] = { ...DEFAULT_ORIGIN_LIMITS.unknown, ...val };
    }
    this.stateByOrigin = new Map();
    this.lastDay = calendarDayKey(Math.floor(this.now() / 1000));
  }

  _limitFor(origin) {
    return this.limits[origin] || this.limits.unknown || DEFAULT_ORIGIN_LIMITS.unknown;
  }

  _rollDay(nowMs) {
    const day = calendarDayKey(Math.floor(nowMs / 1000));
    if (day !== this.lastDay) {
      this.lastDay = day;
      for (const st of this.stateByOrigin.values()) {
        st.dailyCalls = 0;
        st.skippedBudget = 0;
        st.skippedCircuit = 0;
      }
    }
  }

  _ensureState(origin, nowMs) {
    this._rollDay(nowMs);
    let st = this.stateByOrigin.get(origin);
    if (!st) {
      st = {
        dailyCalls: 0,
        calls: 0,
        ok: 0,
        errors: 0,
        skippedBudget: 0,
        skippedCircuit: 0,
        consecutiveFailures: 0,
        circuitUntil: 0,
        lastError: '',
        lastCallAt: 0,
      };
      this.stateByOrigin.set(origin, st);
    }
    return st;
  }

  _tripCircuit(st, lim, reason, nowMs) {
    st.circuitUntil = nowMs + Math.max(1000, Number(lim.circuitCooldownMs) || 300_000);
    st.lastError = reason;
    st.consecutiveFailures = 0;
  }

  async run(input, optsOrTurnId = '') {
    const opts = typeof optsOrTurnId === 'string'
      ? { origin: 'unknown', turnId: optsOrTurnId }
      : (optsOrTurnId || {});
    const key = String(opts.origin || '').trim();
    const origin = Object.hasOwn(this.limits, key) ? key : 'unknown';
    const turnId = String(opts.turnId || '');
    const nowMs = this.now();
    const lim = this._limitFor(origin);
    const st = this._ensureState(origin, nowMs);

    if (st.circuitUntil > nowMs) {
      st.skippedCircuit += 1;
      return { ok: false, err: 'circuit-open', skipped: true, origin };
    }

    if (Number.isFinite(lim.maxDailyCalls) && lim.maxDailyCalls >= 0 && st.dailyCalls >= lim.maxDailyCalls) {
      st.skippedBudget += 1;
      st.lastError = 'origin-daily-limit';
      return { ok: false, err: 'origin-daily-limit', skipped: true, origin };
    }

    const cappedMaxTokens = Number.isFinite(lim.maxTokens) && lim.maxTokens > 0
      ? Math.max(1, Math.floor(Math.min(Number(input?.maxTokens) || lim.maxTokens, lim.maxTokens)))
      : input?.maxTokens;
    const payload = cappedMaxTokens !== undefined
      ? { ...input, maxTokens: cappedMaxTokens }
      : { ...input };

    st.calls += 1;
    st.dailyCalls += 1;
    st.lastCallAt = nowMs;

    const out = this.runner
      ? await this._runInjected(payload, { origin, turnId, chatId: opts.chatId || '' })
      : await this._runSubprocess(payload, { origin, turnId });

    const doneMs = this.now();
    const provider = String(opts.provider || this.defaultProvider || 'deepseek');
    const model = String(payload?.model || opts.model || this.env?.WHALE_LLM_MODEL || '');
    if (out?.ok) {
      st.ok += 1;
      st.consecutiveFailures = 0;
      st.lastError = '';
      if (st.circuitUntil <= doneMs) st.circuitUntil = 0;
      try {
        this.providerAlerts?.recordSmallLlmOutcome?.({
          provider,
          model,
          ok: true,
          turnId,
          at: doneMs,
        });
      } catch { /* never break caller */ }
      return out;
    }

    st.errors += 1;
    const errCode = String(out?.err || (out === null ? 'helper-unavailable' : 'invalid-output'));
    st.lastError = errCode;
    const alreadyRecorded = Boolean(out && typeof out === 'object' && out._alertRecorded);
    if (alreadyRecorded) delete out._alertRecorded;
    if (errCode !== 'budget' && !alreadyRecorded) {
      try {
        this.providerAlerts?.recordSmallLlmOutcome?.({
          provider,
          model,
          ok: false,
          err: errCode,
          turnId,
          at: doneMs,
        });
      } catch { /* never break caller */ }
    }
    if (errCode === 'budget') {
      st.skippedBudget += 1;
      this._tripCircuit(st, lim, 'budget', doneMs);
    } else {
      st.consecutiveFailures += 1;
      const threshold = Math.max(1, Number(lim.circuitFailures) || 3);
      if (st.consecutiveFailures >= threshold) {
        this._tripCircuit(st, lim, errCode, doneMs);
      }
    }
    return out;
  }

  async _runInjected(payload, ctx) {
    try {
      return await this.runner(payload, ctx);
    } catch (e) {
      const msg = String(e?.message || e || '');
      const err = /budget/i.test(msg) ? 'budget' : /timeout/i.test(msg) ? 'timeout' : 'runner-error';
      this.logger?.warn?.(`llm helper failed (${ctx.origin}): ${err}`);
      return { ok: false, err };
    }
  }

  _runSubprocess(payload, { origin, turnId }) {
    const llmPath = this.llmPath;
    if (!llmPath) return Promise.resolve({ ok: false, err: 'helper-unavailable' });
    const timeoutMs = Number.isFinite(Number(payload.timeout)) && Number(payload.timeout) > 0
      ? Math.max(this.defaultTimeoutMs, Number(payload.timeout) * 1000 + 2000)
      : this.defaultTimeoutMs;
    return new Promise((resolve) => {
      const childEnv = {
        ...this.env,
        WHALE_TURN_ID: turnId,
        WHALE_LLM_ORIGIN: origin,
      };
      if (this.env.WHALE_JUDGE_BUDGET_DB) {
        childEnv.WHALE_BUDGET_DB = this.env.WHALE_JUDGE_BUDGET_DB;
        childEnv.WHALE_BUDGET_POLICY = this.env.WHALE_JUDGE_BUDGET_POLICY || '{}';
      }
      const child = this.spawnFn(process.execPath, [llmPath], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.resume();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
      child.on('error', (e) => {
        clearTimeout(timer);
        this.logger?.warn?.(`llm helper failed: ${e.message}`);
        resolve(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          // Never retain provider response text, credentials or the prompt in diagnostics.
          let reason = '';
          try { reason = String(JSON.parse(stdout.trim()).error || ''); } catch {}
          const status = /^http ([1-5][0-9]{2})\b/i.exec(reason)?.[1];
          const err = timedOut || /^timeout/.test(reason) ? 'timeout' : status ? 'HTTP ' + status :
            code === 3 ? 'missing-key' : /^budget /.test(reason) ? 'budget' :
              /fetch failed|network|ECONN/i.test(reason) ? 'network' : 'helper-exit-' + code;
          this.logger?.warn?.('llm helper failed: ' + err);
          let alertRecorded = false;
          if (this.providerAlerts?.recordSmallLlmOutcome) {
            try {
              this.providerAlerts.recordSmallLlmOutcome({
                provider: this.defaultProvider || 'deepseek',
                model: String(payload?.model || this.env?.WHALE_LLM_MODEL || ''),
                ok: false,
                err,
                reason,
                httpStatus: status ? Number(status) : undefined,
                turnId,
                at: this.now(),
              });
              alertRecorded = true;
            } catch { /* never break caller */ }
          }
          return resolve(alertRecorded ? { ok: false, err, _alertRecorded: true } : { ok: false, err });
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          this.logger?.warn?.('llm helper bad json output');
          resolve(null);
        }
      });
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    });
  }

  stats(nowMs = this.now()) {
    this._rollDay(nowMs);
    const out = {};
    for (const [origin, st] of this.stateByOrigin.entries()) {
      out[origin] = {
        dailyCalls: st.dailyCalls,
        calls: st.calls,
        ok: st.ok,
        errors: st.errors,
        skippedBudget: st.skippedBudget,
        skippedCircuit: st.skippedCircuit,
        lastError: st.lastError,
        circuitUntil: st.circuitUntil > nowMs ? st.circuitUntil : 0,
      };
    }
    return { day: calendarDayKey(Math.floor(nowMs / 1000)), origins: out };
  }
}
