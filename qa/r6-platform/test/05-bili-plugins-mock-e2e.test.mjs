import test from 'node:test';
import assert from 'node:assert/strict';
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { makeEvent, makeMessageEvent, withNetworkGuard } from '../helpers/fixtures.mjs';
import { createMockBiliPlugins, createMockBiliServices } from '../helpers/mock-plugins.mjs';

test('offline E2E (mock 3 plugins): browse -> watch ref handoff, comment/danmaku read, and save blocked', async (t) => {
  const net = withNetworkGuard(t);
  const { services, calls, sideEffects } = createMockBiliServices();
  const adapter = createBiliAdapter({
    plugins: createMockBiliPlugins(),
    services,
    policy: () => true,
  });

  // 1. Browse scene only sees browse tools (no watch-only, no dm, no social, no save)
  const browseTurn = adapter.start(
    makeEvent({ id: 'evt-b1', content: [] }),
    { turnId: 'turn-browse-1', scene: 'browse' },
  );
  assert.deepEqual(browseTurn.snapshot().directory.sort(), ['bili.browse_recommend', 'bili.browse_search']);
  browseTurn.whale_open(['bili.browse_recommend']);
  const recs = await browseTurn.call({ version: 1, id: 'a-rec', name: 'bili.browse_recommend', args: { limit: 2 } });
  assert.equal(recs.length, 2);
  assert.equal(recs[0].refId, 'res-vid-1');
  browseTurn.close();

  // 2. Watch scene searches, remembers refs, then watches + reads comments + reads danmaku
  const watchTurn = adapter.start(
    makeEvent({ id: 'evt-w1', content: [] }),
    { turnId: 'turn-watch-1', scene: 'watch' },
  );
  assert.deepEqual(
    watchTurn.snapshot().directory.sort(),
    ['bili.browse_comments', 'bili.browse_danmaku', 'bili.browse_search', 'bili.browse_watch'],
  );
  // Save tool MUST NOT be visible or openable even with policy: () => true
  assert.throws(() => watchTurn.whale_open(['bili.browse_favorite']), { code: 'forbidden' });

  // Refs from browseTurn MUST NOT leak into watchTurn
  watchTurn.whale_open(['bili.browse_watch']);
  await assert.rejects(
    watchTurn.call({ version: 1, id: 'a-leak-check', name: 'bili.browse_watch', args: { video: 'res-vid-1', detailed: false } }),
    { code: 'unknown_resource' },
  );

  // Open search + comments + danmaku (exact batch of 3)
  watchTurn.whale_open(['bili.browse_search', 'bili.browse_comments', 'bili.browse_danmaku']);
  const hits = await watchTurn.call({
    version: 1,
    id: 'a-search',
    name: 'bili.browse_search',
    args: { query: 'Architecture', limit: 3 },
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].refId, 'res-vid-1');

  const watched = await watchTurn.call({
    version: 1,
    id: 'a-watch',
    name: 'bili.browse_watch',
    args: { video: 'res-vid-1', detailed: true },
  });
  assert.deepEqual(watched.frames, ['frame-1', 'frame-2']);

  const comments = await watchTurn.call({
    version: 1,
    id: 'a-comments',
    name: 'bili.browse_comments',
    args: { video: 'res-vid-1', limit: 5 },
  });
  assert.equal(comments[0].refId, 'res-cmt-1');

  const danmaku = await watchTurn.call({
    version: 1,
    id: 'a-danmaku',
    name: 'bili.browse_danmaku',
    args: { video: 'res-vid-1', limit: 5 },
  });
  assert.deepEqual(danmaku, ['danmaku-01', 'danmaku-02']);

  assert.equal(sideEffects.length, 0);
  assert.ok(calls.length >= 5);
  adapter.dispose();
  net.assertNoNetwork();
});

test('offline E2E (mock 3 plugins): DM owner vs peer isolation, attribution clarity, and zero manual send', async (t) => {
  const net = withNetworkGuard(t);
  const { services, sideEffects } = createMockBiliServices();
  const adapter = createBiliAdapter({
    plugins: createMockBiliPlugins(),
    services,
    policy: (ctx) => ctx.scene === 'dm',
  });

  const ownerTurn = adapter.start(
    makeMessageEvent({
      id: 'evt-dm-owner',
      conversation: { id: 'bili:owner', kind: 'dm' },
      sender: { id: 'owner-uid', label: 'Owner' },
      content: [{ type: 'text', text: 'status?' }],
    }),
    { turnId: 'turn-dm-owner', scene: 'dm' },
  );
  const peerTurn = adapter.start(
    makeMessageEvent({
      id: 'evt-dm-peer',
      conversation: { id: 'bili:peer:peer-a', kind: 'dm' },
      sender: { id: 'peer-a', label: 'PeerA' },
      content: [{ type: 'text', text: 'hi' }],
    }),
    { turnId: 'turn-dm-peer', scene: 'dm' },
  );

  // Only DM read tools appear; no send/publish/browse/social tools
  const dmDir = ownerTurn.snapshot().directory.sort();
  assert.deepEqual(dmDir, ['bili.dm_inspect_message', 'bili.dm_read_thread', 'bili.dm_receipt_status']);
  assert.equal(dmDir.some((n) => n.includes('send')), false);

  ownerTurn.whale_open(dmDir);
  peerTurn.whale_open(dmDir);

  const ownerMsgs = await ownerTurn.call({ version: 1, id: 'o-read', name: 'bili.dm_read_thread', args: { limit: 10 } });
  const peerMsgs = await peerTurn.call({ version: 1, id: 'p-read', name: 'bili.dm_read_thread', args: { limit: 10 } });

  assert.deepEqual(ownerMsgs.map((m) => m.refId), ['dm-msg-owner-1', 'dm-msg-owner-2']);
  assert.deepEqual(peerMsgs.map((m) => m.refId), ['dm-msg-peera-1']);

  // Owner verifies own message receipt
  const receipt = await ownerTurn.call({
    version: 1,
    id: 'o-rcpt',
    name: 'bili.dm_receipt_status',
    args: { msg: 'dm-msg-owner-1' },
  });
  assert.equal(receipt.status, 'confirmed');
  assert.equal(receipt.conversationId, 'bili:owner');

  // Cross-user isolation: peer cannot inspect owner's DM ref and vice versa
  await assert.rejects(
    peerTurn.call({ version: 1, id: 'p-steal', name: 'bili.dm_inspect_message', args: { msg: 'dm-msg-owner-1' } }),
    { code: 'unknown_resource' },
  );
  await assert.rejects(
    ownerTurn.call({ version: 1, id: 'o-cross', name: 'bili.dm_inspect_message', args: { msg: 'dm-msg-peera-1' } }),
    { code: 'unknown_resource' },
  );

  assert.equal(sideEffects.length, 0);
  adapter.dispose();
  net.assertNoNetwork();
});

