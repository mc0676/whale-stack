import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import {
  DEFAULT_PRIVATE_WINDOW_CONFIG,
  normalizePrivateWindowConfig,
  extractMeteredInputTokens,
  privateWindowPolicy,
  checkPrivateWindowInFlight,
  PrivateWindowController,
} from '../src/private-window.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { WhaleBridge } from '../src/bridge.mjs';
import { InboundQueue } from '../src/queue.mjs';
import { groupWindowDecision } from '../src/group-window.mjs';
import { WakePipeline } from '../src/wake-pipeline.mjs';
import { SmallLlmClient } from '../src/small-llm.mjs';

const OWNER_A = '111222333';
const OWNER_B = '222333444';
const BOT_QQ = '999888777';
const CHAT_A = `private:${OWNER_A}`;
const CHAT_B = `private:${OWNER_B}`;

function makeFakeBridge({
  storage,
  nowRef,
  ownerQQs = [OWNER_A, OWNER_B],
  recent = new Map(),
  queue = { hasPending: () => false },
  sendSyntheticPrivateNew = () => true,
  dryRun = false,
  primaryOpen = true,
  warnings = [],
} = {}) {
  return {
    now: () => nowRef.ms,
    ownerQQs: () => ownerQQs,
    primary: primaryOpen ? { readyState: 1 } : null,
    cfg: { behavior: { dryRun, adminUsers: ownerQQs } },
    storage,
    control: {
      hasActiveTurn: () => false,
      recent,
    },
    trackedOutbound: new Map(),
    offlineBuffer: new Map(),
    queue,
    logger: {
      info() {},
      warn(msg) { warnings.push(String(msg)); },
    },
    sendSyntheticPrivateNew,
  };
}

function makeTurn(chat, sid, endedAt, requests) {
  return {
    trace: `tr-${chat}-${sid}-${endedAt}`,
    chat,
    mid: `m-${sid}`,
    sid,
    at: endedAt - 5_000,
    ended: true,
    endedAt,
    requests,
    replies: [],
  };
}

