import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyStreamErrorTransient,
  createBridgeProviderAlerts,
  normalizeProviderAlertsConfig,
} from '../src/provider-alerts-wiring.mjs';

test('provider-alerts-wiring: disabled by default returns lightweight no-op facade', () => {
  const cfg = normalizeProviderAlertsConfig({}, {});
  assert.equal(cfg.enabled, false);
  assert.deepEqual(cfg.thresholds, { quota: 1, rate_limit: 3, network: 3 });
  assert.equal(cfg.recoverySuccessThreshold, 1);
  assert.equal(cfg.maxRecentEvents, 32);

  // Invalid env flag fails closed to disabled
  const invalidEnvCfg = normalizeProviderAlertsConfig(
    { providerAlerts: { enabled: true } },
    { WHALE_PROVIDER_ALERTS: 'maybe' },
  );
  assert.equal(invalidEnvCfg.enabled, false);

  // Env flag can explicitly enable when cfg does not
  const envEnabledCfg = normalizeProviderAlertsConfig({}, { WHALE_PROVIDER_ALERTS: '1' });
  assert.equal(envEnabledCfg.enabled, true);

  const warnings = [];
  const facade = createBridgeProviderAlerts({
    cfg: {},
    env: {},
    logger: { warn: (msg) => warnings.push(msg) },
  });

  assert.equal(facade.enabled, false);
  assert.equal(facade.snapshot(), null);
  assert.deepEqual(facade.recentEvents(), []);
  assert.equal(
    facade.recordSmallLlmOutcome({
      provider: 'aihubmix',
      model: 'gpt-4o-mini',
      ok: false,
      httpStatus: 402,
      reason: 'insufficient_user_quota',
    }),
    null,
  );
  assert.equal(
    facade.recordTurnStageOutcome({
      provider: 'aihubmix',
      model: 'gpt-4o-mini',
      state: 'failed',
      providerError: { httpStatus: 402, code: 'insufficient_user_quota' },
    }),
    null,
  );
  assert.equal(facade.snapshot(), null);
  assert.deepEqual(facade.recentEvents(), []);
  assert.equal(warnings.length, 0);
  assert.equal(facade.close(), false);
});

test('provider-alerts-wiring: 402 insufficient_user_quota opens single alert, deduplicates, and recovers', () => {
  let clock = 1_700_000_000_000;
  const warnings = [];
  const alerts = createBridgeProviderAlerts({
    cfg: { providerAlerts: { enabled: true } },
    env: {},
    logger: { warn: (msg) => warnings.push(msg) },
    now: () => clock,
  });

  assert.equal(alerts.enabled, true);

  // 1st 402 opens alert immediately (quota threshold = 1)
  const r1 = alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'deepseek-chat',
    ok: false,
    httpStatus: 402,
    reason: 'http 402: {"error":{"code":"insufficient_user_quota","message":"quota exhausted"}}',
    turnId: 'turn-1',
    at: clock,
  });
  assert.equal(r1.action, 'alert_opened');
  assert.equal(r1.classification.kind, 'quota');
  assert.equal(r1.classification.reasonCode, 'insufficient_user_quota');
  assert.equal(r1.classification.httpStatus, 402);
  assert.equal(r1.event.deliverToChat, false);
  assert.equal(r1.event.channel, 'ops');
  assert.equal(alerts.recentEvents().length, 1);
  assert.equal(warnings.length, 1);

  // 2nd and 3rd 402s are deduplicated (no extra ops events or warnings)
  clock += 5_000;
  const r2 = alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'deepseek-chat',
    ok: false,
    httpStatus: 402,
    err: 'HTTP 402',
    at: clock,
  });
  assert.equal(r2.action, 'alert_suppressed');
  assert.equal(r2.incidentId, r1.incidentId);
  assert.equal(r2.event, null);

  clock += 5_000;
  const r3 = alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'deepseek-chat',
    ok: false,
    httpStatus: 402,
    reason: 'insufficient_user_quota',
    at: clock,
  });
  assert.equal(r3.action, 'alert_suppressed');
  assert.equal(alerts.recentEvents().length, 1);
  assert.equal(warnings.length, 1);

  const snapDuring = alerts.snapshot();
  assert.equal(snapDuring.enabled, true);
  assert.equal(snapDuring.activeAlerts.length, 1);
  assert.equal(snapDuring.activeAlerts[0].failureCount, 3);
  assert.equal(snapDuring.activeAlerts[0].suppressedCount, 2);
  assert.equal(snapDuring.counters.alertsOpened, 1);
  assert.equal(snapDuring.counters.alertsSuppressed, 2);

  // Single success recovers alert and emits provider_recovered
  clock += 10_000;
  const rec = alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'deepseek-chat',
    ok: true,
    turnId: 'turn-2',
    at: clock,
  });
  assert.equal(rec.action, 'recovered');
  assert.deepEqual(rec.recovered, ['quota']);
  assert.equal(alerts.recentEvents().length, 2);
  assert.equal(alerts.recentEvents()[1].eventType, 'provider_recovered');
  assert.equal(alerts.recentEvents()[1].deliverToChat, false);
  assert.equal(alerts.recentEvents()[1].durationMs, 20_000);
  assert.equal(alerts.recentEvents()[1].suppressedCount, 2);
  assert.equal(warnings.length, 2);

  const snapAfter = alerts.snapshot();
  assert.equal(snapAfter.activeAlerts.length, 0);
  assert.equal(snapAfter.counters.alertsRecovered, 1);
  assert.equal(alerts.close(), true);
});

