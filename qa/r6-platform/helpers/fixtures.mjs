import http from 'node:http';
import https from 'node:https';
import assert from 'node:assert/strict';

export const BASE_TIME = 1_767_200_000_000;

export function makeResource(overrides = {}) {
  return {
    version: 1,
    platform: 'bili',
    kind: 'video',
    id: 'res-vid-1',
    label: 'Sample Video',
    ...overrides,
  };
}

export function makeEvent(overrides = {}) {
  const base = {
    version: 1,
    platform: 'bili',
    id: 'evt-1',
    at: BASE_TIME,
    type: 'content.available',
    conversation: { id: 'conv-feed-1', kind: 'feed' },
    sender: { id: 'actor-1', label: 'Actor One' },
    content: [{ type: 'resource', resource: makeResource() }],
  };
  return { ...base, ...overrides };
}

export function makeMessageEvent(overrides = {}) {
  return makeEvent({
    id: 'evt-msg-1',
    type: 'message.received',
    conversation: { id: 'bili:owner', kind: 'dm' },
    sender: { id: 'owner-1', label: 'Owner' },
    content: [{ type: 'text', text: 'hello offline test' }],
    ...overrides,
  });
}

export function makeCapability(overrides = {}) {
  return {
    name: 'bili.browse_inspect',
    description: 'Inspect a video resource',
    scenes: ['watch'],
    effect: 'read',
    params: { video: 'ref' },
    ...overrides,
  };
}

export function makeAction(overrides = {}) {
  return {
    version: 1,
    id: 'act-1',
    name: 'bili.browse_inspect',
    args: { video: 'res-vid-1' },
    ...overrides,
  };
}

/**
 * Guards against accidental real network calls during offline QA tests.
 * Automatically restores originals after the test finishes.
 */
export function withNetworkGuard(t) {
  const blocked = [];
  const origFetch = globalThis.fetch;
  const origHttpReq = http.request;
  const origHttpsReq = https.request;

  globalThis.fetch = async (url, ...rest) => {
    blocked.push({ api: 'fetch', url: String(url) });
    throw new Error(`OFFLINE_GUARD: unexpected fetch(${String(url)})`);
  };
  http.request = (...args) => {
    blocked.push({ api: 'http.request', url: String(args[0]?.href ?? args[0] ?? '') });
    throw new Error('OFFLINE_GUARD: unexpected http.request');
  };
  https.request = (...args) => {
    blocked.push({ api: 'https.request', url: String(args[0]?.href ?? args[0] ?? '') });
    throw new Error('OFFLINE_GUARD: unexpected https.request');
  };

  t.after(() => {
    globalThis.fetch = origFetch;
    http.request = origHttpReq;
    https.request = origHttpsReq;
  });

  return {
    blocked,
    assertNoNetwork() {
      assert.equal(blocked.length, 0, `unexpected network calls: ${JSON.stringify(blocked)}`);
    },
  };
}

export function captureUnhandledRejections(t) {
  const rejections = [];
  const listener = (reason) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', listener);
  t.after(() => {
    process.removeListener('unhandledRejection', listener);
  });
  return rejections;
}