async function startBridgeWithDb(dbFile, tmpDir, privateWindowCfg = {}, nowRef = null) {
  const probe = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probe.once('listening', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: `127.0.0.1:${port}`, path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: dbFile },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: {
      dryRun: false,
      botQQ: BOT_QQ,
      adminUsers: [OWNER_A, OWNER_B],
      mood: { enabled: false },
      privateWindow: {
        enabled: true,
        mode: 'active',
        hardTokens: 60_000,
        postTurnSettleMs: 10,
        cooldownMs: 5_000,
        checkIntervalMs: 60_000,
        ...privateWindowCfg,
      },
    },
  });
  const deps = nowRef ? { now: () => nowRef.ms } : {};
  const bridge = new WhaleBridge(cfg, deps);
  await bridge.startServer();
  const received = [];
  const primary = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?role=primary`);
  await new Promise((r) => primary.once('open', r));
  primary.on('message', (d) => received.push(JSON.parse(d.toString())));
  await new Promise((r) => setTimeout(r, 30));
  return { bridge, primary, received };
}

// ── D15: Restart persistence, per-chat isolation, TTL, cap, concurrency, retries ──

test('r4 D15: restart idempotency persists rotated sid and per-chat cooldown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r4-d15-restart-'));
  const dbFile = path.join(tmpDir, 'gw.db');
  const nowRef = { ms: Date.now() };

  try {
    const s1 = await startBridgeWithDb(dbFile, tmpDir, { cooldownMs: 10_000 }, nowRef);
    const sid1 = `onebot-private-${OWNER_A}-s1`;
    s1.bridge.control.recent.set('t1', makeTurn(CHAT_A, sid1, nowRef.ms - 1_000, [{ input: 65_000 }]));
    s1.bridge.control.saveTurn(s1.bridge.control.recent.get('t1'));

    const r1 = await s1.bridge.privateWindow.maybeRotate(s1.bridge, CHAT_A, { trigger: 'timer', now: nowRef.ms });
    assert.equal(r1.action, 'rotated');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s1.received.length, 1);
    s1.primary.close();
    await s1.bridge.stop();

    // Restart 2s later: same sid must evaluate & rotate as already_rotated
    const s2 = await startBridgeWithDb(dbFile, tmpDir, { cooldownMs: 10_000 }, nowRef);
    try {
      nowRef.ms += 2_000;
      const evSame = s2.bridge.privateWindow.evaluate(s2.bridge, CHAT_A, { now: nowRef.ms });
      assert.equal(evSame.blocked, true);
      assert.equal(evSame.blockReason, 'already_rotated');
      const rSame = await s2.bridge.privateWindow.maybeRotate(s2.bridge, CHAT_A, { trigger: 'timer', now: nowRef.ms });
      assert.equal(rSame.action, 'blocked');
      assert.equal(rSame.blockReason, 'already_rotated');

      // New sid still within 10s cooldown -> blocked with cooldown
      const sid2 = `onebot-private-${OWNER_A}-s2`;
      s2.bridge.control.recent.set('t2', makeTurn(CHAT_A, sid2, nowRef.ms - 1_000, [{ input: 70_000 }]));
      const rCool = await s2.bridge.privateWindow.maybeRotate(s2.bridge, CHAT_A, { trigger: 'timer', now: nowRef.ms });
      assert.equal(rCool.action, 'blocked');
      assert.equal(rCool.blockReason, 'cooldown');
      assert.equal(s2.received.length, 0);

      // Advance past cooldown -> new sid rotates
      nowRef.ms += 9_000;
      const rAfter = await s2.bridge.privateWindow.maybeRotate(s2.bridge, CHAT_A, { trigger: 'timer', now: nowRef.ms });
      assert.equal(rAfter.action, 'rotated');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(s2.received.length, 1);
    } finally {
      s2.primary.close();
      await s2.bridge.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('r4 D15: rotation state and cooldown are strictly isolated per chatId', async () => {
  const storage = new GatewayStorage(':memory:');
  const nowRef = { ms: 1_700_000_100_000 };
  const sentChats = [];
  try {
    const ctrl1 = new PrivateWindowController({
      mode: 'active',
      hardTokens: 60_000,
      cooldownMs: 30_000,
      postTurnSettleMs: 10,
    });
    const sharedSid = 'shared-synthetic-sid';
    const recent = new Map([
      ['ta', makeTurn(CHAT_A, sharedSid, nowRef.ms - 1_000, [{ input: 62_000 }])],
      ['tb', makeTurn(CHAT_B, sharedSid, nowRef.ms - 1_000, [{ input: 62_000 }])],
    ]);
    const bridge = makeFakeBridge({
      storage,
      nowRef,
      recent,
      sendSyntheticPrivateNew: (chatId) => { sentChats.push(chatId); return true; },
    });

    const ra = await ctrl1.maybeRotate(bridge, CHAT_A, { now: nowRef.ms });
    assert.equal(ra.action, 'rotated');
    assert.deepEqual(sentChats, [CHAT_A]);

    // Simulate restart with fresh controller instance on same SQLite DB
    const ctrl2 = new PrivateWindowController({
      mode: 'active',
      hardTokens: 60_000,
      cooldownMs: 30_000,
      postTurnSettleMs: 10,
    });
    const ra2 = await ctrl2.maybeRotate(bridge, CHAT_A, { now: nowRef.ms + 1_000 });
    assert.equal(ra2.blockReason, 'already_rotated');

    // Chat B with identical sid must NOT be blocked by Chat A's sid or cooldown
    const rb = await ctrl2.maybeRotate(bridge, CHAT_B, { now: nowRef.ms + 1_000 });
    assert.equal(rb.action, 'rotated');
    assert.deepEqual(sentChats, [CHAT_A, CHAT_B]);
  } finally {
    storage.close();
  }
});

test('r4 D15: expired records prune cleanly, per-chat cap bounds rows, and backward clock skew cannot lock', async () => {
  const storage = new GatewayStorage(':memory:');
  const nowRef = { ms: 1_700_000_200_000 };
  try {
    const ttlMs = 5_000;
    const ctrl = new PrivateWindowController({
      mode: 'active',
      hardTokens: 60_000,
      cooldownMs: 1_000,
      postTurnSettleMs: 10,
      rotatedSidTtlMs: ttlMs,
    });
    const recent = new Map([['t1', makeTurn(CHAT_A, 'sid-exp', nowRef.ms - 500, [{ input: 66_000 }])]]);
    const bridge = makeFakeBridge({ storage, nowRef, recent });

    assert.equal((await ctrl.maybeRotate(bridge, CHAT_A, { now: nowRef.ms })).action, 'rotated');
    assert.equal(ctrl.status(bridge, nowRef.ms).rotatedSidCount, 1);
    assert.equal((await ctrl.maybeRotate(bridge, CHAT_A, { now: nowRef.ms + ttlMs - 1 })).blockReason, 'already_rotated');

    // At expiry boundary, row is pruned from SQLite and memory
    nowRef.ms += ttlMs;
    const afterExpiry = ctrl.evaluate(bridge, CHAT_A, { now: nowRef.ms });
    assert.equal(afterExpiry.blocked, false);
    const dbCount = storage.db.prepare('SELECT COUNT(*) AS n FROM whale_private_window_rotations').get().n;
    assert.equal(dbCount, 0);
    assert.equal(ctrl.status(bridge, nowRef.ms).rotatedSidCount, 0);

    // Backward clock skew must not lock cooldown or settling
    const skewed = checkPrivateWindowInFlight({
      now: 1_000,
      cfg: { cooldownMs: 60_000, postTurnSettleMs: 5_000 },
      primaryOpen: true,
      lastRotatedAt: 9_000,
      lastEndedAt: 9_000,
      tier: 'hard',
    });
    assert.equal(skewed.blocked, false);

    // Per-chat cap enforces max 256 rows per chat
    const capCtrl = new PrivateWindowController({
      mode: 'active',
      hardTokens: 60_000,
      cooldownMs: 0,
      postTurnSettleMs: 0,
      rotatedSidTtlMs: 60_000,
    });
    const capBase = 1_700_000_500_000;
    for (let i = 0; i < 270; i += 1) {
      capCtrl._markRotated(bridge, CHAT_A, `sid-${i}`, capBase + i);
    }
    const storedForA = storage.db.prepare('SELECT COUNT(*) AS n FROM whale_private_window_rotations WHERE chat_id = ?').get(CHAT_A).n;
    assert.equal(storedForA, 256);
    assert.equal(capCtrl._getChatRotatedSids(CHAT_A, capBase + 300).size, 256);
    assert.equal(capCtrl._getChatRotatedSids(CHAT_A, capBase + 300).has('sid-0'), false);
    assert.equal(capCtrl._getChatRotatedSids(CHAT_A, capBase + 300).has('sid-269'), true);
    assert.equal(DEFAULT_PRIVATE_WINDOW_CONFIG.rotatedSidTtlMs, 24 * 60 * 60_000);
    assert.equal(normalizePrivateWindowConfig({ rotatedSidTtlMs: 0 }).rotatedSidTtlMs, 24 * 60 * 60_000);
  } finally {
    storage.close();
  }
});

test('r4 D15: concurrent checks isolate per chat, send failures stay retryable, acks timeout/dispose, and closed DB degrades safely', async () => {
  const storage = new GatewayStorage(':memory:');
  const nowRef = { ms: 1_700_000_300_000 };
  const warnings = [];
  const sends = [];
  let mode = 'return_false';

  try {
    const ctrl = new PrivateWindowController({
      mode: 'active',
      hardTokens: 60_000,
      cooldownMs: 10_000,
      postTurnSettleMs: 0,
      preInboundWaitMs: 60,
    });
    const recent = new Map([
      ['ta', makeTurn(CHAT_A, 'sid-a', nowRef.ms - 500, [{ input: 65_000 }])],
      ['tb', makeTurn(CHAT_B, 'sid-b', nowRef.ms - 500, [{ input: 65_000 }])],
    ]);
    const bridge = makeFakeBridge({
      storage,
      nowRef,
      recent,
      warnings,
      sendSyntheticPrivateNew: (chatId) => {
        sends.push({ chatId, mode });
        if (mode === 'return_false') return false;
        if (mode === 'sync_throw') throw new Error('sync send boom');
        if (mode === 'async_reject') return Promise.reject(new Error('async send boom'));
        return true;
      },
    });

    // Failure modes must not persist rotation, must not lock inFlightChecks, and must cancel pending ack
    for (const m of ['return_false', 'sync_throw', 'async_reject']) {
      mode = m;
      const res = await ctrl.maybeRotate(bridge, CHAT_A, { trigger: 'pre_inbound', now: nowRef.ms });
      assert.equal(res.action, 'blocked', `expected blocked for ${m}`);
      assert.equal(res.blockReason, 'send_failed', `expected send_failed for ${m}`);
      assert.equal(ctrl.inFlightChecks.has(CHAT_A), false);
      assert.equal(ctrl.pendingAcks.has(CHAT_A), false);
      assert.equal(storage.db.prepare('SELECT COUNT(*) AS n FROM whale_private_window_rotations').get().n, 0);
    }

    // Retry succeeds and concurrent same-chat call skips with check_in_flight while other chat proceeds
    mode = 'ok';
    const pA1 = ctrl.maybeRotate(bridge, CHAT_A, { trigger: 'pre_inbound', now: nowRef.ms });
    const pA2 = ctrl.maybeRotate(bridge, CHAT_A, { trigger: 'timer', now: nowRef.ms });
    const pB = ctrl.maybeRotate(bridge, CHAT_B, { trigger: 'pre_inbound', now: nowRef.ms });
    const [rA1, rA2, rB] = await Promise.all([pA1, pA2, pB]);
    assert.equal(rA1.action, 'rotated');
    assert.equal(rA1.acked, false); // missing ack times out cleanly
    assert.equal(rA2.action, 'skipped');
    assert.equal(rA2.reason, 'check_in_flight');
    assert.equal(rB.action, 'rotated');
    assert.equal(sends.filter((x) => x.mode === 'ok').length, 2);

    // dispose() unblocks pending ack immediately
    const waitP = ctrl.waitForAck(CHAT_A, 5_000);
    ctrl.dispose();
    assert.equal(await waitP, false);

    // Closed DB degrades without throwing or locking
    storage.close();
    const ctrlClosed = new PrivateWindowController({ mode: 'active', hardTokens: 60_000, cooldownMs: 0, postTurnSettleMs: 0 });
    const rClosed = await ctrlClosed.maybeRotate(bridge, CHAT_A, { now: nowRef.ms + 20_000 });
    assert.equal(rClosed.action, 'rotated');
    assert.equal(ctrlClosed.inFlightChecks.has(CHAT_A), false);
    assert.equal(warnings.length > 0, true);
  } finally {
    try { storage.close(); } catch { /* already closed */ }
  }
});

// ── D16: Strict first-request metering matrix ────────────────────────────────

test('r4 D16: extractMeteredInputTokens, privateWindowPolicy, and schedulePostTurn enforce strict first-request validation', () => {
  const baseMs = 1_700_000_000_000;
  const makeT = (requests) => makeTurn(CHAT_A, 'sid-m', baseMs, requests);

  const invalidFirstCases = [
    [],
    [null],
    [{}],
    [{ input: 0 }, { input: 95_000 }],
    [{ input: -1 }, { input: 95_000 }],
    [{ input: Number.NaN }, { input: 95_000 }],
    [{ input: 65_000.5 }, { input: 95_000 }],
    [{ input: null, state: 'finished' }, { input: 95_000, state: 'finished' }],
    [{ input: 70_000, state: 'failed' }],
    [{ input: 70_000, state: 'interrupted' }],
    [{ input: 70_000, state: 'blocked' }],
    [{ input: 70_000, state: 'accounting-error' }],
    [{ input: 25_000, cached: 30_000 }],
    [{ input: 25_000, cacheWrite: 30_000 }],
    [{ input: 25_000, cached: 15_000, cacheWrite: 15_000 }],
    [{ input: 25_000, cached: 10_000, cacheWrite: 5_000, uncached: 9_000 }],
    [{ input: 25_000, cached: 10_000, cacheWrite: 5_000, uncached: 12_000 }],
    [{ input: 25_000, cached: -1 }],
    [{ input: 25_000, cacheWrite: Number.NaN }],
    [{ input: 25_000, uncached: -1 }],
    [{ input: 25_000, output: -1 }],
  ];

  for (const requests of invalidFirstCases) {
    const t = makeT(requests);
    assert.deepEqual(extractMeteredInputTokens(t), { input: 0, peakInput: 0 }, `expected zero for ${JSON.stringify(requests)}`);
    const pol = privateWindowPolicy(t, baseMs + 60 * 60_000);
    assert.equal(pol.rotate, false, `expected rotate=false for ${JSON.stringify(requests)}`);
    assert.equal(pol.reason, 'missing_meter');

    const ctrl = new PrivateWindowController({ mode: 'active', hardTokens: 60_000 });
    const fakeBridge = { ownerQQs: () => [OWNER_A], control: { recent: new Map([['t', t]]) } };
    assert.equal(ctrl.schedulePostTurn(fakeBridge, CHAT_A), false);
    ctrl.dispose();
  }

  // Valid 100% cache hit first request; failed/corrupt secondary request must not inflate peakInput
  const validTurn = makeT([
    { input: 60_000, cached: 60_000, cacheWrite: 0, uncached: 0, output: 120, state: 'finished' },
    { input: 120_000, state: 'failed' },
    { input: 130_000, cached: 140_000, state: 'finished' },
    { input: 88_000, state: 'finished' },
  ]);
  assert.deepEqual(extractMeteredInputTokens(validTurn), { input: 60_000, peakInput: 88_000 });
  const okPol = privateWindowPolicy(validTurn, baseMs + 10);
  assert.equal(okPol.rotate, true);
  assert.equal(okPol.tier, 'hard');
});

// ── D17: Queue serial delivery & retry blocking + contract preservation ──────

test('r4 D17: serial delivery and multi-attempt retries block same-chat rotation, isolate other chats, release on exit, and preserve hasPending', async () => {
  const nowRef = { ms: 1_700_000_400_000 };
  const recent = new Map([
    ['ta', makeTurn(CHAT_A, 'sid-a', nowRef.ms - 5_000, [{ input: 75_000 }])],
    ['tb', makeTurn(CHAT_B, 'sid-b', nowRef.ms - 5_000, [{ input: 75_000 }])],
  ]);
  const storage = new GatewayStorage(':memory:');

  let gateAttempt1;
  let gateAttempt2;
  let gateFailDelivery;
  let attemptCount = 0;

  const queue = new InboundQueue({
    initialDelayMs: 5_000,
    onDeliver: async (item) => {
      if (item.meta.kind === 'retry_ok') {
        attemptCount += 1;
        await new Promise((r) => { gateAttempt1 = r; });
        attemptCount += 1;
        await new Promise((r) => { gateAttempt2 = r; });
      } else if (item.meta.kind === 'retry_fail') {
        await new Promise((r) => { gateFailDelivery = r; });
        throw new Error('simulated delivery failure');
      }
    },
  });

  try {
    const ctrl = new PrivateWindowController({ mode: 'active', hardTokens: 60_000, postTurnSettleMs: 10 });
    const bridge = makeFakeBridge({ storage, nowRef, recent, queue });

    // 1. Slot pending -> flush() synchronously clears hasPending while hasInFlight/hasActiveWork remain true
    const pSlot = queue.push(CHAT_A, { event: { user_id: 1, message_id: 'm1' }, meta: { kind: 'retry_ok' } }, { isTrigger: true });
    assert.equal(queue.hasPending(CHAT_A), true);
    assert.equal(queue.hasInFlight(CHAT_A), false);
    assert.equal(queue.hasActiveWork(CHAT_A), true);

    queue.flush(CHAT_A);
    assert.equal(queue.hasPending(CHAT_A), false);
    assert.equal(queue.hasInFlight(CHAT_A), true);
    assert.equal(queue.hasActiveWork(CHAT_A), true);

    // Wait for attempt 1 inside onDeliver
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(attemptCount, 1);
    const ev1 = ctrl.evaluate(bridge, CHAT_A, { now: nowRef.ms });
    assert.equal(ev1.blocked, true);
    assert.equal(ev1.blockReason, 'inbound_merging');

    // Back-to-back serial delivery queued on CHAT_A while attempt 1 runs
    const pFail = queue.push(CHAT_A, { event: { user_id: 1, message_id: 'm2' }, meta: { kind: 'retry_fail' } }, { bypassMerge: true });

    // Chat B must remain completely unblocked
    assert.equal(ctrl.evaluate(bridge, CHAT_B, { now: nowRef.ms }).blocked, false);

    // Finish attempt 1 -> attempt 2 still running -> CHAT_A still blocked
    gateAttempt1();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(attemptCount, 2);
    assert.equal(ctrl.evaluate(bridge, CHAT_A, { now: nowRef.ms }).blockReason, 'inbound_merging');

    // Finish attempt 2 -> pFail is still running -> CHAT_A still blocked
    gateAttempt2();
    await pSlot;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queue.hasInFlight(CHAT_A), true);
    assert.equal(ctrl.evaluate(bridge, CHAT_A, { now: nowRef.ms }).blockReason, 'inbound_merging');

    // pFail throws/exits -> queue releases chain cleanly (no permanent lock)
    gateFailDelivery();
    await pFail;
    assert.equal(queue.hasPending(CHAT_A), false);
    assert.equal(queue.hasInFlight(CHAT_A), false);
    assert.equal(queue.hasActiveWork(CHAT_A), false);
    assert.equal(queue.chains.has(CHAT_A), false);
    assert.equal(ctrl.evaluate(bridge, CHAT_A, { now: nowRef.ms }).blocked, false);
  } finally {
    gateAttempt1?.();
    gateAttempt2?.();
    gateFailDelivery?.();
    queue.stop();
    storage.close();
  }
});

// ── Preserved observe, group chat, and wake behaviors ────────────────────────

test('r4 preserved: observe writes zero DB rows/messages; groupWindowDecision and WakePipeline stay independent', async () => {
  const storage = new GatewayStorage(':memory:');
  const nowRef = { ms: 1_700_000_600_000 };
  let sent = 0;

  try {
    const ctrl = new PrivateWindowController(); // default observe
    assert.equal(ctrl.cfg.mode, 'observe');
    const recent = new Map([
      ['ta', makeTurn(CHAT_A, 'sid-obs', nowRef.ms - 5_000, [{ input: 80_000 }])],
      ['tg', makeTurn('group:200000001', 'gs-1', nowRef.ms - 5_000, [{ input: 42_000 }])],
    ]);
    const bridge = makeFakeBridge({
      storage,
      nowRef,
      recent,
      sendSyntheticPrivateNew: () => { sent += 1; return true; },
    });

    const obs = await ctrl.maybeRotate(bridge, CHAT_A, { now: nowRef.ms });
    assert.equal(obs.action, 'observed');
    assert.equal(sent, 0);
    assert.equal(storage.db.prepare('SELECT COUNT(*) AS n FROM whale_private_window_rotations').get().n, 0);

    // Group rotation remains independent
    assert.equal(groupWindowDecision(recent, 'group:200000001', 'gs-1', nowRef.ms), true);
    assert.equal(groupWindowDecision(recent, CHAT_A, 'sid-obs', nowRef.ms), false);

    // WakePipeline L1 bypass remains intact
    const pipeline = new WakePipeline({
      smallLlm: new SmallLlmClient({ runner: async () => { throw new Error('must not call smallLlm'); } }),
    });
    const res = pipeline.evaluateInbound({
      msg: { post_type: 'message', message_type: 'group', group_id: 200000001, user_id: 10, message_id: 1, raw_message: 'ping', message: [{ type: 'at', data: { qq: BOT_QQ } }, { type: 'text', data: { text: 'ping' } }] },
      chatId: 'group:200000001',
      chatType: 'group',
      messageId: '1',
      userId: '10',
      full: 'ping',
      botQQ: BOT_QQ,
      groupMode: { at: true, keyword: true, random: false },
      triggerCfg: { at: true, reply: true, keywords: [], wakeSkipUserIds: [], wakeGate: { enabled: true, shadow: true } },
      pokeCfg: { enabled: false },
      nowMs: nowRef.ms,
    });
    assert.equal(res.tier, 'L1');
    assert.equal(res.trig.triggered, true);
    pipeline.stop();
  } finally {
    storage.close();
  }
});
