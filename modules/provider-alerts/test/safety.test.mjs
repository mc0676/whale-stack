import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProviderAlertMonitor,
  detectProviderTechLogLeak,
  PROVIDER_ERROR_KINDS,
  safeUserNoticeFor,
  sanitizeModelId,
  sanitizeProviderId,
  wrapProviderCall,
} from '../index.mjs';
import { classifyOutboundRisk } from '../../../bridge/src/delivery-audit-classifier.mjs';

test('zero-leakage sentinel audit: secrets, bodies, URLs, chat IDs, and stack traces never enter events or state', () => {
  const sentinels = [
    'sk-live-secret-token-9988776655',
    'Bearer super-secret-jwt-payload',
    'https://api.example-relay.invalid/v1/chat/completions?key=xyz',
    'remain quota: $0.00012',
    'group:123456789',
    'private:987654321',
    '123456789',
    'at SecretCaller (file:///root/secret.mjs:42:10)',
    'USER_PRIVATE_CHAT_TRANSCRIPT',
  ];

  const events = [];
  const monitor = createProviderAlertMonitor({
    now: () => 1_767_300_000_000,
    emit: (ev) => events.push(ev),
  });

  const rawErr = Object.assign(
    new Error(`http 402: ${sentinels.join(' | ')} insufficient_user_quota`),
    {
      stack: `Error: boom\n    at SecretCaller (file:///root/secret.mjs:42:10)\n    ${sentinels[0]}`,
    },
  );

  monitor.recordFailure({
    provider: 'relay-main',
    model: 'deepseek-flash',
    status: 402,
    headers: { Authorization: sentinels[1] },
    body: JSON.stringify({
      error: {
        code: 'insufficient_user_quota',
        message: sentinels.join(' '),
      },
    }),
    error: rawErr,
    requestId: 'group:123456789', // unsafe ID must be dropped to null
    turnId: 'private:987654321',  // unsafe ID must be dropped to null
    prompt: sentinels[8],
    apiKey: sentinels[0],
  });

  monitor.recordSuccess({
    provider: 'relay-main',
    model: 'deepseek-flash',
    requestId: '123456789', // raw numeric account must be dropped to null
  });

  assert.equal(events.length, 2);
  assert.equal(events[0].requestId, null);
  assert.equal(events[0].turnId, null);
  assert.equal(events[1].requestId, null);

  const serialized = JSON.stringify({
    events,
    snapshot: monitor.snapshot(),
    providerState: monitor.getProviderState('relay-main'),
    stats: monitor.stats(),
  });

  for (const sentinel of sentinels) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `Sentinel leaked into ops output/state: ${sentinel}`,
    );
  }

  // Every ops event explicitly forbids chat delivery
  for (const ev of events) {
    assert.equal(ev.channel, 'ops');
    assert.equal(ev.deliverToChat, false);
    assert.equal(Object.isFrozen(ev), true);
    assert.equal(detectProviderTechLogLeak(ev.summary).leaked, false);
    const risk = classifyOutboundRisk(ev.summary, { chatType: 'group' });
    assert.equal(risk.riskLevel, 'none');
  }
});

test('identifier sanitization rejects unsafe accounts, secrets, URLs, and prefixes', () => {
  assert.equal(sanitizeProviderId('DeepSeek'), 'deepseek');
  assert.equal(sanitizeProviderId('relay-a_01.prod'), 'relay-a_01.prod');

  for (const bad of [
    '',
    '  deepseek  ',
    '123456789',
    'group:12345',
    'private:98765',
    'qq-10001',
    'bili-10001',
    'sk-secret1234567890',
    'https://api.deepseek.com/v1',
    'provider with space',
    null,
  ]) {
    assert.equal(sanitizeProviderId(bad), null, `Expected null for provider: ${String(bad)}`);
  }

  assert.equal(sanitizeModelId('deepseek/deepseek-flash:v1'), 'deepseek/deepseek-flash:v1');
  assert.equal(sanitizeModelId('https://api.example.com/model'), null);
  assert.equal(sanitizeModelId('sk-secret1234567890'), null);
  assert.equal(sanitizeModelId('group:12345'), null);
});