test('provider-alerts-wiring: local_limit (budget, origin-daily-limit, circuit-open) auto-ignored', () => {
  const warnings = [];
  const alerts = createBridgeProviderAlerts({
    cfg: { providerAlerts: { enabled: true } },
    env: {},
    logger: { warn: (msg) => warnings.push(msg) },
    now: () => 1_700_000_000_000,
  });

  const cases = [
    { err: 'budget', reason: 'budget exceeded' },
    { err: 'helper-exit-1', reason: 'budget' },
    { err: 'origin-daily-limit' },
    { err: 'circuit-open' },
    { reason: 'origin-daily-limit' },
    { reason: 'circuit-open' },
  ];

  for (const c of cases) {
    const res = alerts.recordSmallLlmOutcome({
      provider: 'deepseek',
      model: 'deepseek-chat',
      ok: false,
      ...c,
    });
    assert.equal(res.action, 'ignored_local_limit', `expected ignored_local_limit for ${JSON.stringify(c)}`);
    assert.equal(res.classification.kind, 'local_limit');
    assert.equal(res.event, null);
  }

  const snap = alerts.snapshot();
  assert.equal(snap.activeAlerts.length, 0);
  assert.equal(snap.counters.recordedFailures, 0);
  assert.equal(snap.counters.ignoredLocalLimits, cases.length);
  assert.equal(alerts.recentEvents().length, 0);
  assert.equal(warnings.length, 0);
});

test('provider-alerts-wiring: cross-provider isolation prevents bleed-over', () => {
  let clock = 1_700_000_000_000;
  const alerts = createBridgeProviderAlerts({
    cfg: { providerAlerts: { enabled: true } },
    env: {},
    now: () => clock,
  });

  // Provider A opens a quota alert
  const openA = alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'claude-sonnet',
    ok: false,
    httpStatus: 402,
    reason: 'insufficient_user_quota',
    at: clock,
  });
  assert.equal(openA.action, 'alert_opened');

  // Provider B succeeds repeatedly — must NOT clear Provider A's alert
  clock += 1_000;
  const okB = alerts.recordSmallLlmOutcome({
    provider: 'deepseek',
    model: 'deepseek-chat',
    ok: true,
    at: clock,
  });
  assert.equal(okB.action, 'steady_ok');

  const snap = alerts.snapshot();
  assert.equal(snap.activeAlerts.length, 1);
  assert.equal(snap.activeAlerts[0].provider, 'aihubmix');
  const provA = snap.providers.find((p) => p.provider === 'aihubmix');
  const provB = snap.providers.find((p) => p.provider === 'deepseek');
  assert.equal(provA.status, 'alerting');
  assert.equal(provB.status, 'healthy');

  // Provider B gets 2 rate_limits (below threshold 3) — does NOT alert
  alerts.recordSmallLlmOutcome({ provider: 'deepseek', ok: false, httpStatus: 429, at: clock + 100 });
  const r2 = alerts.recordSmallLlmOutcome({ provider: 'deepseek', ok: false, httpStatus: 429, at: clock + 200 });
  assert.equal(r2.action, 'below_threshold');
  assert.equal(alerts.snapshot().activeAlerts.length, 1);
});

