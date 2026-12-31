import test from 'node:test';
import assert from 'node:assert/strict';
import { createBiliAdapter } from '../../index.mjs';
import {
  DM_CODES,
  DM_TOOL_NAMES,
  createBiliDmEngine,
  createMockDmService,
  install,
} from '../index.mjs';

const ACCOUNT_MID = '900001';
const OWNER_MID = '500100';
const PEER_MID = '500200';

test('DM plugin respects bili-adapter boundary: read-only, dm scene only, bili.dm_ prefix, hidden until opened', async () => {
  const service = createMockDmService();
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
  });

  const adapter = createBiliAdapter({
    plugins: { dm: install },
    services: { dm: engine.createPluginService() },
    policy: () => true,
  });

  const recv = await engine.receiveInbound({
    senderMid: OWNER_MID,
    senderLabel: 'Owner',
    text: 'Check BV1xx411c7mD?p=2 please',
    msgKey: 'mk-in-1',
    seqno: 1,
    ts: 1735600001,
  });
  assert.equal(recv.ok, true);
  assert.equal(recv.event.platform, 'bili');
  assert.equal(recv.event.conversation.id, 'bili:owner');
  assert.equal(recv.event.conversation.kind, 'dm');
  assert.equal(recv.event.content.some((c) => c.type === 'resource' && c.resource.kind === 'video'), true);

  // DM tools must NOT appear in non-dm scenes.
  const browseTurn = adapter.start(recv.event, { turnId: 'turn-browse-1', scene: 'browse' });
  assert.deepEqual(browseTurn.snapshot().directory, []);
  browseTurn.close();

  // In dm scene, only read-only bili.dm_* tools appear in directory, none opened initially.
  const dmTurn = adapter.start(recv.event, { turnId: 'turn-dm-1', scene: 'dm' });
  const snap0 = dmTurn.snapshot();
  assert.deepEqual(snap0.directory.sort(), [
    DM_TOOL_NAMES.HISTORY,
    DM_TOOL_NAMES.RECEIPT,
    DM_TOOL_NAMES.RECENT,
    DM_TOOL_NAMES.STATUS,
  ]);
  assert.deepEqual(snap0.tools, []);

  // Calling before open fails closed.
  await assert.rejects(
    dmTurn.call({ version: 1, id: 'a0', name: DM_TOOL_NAMES.RECENT, args: {} }),
    { code: 'not_open' },
  );

  // Open on demand (in valid batches <= 3) and verify all declared defs are strictly read-only with no routing params.
  const openedBatch1 = dmTurn.whale_open([DM_TOOL_NAMES.RECENT, DM_TOOL_NAMES.HISTORY, DM_TOOL_NAMES.STATUS]);
  const openedBatch2 = dmTurn.whale_open([DM_TOOL_NAMES.RECEIPT]);
  const opened = [...openedBatch1, ...openedBatch2];
  assert.equal(opened.length, 4);
  for (const def of opened) {
    assert.equal(def.effect, 'read');
    assert.deepEqual(def.scenes, ['dm']);
    assert.ok(def.name.startsWith('bili.dm_'));
    for (const forbidden of ['target', 'recipient', 'chatId', 'conversation', 'sessionId', 'account', 'sender', 'owner']) {
      assert.equal(Object.hasOwn(def.params, forbidden), false);
    }
  }

  // Empty-args bili.dm_recent succeeds via engine plugin service.
  const recent = await dmTurn.call({
    version: 1,
    id: 'a0r',
    name: DM_TOOL_NAMES.RECENT,
    args: {},
  });
  assert.equal(recent.conversationId, 'bili:owner');
  assert.equal(recent.count, 1);
  assert.ok(recent.items[0].text.includes('BV1xx411c7mD'));
  assert.ok(recent.items[0].resourceIds.includes('video:BV1xx411c7mD:p2'));

  // Attempting to pass routing field is rejected by protocol.
  await assert.rejects(
    dmTurn.call({ version: 1, id: 'a1', name: DM_TOOL_NAMES.HISTORY, args: { limit: 10, beforeSeq: 0, chatId: 'bili:peer:500200' } }),
    { code: 'invalid_fields' },
  );

  // Reading history returns ONLY current conversation's messages and remembers video resources.
  const hist = await dmTurn.call({
    version: 1,
    id: 'a2',
    name: DM_TOOL_NAMES.HISTORY,
    args: { limit: 10, beforeSeq: 0 },
  });
  assert.equal(hist.conversationId, 'bili:owner');
  assert.equal(hist.count, 1);
  assert.ok(hist.items[0].text.includes('BV1xx411c7mD'));
  assert.ok(hist.items[0].resourceIds.includes('video:BV1xx411c7mD:p2'));

  // Passing a video ref to bili.dm_receipt must fail with wrong_resource_kind!
  await assert.rejects(
    dmTurn.call({
      version: 1,
      id: 'a3',
      name: DM_TOOL_NAMES.RECEIPT,
      args: { receipt: 'video:BV1xx411c7mD:p2' },
    }),
    { code: 'wrong_resource_kind' },
  );

  // Pagination via beforeSeq works cleanly.
  await engine.receiveInbound({
    senderMid: OWNER_MID,
    senderLabel: 'Owner',
    text: 'second message',
    msgKey: 'mk-in-2',
    seqno: 2,
    ts: 1735600002,
  });
  const histPage = await dmTurn.call({
    version: 1,
    id: 'a4',
    name: DM_TOOL_NAMES.HISTORY,
    args: { limit: 10, beforeSeq: 2 },
  });
  assert.equal(histPage.count, 1);
  assert.equal(histPage.items[0].seq, 1);

  dmTurn.close();
  adapter.dispose();
  engine.dispose();
});

