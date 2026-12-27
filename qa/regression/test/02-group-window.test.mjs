import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { groupWindowPolicy, groupWindowDecision } from '../../../bridge/src/group-window.mjs';
import { GatewayStorage } from '../../../bridge/src/storage.mjs';
import { Control } from '../../../bridge/src/control.mjs';
import { createFakeBridge, withTempDir } from '../helpers/env.mjs';

test('groupWindowPolicy 30K/40K and 15-minute (900000ms) boundary matrix', () => {
  const baseAt = 1_700_000_000_000;
  const cases = [
    { input: 29_999, gap: 900_000, expected: { input: 29_999, factor: 1, rotate: false } },
    { input: 30_000, gap: 899_999, expected: { input: 30_000, factor: 1, rotate: false } },
    { input: 30_000, gap: 900_000, expected: { input: 30_000, factor: 0.5, rotate: false } },
    { input: 39_999, gap: 900_000, expected: { input: 39_999, factor: 0.5, rotate: false } },
    { input: 40_000, gap: 0, expected: { input: 40_000, factor: 1, rotate: true } },
    { input: 40_000, gap: 899_999, expected: { input: 40_000, factor: 1, rotate: true } },
    { input: 40_000, gap: 900_000, expected: { input: 40_000, factor: 0.5, rotate: true } },
  ];

  for (const { input, gap, expected } of cases) {
    const actual = groupWindowPolicy({ sid: 'sid-1', at: baseAt, requests: [{ input }] }, baseAt + gap);
    assert.deepEqual(actual, expected, `mismatch for input=${input}, gap=${gap}`);
  }
});

test('groupWindowPolicy skips invalid meter entries and rejects malformed timestamps/state', () => {
  const now = 1_700_000_900_000;
  const at = 1_700_000_000_000;
  const mixed = {
    sid: 'sid-1',
    at,
    requests: [
      { input: 0 },
      { input: -5 },
      { input: null },
      { input: 40_000.5 },
      { input: 35_000 }, // First positive safe integer
      { input: 90_000 }, // Subsequent peak ignored
    ],
  };
  assert.deepEqual(groupWindowPolicy(mixed, now), { input: 35_000, factor: 0.5, rotate: false });

  const badStates = [
    { state: { sid: '', at, requests: [{ input: 50_000 }] }, ts: now },
    { state: { sid: 's', at: NaN, requests: [{ input: 50_000 }] }, ts: now },
    { state: { sid: 's', at: Infinity, requests: [{ input: 50_000 }] }, ts: now },
    { state: { sid: 's', at, requests: 'bad' }, ts: now },
    { state: { sid: 's', at, requests: [{ input: 50_000 }] }, ts: NaN },
    { state: { sid: 's', at, requests: [{ input: 50_000 }] }, ts: Infinity },
    { state: { sid: 's', at: now + 1, requests: [{ input: 50_000 }] }, ts: now },
  ];
  for (const { state, ts } of badStates) {
    assert.deepEqual(groupWindowPolicy(state, ts), { factor: 1, rotate: false, input: 0 });
  }
});

test('groupWindowDecision checks latest turn, session mismatch, interleaving, and invalid chat/sid formats', () => {
  const now = 1_700_000_000_000;

  // Turn 1 ended at 45K, Turn 2 ended at 10K on s2 -> latest wins (false for both)
  const replaced = new Map([
    ['t1', { chat: 'group:10001', sid: 's1', at: now - 10_000, ended: true, requests: [{ input: 45_000 }] }],
    ['t2', { chat: 'group:10001', sid: 's2', at: now - 5_000, ended: true, requests: [{ input: 10_000 }] }],
  ]);
  assert.equal(groupWindowDecision(replaced, 'group:10001', 's1', now), false);
  assert.equal(groupWindowDecision(replaced, 'group:10001', 's2', now), false);

  // Newer in-flight turn on same sid blocks rotation
  const inFlight = new Map([
    ['t1', { chat: 'group:10001', sid: 's1', at: now - 10_000, ended: true, requests: [{ input: 45_000 }] }],
    ['t2', { chat: 'group:10001', sid: 's1', at: now - 1_000, ended: false, requests: [{ input: 45_000 }] }],
  ]);
  assert.equal(groupWindowDecision(inFlight, 'group:10001', 's1', now), false);

  // Interleaved turns from other chats do not mask group:10001
  const interleaved = new Map([
    ['t1', { chat: 'group:10001', sid: 's1', at: now - 10_000, ended: true, requests: [{ input: 40_000 }] }],
    ['t2', { chat: 'group:10002', sid: 's2', at: now - 5_000, ended: true, requests: [{ input: 1_000 }] }],
    ['t3', { chat: 'private:20001', sid: 's3', at: now - 1_000, ended: false, requests: [{ input: 2_000 }] }],
  ]);
  assert.equal(groupWindowDecision(interleaved, 'group:10001', 's1', now), true);
  assert.equal(groupWindowDecision(interleaved, 'group:10001', 's2', now), false);

  // Malformed chat IDs and session IDs
  for (const badChat of ['group:0', 'group:-1', 'group:abc', 'private:10001', '']) {
    assert.equal(groupWindowDecision(interleaved, badChat, 's1', now), false);
  }
  for (const badSid of ['', null, undefined, 123]) {
    assert.equal(groupWindowDecision(interleaved, 'group:10001', badSid, now), false);
  }
});

test('groupWindowDecision survives Control/GatewayStorage disk SQLite restart', (t) => {
  const dir = withTempDir(t, 'whale-gw-restart-');
  const dbPath = path.join(dir, 'gw.db');
  const now = Date.now();

  const s1 = new GatewayStorage(dbPath);
  const c1 = new Control(createFakeBridge(s1, dbPath));
  c1.start('group:10001', '1', 'tr-gw-1', {
    sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '',
  }, 'sid-1', 'at', '20001');
  c1.recordRequest('tr-gw-1', {
    requests: [{ requestId: 'r1', input: 40_000, output: 100 }],
  });
  s1.close();

  const s2 = new GatewayStorage(dbPath);
  try {
    const c2 = new Control(createFakeBridge(s2, dbPath));
    assert.equal(groupWindowDecision(c2.recent, 'group:10001', 'sid-1', now + 1000), true);
    assert.equal(groupWindowDecision(c2.recent, 'group:10001', 'sid-2', now + 1000), false);
  } finally {
    s2.close();
  }
});
