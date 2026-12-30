import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import {
  DEFAULT_PRIVATE_WINDOW_CONFIG,
  normalizePrivateWindowConfig,
  privateWindowPolicy,
  checkPrivateWindowInFlight,
  isOwnerPrivateChat,
  PrivateWindowController,
} from '../src/private-window.mjs';
import { groupWindowDecision } from '../src/group-window.mjs';
import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';

test('P0-3: default mode is observe and invalid/misspelled modes fail closed to off', () => {
  assert.equal(DEFAULT_PRIVATE_WINDOW_CONFIG.mode, 'observe');
  assert.equal(normalizePrivateWindowConfig().mode, 'observe');
  assert.equal(normalizePrivateWindowConfig({}).mode, 'observe');
  assert.equal(normalizePrivateWindowConfig({ mode: '' }).mode, 'observe');
  assert.equal(normalizePrivateWindowConfig({ mode: null }).mode, 'observe');

  // Invalid or misspelled values MUST fail closed to 'off', NEVER 'active'
  for (const bad of ['actve', 'ACTIVE', 'auto', 'of', 'enable', true, 123, {}]) {
    assert.equal(normalizePrivateWindowConfig({ mode: bad }).mode, 'off', `expected off for ${JSON.stringify(bad)}`);
    const cfg = normalizeConfig({ behavior: { privateWindow: { mode: bad } } });
    assert.equal(cfg.behavior.privateWindow.mode, 'off', `normalizeConfig expected off for ${JSON.stringify(bad)}`);
  }

  // Default normalizeConfig() MUST be observe
  assert.equal(normalizeConfig().behavior.privateWindow.mode, 'observe');
  assert.equal(normalizeConfig({ behavior: { privateWindow: {} } }).behavior.privateWindow.mode, 'observe');

  // Explicit active is preserved
  assert.equal(normalizeConfig({ behavior: { privateWindow: { enabled: true, mode: 'active' } } }).behavior.privateWindow.mode, 'active');
  assert.equal(normalizeConfig({ behavior: { privateWindow: { enabled: false, mode: 'active' } } }).behavior.privateWindow.enabled, false);
});

test('P0-3: privateWindowPolicy enforces tiered thresholds (<25K, 25K/30m, 40K/10m, 60K/post-turn)', () => {
  const baseMs = 1_700_000_000_000;
  const turn = (input, extra = {}) => ({
    chat: `private:${OWNER_QQ}`,
    sid: 'onebot-private-s1',
    at: baseMs - 5_000,
    ended: true,
    endedAt: baseMs,
    requests: [{ input, output: 1000 }, { input: 99_000 }], // temporary tool peak ignored
    ...extra,
  });

  // < 25K: never rotate even after long idle
  assert.equal(privateWindowPolicy(turn(24_999), baseMs + 120 * 60_000).rotate, false);
  // 25K–40K: 30m idle boundary
  assert.equal(privateWindowPolicy(turn(25_000), baseMs + 30 * 60_000 - 1).rotate, false);
  assert.equal(privateWindowPolicy(turn(25_000), baseMs + 30 * 60_000).rotate, true);
  assert.equal(privateWindowPolicy(turn(39_999), baseMs + 30 * 60_000).tier, 'medium');
  // 40K–60K: 10m idle boundary
  assert.equal(privateWindowPolicy(turn(40_000), baseMs + 10 * 60_000 - 1).rotate, false);
  assert.equal(privateWindowPolicy(turn(40_000), baseMs + 10 * 60_000).rotate, true);
  assert.equal(privateWindowPolicy(turn(59_999), baseMs + 10 * 60_000).tier, 'high');
  // >= 60K: rotate right after turn ends
  const hard = privateWindowPolicy(turn(60_000), baseMs + 1);
  assert.equal(hard.rotate, true);
  assert.equal(hard.tier, 'hard');
  assert.equal(hard.reason, 'post_turn_hard_limit');

  // Configurable thresholds & off/disabled
  assert.equal(privateWindowPolicy(turn(15_000), baseMs + 60_000, { mediumTokens: 10_000, mediumIdleMs: 60_000 }).rotate, true);
  assert.equal(privateWindowPolicy(turn(80_000), baseMs + 60_000, { enabled: false }).rotate, false);
  assert.equal(privateWindowPolicy(turn(80_000), baseMs + 60_000, { mode: 'off' }).rotate, false);
  assert.equal(privateWindowPolicy(turn(80_000), baseMs + 60_000, { mode: 'actve' }).rotate, false);
});