test('provider-alerts-wiring: /report/turn-stage finished, failed/interrupted, aborted/cancelled handling', () => {
  let clock = 1_700_000_000_000;
  const alerts = createBridgeProviderAlerts({
    cfg: { providerAlerts: { enabled: true, thresholds: { network: 2 } } },
    env: {},
    now: () => clock,
  });

  // aborted / cancelled are always skipped (even if providerError is passed)
  const ab = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'aborted',
    providerError: { httpStatus: 402, code: 'insufficient_user_quota' },
    turnId: 't-abort',
    at: clock,
  });
  assert.equal(ab.action, 'skipped');

  const canc = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'cancelled',
    providerError: { httpStatus: 402, code: 'insufficient_user_quota' },
    turnId: 't-cancel',
    at: clock,
  });
  assert.equal(canc.action, 'skipped');
  assert.equal(alerts.snapshot().activeAlerts.length, 0);

  // failed without providerError is skipped
  const noErr = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'failed',
    providerError: null,
    turnId: 't-noerr',
    at: clock,
  });
  assert.equal(noErr.action, 'skipped');

  // Pre-classified transient error from classifyStreamErrorTransient works losslessly on failed + interrupted
  const rawConnErr = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' });
  const transient = classifyStreamErrorTransient(rawConnErr);
  assert.deepEqual(transient, {
    kind: 'network',
    reasonCode: 'connection_refused',
    httpStatus: null,
  });

  clock += 1_000;
  const f1 = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'failed',
    providerError: transient,
    turnId: 't-net-1',
    at: clock,
  });
  assert.equal(f1.action, 'below_threshold');
  assert.equal(f1.classification.kind, 'network');
  assert.equal(f1.classification.reasonCode, 'connection_refused');

  clock += 1_000;
  const f2 = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'interrupted',
    providerError: transient,
    turnId: 't-net-2',
    at: clock,
  });
  assert.equal(f2.action, 'alert_opened');
  assert.equal(f2.classification.kind, 'network');
  assert.equal(f2.classification.reasonCode, 'connection_refused');
  assert.equal(alerts.snapshot().activeAlerts.length, 1);

  // finished recovers the active alert
  clock += 2_000;
  const fin = alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    state: 'finished',
    turnId: 't-ok',
    at: clock,
  });
  assert.equal(fin.action, 'recovered');
  assert.deepEqual(fin.recovered, ['network']);
  assert.equal(alerts.snapshot().activeAlerts.length, 0);
});

test('provider-alerts-wiring: zero secret, prompt, or raw payload leakage in snapshot, events, and logs', () => {
  const secretKey = 'sk-proj-ULTRASECRETKEY9876543210';
  const bearerTok = 'Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload.sig';
  const userPrompt = 'CONFIDENTIAL_PROMPT_PRIVATE_DIARY_ENTRY';
  const rawUrl = 'https://api.example.invalid/v1/chat/completions?api_key=leakme';
  const warnings = [];

  const alerts = createBridgeProviderAlerts({
    cfg: { providerAlerts: { enabled: true, maxRecentEvents: 2 } },
    env: {},
    logger: { warn: (msg) => warnings.push(msg) },
    now: () => 1_700_000_000_000,
  });

  const dirtyErr = {
    status: 402,
    headers: { authorization: bearerTok, 'x-api-key': secretKey },
    body: JSON.stringify({
      error: {
        code: 'insufficient_user_quota',
        message: `Failed with ${secretKey} while answering "${userPrompt}" at ${rawUrl}`,
      },
    }),
  };

  // Check classifyStreamErrorTransient never leaks raw text
  const classified = classifyStreamErrorTransient(dirtyErr);
  assert.deepEqual(Object.keys(classified).sort(), ['httpStatus', 'kind', 'reasonCode']);
  assert.equal(classified.kind, 'quota');
  assert.equal(classified.reasonCode, 'insufficient_user_quota');
  assert.equal(classified.httpStatus, 402);

  alerts.recordSmallLlmOutcome({
    provider: 'aihubmix',
    model: 'gpt-4o-mini',
    ok: false,
    httpStatus: 402,
    err: dirtyErr,
    reason: `Prompt=${userPrompt} key=${secretKey} ${bearerTok} ${rawUrl}`,
    turnId: 'private:123456789/m1',
  });

  // Trigger recovery + another alert to also verify ring buffer maxRecentEvents = 2
  alerts.recordSmallLlmOutcome({ provider: 'aihubmix', model: 'gpt-4o-mini', ok: true });
  alerts.recordTurnStageOutcome({
    provider: 'deepseek',
    model: 'deepseek-chat',
    state: 'failed',
    providerError: dirtyErr,
  });

  const recent = alerts.recentEvents();
  assert.equal(recent.length, 2); // bounded ring buffer trimmed oldest
  for (const ev of recent) {
    assert.equal(ev.deliverToChat, false);
    assert.equal(ev.channel, 'ops');
    assert.equal(Object.isFrozen(ev), true);
  }

  const serializedAll = JSON.stringify({
    snapshot: alerts.snapshot(),
    recent,
    warnings,
    classified,
  });

  for (const forbidden of [secretKey, bearerTok, userPrompt, rawUrl, '123456789', 'leakme']) {
    assert.equal(
      serializedAll.includes(forbidden),
      false,
      `leaked forbidden string: ${forbidden}`,
    );
  }
});
