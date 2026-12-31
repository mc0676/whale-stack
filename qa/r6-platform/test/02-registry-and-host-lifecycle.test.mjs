import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry } from '../../../modules/platform-core/index.mjs';
import { createHost } from '../../../bridge/adapters/platform-v1/host.mjs';
import { makeCapability, makeEvent, makeResource } from '../helpers/fixtures.mjs';

test('registry rejects duplicate/invalid handlers and seals permanently once serving', () => {
  const reg = createRegistry();
  const spec = makeCapability();

  assert.throws(() => reg.register(spec, null), { code: 'duplicate_or_invalid' });
  assert.throws(() => reg.register(spec, 'not-a-fn'), { code: 'duplicate_or_invalid' });

  reg.register(spec, () => 'ok');
  assert.throws(() => reg.register(spec, () => 'dup'), { code: 'duplicate_or_invalid' });

  const t1 = reg.begin(makeEvent(), { turnId: 'turn-1', scene: 'watch', authorize: () => true });
  assert.throws(
    () => reg.register(makeCapability({ name: 'bili.browse_late' }), () => 'late'),
    { code: 'sealed' },
  );

  // Closing the first turn must NOT unseal the registry
  t1.close();
  assert.throws(
    () => reg.register(makeCapability({ name: 'bili.browse_after_close' }), () => 'late'),
    { code: 'sealed' },
  );
});

test('scene discovery, atomic whale_open batching (1..3), idempotent re-open, and snapshot immutability', async () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_a', scenes: ['browse', 'watch'], params: {} }), () => 'a');
  reg.register(makeCapability({ name: 'bili.browse_b', scenes: ['watch'], params: {} }), () => 'b');
  reg.register(makeCapability({ name: 'bili.browse_c', scenes: ['watch'], params: {} }), () => 'c');
  reg.register(makeCapability({ name: 'bili.browse_d', scenes: ['watch'], params: {} }), () => 'd');
  reg.register(makeCapability({ name: 'bili.dm_only', scenes: ['dm'], params: {} }), () => 'dm');

  const host = createHost(reg);
  const watchTurn = host.start(makeEvent({ replyTo: 'parent-1' }), {
    turnId: 'turn-w1',
    scene: 'watch',
    authorize: () => true,
  });

  // Only directory names are exposed prior to whale_open
  const snap0 = watchTurn.snapshot();
  assert.equal(snap0.scene, 'watch');
  assert.equal(snap0.platform, 'bili');
  assert.equal(snap0.channel, 'feed');
  assert.equal(snap0.sender, 'Actor One');
  assert.equal(snap0.replyTo, 'parent-1');
  assert.deepEqual(snap0.directory.sort(), ['bili.browse_a', 'bili.browse_b', 'bili.browse_c', 'bili.browse_d']);
  assert.deepEqual(snap0.tools, []);

  // Mutating snapshot arrays must not corrupt host state
  snap0.directory.push('bili.dm_only');
  snap0.tools.push({ name: 'forged' });
  assert.equal(watchTurn.snapshot().tools.length, 0);

  // Batch size limits: 0, >3, non-array rejected
  assert.throws(() => watchTurn.whale_open([]), { code: 'invalid_batch' });
  assert.throws(() => watchTurn.whale_open('bili.browse_a'), { code: 'invalid_batch' });
  assert.throws(
    () => watchTurn.whale_open(['bili.browse_a', 'bili.browse_b', 'bili.browse_c', 'bili.browse_d']),
    { code: 'invalid_batch' },
  );

  // Atomicity: mixing valid tool with unknown or wrong-scene tool opens NONE
  assert.throws(() => watchTurn.whale_open(['bili.browse_a', 'bili.dm_only']), { code: 'forbidden' });
  assert.throws(() => watchTurn.whale_open(['bili.browse_a', 'bili.nonexistent']), { code: 'forbidden' });
  assert.equal(watchTurn.snapshot().tools.length, 0);
  await assert.rejects(
    watchTurn.call({ version: 1, id: 'act-fail-1', name: 'bili.browse_a', args: {} }),
    { code: 'not_open' },
  );

  // Batch of 3 succeeds, idempotent re-open does not duplicate tools
  watchTurn.whale_open(['bili.browse_a', 'bili.browse_b', 'bili.browse_c']);
  watchTurn.whale_open(['bili.browse_a']);
  assert.equal(watchTurn.snapshot().tools.length, 3);
  assert.equal(await watchTurn.call({ version: 1, id: 'act-ok-1', name: 'bili.browse_a', args: {} }), 'a');

  // Browse scene only discovers browse-compatible tools
  const browseTurn = host.start(makeEvent({ id: 'evt-b1' }), {
    turnId: 'turn-b1',
    scene: 'browse',
    authorize: () => true,
  });
  assert.deepEqual(browseTurn.snapshot().directory, ['bili.browse_a']);

  host.dispose();
});