test('P0-3: all 4 mode classes across timer, post_turn, and pre_inbound enforce exact /new send count', async () => {
  const matrix = [
    { label: 'default_omitted', raw: {}, expectSent: 0, expectMode: 'observe' },
    { label: 'invalid_misspelled', raw: { mode: 'actve' }, expectSent: 0, expectMode: 'off' },
    { label: 'explicit_off', raw: { enabled: true, mode: 'off' }, expectSent: 0, expectMode: 'off' },
    { label: 'disabled_with_active', raw: { enabled: false, mode: 'active' }, expectSent: 0, expectMode: 'active' },
    { label: 'explicit_observe', raw: { enabled: true, mode: 'observe' }, expectSent: 0, expectMode: 'observe' },
    { label: 'explicit_active', raw: { enabled: true, mode: 'active' }, expectSent: 1, expectMode: 'active' },
  ];

  for (const row of matrix) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wg-pw-${row.label}-`));
    const probe = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => probe.once('listening', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    const cfg = normalizeConfig({
      upstream: { url: '' },
      downstream: { listen: `127.0.0.1:${port}`, path: '/onebot/v11/ws', accessToken: '' },
      storage: { dbPath: path.join(tmpDir, 'gw.db') },
      logging: { dir: tmpDir, console: false, audit: false },
      behavior: {
        dryRun: false,
        botQQ: BOT_QQ,
        adminUsers: [OWNER_QQ],
        mood: { enabled: false },
        privateWindow: { ...row.raw, postTurnSettleMs: 15, preInboundWaitMs: 20, cooldownMs: 60_000 },
      },
    });
    assert.equal(cfg.behavior.privateWindow.mode, row.expectMode, `${row.label} mode`);

    const bridge = new WhaleBridge(cfg, { now: () => Date.now() });
    await bridge.startServer();
    const received = [];
    const primary = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?role=primary`);
    await new Promise((r) => primary.once('open', r));
    primary.on('message', (d) => received.push(JSON.parse(d.toString())));
    await new Promise((r) => setTimeout(r, 30));

    try {
      const chatId = `private:${OWNER_QQ}`;
      const tEnd = Date.now() - 2000;
      bridge.control.recent.set('tr-m1', {
        trace: 'tr-m1',
        chat: chatId,
        mid: 'm1',
        sid: `onebot-private-${OWNER_QQ}-s1`,
        at: tEnd - 5000,
        ended: true,
        endedAt: tEnd,
        requests: [{ input: 74_000 }],
        replies: ['r1'],
      });

      // Entry 1: timer
      await bridge.privateWindow.maybeRotate(bridge, chatId, { trigger: 'timer' });
      // Entry 2: post_turn
      bridge.privateWindow.schedulePostTurn(bridge, chatId);
      await new Promise((r) => setTimeout(r, 60));
      // Entry 3: pre_inbound
      await bridge.privateWindow.maybeRotate(bridge, chatId, { trigger: 'pre_inbound', ignoreInboundQueue: true });
      await new Promise((r) => setTimeout(r, 30));

      const newFrames = received.filter((m) => m.raw_message === '/new');
      assert.equal(newFrames.length, row.expectSent, `${row.label} expected ${row.expectSent} /new frames, got ${newFrames.length}`);
    } finally {
      primary.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('P0-3: in-flight guards block rotation during active turn, tool trace, outbound receipt, inbound merge, offline buffer, cooldown, dup sid', () => {
  const base = {
    now: 1_700_000_100_000,
    cfg: { cooldownMs: 60_000, postTurnSettleMs: 1_500 },
    dryRun: false,
    primaryOpen: true,
    hasActiveTurn: false,
    hasActiveTrace: false,
    hasPendingOutbound: false,
    hasPendingInbound: false,
    hasOfflineBuffer: false,
    lastEndedAt: 1_700_000_090_000,
    lastTurnSid: 'sid-1',
    rotatedSids: new Set(),
    lastRotatedAt: 0,
    tier: 'hard',
  };
  assert.equal(checkPrivateWindowInFlight(base).blocked, false);
  assert.equal(checkPrivateWindowInFlight({ ...base, dryRun: true }).blockReason, 'dry_run');
  assert.equal(checkPrivateWindowInFlight({ ...base, primaryOpen: false }).blockReason, 'primary_offline');
  assert.equal(checkPrivateWindowInFlight({ ...base, hasActiveTurn: true }).blockReason, 'active_turn');
  assert.equal(checkPrivateWindowInFlight({ ...base, hasActiveTrace: true }).blockReason, 'active_tool_or_trace');
  assert.equal(checkPrivateWindowInFlight({ ...base, hasPendingOutbound: true }).blockReason, 'awaiting_receipt');
  assert.equal(checkPrivateWindowInFlight({ ...base, hasPendingInbound: true }).blockReason, 'inbound_merging');
  assert.equal(checkPrivateWindowInFlight({ ...base, hasPendingInbound: true, ignoreInboundQueue: true }).blocked, false);
  assert.equal(checkPrivateWindowInFlight({ ...base, hasOfflineBuffer: true }).blockReason, 'offline_buffered');
  assert.equal(checkPrivateWindowInFlight({ ...base, rotatedSids: new Set(['sid-1']) }).blockReason, 'already_rotated');
  assert.equal(checkPrivateWindowInFlight({ ...base, lastRotatedAt: base.now - 10_000 }).blockReason, 'cooldown');
  assert.equal(checkPrivateWindowInFlight({ ...base, lastEndedAt: base.now - 500 }).blockReason, 'settling');
});

test('P0-3: observe mode records decision without sending /new and never affects group or stranger chats', async () => {
  assert.equal(isOwnerPrivateChat(`private:${OWNER_QQ}`, [OWNER_QQ]), true);
  assert.equal(isOwnerPrivateChat(`private:${OTHER_QQ}`, [OWNER_QQ]), false);
  assert.equal(isOwnerPrivateChat('group:200000001', [OWNER_QQ]), false);
  assert.equal(isOwnerPrivateChat('bili:owner', [OWNER_QQ]), false);

  let sent = 0;
  const now = 1_700_000_100_000;
  const ctrl = new PrivateWindowController(); // default must be observe
  assert.equal(ctrl.cfg.mode, 'observe');
  const fakeBridge = {
    now: () => now,
    ownerQQs: () => [OWNER_QQ],
    primary: { readyState: 1 },
    cfg: { behavior: { dryRun: false, adminUsers: [OWNER_QQ] } },
    control: {
      hasActiveTurn: () => false,
      recent: new Map([
        ['t1', { chat: `private:${OWNER_QQ}`, sid: 's1', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 72_000 }] }],
        ['g1', { chat: 'group:200000001', sid: 'gs1', at: now - 5000, ended: true, endedAt: now - 2000, requests: [{ input: 42_000 }] }],
      ]),
    },
    trackedOutbound: new Map(),
    offlineBuffer: new Map(),
    queue: { hasPending: () => false },
    logger: { info() {}, warn() {} },
    sendSyntheticPrivateNew: () => { sent += 1; return true; },
  };

  const obs = await ctrl.maybeRotate(fakeBridge, `private:${OWNER_QQ}`, { trigger: 'timer' });
  assert.equal(obs.action, 'observed');
  assert.equal(sent, 0);
  assert.equal(ctrl.status().stats.observed, 1);

  // Group rotation stays 100% independent
  assert.equal(groupWindowDecision(fakeBridge.control.recent, 'group:200000001', 'gs1', now), true);
  assert.equal(groupWindowDecision(fakeBridge.control.recent, `private:${OWNER_QQ}`, 's1', now), false);
});

