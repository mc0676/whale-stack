import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALERT_EVENT_TYPES,
  ALERT_SEVERITIES,
  createProviderAlertMonitor,
  OPS_CHANNEL,
  PROVIDER_ERROR_KINDS,
  REASON_CODES,
} from '../index.mjs';

test('historical scenario: 3x 402 insufficient_user_quota followed by 69 completions emits 1 alert + 1 recovery', () => {
  let clock = 1_767_000_000_000;
  const events = [];
  const monitor = createProviderAlertMonitor({
    now: () => clock,
    emit: (ev) => events.push(ev),
  });

  // 3 consecutive 402 insufficient_user_quota failures
  for (let i = 0; i < 3; i += 1) {
    clock += 10_000;
    const res = monitor.recordFailure({
      provider: 'upstream-relay',
      model: 'deepseek-flash',
      status: 402,
      body: { error: { code: 'insufficient_user_quota', type: 'new_api_error' } },
      requestId: `req-${i + 1}`,
      turnId: `turn-${i + 1}`,
    });
    assert.equal(res.accepted, true);
    assert.equal(res.classification.kind, PROVIDER_ERROR_KINDS.QUOTA);
    assert.equal(res.classification.reasonCode, REASON_CODES.INSUFFICIENT_USER_QUOTA);
    assert.equal(res.activeAlert, true);
    if (i === 0) {
      assert.equal(res.action, 'alert_opened');
      assert.ok(res.event);
    } else {
      assert.equal(res.action, 'alert_suppressed');
      assert.equal(res.event, null);
    }
  }

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, ALERT_EVENT_TYPES.ALERT);
  assert.equal(events[0].channel, OPS_CHANNEL);
  assert.equal(events[0].deliverToChat, false);
  assert.equal(events[0].provider, 'upstream-relay');
  assert.equal(events[0].kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(events[0].severity, ALERT_SEVERITIES.CRITICAL);
  assert.equal(events[0].reasonCode, REASON_CODES.INSUFFICIENT_USER_QUOTA);
  assert.equal(events[0].httpStatus, 402);
  assert.equal(events[0].failureCount, 1);
  assert.equal(events[0].suppressedCount, 0);
  assert.equal(monitor.isAlerting('upstream-relay', PROVIDER_ERROR_KINDS.QUOTA), true);

  // 69 subsequent completions on the same provider
  for (let i = 0; i < 69; i += 1) {
    clock += 5_000;
    const res = monitor.recordSuccess({
      provider: 'upstream-relay',
      model: 'deepseek-flash',
      requestId: `ok-${i + 1}`,
    });
    assert.equal(res.accepted, true);
    if (i === 0) {
      assert.equal(res.action, 'recovered');
      assert.deepEqual(res.recovered, [PROVIDER_ERROR_KINDS.QUOTA]);
      assert.equal(res.events.length, 1);
    } else {
      assert.equal(res.action, 'steady_ok');
      assert.equal(res.recovered.length, 0);
      assert.equal(res.events.length, 0);
    }
  }

  // Strictly 2 total events across 72 calls: 1 alert + 1 recovery
  assert.equal(events.length, 2);
  const rec = events[1];
  assert.equal(rec.eventType, ALERT_EVENT_TYPES.RECOVERED);
  assert.equal(rec.incidentId, events[0].incidentId);
  assert.equal(rec.provider, 'upstream-relay');
  assert.equal(rec.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(rec.severity, ALERT_SEVERITIES.INFO);
  assert.equal(rec.failureCount, 3);
  assert.equal(rec.suppressedCount, 2);
  assert.equal(rec.recoveredAfterSuccesses, 1);
  assert.equal(rec.durationMs, 25_000);
  assert.equal(monitor.isAlerting('upstream-relay'), false);

  const stats = monitor.stats();
  assert.equal(stats.recordedFailures, 3);
  assert.equal(stats.recordedSuccesses, 69);
  assert.equal(stats.alertsOpened, 1);
  assert.equal(stats.alertsSuppressed, 2);
  assert.equal(stats.alertsRecovered, 1);
  assert.equal(stats.activeAlerts, 0);
});

test('cross-provider isolation: success on another upstream NEVER clears an active alert', () => {
  let clock = 1_767_100_000_000;
  const events = [];
  const monitor = createProviderAlertMonitor({
    now: () => clock,
    emit: (ev) => events.push(ev),
  });

  // Upstream A runs out of quota
  monitor.recordFailure({ provider: 'provider-a', status: 402, code: 'insufficient_user_quota' });
  assert.equal(events.length, 1);
  assert.equal(monitor.isAlerting('provider-a', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(monitor.isAlerting('provider-b'), false);

  // Upstream B succeeds 20 times -> must NOT clear provider-a
  for (let i = 0; i < 20; i += 1) {
    clock += 1_000;
    const ok = monitor.recordSuccess({ provider: 'provider-b' });
    assert.equal(ok.action, 'steady_ok');
    assert.equal(ok.events.length, 0);
  }
  assert.equal(monitor.isAlerting('provider-a', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(events.length, 1);

  // Invalid / missing provider success must also NEVER clear provider-a
  assert.equal(monitor.recordSuccess({ provider: '' }).accepted, false);
  assert.equal(monitor.recordSuccess({ provider: 'group:123456' }).accepted, false);
  assert.equal(monitor.isAlerting('provider-a', PROVIDER_ERROR_KINDS.QUOTA), true);

  // Upstream B also hits quota -> gets its own independent alert
  clock += 1_000;
  monitor.recordFailure({ provider: 'provider-b', status: 402, code: 'insufficient_balance' });
  assert.equal(events.length, 2);
  assert.notEqual(events[1].incidentId, events[0].incidentId);
  assert.equal(monitor.isAlerting('provider-a', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(monitor.isAlerting('provider-b', PROVIDER_ERROR_KINDS.QUOTA), true);

  // Upstream B recovers -> ONLY provider-b recovers; provider-a remains alerting
  clock += 2_000;
  const recB = monitor.recordSuccess({ provider: 'provider-b' });
  assert.equal(recB.action, 'recovered');
  assert.equal(monitor.isAlerting('provider-b'), false);
  assert.equal(monitor.isAlerting('provider-a', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(events.length, 3);
  assert.equal(events[2].provider, 'provider-b');

  // Another 402 on provider-a is still suppressed under original incident
  clock += 2_000;
  const dupA = monitor.recordFailure({ provider: 'provider-a', status: 402, code: 'insufficient_user_quota' });
  assert.equal(dupA.action, 'alert_suppressed');
  assert.equal(dupA.incidentId, events[0].incidentId);
  assert.equal(events.length, 3);

  // Upstream A finally recovers
  clock += 2_000;
  const recA = monitor.recordSuccess({ provider: 'provider-a' });
  assert.equal(recA.action, 'recovered');
  assert.equal(events.length, 4);
  assert.equal(events[3].provider, 'provider-a');
  assert.equal(events[3].failureCount, 2);
  assert.equal(events[3].suppressedCount, 1);
});

test('mixed error kinds: rate_limit/network/local_limit do not confuse or clear quota alerts', () => {
  let clock = 1_767_200_000_000;
  const events = [];
  const monitor = createProviderAlertMonitor({
    now: () => clock,
    emit: (ev) => events.push(ev),
  });

  // Single 429 and single network timeout stay below default threshold (3) and never trigger quota alert
  const r429 = monitor.recordFailure({ provider: 'deepseek', status: 429, code: 'rate_limit_exceeded' });
  assert.equal(r429.action, 'below_threshold');
  assert.equal(r429.classification.kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);

  const rNet = monitor.recordFailure({
    provider: 'deepseek',
    error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
  });
  assert.equal(rNet.action, 'below_threshold');
  assert.equal(rNet.classification.kind, PROVIDER_ERROR_KINDS.NETWORK);

  // Local budget & Bili share limit are ignored completely
  const rLocal = monitor.recordFailure({ provider: 'deepseek', err: 'budget unavailable or exceeded' });
  assert.equal(rLocal.action, 'ignored_local_limit');
  const rBili = monitor.recordFailure({ provider: 'deepseek', err: 'bili_share_limit' });
  assert.equal(rBili.action, 'ignored_local_limit');
  assert.equal(events.length, 0);

  // 402 opens quota alert immediately
  clock += 1_000;
  const r402 = monitor.recordFailure({ provider: 'deepseek', status: 402 });
  assert.equal(r402.action, 'alert_opened');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, PROVIDER_ERROR_KINDS.QUOTA);

  // Subsequent 429 and network failure must NOT clear the active quota alert
  clock += 1_000;
  monitor.recordFailure({ provider: 'deepseek', status: 429 });
  monitor.recordFailure({ provider: 'deepseek', status: 429 }); // 3rd 429 opens separate rate_limit alert
  assert.equal(monitor.isAlerting('deepseek', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(monitor.isAlerting('deepseek', PROVIDER_ERROR_KINDS.RATE_LIMIT), true);
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(events[1].severity, ALERT_SEVERITIES.WARNING);

  // 4th 429 is deduplicated
  const r429Dup = monitor.recordFailure({ provider: 'deepseek', status: 429 });
  assert.equal(r429Dup.action, 'alert_suppressed');
  assert.equal(events.length, 2);

  // More specific quota reason upgrades generic http_402 while suppressed
  const r402Specific = monitor.recordFailure({
    provider: 'deepseek',
    status: 402,
    code: 'insufficient_user_quota',
  });
  assert.equal(r402Specific.action, 'alert_suppressed');

  // Single success recovers BOTH active kinds on deepseek, each marked separately
  clock += 5_000;
  const rec = monitor.recordSuccess({ provider: 'deepseek' });
  assert.equal(rec.action, 'recovered');
  assert.deepEqual(rec.recovered, [PROVIDER_ERROR_KINDS.QUOTA, PROVIDER_ERROR_KINDS.RATE_LIMIT]);
  assert.equal(events.length, 4);
  assert.equal(events[2].kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(events[2].reasonCode, REASON_CODES.INSUFFICIENT_USER_QUOTA);
  assert.equal(events[2].failureCount, 2);
  assert.equal(events[3].kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(events[3].failureCount, 4);
  assert.equal(events[3].suppressedCount, 1);

  // Re-occurring 402 after recovery opens a brand new incident
  clock += 1_000;
  const secondOutage = monitor.recordFailure({ provider: 'deepseek', status: 402 });
  assert.equal(secondOutage.action, 'alert_opened');
  assert.notEqual(secondOutage.incidentId, r402.incidentId);
  assert.equal(events.length, 5);
});

test('recoverySuccessThreshold, disabled thresholds, clock skew, maxProviders, emit isolation, and close', async () => {
  let clock = 5_000;
  const emitErrors = [];
  const emitted = [];
  let mode = 'normal';

  const monitor = createProviderAlertMonitor({
    now: () => clock,
    thresholds: { quota: 1, rate_limit: null, network: 2 },
    recoverySuccessThreshold: 2,
    maxProviders: 2,
    onEmitError: (reason) => emitErrors.push(reason),
    emit: (ev) => {
      emitted.push(ev);
      if (mode === 'throw') throw new Error('sink crashed with secret sk-1234567890');
      if (mode === 'reject') return Promise.reject(new Error('async sink down'));
      if (mode === 'hang') return new Promise(() => {});
      return undefined;
    },
  });

  // Disabled rate_limit never alerts
  for (let i = 0; i < 5; i += 1) {
    const out = monitor.recordFailure({ provider: 'p1', status: 429 });
    assert.equal(out.action, 'observed');
  }
  assert.equal(emitted.length, 0);

  // Sync throw in emit is isolated
  mode = 'throw';
  const openRes = monitor.recordFailure({ provider: 'p1', status: 402, at: 5_000 });
  assert.equal(openRes.action, 'alert_opened');
  assert.deepEqual(emitErrors, ['emit_threw']);

  // Recovery requires 2 consecutive successes; interrupted by failure resets count
  mode = 'reject';
  assert.equal(monitor.recordSuccess({ provider: 'p1', at: 6_000 }).action, 'recovering');
  assert.equal(monitor.isAlerting('p1', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.equal(monitor.recordFailure({ provider: 'p1', status: 402, at: 6_500 }).action, 'alert_suppressed');
  assert.equal(monitor.recordSuccess({ provider: 'p1', at: 7_000 }).action, 'recovering');

  // Clock skew on recovery (at < openedAt) produces durationMs: null, never negative
  const rec = monitor.recordSuccess({ provider: 'p1', at: 4_000 });
  assert.equal(rec.action, 'recovered');
  assert.equal(rec.events[0].durationMs, null);
  assert.equal(rec.events[0].recoveredAfterSuccesses, 2);

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(emitErrors, ['emit_threw', 'emit_rejected']);

  // Hanging promise in emit does not block synchronous recordOutcome
  mode = 'hang';
  assert.equal(monitor.recordOutcome({ provider: 'p2', status: 504 }).action, 'below_threshold');
  assert.equal(monitor.recordOutcome({ provider: 'p2', status: 504 }).action, 'alert_opened');
  assert.equal(monitor.isAlerting('p2', PROVIDER_ERROR_KINDS.NETWORK), true);

  // maxProviders cap (2) drops 3rd provider cleanly
  const dropped = monitor.recordFailure({ provider: 'p3', status: 402 });
  assert.equal(dropped.accepted, false);
  assert.equal(dropped.reason, 'max_providers_exceeded');
  assert.equal(monitor.stats().droppedProviders, 1);

  // Snapshot reflects sanitized active alerts
  const snap = monitor.snapshot();
  assert.equal(snap.activeAlerts.length, 1);
  assert.equal(snap.activeAlerts[0].provider, 'p2');
  assert.equal(snap.providers.length, 2);

  // close() is idempotent and blocks subsequent calls
  assert.equal(monitor.close(), true);
  assert.equal(monitor.close(), false);
  assert.equal(monitor.recordFailure({ provider: 'p1', status: 402 }).reason, 'closed');
  assert.equal(monitor.recordSuccess({ provider: 'p2' }).reason, 'closed');
  assert.equal(monitor.stats().closed, true);
});