test('host enforces turn_in_use, allows turnId reuse after close, and prevents stale handle from closing newer turn', async () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_ping', scenes: ['watch'], params: {} }), (ctx) => ctx.turnId);
  const host = createHost(reg);

  const t1 = host.start(makeEvent(), { turnId: 'shared-turn', scene: 'watch', authorize: () => true });
  assert.throws(
    () => host.start(makeEvent(), { turnId: 'shared-turn', scene: 'watch', authorize: () => true }),
    { code: 'turn_in_use' },
  );

  t1.close();
  // Re-using turnId after close is allowed
  const t2 = host.start(makeEvent(), { turnId: 'shared-turn', scene: 'watch', authorize: () => true });
  t2.whale_open(['bili.browse_ping']);

  // Calling stale t1.close() again MUST NOT affect t2
  t1.close();
  assert.equal(await t2.call({ version: 1, id: 'act-t2', name: 'bili.browse_ping', args: {} }), 'shared-turn');

  host.dispose();
  assert.throws(() => t2.snapshot(), { code: 'closed' });
});

test('per-turn resource table: remember, idempotency, conflict detection, and exact 256 cap', async () => {
  const reg = createRegistry();
  const res1 = makeResource({ id: 'res-vid-1', label: 'First' });

  reg.register(
    makeCapability({ name: 'bili.browse_remember', scenes: ['watch'], params: { id: 'text', label: 'text' } }),
    (ctx) => ctx.remember({ version: 1, platform: 'bili', kind: 'video', id: ctx.request.args.id, label: ctx.request.args.label }),
  );
  reg.register(
    makeCapability({ name: 'bili.browse_bulk_remember', scenes: ['watch'], params: { start: 'int', count: 'int' } }),
    (ctx) => {
      const { start, count } = ctx.request.args;
      for (let i = start; i < start + count; i += 1) {
        ctx.remember({ version: 1, platform: 'bili', kind: 'video', id: `bulk-${i}`, label: `v${i}` });
      }
      return count;
    },
  );
  reg.register(
    makeCapability({ name: 'bili.browse_use', scenes: ['watch'], params: { video: 'ref' } }),
    (ctx) => {
      assert.throws(() => { ctx.refs.video = null; }, TypeError);
      assert.throws(() => { ctx.refs.video.id = 'hack'; }, TypeError);
      return ctx.refs.video.label;
    },
  );

  const turn = reg.begin(makeEvent({ content: [{ type: 'resource', resource: res1 }] }), {
    turnId: 'turn-res',
    scene: 'watch',
    authorize: () => true,
  });
  turn.open(['bili.browse_remember', 'bili.browse_bulk_remember', 'bili.browse_use']);

  // Inbound resource already usable
  assert.equal(await turn.execute({ version: 1, id: 'a-use-1', name: 'bili.browse_use', args: { video: 'res-vid-1' } }), 'First');

  // Re-remembering identical metadata is idempotent
  const same = await turn.execute({ version: 1, id: 'a-same', name: 'bili.browse_remember', args: { id: 'res-vid-1', label: 'First' } });
  assert.equal(same.id, 'res-vid-1');

  // Conflicting metadata for same resource id fails with resource_conflict
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-conflict', name: 'bili.browse_remember', args: { id: 'res-vid-1', label: 'Tampered' } }),
    { code: 'resource_conflict' },
  );

  // Unknown/forged resource ref fails with unknown_resource
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-forged', name: 'bili.browse_use', args: { video: 'forged-id' } }),
    { code: 'unknown_resource' },
  );

  // Fill remaining 255 slots (1 inbound + 255 bulk = 256 exact limit)
  assert.equal(
    await turn.execute({ version: 1, id: 'a-fill', name: 'bili.browse_bulk_remember', args: { start: 1, count: 255 } }),
    255,
  );
  // 257th distinct resource must fail with resource_limit
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-over', name: 'bili.browse_remember', args: { id: 'bulk-overflow', label: 'over' } }),
    { code: 'resource_limit' },
  );

  turn.close();
});