test('P0-3: end-to-end explicit active post-turn >=60K sends synthetic /new and swallows reset confirmation ack', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-pw-e2e-'));
  const probe = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probe.once('listening', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const nowRef = { ms: Date.parse('2026-12-29T23:40:00+08:00') };
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: `127.0.0.1:${port}`, path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: path.join(tmpDir, 'gw.db') },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: {
      dryRun: false,
      botQQ: BOT_QQ,
      adminUsers: [OWNER_QQ],
      mood: { enabled: false },
      privateWindow: {
        enabled: true,
        mode: 'active',
        hardTokens: 60_000,
        postTurnSettleMs: 30,
        checkIntervalMs: 60_000,
        cooldownMs: 60_000,
      },
    },
  });
  const bridge = new WhaleBridge(cfg, { now: () => nowRef.ms });
  await bridge.startServer();

  const received = [];
  const primary = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?role=primary`);
  await new Promise((r) => primary.once('open', r));
  primary.on('message', (d) => received.push(JSON.parse(d.toString())));
  await new Promise((r) => setTimeout(r, 40));

  try {
    const chatId = `private:${OWNER_QQ}`;
    const tEnd = Date.now();
    bridge.control.recent.set('tr-heavy', {
      trace: 'tr-heavy',
      chat: chatId,
      mid: 'm1',
      sid: `onebot-private-${OWNER_QQ}-heavy1`,
      at: tEnd - 5000,
      ended: true,
      endedAt: tEnd,
      requests: [{ input: 74_500 }],
      replies: ['r1'],
    });
    bridge.now = () => Date.now();

    const scheduled = bridge.privateWindow.schedulePostTurn(bridge, chatId);
    assert.equal(scheduled, true);
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(received.length, 1);
    assert.equal(received[0].raw_message, '/new');
    assert.equal(String(received[0].user_id), OWNER_QQ);

    // Simulate host replying with reset notice -> swallowed and ack resolved
    const ackPromise = bridge.privateWindow.waitForAck(chatId, 500);
    primary.send(JSON.stringify({
      action: 'send_private_msg',
      params: { user_id: Number(OWNER_QQ), message: '✅ 已开启新会话，下一条消息将进入全新会话。' },
    }));
    const acked = await ackPromise;
    assert.equal(acked, true);

    const status = await fetch(`http://127.0.0.1:${port}/bridge/private-window`).then((r) => r.json());
    assert.equal(status.ok, true);
    assert.equal(status.stats.rotated, 1);
    assert.equal(status.recentDecisions[0].reason, 'post_turn_hard_limit');
  } finally {
    primary.close();
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
