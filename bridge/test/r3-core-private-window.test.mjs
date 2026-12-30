import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import {
  DEFAULT_PRIVATE_WINDOW_CONFIG,
  privateWindowPolicy,
  PrivateWindowController,
} from '../src/private-window.mjs';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.mjs';
import { groupWindowDecision } from '../src/group-window.mjs';
import { InboundQueue } from '../src/queue.mjs';
import { WhaleBridge } from '../src/bridge.mjs';
import { usageOf } from '../adapters/dsh-bridge-context/request-meter.mjs';
import { privateWindows } from '../../tools/bili/plugin/private-windows.js';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';
const OWNER_CHAT = `private:${OWNER_QQ}`;

test('P0-3 pass: cache-inclusive input metering (usageOf + privateWindowPolicy) never double-counts cached tokens', () => {
  const baseMs = 1_700_000_000_000;
  const u1 = usageOf({ inputTokens: 4_000, cacheReadTokens: 18_000, cacheWriteTokens: 2_000, outputTokens: 500, totalTokens: 24_500 });
  assert.equal(u1.input, 24_000);
  const t1 = { chat: OWNER_CHAT, sid: 's1', at: baseMs - 1000, ended: true, endedAt: baseMs, requests: [u1] };
  const p1 = privateWindowPolicy(t1, baseMs + 120 * 60_000);
  assert.equal(p1.input, 24_000);
  assert.equal(p1.rotate, false);

  const u2 = usageOf({ inputTokens: 4_000, cacheReadTokens: 20_000, cacheWriteTokens: 1_000, outputTokens: 500, totalTokens: 25_500 });
  assert.equal(u2.input, 25_000);
  const t2 = { chat: OWNER_CHAT, sid: 's2', at: baseMs - 1000, ended: true, endedAt: baseMs, requests: [u2] };
  assert.equal(privateWindowPolicy(t2, baseMs + 30 * 60_000 - 1).rotate, false);
  assert.equal(privateWindowPolicy(t2, baseMs + 30 * 60_000).rotate, true);
});

test('P0-3 pass: unknown, missing, NaN, negative, unended, or clock-skewed turns are handled conservatively', () => {
  const baseMs = 1_700_000_000_000;
  const baseTurn = { chat: OWNER_CHAT, sid: 's1', at: baseMs - 1000, ended: true, endedAt: baseMs };
  for (const requests of [
    [],
    [{ input: null }],
    [{ input: 0 }],
    [{ input: -500 }],
    [{ input: Number.NaN }],
    [{ inputTokens: 80_000 }],
  ]) {
    const res = privateWindowPolicy({ ...baseTurn, requests }, baseMs + 60 * 60_000);
    assert.equal(res.rotate, false, `expected rotate=false for ${JSON.stringify(requests)}`);
  }
  assert.equal(privateWindowPolicy({ ...baseTurn, ended: false, requests: [{ input: 80_000 }] }, baseMs + 60_000).rotate, false);
  assert.equal(privateWindowPolicy({ ...baseTurn, requests: [{ input: 80_000 }] }, baseMs - 1).rotate, false);
});

