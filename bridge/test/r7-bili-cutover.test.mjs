import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  BILI_RUNTIMES,
  normalizeBiliRuntimeConfig,
  createLiveBiliDmService,
  createBiliRuntimeFacade,
} from '../src/bili-runtime.mjs';
import { createMockDmTransport, createDisabledDmTransport } from '../../tools/bili/lib/dm-transport.mjs';
import {
  resolveBiliScene,
  shouldSkipLegacyDirectory,
  mountBiliPlatformHost,
} from '../adapters/dsh-bridge-context/bili-platform-host.mjs';
import { parseChatIdFromSessionId } from '../adapters/dsh-bridge-context/index.js';
import {
  fetchBiliRuntimeMode,
  shouldFenceLegacyAction,
} from '../../tools/bili/plugin/runtime-fence.mjs';
import { createMockBrowseService } from '../../modules/bili-adapter/browse/index.mjs';
import { createSocialService } from '../../modules/bili-adapter/social/index.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r7-cutover-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// Synthetic test identities (zero real IDs or secrets)
const ACCOUNT_MID = '100001';
const OWNER_MID = '200002';
const PEER_MID = '300003';
const OWNER_SID = 'bili-whale-chat-test-1';

function createMockCtxAndAgent(sid) {
  const listeners = new Map();
  const ctx = {
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(fn);
      return () => { listeners.get(eventName)?.delete(fn); };
    },
    emit(eventName, payload) {
      for (const fn of [...(listeners.get(eventName) || [])]) {
        fn(payload);
      }
    },
  };

  const registeredTools = new Map();
  let registerCount = 0;
  const toolSink = {
    register(def) {
      registerCount += 1;
      registeredTools.set(def.name, def);
      return () => { registeredTools.delete(def.name); };
    },
    list() {
      return [...registeredTools.keys()];
    },
    get(name) {
      return registeredTools.get(name);
    },
    get registerCount() {
      return registerCount;
    },
  };

  const agent = {
    session: { id: sid },
    ctx: { tools: toolSink },
  };

  return { ctx, agent, toolSink };
}

describe('R7 Bilibili Runtime Config Normalization', () => {
  it('defaults to legacy and fails closed on invalid runtime values', () => {
    const d0 = normalizeBiliRuntimeConfig({}, {});
    assert.equal(d0.runtime, BILI_RUNTIMES.LEGACY);
    assert.equal(d0.v1DbPath, ':memory:');
    assert.deepEqual(d0.v1, {
      dm: true,
      browse: true,
      social: true,
      allowWrite: false,
      pollerOwned: false,
    });

    const badCfg = normalizeBiliRuntimeConfig({ bili: { runtime: 'v2-experimental' } }, {});
    assert.equal(badCfg.runtime, BILI_RUNTIMES.LEGACY);

    const badEnv = normalizeBiliRuntimeConfig({ bili: { runtime: 'v1' } }, { WHALE_BILI_RUNTIME: 'unknown' });
    assert.equal(badEnv.runtime, BILI_RUNTIMES.LEGACY);

    const okEnv = normalizeBiliRuntimeConfig({}, { WHALE_BILI_RUNTIME: 'v1' });
    assert.equal(okEnv.runtime, BILI_RUNTIMES.V1);
  });

  it('derives sibling bili-v1.db and NEVER reuses gateway.db', () => {
    const dir = makeTempDir();
    const gwPath = path.join(dir, 'gateway.db');

    const derived = normalizeBiliRuntimeConfig({ storage: { dbPath: gwPath } }, {});
    assert.equal(derived.v1DbPath, path.join(dir, 'bili-v1.db'));
    assert.notEqual(derived.v1DbPath, gwPath);

    // Explicit collision with gateway.db must be redirected away from gateway.db!
    const collidedCfg = normalizeBiliRuntimeConfig(
      { storage: { dbPath: gwPath }, bili: { v1DbPath: gwPath } },
      {},
    );
    assert.notEqual(path.resolve(collidedCfg.v1DbPath), path.resolve(gwPath));

    const collidedEnv = normalizeBiliRuntimeConfig(
      { storage: { dbPath: gwPath } },
      { WHALE_BILI_V1_DB: gwPath },
    );
    assert.notEqual(path.resolve(collidedEnv.v1DbPath), path.resolve(gwPath));

    const memCfg = normalizeBiliRuntimeConfig({ storage: { dbPath: ':memory:' } }, {});
    assert.equal(memCfg.v1DbPath, ':memory:');
  });

  it('applies per-domain switches and env overrides with allowWrite defaulting false', () => {
    const cfg = normalizeBiliRuntimeConfig(
      { bili: { runtime: 'v1', v1: { dm: true, browse: false, social: true } } },
      {
        WHALE_BILI_V1_DM: '0',
        WHALE_BILI_V1_BROWSE: '1',
        WHALE_BILI_V1_SOCIAL: 'false',
        WHALE_BILI_V1_ALLOW_WRITE: 'invalid',
      },
    );
    assert.equal(cfg.v1.dm, false);
    assert.equal(cfg.v1.browse, true);
    assert.equal(cfg.v1.social, false);
    assert.equal(cfg.v1.allowWrite, false);

    const enabledWrite = normalizeBiliRuntimeConfig({}, { WHALE_BILI_V1_ALLOW_WRITE: 'true' });
    assert.equal(enabledWrite.v1.allowWrite, true);
  });
});

