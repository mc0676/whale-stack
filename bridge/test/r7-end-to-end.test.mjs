import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockTransport(kind, log) {
  return {
    transportKind: kind,
    async sendText(req) {
      log.push({ kind, op: 'sendText', ...req });
      return {
        status: 'confirmed',
        msgKey: `${kind}-msg-${log.length}`,
        transportKind: kind,
      };
    },
    async verifyReceipt() {
      return { status: 'confirmed', transportKind: kind };
    },
    async fetchRecent() {
      return [];
    },
  };
}

async function startTestBridge(rawCfg, deps = {}) {
  const tmpDir = makeTempDir('whale-r7-e2e-');
  const cfg = normalizeConfig({
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', httpPrefix: '/bridge', accessToken: '' },
    storage: { dbPath: path.join(tmpDir, 'gateway.db'), ...(rawCfg.storage || {}) },
    logging: { dir: path.join(tmpDir, 'logs'), console: false, audit: false },
    behavior: {
      dryRun: false,
      botQQ: '10000',
      mood: { enabled: false },
      ...(rawCfg.behavior || {}),
    },
    bili: { ownerMid: '20001', ...(rawCfg.bili || {}) },
    providerAlerts: rawCfg.providerAlerts || { enabled: false },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg, deps);
  await bridge.startServer();
  const addr = bridge.httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/bridge`;
  return {
    bridge,
    baseUrl,
    tmpDir,
    async cleanup() {
      await bridge.stop();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    },
  };
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

test('R7 E2E: v1 Bili takeover enforces single-owner send, zero duplicate, 409 outbound block, gateway.db sync, and instant rollback', async () => {
  const sendLog = [];
  const legacyTransport = makeMockTransport('legacy-mock', sendLog);
  const v1Transport = makeMockTransport('v1-mock', sendLog);

  const ctx = await startTestBridge({
    bili: {
      ownerMid: '20001',
      runtime: 'v1',
      v1: { dm: true, browse: true, social: true, allowWrite: false },
    },
    behavior: {
      biliDelivery: { autoSend: true, accountMid: '90001', ownerMid: '20001' },
    },
  }, {
    biliTransport: legacyTransport,
    biliV1Transport: v1Transport,
  });

  try {
    // 1. Mode & status report v1 active and legacy disarmed
    const modeRes = await httpJson(`${ctx.baseUrl}/channel/bili/mode`);
    assert.equal(modeRes.status, 200);
    assert.equal(modeRes.body.runtime, 'v1');
    assert.equal(modeRes.body.effectiveDmBackend, 'v1');
    assert.equal(modeRes.body.legacyDisabled, true);

    const statusRes = await httpJson(`${ctx.baseUrl}/channel/bili/status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.runtime, 'v1');
    assert.equal(statusRes.body.mode, 'auto');

    // 2. Inbound -> turn-context -> deliver in v1 mode
    const inRes = await httpJson(`${ctx.baseUrl}/channel/inbound`, {
      method: 'POST',
      body: JSON.stringify({
        chatId: 'bili:owner',
        userId: '20001',
        nick: 'owner',
        text: 'hello v1',
        messageId: 'bili-in-1',
        sessionId: 'bili-whale-chat',
        isAdmin: true,
        isOwner: true,
        source: 'bili_dm_plugin',
        accountMid: '90001',
        targetMid: '20001',
        seqnos: [101],
        dmAutoSend: true,
      }),
    });
    assert.equal(inRes.status, 200);

    const tcRes = await httpJson(
      `${ctx.baseUrl}/turn-context?chatId=${encodeURIComponent('bili:owner')}&sessionId=bili-whale-chat&mid=bili-in-1&format=2`
    );
    assert.equal(tcRes.status, 200);
    const traceId = tcRes.body.traceId;
    assert.ok(traceId, 'turn-context must return traceId');
    assert.equal(tcRes.body.delivery?.enabled, true);

    const deliverPayload = {
      ...tcRes.body.delivery,
      segments: [{ text: 'hi from v1 architecture', msgIndex: 0 }],
      reasonKind: 'completed',
    };
    const del1 = await httpJson(`${ctx.baseUrl}/channel/bili/deliver`, {
      method: 'POST',
      body: JSON.stringify(deliverPayload),
    });
    assert.equal(del1.status, 200);
    assert.equal(del1.body.ok, true);
    assert.equal(del1.body.status, 'confirmed');

    // Only v1 sent; legacy sent ZERO
    assert.equal(sendLog.filter((x) => x.kind === 'v1-mock').length, 1);
    assert.equal(sendLog.filter((x) => x.kind === 'legacy-mock').length, 0);

    // 3. Duplicate deliver for same turn must NOT send again
    const del2 = await httpJson(`${ctx.baseUrl}/channel/bili/deliver`, {
      method: 'POST',
      body: JSON.stringify(deliverPayload),
    });
    assert.equal(del2.status, 200);
    assert.equal(sendLog.length, 1, 'Duplicate deliver must produce zero extra sends');

    // 4. Manual /channel/outbound for same confirmed turn must be blocked (409)
    const manualRes = await httpJson(`${ctx.baseUrl}/channel/outbound`, {
      method: 'POST',
      body: JSON.stringify({
        chatId: 'bili:owner',
        sessionId: 'bili-whale-chat',
        traceId,
        text: 'duplicate manual send',
      }),
    });
    assert.equal(manualRes.status, 409);

    // 5. Confirmed reply mirrored into gateway.db messages
    const botRows = ctx.bridge.storage.db.prepare(
      "SELECT raw_text FROM messages WHERE chat_id='bili:owner' AND is_bot=1"
    ).all();
    assert.ok(botRows.some((r) => r.raw_text.includes('hi from v1 architecture')));

    // 6. Instant rollback v1 -> legacy
    const sw = ctx.bridge.biliDelivery.switchRuntime('legacy');
    assert.equal(sw.ok, true);
    const rolledMode = await httpJson(`${ctx.baseUrl}/channel/bili/mode`);
    assert.equal(rolledMode.body.runtime, 'legacy');
    assert.equal(rolledMode.body.effectiveDmBackend, 'legacy');
    assert.equal(rolledMode.body.legacyDisabled, false);

    // Deliver a new turn after rollback -> ONLY legacy sends, ZERO v1 sends
    await httpJson(`${ctx.baseUrl}/channel/inbound`, {
      method: 'POST',
      body: JSON.stringify({
        chatId: 'bili:owner',
        userId: '20001',
        nick: 'owner',
        text: 'hello after rollback',
        messageId: 'bili-in-2',
        sessionId: 'bili-whale-chat',
        isAdmin: true,
        isOwner: true,
        source: 'bili_dm_plugin',
        accountMid: '90001',
        targetMid: '20001',
        seqnos: [102],
        dmAutoSend: true,
      }),
    });
    const tc2 = await httpJson(
      `${ctx.baseUrl}/turn-context?chatId=${encodeURIComponent('bili:owner')}&sessionId=bili-whale-chat&mid=bili-in-2&format=2`
    );
    const del3 = await httpJson(`${ctx.baseUrl}/channel/bili/deliver`, {
      method: 'POST',
      body: JSON.stringify({
        ...tc2.body.delivery,
        segments: [{ text: 'hi after legacy rollback', msgIndex: 0 }],
        reasonKind: 'completed',
      }),
    });
    assert.equal(del3.status, 200);
    assert.equal(del3.body.ok, true);
    assert.equal(sendLog.filter((x) => x.kind === 'v1-mock').length, 1);
    assert.equal(sendLog.filter((x) => x.kind === 'legacy-mock').length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('R7 E2E: /ops/provider-alerts and /ops/receipt-attribution endpoints report sanitized state without chat leaks', async () => {
  const ctx = await startTestBridge({
    providerAlerts: { enabled: true },
    storage: { receiptAttribution: { mode: 'shadow' } },
  });

  try {
    // Report upstream 402 via /report/turn-stage
    const r1 = await httpJson(`${ctx.baseUrl}/report/turn-stage`, {
      method: 'POST',
      body: JSON.stringify({
        chatId: 'private:12345',
        mid: 'm1',
        traceId: 'private:12345/m1',
        stage: 'request',
        provider: 'deepseek',
        model: 'deepseek-flash',
        state: 'failed',
        providerError: { kind: 'quota', reasonCode: 'insufficient_user_quota', httpStatus: 402 },
      }),
    });
    assert.equal(r1.status, 200);

    const alertsRes = await httpJson(`${ctx.baseUrl}/ops/provider-alerts`);
    assert.equal(alertsRes.status, 200);
    assert.equal(alertsRes.body.ok, true);
    assert.equal(alertsRes.body.recentEvents.length, 1);
    assert.equal(alertsRes.body.recentEvents[0].eventType, 'provider_alert');
    assert.equal(alertsRes.body.recentEvents[0].deliverToChat, false);

    // Report finished -> provider_recovered
    await httpJson(`${ctx.baseUrl}/report/turn-stage`, {
      method: 'POST',
      body: JSON.stringify({
        chatId: 'private:12345',
        mid: 'm2',
        traceId: 'private:12345/m2',
        stage: 'request',
        provider: 'deepseek',
        model: 'deepseek-flash',
        state: 'finished',
      }),
    });
    const alertsRes2 = await httpJson(`${ctx.baseUrl}/ops/provider-alerts`);
    assert.equal(alertsRes2.body.recentEvents.length, 2);
    assert.equal(alertsRes2.body.recentEvents[1].eventType, 'provider_recovered');

    // /ops/receipt-attribution & /status expose snapshots
    const raRes = await httpJson(`${ctx.baseUrl}/ops/receipt-attribution`);
    assert.equal(raRes.status, 200);
    assert.equal(raRes.body.stats.mode, 'shadow');

    const stRes = await httpJson(`${ctx.baseUrl}/status`);
    assert.equal(stRes.status, 200);
    assert.equal(stRes.body.biliRuntime.runtime, 'legacy');
    assert.equal(stRes.body.providerAlerts.enabled, true);
    assert.equal(stRes.body.receiptAttribution.mode, 'shadow');
  } finally {
    await ctx.cleanup();
  }
});