test('action idempotency (including post-failure) and exact 128 action cap without burning quota on pre-check rejects', async () => {
  let failOnce = true;
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_noop', scenes: ['watch'], params: { video: 'ref' } }), () => {
    if (failOnce) {
      failOnce = false;
      throw new Error('handler_boom');
    }
    return 'ok';
  });

  const turn = reg.begin(makeEvent(), { turnId: 'turn-quota', scene: 'watch', authorize: () => true });
  turn.open(['bili.browse_noop']);

  // Pre-check failures (unknown_resource) must NOT consume action id or quota
  await assert.rejects(
    turn.execute({ version: 1, id: 'act-reuse', name: 'bili.browse_noop', args: { video: 'missing' } }),
    { code: 'unknown_resource' },
  );

  // Handler failure DOES mark action id as executed (prevents blind duplicate retry)
  await assert.rejects(
    turn.execute({ version: 1, id: 'act-reuse', name: 'bili.browse_noop', args: { video: 'res-vid-1' } }),
    /handler_boom/,
  );
  await assert.rejects(
    turn.execute({ version: 1, id: 'act-reuse', name: 'bili.browse_noop', args: { video: 'res-vid-1' } }),
    { code: 'duplicate_action' },
  );

  // Remaining 127 distinct actions succeed (1 failed + 127 ok = 128 total)
  for (let i = 2; i <= 128; i += 1) {
    const res = await turn.execute({ version: 1, id: `act-${i}`, name: 'bili.browse_noop', args: { video: 'res-vid-1' } });
    assert.equal(res, 'ok');
  }

  // 129th action hits action_limit
  await assert.rejects(
    turn.execute({ version: 1, id: 'act-129', name: 'bili.browse_noop', args: { video: 'res-vid-1' } }),
    { code: 'action_limit' },
  );

  turn.close();
});

test('host.dispose aborts multiple concurrent inflight turns and rejects late resolutions with closed', async () => {
  const resolvers = [];
  const signals = [];
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_slow', scenes: ['watch'], params: {} }), (ctx) => {
    signals.push(ctx.signal);
    return new Promise((resolve) => { resolvers.push(resolve); });
  });

  const host = createHost(reg);
  const t1 = host.start(makeEvent({ id: 'e1' }), { turnId: 'slow-1', scene: 'watch', authorize: () => true });
  const t2 = host.start(makeEvent({ id: 'e2' }), { turnId: 'slow-2', scene: 'watch', authorize: () => true });
  t1.whale_open(['bili.browse_slow']);
  t2.whale_open(['bili.browse_slow']);

  const p1 = t1.call({ version: 1, id: 'a1', name: 'bili.browse_slow', args: {} });
  const p2 = t2.call({ version: 1, id: 'a2', name: 'bili.browse_slow', args: {} });

  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, false);

  host.dispose();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, true);

  for (const r of resolvers) r('late-value');
  await assert.rejects(p1, { code: 'closed' });
  await assert.rejects(p2, { code: 'closed' });

  assert.throws(() => t1.snapshot(), { code: 'closed' });
  assert.throws(() => t2.whale_open(['bili.browse_slow']), { code: 'closed' });
  await assert.rejects(t2.call({ version: 1, id: 'a3', name: 'bili.browse_slow', args: {} }), { code: 'closed' });
});