describe('R7 Live DM Service Adapter', () => {
  it('adapts sendText, verifySent/verifyReceipt, and fetchRecent, and blocks when disabled', async () => {
    const calls = { send: 0, verify: 0, recent: 0 };
    const transport = {
      transportKind: 'mock-live',
      async sendText(req) {
        calls.send += 1;
        return { status: 'confirmed', msgKey: `mk-${calls.send}`, echoTarget: req.targetMid };
      },
      async verifySent() {
        calls.verify += 1;
        return { status: 'confirmed', msgKey: 'mk-verified' };
      },
      async fetchRecent() {
        calls.recent += 1;
        return [{ messageId: 'm1', text: 'hello' }];
      },
    };

    let enabled = false;
    const svc = createLiveBiliDmService({
      transport,
      autoSendEnabled: () => enabled,
    });

    assert.equal(svc.transportKind, 'disabled');
    const blocked = await svc.sendText({ accountMid: ACCOUNT_MID, targetMid: OWNER_MID, text: 'hi' });
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.errorCode, 'AUTO_SEND_DISABLED');
    assert.equal(calls.send, 0);

    enabled = true;
    assert.equal(svc.transportKind, 'mock-live');
    const ok = await svc.sendText({ accountMid: ACCOUNT_MID, targetMid: OWNER_MID, text: 'hi' });
    assert.equal(ok.status, 'confirmed');
    assert.equal(ok.msgKey, 'mk-1');
    assert.equal(calls.send, 1);

    const v = await svc.verifyReceipt({ accountMid: ACCOUNT_MID, targetMid: OWNER_MID, msgKey: 'mk-1' });
    assert.equal(v.status, 'confirmed');
    assert.equal(v.msgKey, 'mk-verified');
    assert.equal(calls.verify, 1);

    const recent = await svc.recent({ conversationId: 'bili:owner' });
    assert.equal(recent.length, 1);
    assert.equal(calls.recent, 1);

    const disabledSvc = createLiveBiliDmService({ transport: createDisabledDmTransport() });
    const blocked2 = await disabledSvc.sendText({ accountMid: ACCOUNT_MID, targetMid: OWNER_MID, text: 'nope' });
    assert.equal(blocked2.status, 'failed');
    assert.equal(blocked2.errorCode, 'AUTO_SEND_DISABLED');
  });
});