test('group-chat tech-log guard and safe user notices align with delivery-audit-classifier', () => {
  for (const kind of Object.values(PROVIDER_ERROR_KINDS)) {
    const notice = safeUserNoticeFor(kind);
    assert.equal(detectProviderTechLogLeak(notice).leaked, false);
    const audit = classifyOutboundRisk(notice, { chatType: 'group' });
    assert.equal(audit.safeNotice, true, `Expected safeNotice for kind=${kind}`);
    assert.equal(audit.riskLevel, 'none');
  }

  const leakyMessages = [
    '请求失败: http 402: {"error":{"code":"insufficient_user_quota","message":"no money"}}',
    '模型报错 rate_limit_exceeded 请稍后重试',
    'Error: connect ECONNREFUSED 127.0.0.1:443',
    'Authorization: Bearer abcdefghijkl123456',
    'API key sk-proj-1234567890abcdef invalid',
    '请求 https://api.deepseek.com/chat/completions 失败',
    'TypeError: fetch failed\n    at callUpstream (file:///srv/bridge/llm.mjs:88:12)',
    '[provider-alerts] 402 alert',
  ];

  for (const msg of leakyMessages) {
    const check = detectProviderTechLogLeak(msg);
    assert.equal(check.leaked, true, `Expected leak detected for: ${msg}`);
    assert.ok(check.reasons.length > 0);
  }
});

test('wrapProviderCall: offline mock transport preserves semantics, never retries, never switches models, never consumes Response streams', async () => {
  let clock = 1_767_400_000_000;
  const events = [];
  const monitor = createProviderAlertMonitor({
    now: () => clock,
    emit: (ev) => events.push(ev),
  });

  // Mock transport with fixed call log to prove zero retries and zero model mutation
  const callLog = [];
  let step = 0;
  const mockTransport = {
    tag: 'mock-client',
    async invoke(req) {
      callLog.push({ selfTag: this.tag, model: req.model });
      step += 1;
      if (step <= 3) {
        // Real Fetch Response object whose body stream must remain unconsumed/unlocked
        return new Response(
          JSON.stringify({ error: { code: 'insufficient_user_quota' } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      if (step === 4) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };

  const wrapped = wrapProviderCall(monitor, mockTransport.invoke, {
    getContext: ([req]) => ({
      provider: req.provider,
      model: req.model,
      requestId: req.requestId,
    }),
  });

  // 3x HTTP 402 Response: stream remains unread (bodyUsed === false), exact Response returned
  for (let i = 0; i < 3; i += 1) {
    clock += 1_000;
    const req = { provider: 'mock-relay', model: 'deepseek-flash', requestId: `r-${i + 1}` };
    const promise = wrapped.call(mockTransport, req);
    const res = await promise;
    assert.equal(res.status, 402);
    assert.equal(res.bodyUsed, false, 'Wrapper must NEVER consume Response body stream');
    assert.equal(req.model, 'deepseek-flash', 'Wrapper must NEVER switch or mutate model');
  }
  assert.equal(callLog.length, 3, 'Wrapper must NEVER retry failed calls');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, PROVIDER_ERROR_KINDS.QUOTA);

  // 4th call throws network error -> error propagates unchanged, quota alert stays active
  clock += 1_000;
  await assert.rejects(
    () => wrapped.call(mockTransport, { provider: 'mock-relay', model: 'deepseek-flash' }),
    (err) => err instanceof TypeError && err.message === 'fetch failed',
  );
  assert.equal(callLog.length, 4);
  assert.equal(monitor.isAlerting('mock-relay', PROVIDER_ERROR_KINDS.QUOTA), true);

  // 5th call returns HTTP 200 -> quota alert recovers
  clock += 2_000;
  const okRes = await wrapped.call(mockTransport, { provider: 'mock-relay', model: 'deepseek-flash' });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.bodyUsed, false);
  assert.equal(callLog.length, 5);
  assert.equal(callLog.every((c) => c.selfTag === 'mock-client' && c.model === 'deepseek-flash'), true);
  assert.equal(events.length, 2);
  assert.equal(events[1].eventType, 'provider_recovered');
  assert.equal(events[1].failureCount, 3);
  assert.equal(events[1].suppressedCount, 2);
  assert.match(events[0].summary, /^上游 mock-relay 额度不足/);
  assert.match(events[1].summary, /^上游 mock-relay 额度已恢复/);

  // Exact Promise identity (===) & sync envelope/throw via monitor.wrap()
  const originalPromise = Promise.resolve({ ok: true });
  const wrappedAsync = monitor.wrap(() => originalPromise, { provider: 'sync-relay' });
  assert.equal(wrappedAsync(), originalPromise);
  await originalPromise;

  const wrappedSyncEnvelope = monitor.wrap(
    (ok) => (ok ? { ok: true } : { ok: false, err: 'HTTP 402' }),
    { provider: 'sync-relay' },
  );
  assert.deepEqual(wrappedSyncEnvelope(false), { ok: false, err: 'HTTP 402' });
  assert.equal(monitor.isAlerting('sync-relay', PROVIDER_ERROR_KINDS.QUOTA), true);
  assert.deepEqual(wrappedSyncEnvelope(true), { ok: true });
  assert.equal(monitor.isAlerting('sync-relay', PROVIDER_ERROR_KINDS.QUOTA), false);
});