test('offline E2E (mock 3 plugins): social read, owner interaction check, and strict publish/delete block', async (t) => {
  const net = withNetworkGuard(t);
  const { services, sideEffects } = createMockBiliServices();
  const adapter = createBiliAdapter({
    plugins: createMockBiliPlugins(),
    services,
    policy: () => true,
  });

  const socialTurn = adapter.start(
    makeEvent({ id: 'evt-soc-1', conversation: { id: 'bili:social', kind: 'social' }, content: [] }),
    { turnId: 'turn-soc-1', scene: 'social' },
  );

  const dir = socialTurn.snapshot().directory.sort();
  assert.deepEqual(dir, ['bili.social_feed', 'bili.social_inspect_comment', 'bili.social_notifications']);

  // Public publish & delete tools are strictly blocked
  assert.throws(() => socialTurn.whale_open(['bili.social_reply_comment']), { code: 'forbidden' });
  assert.throws(() => socialTurn.whale_open(['bili.social_delete_comment']), { code: 'forbidden' });

  socialTurn.whale_open(dir);
  const notis = await socialTurn.call({ version: 1, id: 's-noti', name: 'bili.social_notifications', args: { limit: 5 } });
  assert.equal(notis.length, 2);

  const ownerComment = await socialTurn.call({
    version: 1,
    id: 's-insp-owner',
    name: 'bili.social_inspect_comment',
    args: { item: 'res-noti-1' },
  });
  const strangerComment = await socialTurn.call({
    version: 1,
    id: 's-insp-stranger',
    name: 'bili.social_inspect_comment',
    args: { item: 'res-noti-2' },
  });
  assert.equal(ownerComment.isOwnerInteraction, true);
  assert.equal(strangerComment.isOwnerInteraction, false);

  const feed = await socialTurn.call({ version: 1, id: 's-feed', name: 'bili.social_feed', args: { limit: 5 } });
  assert.equal(feed[0].refId, 'res-dyn-1');

  assert.equal(sideEffects.length, 0);
  adapter.dispose();
  net.assertNoNetwork();
});

test('offline E2E (mock 3 plugins): sequential cross-scene switching clears tools and refs cleanly', async (t) => {
  const net = withNetworkGuard(t);
  const { services, sideEffects } = createMockBiliServices();
  const adapter = createBiliAdapter({
    plugins: createMockBiliPlugins(),
    services,
    policy: () => true,
  });

  const sequence = [
    { scene: 'browse', expectedPrefix: 'bili.browse_', evt: makeEvent({ id: 'seq-1', content: [] }) },
    { scene: 'watch', expectedPrefix: 'bili.browse_', evt: makeEvent({ id: 'seq-2', content: [] }) },
    { scene: 'dm', expectedPrefix: 'bili.dm_', evt: makeMessageEvent({ id: 'seq-3', conversation: { id: 'bili:owner', kind: 'dm' } }) },
    { scene: 'social', expectedPrefix: 'bili.social_', evt: makeEvent({ id: 'seq-4', content: [] }) },
  ];

  for (let i = 0; i < sequence.length; i += 1) {
    const { scene, expectedPrefix, evt } = sequence[i];
    const turn = adapter.start(evt, { turnId: `seq-turn-${i}`, scene });
    const snap = turn.snapshot();
    assert.equal(snap.scene, scene);
    assert.deepEqual(snap.tools, [], `fresh turn in ${scene} must start with zero opened tools`);
    assert.ok(snap.directory.length > 0);
    for (const toolName of snap.directory) {
      assert.ok(toolName.startsWith(expectedPrefix), `scene ${scene} leaked tool ${toolName}`);
    }
    turn.whale_open([snap.directory[0]]);
    assert.equal(turn.snapshot().tools.length, 1);
    turn.close();
  }

  assert.equal(sideEffects.length, 0);
  adapter.dispose();
  net.assertNoNetwork();
});