describe('R7 Bilibili Runtime Cutover, Anti-Duplicate, Isolation & Rollback', () => {
  it('defaults to legacy (zero v1 sends), switches to v1 with isolated bili-v1.db (zero schema collision) and disarms legacy', async () => {
    const dir = makeTempDir();
    const gwDbPath = path.join(dir, 'gateway.db');
    const v1DbPath = path.join(dir, 'bili-v1.db');
    const gwDb = new DatabaseSync(gwDbPath);

    const legacySent = [];
    const v1Sent = [];
    const legacyTransport = createMockDmTransport({
      sendText: async (req) => {
        legacySent.push(req);
        return { status: 'confirmed', msgKey: `leg-mk-${legacySent.length}` };
      },
    });
    const v1Transport = createMockDmTransport({
      sendText: async (req) => {
        v1Sent.push(req);
        return { status: 'confirmed', msgKey: `v1-mk-${v1Sent.length}` };
      },
    });

    const facade = createBiliRuntimeFacade({
      db: gwDb,
      cfg: {
        storage: { dbPath: gwDbPath },
        bili: { accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
      },
      env: {},
      legacyTransport,
      v1Transport,
    });

    try {
      // 1. Default mode is legacy.
      const info0 = facade.modeInfo();
      assert.equal(info0.runtime, 'legacy');
      assert.equal(info0.effectiveDmBackend, 'legacy');
      assert.equal(info0.legacyDisabled, false);
      assert.equal(info0.v1DbPath, 'configured');

      const in1 = facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-leg-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
      });
      assert.equal(in1.ok, true);

      const prep1 = facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-leg-1',
        sid: OWNER_SID,
        traceId: 'trace-leg-1',
      });
      assert.equal(prep1.enabled, true);

      const confirmedLegacy = [];
      const del1 = await facade.deliverTurnReply(
        {
          traceId: 'trace-leg-1',
          chatId: 'bili:owner',
          sessionId: OWNER_SID,
          mid: 'in-leg-1',
          accountMid: ACCOUNT_MID,
          targetMid: OWNER_MID,
          text: 'hello from legacy',
        },
        { recordConfirmed: (ev) => confirmedLegacy.push(ev) },
      );
      assert.equal(del1.ok, true);
      assert.equal(del1.status, 'confirmed');
      assert.equal(legacySent.length, 1);
      assert.equal(v1Sent.length, 0);
      assert.equal(confirmedLegacy.length, 1);

      // Duplicate send on same turn in legacy mode sends 0 times.
      const dup1 = await facade.deliverTurnReply({
        traceId: 'trace-leg-1',
        chatId: 'bili:owner',
        sessionId: OWNER_SID,
        mid: 'in-leg-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        text: 'hello from legacy',
      });
      assert.equal(dup1.ok, true);
      assert.equal(dup1.duplicate, true);
      assert.equal(dup1.sendCount, 0);
      assert.equal(legacySent.length, 1);

      // Manual outbound guard in legacy mode (both 1-arg and 3-arg forms).
      assert.ok(facade.hasActiveOrConfirmedAutoDelivery('trace-leg-1'));
      assert.ok(facade.hasActiveOrConfirmedAutoDelivery('bili:owner', 'trace-leg-1', 'trace-leg-1'));

      // 2. Switch to v1: legacy must be strictly disarmed, v1 uses isolated bili-v1.db!
      const sw = facade.switchRuntime('v1');
      assert.equal(sw.ok, true);
      assert.equal(sw.runtime, 'v1');
      assert.equal(sw.effectiveDmBackend, 'v1');

      const info1 = facade.modeInfo();
      assert.equal(info1.runtime, 'v1');
      assert.equal(info1.effectiveDmBackend, 'v1');
      assert.equal(info1.legacyDisabled, true);
      assert.equal(facade.getLegacyManager().isAutoSendEnabled(), false);
      assert.equal(facade.getLegacyManager().transport.transportKind, 'disabled');

      const in2 = facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-v1-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
        seqnos: [101],
        text: 'ping v1',
      });
      assert.equal(in2.ok, true);

      const prep2 = facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-v1-1',
        sid: OWNER_SID,
        traceId: 'trace-v1-1',
      });
      assert.equal(prep2.enabled, true);
      assert.equal(prep2.runtime, 'v1');

      const confirmedV1 = [];
      const sentHookV1 = [];
      const del2 = await facade.deliverTurnReply(
        {
          traceId: 'trace-v1-1',
          chatId: 'bili:owner',
          sessionId: OWNER_SID,
          mid: 'in-v1-1',
          accountMid: ACCOUNT_MID,
          targetMid: OWNER_MID,
          text: 'hello from v1',
        },
        {
          recordConfirmed: (ev) => confirmedV1.push(ev),
          recordSent: (ev) => sentHookV1.push(ev),
        },
      );
      assert.equal(del2.ok, true);
      assert.equal(del2.status, 'confirmed');
      assert.equal(del2.sendCount, 1);
      assert.equal(v1Sent.length, 1);
      assert.equal(legacySent.length, 1); // Legacy did NOT send!
      assert.equal(confirmedV1.length, 1);
      assert.equal(confirmedV1[0].chatId, 'bili:owner');
      assert.equal(confirmedV1[0].traceId, 'trace-v1-1');
      assert.equal(confirmedV1[0].messageId, 'bili-v1-mk-1');
      assert.equal(sentHookV1.length, 1);

      // Duplicate send on same turn in v1 mode never sends twice.
      const dup2 = await facade.deliverTurnReply({
        traceId: 'trace-v1-1',
        chatId: 'bili:owner',
        sessionId: OWNER_SID,
        mid: 'in-v1-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        text: 'hello from v1',
      });
      assert.equal(dup2.ok, true);
      assert.equal(dup2.duplicate, true);
      assert.equal(dup2.sendCount, 0);
      assert.equal(v1Sent.length, 1);

      // Manual outbound guard in v1 mode (both 1-arg and 3-arg forms).
      const guardV1 = facade.hasActiveOrConfirmedAutoDelivery('bili:owner', 'trace-v1-1', 'trace-v1-1');
      assert.ok(guardV1);
      assert.equal(guardV1.status, 'confirmed');
      assert.equal(guardV1.message_id, 'bili-v1-mk-1');
      assert.ok(facade.hasActiveOrConfirmedAutoDelivery('trace-v1-1'));

      // Verify separate SQLite schemas exist with zero collision!
      assert.equal(fs.existsSync(v1DbPath), true);
      const gwCols = gwDb.prepare('PRAGMA table_info(bili_dm_deliveries)').all().map((c) => c.name);
      assert.ok(gwCols.includes('trace_id'));
      assert.ok(gwCols.includes('chat_id'));
      assert.ok(!gwCols.includes('receipt_id'));

      const v1Inspect = new DatabaseSync(v1DbPath);
      try {
        const v1Cols = v1Inspect.prepare('PRAGMA table_info(bili_dm_deliveries)').all().map((c) => c.name);
        assert.ok(v1Cols.includes('receipt_id'));
        assert.ok(v1Cols.includes('turn_id'));
        assert.ok(v1Cols.includes('conversation_id'));
      } finally {
        v1Inspect.close();
      }
    } finally {
      facade.close();
      gwDb.close();
    }
  });

  it('rejects switchRuntime while delivery is in-flight and supports delayed receipt + failure hooks in v1', async () => {
    const gwDb = new DatabaseSync(':memory:');
    let releaseSend;
    const sendBlocked = new Promise((resolve) => { releaseSend = resolve; });
    let callNum = 0;

    const v1Transport = createMockDmTransport({
      sendText: async () => {
        callNum += 1;
        if (callNum === 1) {
          await sendBlocked;
          return { status: 'unknown', errorCode: 'TRANSPORT_TIMEOUT' };
        }
        return { status: 'failed', errorCode: 'BILI_API_REJECTED' };
      },
      verifyReceipt: async () => ({ status: 'not_found' }),
    });

    const facade = createBiliRuntimeFacade({
      db: gwDb,
      cfg: {
        storage: { dbPath: ':memory:' },
        bili: { runtime: 'v1', accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
      },
      env: {},
      v1Transport,
      legacyTransport: createMockDmTransport({
        sendText: async () => ({ status: 'confirmed', msgKey: 'leg-never' }),
      }),
    });

    try {
      facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-flight-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
      });
      facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-flight-1',
        sid: OWNER_SID,
        traceId: 'trace-flight-1',
      });

      const pendingDelivery = facade.deliverTurnReply({
        traceId: 'trace-flight-1',
        chatId: 'bili:owner',
        sessionId: OWNER_SID,
        mid: 'in-flight-1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        text: 'slow message',
      });

      // Wait one tick so deliverTurnReply enters await transport.sendText
      await Promise.resolve();

      // Switching while in-flight MUST be rejected with in_flight_active!
      const rejectedSwitch = facade.switchRuntime('legacy');
      assert.equal(rejectedSwitch.ok, false);
      assert.equal(rejectedSwitch.errorCode, 'in_flight_active');
      assert.equal(facade.modeInfo().runtime, 'v1');

      releaseSend();
      const res1 = await pendingDelivery;
      assert.equal(res1.status, 'unknown');

      // Delayed receipt confirmation triggers hooks.recordConfirmed!
      const delayedConfirmed = [];
      const rcpt = await facade.confirmReceipt(
        {
          idempotencyKey: res1.idempotencyKey,
          chatId: 'bili:owner',
          sessionId: OWNER_SID,
          status: 'confirmed',
          msgKey: 'mk-delayed-77',
          text: 'slow message',
        },
        { recordConfirmed: (ev) => delayedConfirmed.push(ev) },
      );
      assert.equal(rcpt.ok, true);
      assert.equal(rcpt.status, 'confirmed');
      assert.equal(delayedConfirmed.length, 1);
      assert.equal(delayedConfirmed[0].msgKey, 'mk-delayed-77');

      // Failure path triggers hooks.recordFailed!
      facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-fail-2',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
      });
      facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-fail-2',
        sid: OWNER_SID,
        traceId: 'trace-fail-2',
      });
      const failedEvents = [];
      const res2 = await facade.deliverTurnReply(
        {
          traceId: 'trace-fail-2',
          chatId: 'bili:owner',
          sessionId: OWNER_SID,
          mid: 'in-fail-2',
          accountMid: ACCOUNT_MID,
          targetMid: OWNER_MID,
          text: 'will fail',
        },
        { recordFailed: (ev) => failedEvents.push(ev) },
      );
      assert.equal(res2.ok, false);
      assert.equal(res2.status, 'failed');
      assert.equal(failedEvents.length, 1);
      assert.equal(failedEvents[0].traceId, 'trace-fail-2');
    } finally {
      facade.close();
      gwDb.close();
    }
  });

  it('supports instant rollback v1 -> legacy while preserving gateway.db and lossless cursor round-trip', async () => {
    const dir = makeTempDir();
    const gwDbPath = path.join(dir, 'gateway.db');
    const gwDb = new DatabaseSync(gwDbPath);

    const legacySent = [];
    const v1Sent = [];
    const facade = createBiliRuntimeFacade({
      db: gwDb,
      cfg: {
        storage: { dbPath: gwDbPath },
        bili: { runtime: 'v1', accountMid: ACCOUNT_MID, ownerMid: OWNER_MID },
      },
      env: {},
      legacyTransport: createMockDmTransport({
        sendText: async (req) => {
          legacySent.push(req);
          return { status: 'confirmed', msgKey: `rb-leg-${legacySent.length}` };
        },
      }),
      v1Transport: createMockDmTransport({
        sendText: async (req) => {
          v1Sent.push(req);
          return { status: 'confirmed', msgKey: `rb-v1-${v1Sent.length}` };
        },
      }),
    });

    try {
      // Import legacy dm-await-state.json cursor into bili-v1.db
      const imp = facade.importCursor({
        lastSeen: 1700000500,
        lastSeqno: 420,
        seen: { [PEER_MID]: 1700000600 },
        seenSeqno: { [PEER_MID]: 88 },
      });
      assert.equal(imp.ok, true);
      assert.equal(imp.imported, 2);

      // Verify monotonic: older seqno cannot regress stored cursor
      facade.importCursor({ talkerId: OWNER_MID, lastSeqno: 100, lastTs: 1700000100 });
      const ownerCur = facade.exportCursor(OWNER_MID);
      assert.equal(ownerCur.conversationId, 'bili:owner');
      assert.equal(ownerCur.lastSeqno, 420);
      assert.equal(ownerCur.lastTs, 1700000500);

      const peerCur = facade.exportCursor(PEER_MID);
      assert.equal(peerCur.conversationId, `bili:peer:${PEER_MID}`);
      assert.equal(peerCur.lastSeqno, 88);

      // Full dm-await-state.json export round-trip
      const exportedAll = facade.exportCursor();
      assert.equal(exportedAll.lastSeqno, 420);
      assert.equal(exportedAll.lastSeen, 1700000500);
      assert.equal(exportedAll.seenSeqno[PEER_MID], 88);
      assert.equal(exportedAll.seen[PEER_MID], 1700000600);

      // Send 1 message in v1
      facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-rb-v1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
        seqnos: [421],
      });
      facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-rb-v1',
        sid: OWNER_SID,
        traceId: 'trace-rb-v1',
      });
      const rV1 = await facade.deliverTurnReply({
        traceId: 'trace-rb-v1',
        chatId: 'bili:owner',
        sessionId: OWNER_SID,
        mid: 'in-rb-v1',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        text: 'sent in v1',
      });
      assert.equal(rV1.ok, true);
      assert.equal(v1Sent.length, 1);
      assert.equal(legacySent.length, 0);
      assert.equal(facade.exportCursor('bili:owner').lastSeqno, 421);

      // Instant rollback v1 -> legacy
      const rb = facade.switchRuntime('legacy');
      assert.equal(rb.ok, true);
      assert.equal(rb.runtime, 'legacy');
      assert.equal(rb.effectiveDmBackend, 'legacy');
      assert.equal(facade.modeInfo().legacyDisabled, false);
      assert.equal(facade.getV1Engine().isAutoSendEnabled(), false);

      // Previously confirmed v1 turn is STILL blocked from manual duplicate outbound!
      assert.ok(facade.hasActiveOrConfirmedAutoDelivery('trace-rb-v1'));

      // New turn after rollback sends cleanly via legacy and writes into gateway.db!
      facade.recordInboundBinding({
        chatId: 'bili:owner',
        messageId: 'in-rb-leg',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        sessionId: OWNER_SID,
        isOwner: true,
      });
      facade.prepareTurnDelivery({
        chatId: 'bili:owner',
        mid: 'in-rb-leg',
        sid: OWNER_SID,
        traceId: 'trace-rb-leg',
      });
      const rLeg = await facade.deliverTurnReply({
        traceId: 'trace-rb-leg',
        chatId: 'bili:owner',
        sessionId: OWNER_SID,
        mid: 'in-rb-leg',
        accountMid: ACCOUNT_MID,
        targetMid: OWNER_MID,
        text: 'sent after rollback',
      });
      assert.equal(rLeg.ok, true);
      assert.equal(legacySent.length, 1);
      assert.equal(v1Sent.length, 1); // v1 stayed completely silent!

      const gwRow = gwDb.prepare("SELECT status, msg_key FROM bili_dm_deliveries WHERE trace_id='trace-rb-leg'").get();
      assert.equal(gwRow.status, 'confirmed');
      assert.equal(gwRow.msg_key, 'rb-leg-1');
    } finally {
      facade.close();
      gwDb.close();
    }
  });
});

