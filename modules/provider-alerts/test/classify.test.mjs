import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyProviderError,
  PROVIDER_ERROR_KINDS,
  REASON_CODES,
} from '../index.mjs';

test('classifyProviderError: 402 insufficient_user_quota and upstream quota variants', () => {
  // Exact historical pattern: HTTP 402 + insufficient_user_quota
  const hist = classifyProviderError({
    status: 402,
    body: JSON.stringify({
      error: {
        message: 'user quota is not enough (remain quota: $0.00)',
        type: 'new_api_error',
        code: 'insufficient_user_quota',
      },
    }),
  });
  assert.equal(hist.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(hist.reasonCode, REASON_CODES.INSUFFICIENT_USER_QUOTA);
  assert.equal(hist.httpStatus, 402);
  assert.equal(hist.isQuota, true);
  assert.equal(hist.isRateLimit, false);
  assert.equal(hist.isNetwork, false);
  assert.equal(hist.retryable, false);

  // memory/llm.mjs truncated string format
  const truncated = classifyProviderError(
    'http 402: {"error":{"message":"user quota is not enough","type":"new_api_error","code":"insufficient_user_quota"',
  );
  assert.equal(truncated.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(truncated.reasonCode, REASON_CODES.INSUFFICIENT_USER_QUOTA);
  assert.equal(truncated.httpStatus, 402);

  // SmallLlmClient plain HTTP 402 scalar
  const plain402 = classifyProviderError({ ok: false, err: 'HTTP 402' });
  assert.equal(plain402.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(plain402.reasonCode, REASON_CODES.HTTP_402);
  assert.equal(plain402.httpStatus, 402);

  // DeepSeek Insufficient Balance
  const ds = classifyProviderError({
    httpStatus: 402,
    body: { error: { message: 'Insufficient Balance', type: 'invalid_request_error' } },
  });
  assert.equal(ds.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(ds.reasonCode, REASON_CODES.INSUFFICIENT_BALANCE);
  assert.equal(ds.httpStatus, 402);

  // OpenAI returns HTTP 429 with code=insufficient_quota -> MUST classify as quota, not rate_limit
  const openai429Quota = classifyProviderError({
    status: 429,
    body: {
      error: {
        message: 'You exceeded your current quota, please check your plan and billing details.',
        type: 'insufficient_quota',
        code: 'insufficient_quota',
      },
    },
  });
  assert.equal(openai429Quota.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(openai429Quota.reasonCode, REASON_CODES.INSUFFICIENT_QUOTA);
  assert.equal(openai429Quota.httpStatus, 429);
  assert.equal(openai429Quota.isQuota, true);
  assert.equal(openai429Quota.isRateLimit, false);

  // Anthropic HTTP 400 credit balance too low -> quota
  const anthropicCredit = classifyProviderError({
    status: 400,
    body: { error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } },
  });
  assert.equal(anthropicCredit.kind, PROVIDER_ERROR_KINDS.QUOTA);
  assert.equal(anthropicCredit.reasonCode, REASON_CODES.CREDIT_BALANCE_TOO_LOW);
  assert.equal(anthropicCredit.httpStatus, 400);
});

test('classifyProviderError: distinguishes rate_limit from quota and network', () => {
  const rl = classifyProviderError({
    status: 429,
    headers: { 'Retry-After': '12' },
    body: { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for requests' } },
  });
  assert.equal(rl.kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(rl.reasonCode, REASON_CODES.RATE_LIMIT_EXCEEDED);
  assert.equal(rl.httpStatus, 429);
  assert.equal(rl.retryAfterMs, 12000);
  assert.equal(rl.isRateLimit, true);
  assert.equal(rl.isQuota, false);
  assert.equal(rl.retryable, true);

  const plain429 = classifyProviderError({ ok: false, err: 'HTTP 429' });
  assert.equal(plain429.kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(plain429.reasonCode, REASON_CODES.HTTP_429);
  assert.equal(plain429.httpStatus, 429);

  const overloaded = classifyProviderError({
    status: 529,
    body: { error: { type: 'overloaded_error', message: 'Overloaded' } },
  });
  assert.equal(overloaded.kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(overloaded.reasonCode, REASON_CODES.OVERLOADED);
  assert.equal(overloaded.httpStatus, 529);

  // Fetch Headers instance support for Retry-After
  const withFetchHeaders = classifyProviderError({
    status: 429,
    headers: new Headers({ 'Retry-After': '30' }),
  });
  assert.equal(withFetchHeaders.kind, PROVIDER_ERROR_KINDS.RATE_LIMIT);
  assert.equal(withFetchHeaders.retryAfterMs, 30000);
});

test('classifyProviderError: distinguishes network, timeout, DNS, TLS, and gateway errors', () => {
  // Nested undici fetch failed -> ECONNREFUSED
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
  const fetchErr = new TypeError('fetch failed', { cause });
  const c1 = classifyProviderError({ error: fetchErr });
  assert.equal(c1.kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(c1.reasonCode, REASON_CODES.CONNECTION_REFUSED);
  assert.equal(c1.httpStatus, null);
  assert.equal(c1.isNetwork, true);
  assert.equal(c1.isQuota, false);
  assert.equal(c1.retryable, true);

  // TimeoutError (DOMException / AbortSignal.timeout style, via reused tool-trace classifyError)
  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const c2 = classifyProviderError({ error: timeoutErr });
  assert.equal(c2.kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(c2.reasonCode, REASON_CODES.TIMEOUT);

  // Deeply nested cause + cycle safety
  const leaf = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  const mid = new Error('wrapper', { cause: leaf });
  const top = new Error('outer', { cause: mid });
  leaf.cause = top; // cycle must not loop
  const c3 = classifyProviderError({ error: top });
  assert.equal(c3.kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(c3.reasonCode, REASON_CODES.DNS_ERROR);

  // Socket reset & gateway 502/504
  const reset = classifyProviderError({ error: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  assert.equal(reset.kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(reset.reasonCode, REASON_CODES.CONNECTION_RESET);

  const gw504 = classifyProviderError({ status: 504, message: 'Gateway Timeout' });
  assert.equal(gw504.kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(gw504.reasonCode, REASON_CODES.HTTP_GATEWAY_ERROR);
  assert.equal(gw504.httpStatus, 504);

  // SmallLlmClient scalar strings
  assert.equal(classifyProviderError({ ok: false, err: 'network' }).kind, PROVIDER_ERROR_KINDS.NETWORK);
  assert.equal(classifyProviderError({ ok: false, err: 'timeout' }).reasonCode, REASON_CODES.TIMEOUT);
});

test('classifyProviderError: excludes local budget and Bili share limit from upstream quota', () => {
  const localCases = [
    { ok: false, err: 'budget' },
    { ok: false, err: 'origin-daily-limit' },
    { ok: false, err: 'circuit-open' },
    { error: new Error('Memory budget unavailable or limit exceeded') },
    { error: new Error('Unbound request: cannot assign turn budget') },
    { error: new Error('bili_share_limit reached for daily share quota') },
    { error: '触发 B站分享限额，暂不继续分享' },
  ];

  for (const sample of localCases) {
    const out = classifyProviderError(sample);
    assert.equal(out.kind, PROVIDER_ERROR_KINDS.LOCAL_LIMIT);
    assert.equal(out.isQuota, false);
    assert.equal(out.isRateLimit, false);
    assert.equal(out.isUpstream, false);
  }
});

test('classifyProviderError: distinguishes auth, server, client, and unknown cleanly', () => {
  const auth401 = classifyProviderError({ status: 401, body: { error: { code: 'invalid_api_key' } } });
  assert.equal(auth401.kind, PROVIDER_ERROR_KINDS.AUTH);
  assert.equal(auth401.httpStatus, 401);

  const missingKey = classifyProviderError({ ok: false, err: 'missing-key' });
  assert.equal(missingKey.kind, PROVIDER_ERROR_KINDS.AUTH);
  assert.equal(missingKey.reasonCode, REASON_CODES.MISSING_KEY);

  const srv500 = classifyProviderError({ status: 500, body: 'Internal Server Error' });
  assert.equal(srv500.kind, PROVIDER_ERROR_KINDS.SERVER);
  assert.equal(srv500.httpStatus, 500);

  const cli400 = classifyProviderError({ status: 400, body: { error: { code: 'context_length_exceeded' } } });
  assert.equal(cli400.kind, PROVIDER_ERROR_KINDS.CLIENT);
  assert.equal(cli400.httpStatus, 400);

  // User-initiated AbortError without timeout does not falsely trigger network alert
  const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  assert.equal(classifyProviderError({ error: abortErr }).kind, PROVIDER_ERROR_KINDS.UNKNOWN);

  // Null / undefined / scalar garbage
  assert.equal(classifyProviderError(null).kind, PROVIDER_ERROR_KINDS.UNKNOWN);
  assert.equal(classifyProviderError(undefined).kind, PROVIDER_ERROR_KINDS.UNKNOWN);
  assert.equal(classifyProviderError(42).kind, PROVIDER_ERROR_KINDS.UNKNOWN);
});