test('turn-scoped receipt refs prevent cross-user receipt inspection and enforce conversation isolation', async () => {
  const service = createMockDmService({
    sendText: async ({ targetMid }) => ({ status: 'confirmed', msgKey: `mk-out-${targetMid}` }),
  });
  const engine = createBiliDmEngine({
    accountMid: ACCOUNT_MID,
    ownerMid: OWNER_MID,
    service,
    config: { allowPeerAutoSend: true },
  });

  const adapter = createBiliAdapter({
    plugins: { dm: install },
    services: { dm: engine.createPluginService() },
    policy: () => true,
  });

  // Owner inbound + auto-delivered reply
  const ownerIn = await engine.receiveInbound({
    senderMid: OWNER_MID,
    text: 'owner secret hello',
    msgKey: 'mk-owner-in',
    seqno: 10,
    ts: 1735600010,
  });
  const ownerBind = engine.bindTurn({ turnId: 'turn-owner-1', event: ownerIn.event, sessionId: ownerIn.sessionId });
  assert.equal(ownerBind.enabled, true);
  const ownerDeliver = await engine.deliverTurnReply({ ...ownerBind, text: 'owner private reply' });
  assert.equal(ownerDeliver.status, 'confirmed');

  // Peer inbound + auto-delivered reply
  const peerIn = await engine.receiveInbound({
    senderMid: PEER_MID,
    text: 'peer hello',
    msgKey: 'mk-peer-in',
    seqno: 20,
    ts: 1735600020,
  });
  const peerBind = engine.bindTurn({ turnId: 'turn-peer-1', event: peerIn.event, sessionId: peerIn.sessionId });
  assert.equal(peerBind.enabled, true);
  const peerDeliver = await engine.deliverTurnReply({ ...peerBind, text: 'peer reply' });
  assert.equal(peerDeliver.status, 'confirmed');

  // Owner turn can inspect owner's own receipt via status -> remembered ref -> bili.dm_receipt
  const ownerTurn = adapter.start(ownerIn.event, { turnId: 'turn-owner-inspect', scene: 'dm' });
  ownerTurn.whale_open([DM_TOOL_NAMES.STATUS, DM_TOOL_NAMES.RECEIPT, DM_TOOL_NAMES.HISTORY]);
  const ownerStatus = await ownerTurn.call({ version: 1, id: 'os1', name: DM_TOOL_NAMES.STATUS, args: {} });
  assert.equal(ownerStatus.conversationId, 'bili:owner');
  assert.equal(ownerStatus.counts.confirmed, 1);
  assert.equal(ownerStatus.recentReceipts.length, 1);
  const ownerReceiptRef = ownerStatus.recentReceipts[0].receiptRef;
  assert.equal(ownerReceiptRef, ownerDeliver.receiptId);

  const ownerReceipt = await ownerTurn.call({
    version: 1,
    id: 'os2',
    name: DM_TOOL_NAMES.RECEIPT,
    args: { receipt: ownerReceiptRef },
  });
  assert.equal(ownerReceipt.found, true);
  assert.equal(ownerReceipt.status, 'confirmed');
  assert.equal(ownerReceipt.msgKey, `mk-out-${OWNER_MID}`);

  // Peer turn MUST NOT be able to inspect owner's receipt ref or see owner's history!
  const peerTurn = adapter.start(peerIn.event, { turnId: 'turn-peer-inspect', scene: 'dm' });
  peerTurn.whale_open([DM_TOOL_NAMES.STATUS, DM_TOOL_NAMES.RECEIPT, DM_TOOL_NAMES.HISTORY]);
  const peerHist = await peerTurn.call({ version: 1, id: 'ph1', name: DM_TOOL_NAMES.HISTORY, args: { limit: 20, beforeSeq: 0 } });
  assert.equal(peerHist.conversationId, `bili:peer:${PEER_MID}`);
  assert.equal(peerHist.items.some((i) => i.text.includes('owner')), false);

  await assert.rejects(
    peerTurn.call({ version: 1, id: 'pr1', name: DM_TOOL_NAMES.RECEIPT, args: { receipt: ownerReceiptRef } }),
    { code: 'unknown_resource' },
  );

  // Even if peer status runs, it only remembers peer's receipt, never owner's.
  const peerStatus = await peerTurn.call({ version: 1, id: 'ps1', name: DM_TOOL_NAMES.STATUS, args: {} });
  assert.equal(peerStatus.recentReceipts.length, 1);
  assert.equal(peerStatus.recentReceipts[0].receiptRef, peerDeliver.receiptId);
  assert.notEqual(peerStatus.recentReceipts[0].receiptRef, ownerReceiptRef);

  ownerTurn.close();
  peerTurn.close();
  adapter.dispose();
  engine.dispose();
});