describe('R7 Bilibili Platform Host (DSH Adapter)', () => {
  it('resolves scenes strictly for bili:* and returns null for QQ and unknown chats', () => {
    assert.equal(resolveBiliScene('bili:owner'), 'dm');
    assert.equal(resolveBiliScene(`bili:peer:${PEER_MID}`), 'dm');
    assert.equal(resolveBiliScene('bili:chat'), 'browse');
    assert.equal(resolveBiliScene('bili:browse'), 'browse');
    assert.equal(resolveBiliScene('bili:public'), 'social');
    assert.equal(resolveBiliScene('bili:comment'), 'social');
    assert.equal(resolveBiliScene('bili:live'), 'social');

    assert.equal(resolveBiliScene('group:123456'), null);
    assert.equal(resolveBiliScene('private:654321'), null);
    assert.equal(resolveBiliScene('bili:peer:notanumber'), null);
    assert.equal(resolveBiliScene(''), null);
    assert.equal(resolveBiliScene(null), null);
  });

  it('shouldSkipLegacyDirectory returns true ONLY for bili:* when v1 is active', () => {
    assert.equal(shouldSkipLegacyDirectory('bili:owner', () => true), true);
    assert.equal(shouldSkipLegacyDirectory('bili:public', () => true), true);
    assert.equal(shouldSkipLegacyDirectory('bili:owner', () => false), false);
    assert.equal(shouldSkipLegacyDirectory('group:123456', () => true), false);
    assert.equal(shouldSkipLegacyDirectory('private:654321', () => true), false);
    // Fail-closed if predicate throws
    assert.equal(shouldSkipLegacyDirectory('bili:owner', () => { throw new Error('boom'); }), false);
  });

  it('mounts R6 whale_open on bili:owner/bili:chat/bili:public in v1, blocks all write tools, and leaves QQ untouched', async () => {
    let v1Active = true;
    const browseSvc = createMockBrowseService({
      feed: [{ bvid: 'BV1xx411c7mD', title: 'Synthetic Video' }],
    });
    const socialSvc = createSocialService({
      ownerId: OWNER_MID,
      selfId: ACCOUNT_MID,
      publicSendEnabled: true, // Even if service enabled writes, adapter + host MUST block them!
      transport: {
        notifications: async () => [{ id: 'n1', kind: 'reply', authorId: OWNER_MID, text: 'nice', unread: true }],
        listComments: async () => [],
        listDynamics: async () => [],
      },
    });
    const dmSvc = {
      async recent() { return [{ seq: 1, messageId: 'm1', direction: 'in', senderLabel: 'owner', text: 'hi', at: 1700000000 }]; },
      async fetchHistory() { return []; },
      async getConversationStatus() {
        return { mode: 'auto', autoSendEnabled: true, counts: { confirmed: 1, unknown: 0, failed: 0, sending: 0 }, recentReceipts: [] };
      },
      async getReceipt() { return null; },
    };

    const customParse = (sid) => {
      if (sid === 'bili-browse-session') return 'bili:chat';
      return parseChatIdFromSessionId(sid);
    };

    // 1. DM scene (`bili:owner`)
    const dmEnv = createMockCtxAndAgent('bili-whale-chat-1');
    const dmHost = mountBiliPlatformHost(dmEnv.ctx, customParse, {
      isBiliV1Active: () => v1Active,
      ownerMid: OWNER_MID,
      services: { dm: dmSvc, browse: browseSvc, social: socialSvc },
    });

    dmEnv.ctx.emit('agent/inbox/claimed', { agent: dmEnv.agent, turn: 1 });
    assert.deepEqual(dmEnv.toolSink.list(), ['whale_open']);
    const dmOpenTool = dmEnv.toolSink.get('whale_open');
    assert.match(dmOpenTool.description, /dm_recent/);

    const dmOpenRes = await dmOpenTool.execute({ names: ['bili.dm_recent'] });
    assert.equal(dmOpenRes.ok, true);
    assert.ok(dmEnv.toolSink.get('bili.dm_recent'));
    const dmReadRes = await dmEnv.toolSink.get('bili.dm_recent').execute({});
    assert.equal(dmReadRes.count, 1);

    // Clean unmount on agent/disposed
    dmEnv.ctx.emit('agent/disposed', { agent: dmEnv.agent });
    assert.deepEqual(dmEnv.toolSink.list(), []);
    assert.equal(dmHost.activeCount(), 0);

    // 2. Browse scene (`bili:chat`) — read works, write (`bili.browse_favorite`) strictly blocked!
    const browseEnv = createMockCtxAndAgent('bili-browse-session');
    const browseHost = mountBiliPlatformHost(browseEnv.ctx, customParse, {
      isBiliV1Active: () => v1Active,
      services: { dm: dmSvc, browse: browseSvc, social: socialSvc },
    });
    browseEnv.ctx.emit('agent/inbox/claimed', { agent: browseEnv.agent, turn: 1 });
    const browseOpen = browseEnv.toolSink.get('whale_open');
    assert.ok(browseOpen);
    assert.ok(browseOpen.description.includes('browse_favorites'));
    assert.ok(!/\bbrowse_favorite(?=[,}\s]|$)/.test(browseOpen.description));

    const denyFav = await browseOpen.execute({ names: ['bili.browse_favorite'] });
    assert.equal(denyFav.ok, false);
    assert.equal(denyFav.error, 'forbidden');

    const okFeed = await browseOpen.execute({ names: ['bili.browse_feed'] });
    assert.equal(okFeed.ok, true);
    const feedOut = await browseEnv.toolSink.get('bili.browse_feed').execute({});
    assert.equal(feedOut.items.length, 1);

    // Next turn cleanly replaces previous turn tools
    browseEnv.ctx.emit('agent/inbox/claimed', { agent: browseEnv.agent, turn: 2 });
    assert.deepEqual(browseEnv.toolSink.list(), ['whale_open']);

    // 3. Social scene (`bili:public`) — read works, ALL publish/delete tools strictly blocked!
    const socialEnv = createMockCtxAndAgent('bili-whale-public-1');
    const socialHost = mountBiliPlatformHost(socialEnv.ctx, customParse, {
      isBiliV1Active: () => v1Active,
      services: { dm: dmSvc, browse: browseSvc, social: socialSvc },
    });
    socialEnv.ctx.emit('agent/inbox/claimed', { agent: socialEnv.agent, turn: 1 });
    const socialOpen = socialEnv.toolSink.get('whale_open');
    assert.ok(socialOpen);
    for (const writeTool of [
      'bili.social_reply_comment',
      'bili.social_publish_dynamic',
      'bili.social_share_public',
      'bili.social_publish_draft',
      'bili.social_delete_item',
    ]) {
      const denied = await socialOpen.execute({ names: [writeTool] });
      assert.equal(denied.ok, false, `write tool ${writeTool} must be denied`);
      assert.equal(denied.error, 'forbidden');
    }
    const okNotif = await socialOpen.execute({ names: ['bili.social_notifications'] });
    assert.equal(okNotif.ok, true);
    const notifOut = await socialEnv.toolSink.get('bili.social_notifications').execute({});
    assert.equal(notifOut.total, 1);

    // Dispose cleans up everything
    socialEnv.ctx.emit('dispose');
    assert.deepEqual(socialEnv.toolSink.list(), []);
    assert.equal(socialHost.activeCount(), 0);

    // 4. QQ sessions (group:* and private:*) are 100% untouched even when v1 is active!
    const qqGroup = createMockCtxAndAgent('onebot-group-123456-abc');
    mountBiliPlatformHost(qqGroup.ctx, customParse, { isBiliV1Active: () => true });
    qqGroup.ctx.emit('agent/inbox/claimed', { agent: qqGroup.agent, turn: 1 });
    assert.equal(qqGroup.toolSink.registerCount, 0);
    assert.deepEqual(qqGroup.toolSink.list(), []);

    const qqPriv = createMockCtxAndAgent('onebot-private-654321-abc');
    mountBiliPlatformHost(qqPriv.ctx, customParse, { isBiliV1Active: () => true });
    qqPriv.ctx.emit('agent/inbox/claimed', { agent: qqPriv.agent, turn: 1 });
    assert.equal(qqPriv.toolSink.registerCount, 0);
    assert.deepEqual(qqPriv.toolSink.list(), []);

    // 5. Legacy mode mounts nothing even on bili:owner!
    v1Active = false;
    dmEnv.ctx.emit('agent/inbox/claimed', { agent: dmEnv.agent, turn: 2 });
    assert.deepEqual(dmEnv.toolSink.list(), []);

    dmHost.dispose();
    browseHost.dispose();
  });
});