test('P0-3 pass: kill switches, non-owner isolation, group and bili strategies remain independent', async () => {
  const now = 1_700_000_100_000;
  const fakeBridge = {
    now: () => now,
    ownerQQs: () => [OWNER_QQ],
    primary: { readyState: 1 },
    cfg: { behavior: { dryRun: false, adminUsers: [OWNER_QQ] } },
    control: {
      hasActiveTurn: () => false,
      recent: new Map([
        ['t-own', { chat: OWNER_CHAT, sid: 's-own', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 80_000 }] }],
        ['t-oth', { chat: `private:${OTHER_QQ}`, sid: 's-oth', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 80_000 }] }],
        ['t-grp', { chat: 'group:200000001', sid: 's-grp', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 42_000 }] }],
      ]),
    },
    trackedOutbound: new Map(),
    offlineBuffer: new Map(),
    queue: { hasPending: () => false },
    sendSyntheticPrivateNew: () => assert.fail('must not send /new'),
  };
  assert.equal((await new PrivateWindowController({ enabled: false }).maybeRotate(fakeBridge, OWNER_CHAT)).action, 'skipped');
  assert.equal((await new PrivateWindowController({ mode: 'off' }).maybeRotate(fakeBridge, OWNER_CHAT)).action, 'skipped');
  assert.equal((await new PrivateWindowController({ mode: 'active' }).maybeRotate(fakeBridge, `private:${OTHER_QQ}`)).reason, 'not_owner_private');
  assert.equal(groupWindowDecision(fakeBridge.control.recent, 'group:200000001', 's-grp', now), true);

  // Verify bili owner window retains independent 48K / 12h policy
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-bili-win-'));
  try {
    const w = privateWindows({ root, owner: 'bili-whale-chat', now: () => now });
    const s1 = w.message({ owner: true });
    assert.equal((await w.prepare(null, async () => ({ input: 47_999 }))).sid, s1);
    assert.notEqual((await w.prepare(null, async () => ({ input: 48_000 }))).sid, s1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── Real Defect Reproductions (baseline 0e730f99c8) ─────────────────────────

test('[DEFECT D14] P0-3 defect: default privateWindow mode must be observe-only (not active)', () => {
  assert.equal(DEFAULT_PRIVATE_WINDOW_CONFIG.mode, 'observe', `expected DEFAULT_PRIVATE_WINDOW_CONFIG.mode='observe', got '${DEFAULT_PRIVATE_WINDOW_CONFIG.mode}'`);
  assert.equal(DEFAULT_CONFIG.behavior.privateWindow.mode, 'observe', `expected DEFAULT_CONFIG.behavior.privateWindow.mode='observe', got '${DEFAULT_CONFIG.behavior.privateWindow.mode}'`);
});

test('[DEFECT D15] P0-3 defect: restart idempotency — already rotated sid must not trigger a second /new after restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r3-pw-d15-'));
  const dbFile = path.join(tmpDir, 'gw.db');
  const startAndAttach = async () => {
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
        adminUsers: [OWNER_QQ],
        mood: { enabled: false },
        privateWindow: { enabled: true, mode: 'active', hardTokens: 60_000, postTurnSettleMs: 10, cooldownMs: 1000, checkIntervalMs: 60_000 },
      },
    });
    const bridge = new WhaleBridge(cfg);
    await bridge.startServer();
    const received = [];
    const primary = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?role=primary`);
    await new Promise((r) => primary.once('open', r));
    primary.on('message', (d) => received.push(JSON.parse(d.toString())));
    await new Promise((r) => setTimeout(r, 30));
    return { bridge, primary, received };
  };

  try {
    const s1 = await startAndAttach();
    const now = Date.now();
    const sid = `onebot-private-${OWNER_QQ}-rst1`;
    s1.bridge.control.recent.set('tr-rst', {
      trace: 'tr-rst', chat: OWNER_CHAT, mid: 'm1', sid, at: now - 5000, ended: true, endedAt: now - 1000,
      requests: [{ input: 68_000 }], replies: ['r1'],
    });
    s1.bridge.control.saveTurn(s1.bridge.control.recent.get('tr-rst'));
    const r1 = await s1.bridge.privateWindow.maybeRotate(s1.bridge, OWNER_CHAT, { trigger: 'timer', now });
    assert.equal(r1.action, 'rotated');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s1.received.length, 1);
    s1.primary.close();
    await s1.bridge.stop();

    // Restart bridge on same SQLite DB 2s later
    const s2 = await startAndAttach();
    try {
      const r2 = await s2.bridge.privateWindow.maybeRotate(s2.bridge, OWNER_CHAT, { trigger: 'timer', now: now + 2000 });
      assert.equal(r2.blockReason, 'already_rotated', `expected already_rotated after restart, got: ${JSON.stringify(r2)}`);
      assert.equal(s2.received.length, 0, 'duplicate /new sent after bridge restart');
    } finally {
      s2.primary.close();
      await s2.bridge.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[DEFECT D16] P0-3 defect: missing first-request meter must not promote secondary tool-call peak, and failed/corrupt meters must not rotate', () => {
  const baseMs = 1_700_000_000_000;
  const turn = (requests) => ({ chat: OWNER_CHAT, sid: 's1', at: baseMs - 5000, ended: true, endedAt: baseMs, requests });

  // Case A: first request has missing meter; second is tool peak
  const a = privateWindowPolicy(turn([{ input: null, state: 'finished' }, { input: 95_000, state: 'finished' }]), baseMs + 10_000);
  assert.equal(a.rotate, false, 'secondary tool peak must not be promoted when first request meter is missing');

  // Case B: failed request meter
  const b = privateWindowPolicy(turn([{ input: 70_000, state: 'failed' }]), baseMs + 10_000);
  assert.equal(b.rotate, false, 'failed request meter must not trigger rotation');

  // Case C: contradictory cached > input
  const c = privateWindowPolicy(turn([{ input: 25_000, cached: 30_000 }]), baseMs + 60 * 60_000);
  assert.equal(c.rotate, false, 'contradictory meter (cached > input) must not trigger rotation');
});

test('[DEFECT D17] P0-3 defect: in-flight serial delivery in queue.chains must block rotation', async () => {
  let releaseDelivery;
  const queue = new InboundQueue({
    onDeliver: () => new Promise((resolve) => { releaseDelivery = resolve; }),
  });
  try {
    const p = queue.push(OWNER_CHAT, { event: {}, meta: {} }, { isTrigger: true, bypassMerge: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.depth().inFlight, 1);

    const now = 1_700_000_100_000;
    const ctrl = new PrivateWindowController({ mode: 'active', postTurnSettleMs: 10 });
    const fakeBridge = {
      now: () => now,
      ownerQQs: () => [OWNER_QQ],
      primary: { readyState: 1 },
      cfg: { behavior: { dryRun: false, adminUsers: [OWNER_QQ] } },
      control: {
        hasActiveTurn: () => false,
        recent: new Map([['t1', { chat: OWNER_CHAT, sid: 's1', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 72_000 }] }]]),
      },
      trackedOutbound: new Map(),
      offlineBuffer: new Map(),
      queue,
    };
    const ev = ctrl.evaluate(fakeBridge, OWNER_CHAT, { now });
    assert.equal(ev.blocked, true, 'active delivery inside queue.chains must block private window rotation');
    assert.equal(ev.blockReason, 'inbound_merging');

    releaseDelivery?.();
    await p;
  } finally {
    releaseDelivery?.();
    queue.stop();
  }
});