test('policy revocation, missing service fail-closed, and abort on dispose', async () => {
  let allow = true;
  let releaseHistory;
  const slowService = {
    fetchHistory: () => new Promise((resolve) => { releaseHistory = resolve; }),
  };

  const adapter = createBiliAdapter({
    plugins: { dm: install },
    services: { dm: slowService },
    policy: () => allow,
  });

  const evt = {
    version: 1,
    id: 'evt-dm-policy',
    platform: 'bili',
    type: 'message.received',
    conversation: { id: 'bili:owner', kind: 'dm' },
    sender: { id: OWNER_MID, label: 'Owner' },
    at: 1735600100000,
    content: [{ type: 'text', text: 'hi' }],
  };

  const turn = adapter.start(evt, { turnId: 'turn-policy-1', scene: 'dm' });
  turn.whale_open([DM_TOOL_NAMES.HISTORY, DM_TOOL_NAMES.STATUS]);

  // Missing method on injected service fails closed with SERVICE_UNAVAILABLE.
  await assert.rejects(
    turn.call({ version: 1, id: 'st1', name: DM_TOOL_NAMES.STATUS, args: {} }),
    { code: DM_CODES.SERVICE_UNAVAILABLE },
  );

  // Policy revocation mid-turn hides tool and blocks execution.
  allow = false;
  await assert.rejects(
    turn.call({ version: 1, id: 'h1', name: DM_TOOL_NAMES.HISTORY, args: { limit: 5, beforeSeq: 0 } }),
    { code: 'not_open' },
  );

  // Re-allow, start inflight history call, then dispose adapter -> closed.
  allow = true;
  turn.whale_open([DM_TOOL_NAMES.HISTORY]);
  const pending = turn.call({ version: 1, id: 'h2', name: DM_TOOL_NAMES.HISTORY, args: { limit: 5, beforeSeq: 0 } });
  adapter.dispose();
  releaseHistory([]);
  await assert.rejects(pending, { code: 'closed' });

  // Installing without service does not crash adapter creation; execution fails closed.
  const bareAdapter = createBiliAdapter({
    plugins: { dm: install },
    services: {},
    policy: () => true,
  });
  const bareTurn = bareAdapter.start(evt, { turnId: 'turn-bare-1', scene: 'dm' });
  bareTurn.whale_open([DM_TOOL_NAMES.HISTORY, DM_TOOL_NAMES.RECENT]);
  await assert.rejects(
    bareTurn.call({ version: 1, id: 'bh1', name: DM_TOOL_NAMES.HISTORY, args: { limit: 5, beforeSeq: 0 } }),
    { code: DM_CODES.SERVICE_UNAVAILABLE },
  );
  await assert.rejects(
    bareTurn.call({ version: 1, id: 'br1', name: DM_TOOL_NAMES.RECENT, args: {} }),
    { code: DM_CODES.SERVICE_UNAVAILABLE },
  );
  bareAdapter.dispose();
});