describe('R7 Legacy Plugin Runtime Fence', () => {
  it('fetches /channel/bili/mode, falls back to env, and fails closed on unknown values', async () => {
    const modeV1 = await fetchBiliRuntimeMode({
      bridgeUrl: 'http://127.0.0.1:3010/bridge',
      fetchImpl: async (url) => {
        assert.equal(url, 'http://127.0.0.1:3010/bridge/channel/bili/mode');
        return {
          ok: true,
          async json() {
            return {
              runtime: 'v1',
              domains: { dm: true, browse: true, social: true, allowWrite: false },
              v1PollerOwned: false,
            };
          },
        };
      },
      env: {},
    });
    assert.equal(modeV1.runtime, 'v1');
    assert.equal(modeV1.source, 'bridge');
    assert.equal(modeV1.domains.social, true);

    // Unknown runtime from bridge fails closed to legacy
    const modeBad = await fetchBiliRuntimeMode({
      bridgeUrl: 'http://127.0.0.1:3010/bridge',
      fetchImpl: async () => ({
        ok: true,
        async json() { return { runtime: 'weird-mode' }; },
      }),
      env: { WHALE_BILI_RUNTIME: 'v1' },
    });
    assert.equal(modeBad.runtime, 'legacy');

    // Fetch error falls back to env.WHALE_BILI_RUNTIME
    const modeFallbackV1 = await fetchBiliRuntimeMode({
      bridgeUrl: 'http://127.0.0.1:3010/bridge',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      env: { WHALE_BILI_RUNTIME: 'v1' },
    });
    assert.equal(modeFallbackV1.runtime, 'v1');
    assert.equal(modeFallbackV1.source, 'env_fallback');

    const modeFallbackLegacy = await fetchBiliRuntimeMode({
      bridgeUrl: 'http://127.0.0.1:3010/bridge',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      env: { WHALE_BILI_RUNTIME: 'garbage' },
    });
    assert.equal(modeFallbackLegacy.runtime, 'legacy');
  });

  it('fences legacy pending_approve & pollers in v1 mode and releases all fences immediately in legacy mode', () => {
    const v1Mode = {
      runtime: 'v1',
      domains: { dm: true, browse: true, social: true, allowWrite: false },
      v1PollerOwned: false,
    };

    assert.deepEqual(shouldFenceLegacyAction(v1Mode, 'pending_approve'), {
      fenced: true,
      code: 'bili_v1_managed',
      runtime: 'v1',
      actionKind: 'pending_approve',
      domain: 'social',
    });
    assert.equal(shouldFenceLegacyAction(v1Mode, 'social_poll').fenced, true);
    assert.equal(shouldFenceLegacyAction(v1Mode, 'live_poll').fenced, true);
    assert.equal(shouldFenceLegacyAction(v1Mode, 'browse_poll').fenced, true);

    // dm_poll stays unfenced by default so the single inbound poller keeps feeding /channel/inbound
    assert.equal(shouldFenceLegacyAction(v1Mode, 'dm_poll').fenced, false);

    // When v1PollerOwned === true, dm_poll IS fenced to prevent dual polling
    const v1PollerMode = { ...v1Mode, v1PollerOwned: true };
    const dmFenced = shouldFenceLegacyAction(v1PollerMode, 'dm_poll');
    assert.equal(dmFenced.fenced, true);
    assert.equal(dmFenced.code, 'bili_v1_managed');

    // Domain-level disable releases only that domain's fence
    const socialOff = { ...v1Mode, domains: { ...v1Mode.domains, social: false } };
    assert.equal(shouldFenceLegacyAction(socialOff, 'pending_approve').fenced, false);
    assert.equal(shouldFenceLegacyAction(socialOff, 'social_poll').fenced, false);
    assert.equal(shouldFenceLegacyAction(socialOff, 'browse_poll').fenced, true);

    // Legacy mode releases ALL fences immediately (instant rollback!)
    const legacyMode = { runtime: 'legacy', domains: { dm: true, browse: true, social: true, allowWrite: false } };
    for (const kind of ['pending_approve', 'social_poll', 'live_poll', 'browse_poll', 'dm_poll']) {
      assert.equal(shouldFenceLegacyAction(legacyMode, kind).fenced, false, `${kind} must be unfenced in legacy`);
    }
  });
});