test('bili.dm_recent opens and executes with empty args against a plain mock service', async () => {
  const calls = [];
  let nextReturn = [
    {
      id: 'dm-msg-1',
      seq: 1,
      direction: 'in',
      senderLabel: 'Alice',
      text: 'plain mock hello',
      at: 1735600500000,
      resources: [{ version: 1, platform: 'bili', kind: 'video', id: 'video:BV1xx411c7mD', label: 'BV1xx411c7mD' }],
    },
  ];
  const plainMockService = {
    async recent(req) {
      calls.push({
        conversationId: req.conversationId,
        senderId: req.senderId,
        turnId: req.turnId,
        scene: req.scene,
        hasSignal: Boolean(req.signal),
      });
      return nextReturn;
    },
  };

  const adapter = createBiliAdapter({
    plugins: { dm: install },
    services: { dm: plainMockService },
    policy: () => true,
  });

  // Works even when generic platform-v1 fixture uses conversation.kind !== 'dm' (e.g. 'private') in scene: 'dm'.
  const evt = {
    version: 1,
    id: 'evt-dm-plain',
    platform: 'bili',
    type: 'message.received',
    conversation: { id: 'dm-conv-1', kind: 'private' },
    sender: { id: '500100', label: 'Alice' },
    at: 1735600500000,
    content: [{ type: 'text', text: 'hi' }],
  };

  const turn = adapter.start(evt, { turnId: 'turn-plain-1', scene: 'dm' });
  assert.ok(turn.snapshot().directory.includes(DM_TOOL_NAMES.RECENT));
  turn.whale_open([DM_TOOL_NAMES.RECENT]);

  const res1 = await turn.call({ version: 1, id: 'r1', name: DM_TOOL_NAMES.RECENT, args: {} });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    conversationId: 'dm-conv-1',
    senderId: '500100',
    turnId: 'turn-plain-1',
    scene: 'dm',
    hasSignal: true,
  });
  assert.equal(res1.conversationId, 'dm-conv-1');
  assert.equal(res1.count, 1);
  assert.equal(res1.items[0].messageId, 'dm-msg-1');
  assert.equal(res1.items[0].text, 'plain mock hello');
  assert.deepEqual(res1.items[0].resourceIds, ['video:BV1xx411c7mD']);

  // Handles empty results cleanly.
  nextReturn = [];
  const res2 = await turn.call({ version: 1, id: 'r2', name: DM_TOOL_NAMES.RECENT, args: {} });
  assert.equal(res2.count, 0);
  assert.deepEqual(res2.items, []);

  turn.close();
  adapter.dispose();
});
