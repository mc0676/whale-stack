import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry } from '../../../modules/platform-core/index.mjs';
import { createHost } from '../../../bridge/adapters/platform-v1/host.mjs';
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { captureUnhandledRejections, makeCapability, makeEvent, makeMessageEvent } from '../helpers/fixtures.mjs';

test('authorize receives exact phase, request, and immutable context across list, open, and execute', async () => {
  const seen = [];
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_read', scenes: ['watch'], params: { query: 'text' } }), () => 'done');

  const turn = reg.begin(makeEvent(), {
    turnId: 'turn-auth-phases',
    scene: 'watch',
    authorize(ctx) {
      seen.push({ phase: ctx.phase, turnId: ctx.turnId, scene: ctx.scene, hasRequest: ctx.request !== undefined, defName: ctx.def.name });
      assert.throws(() => { ctx.source.platform = 'qq'; }, TypeError);
      assert.throws(() => { ctx.def.effect = 'delete'; }, TypeError);
      if (ctx.request) {
        assert.throws(() => { ctx.request.args.query = 'tampered'; }, TypeError);
      }
      return true;
    },
  });

  turn.list();
  turn.open(['bili.browse_read']);
  assert.equal(await turn.execute({ version: 1, id: 'a1', name: 'bili.browse_read', args: { query: 'safe' } }), 'done');

  assert.deepEqual(seen, [
    { phase: 'list', turnId: 'turn-auth-phases', scene: 'watch', hasRequest: false, defName: 'bili.browse_read' },
    { phase: 'open', turnId: 'turn-auth-phases', scene: 'watch', hasRequest: false, defName: 'bili.browse_read' },
    { phase: 'execute', turnId: 'turn-auth-phases', scene: 'watch', hasRequest: true, defName: 'bili.browse_read' },
  ]);
  turn.close();
});

test('parameter-level deny at execute phase reclaims opened tool before re-open and execute-policy recheck', async () => {
  let allowExecute = true;
  let handlerCalls = 0;

  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_check', scenes: ['watch'], params: { query: 'text' } }), () => {
    handlerCalls += 1;
    return 'executed';
  });

  const host = createHost(reg);
  const turn = host.start(makeEvent(), {
    turnId: 'turn-param-deny',
    scene: 'watch',
    authorize(ctx) {
      if (ctx.phase === 'execute') return allowExecute && ctx.request.args.query !== 'blocked_word';
      return true;
    },
  });

  turn.whale_open(['bili.browse_check']);
  assert.equal(turn.snapshot().tools.length, 1);

  // 1. Argument-level deny at execute phase must reject with forbidden and make zero handler calls
  await assert.rejects(
    turn.call({ version: 1, id: 'a-blocked-arg', name: 'bili.browse_check', args: { query: 'blocked_word' } }),
    { code: 'forbidden' },
  );
  assert.equal(handlerCalls, 0);

  // 2. Conservative reclamation: subsequent call without re-open must fail with not_open (zero handler calls)
  await assert.rejects(
    turn.call({ version: 1, id: 'a-after-reclaim', name: 'bili.browse_check', args: { query: 'ok' } }),
    { code: 'not_open' },
  );
  assert.equal(handlerCalls, 0);

  // 3. Re-open explicitly, then verify execute-phase policy is still enforced on the re-opened tool
  turn.whale_open(['bili.browse_check']);
  allowExecute = false;
  await assert.rejects(
    turn.call({ version: 1, id: 'a-exec-revoked-after-reopen', name: 'bili.browse_check', args: { query: 'ok' } }),
    { code: 'forbidden' },
  );
  assert.equal(handlerCalls, 0);

  // 4. Re-open once execute policy is restored -> succeeds
  allowExecute = true;
  turn.whale_open(['bili.browse_check']);
  assert.equal(await turn.call({ version: 1, id: 'a-restored', name: 'bili.browse_check', args: { query: 'ok' } }), 'executed');
  assert.equal(handlerCalls, 1);

  host.dispose();
});

test('execute-phase policy revocation blocks opened tool with zero handler calls and requires re-open', async () => {
  let allowExecute = true;
  let handlerCalls = 0;

  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_exec_rev', scenes: ['watch'], params: { query: 'text' } }), () => {
    handlerCalls += 1;
    return 'executed';
  });

  const host = createHost(reg);
  const turn = host.start(makeEvent(), {
    turnId: 'turn-exec-revoke',
    scene: 'watch',
    authorize(ctx) {
      return ctx.phase === 'execute' ? allowExecute : true;
    },
  });

  turn.whale_open(['bili.browse_exec_rev']);
  allowExecute = false;
  await assert.rejects(
    turn.call({ version: 1, id: 'a-exec-deny', name: 'bili.browse_exec_rev', args: { query: 'ok' } }),
    { code: 'forbidden' },
  );
  assert.equal(handlerCalls, 0);

  // Tool was reclaimed on execute deny; re-granting execute still requires whale_open
  allowExecute = true;
  await assert.rejects(
    turn.call({ version: 1, id: 'a-needs-reopen', name: 'bili.browse_exec_rev', args: { query: 'ok' } }),
    { code: 'not_open' },
  );
  assert.equal(handlerCalls, 0);

  turn.whale_open(['bili.browse_exec_rev']);
  assert.equal(await turn.call({ version: 1, id: 'a-exec-ok', name: 'bili.browse_exec_rev', args: { query: 'ok' } }), 'executed');
  assert.equal(handlerCalls, 1);

  host.dispose();
});

test('list-phase policy revocation evicts visible tools in host and requires explicit re-open after re-grant', async () => {
  let allowList = true;
  let handlerCalls = 0;

  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_list_rev', scenes: ['watch'], params: { query: 'text' } }), () => {
    handlerCalls += 1;
    return 'executed';
  });

  const host = createHost(reg);
  const turn = host.start(makeEvent(), {
    turnId: 'turn-list-revoke',
    scene: 'watch',
    authorize() {
      return allowList;
    },
  });

  turn.whale_open(['bili.browse_list_rev']);
  assert.equal(turn.snapshot().tools.length, 1);

  // List-phase revoke evicts opened tool from host visibility
  allowList = false;
  assert.deepEqual(turn.snapshot().directory, []);
  assert.deepEqual(turn.snapshot().tools, []);
  await assert.rejects(
    turn.call({ version: 1, id: 'a-evicted', name: 'bili.browse_list_rev', args: { query: 'ok' } }),
    { code: 'not_open' },
  );
  assert.equal(handlerCalls, 0);

  // Re-granting list does NOT silently re-open evicted tool; caller must call whale_open again
  allowList = true;
  assert.deepEqual(turn.snapshot().directory, ['bili.browse_list_rev']);
  assert.deepEqual(turn.snapshot().tools, []);
  await assert.rejects(
    turn.call({ version: 1, id: 'a-still-closed', name: 'bili.browse_list_rev', args: { query: 'ok' } }),
    { code: 'not_open' },
  );
  assert.equal(handlerCalls, 0);

  turn.whale_open(['bili.browse_list_rev']);
  assert.equal(await turn.call({ version: 1, id: 'a-reopened', name: 'bili.browse_list_rev', args: { query: 'ok' } }), 'executed');
  assert.equal(handlerCalls, 1);

  host.dispose();
});

test('fail-closed policy: missing, throwing, async resolving/rejecting, and truthy non-boolean authorize all deny cleanly', async (t) => {
  const rejections = captureUnhandledRejections(t);
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_safe', scenes: ['watch'], params: {} }), () => assert.fail('must never execute'));

  assert.throws(() => reg.begin(makeEvent(), { turnId: 'no-pol', scene: 'watch' }), { code: 'missing_policy' });
  assert.throws(() => reg.begin(makeEvent(), { turnId: 'bad-pol', scene: 'watch', authorize: true }), { code: 'missing_policy' });

  const badPolicies = [
    () => { throw new Error('boom'); },
    async () => true,
    async () => { throw new Error('async-boom'); },
    () => 1,
    () => 'true',
    () => ({}),
    () => [],
    () => null,
    () => undefined,
  ];

  for (let i = 0; i < badPolicies.length; i += 1) {
    const turn = reg.begin(makeEvent({ id: `e-${i}` }), { turnId: `t-bad-${i}`, scene: 'watch', authorize: badPolicies[i] });
    assert.deepEqual(turn.list(), []);
    assert.throws(() => turn.open(['bili.browse_safe']), { code: 'forbidden' });
    turn.close();
  }

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rejections.length, 0, 'rejected async authorize in platform-core must not cause unhandledRejection');
});

test('concurrent owner vs stranger turns remain strictly isolated across tools, resources, and closure', async () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.dm_owner_only', scenes: ['dm'], params: {} }), (ctx) => {
    const r = ctx.remember({ version: 1, platform: 'bili', kind: 'dm-secret', id: 'owner-res-1', label: 'Owner Secret' });
    return r.id;
  });
  reg.register(makeCapability({ name: 'bili.dm_read_ref', scenes: ['dm'], params: { item: 'ref' } }), (ctx) => ctx.refs.item.label);

  const host = createHost(reg);
  const policy = (ctx) => {
    if (ctx.def.name === 'bili.dm_owner_only') return ctx.source.sender.id === 'owner-uid';
    return true;
  };

  const ownerTurn = host.start(
    makeMessageEvent({ id: 'evt-owner', conversation: { id: 'bili:owner', kind: 'dm' }, sender: { id: 'owner-uid', label: 'Owner' } }),
    { turnId: 'turn-owner', scene: 'dm', authorize: policy },
  );
  const peerTurn = host.start(
    makeMessageEvent({ id: 'evt-peer', conversation: { id: 'bili:peer:p1', kind: 'dm' }, sender: { id: 'peer-1', label: 'Peer' } }),
    { turnId: 'turn-peer', scene: 'dm', authorize: policy },
  );

  // Owner sees both tools; peer cannot see or open owner-only tool
  assert.deepEqual(ownerTurn.snapshot().directory.sort(), ['bili.dm_owner_only', 'bili.dm_read_ref']);
  assert.deepEqual(peerTurn.snapshot().directory, ['bili.dm_read_ref']);
  assert.throws(() => peerTurn.whale_open(['bili.dm_owner_only']), { code: 'forbidden' });

  // Owner creates a turn-scoped resource
  ownerTurn.whale_open(['bili.dm_owner_only', 'bili.dm_read_ref']);
  assert.equal(await ownerTurn.call({ version: 1, id: 'o-1', name: 'bili.dm_owner_only', args: {} }), 'owner-res-1');
  assert.equal(await ownerTurn.call({ version: 1, id: 'o-2', name: 'bili.dm_read_ref', args: { item: 'owner-res-1' } }), 'Owner Secret');

  // Peer CANNOT access owner's resource ID even after opening bili.dm_read_ref
  peerTurn.whale_open(['bili.dm_read_ref']);
  await assert.rejects(
    peerTurn.call({ version: 1, id: 'p-1', name: 'bili.dm_read_ref', args: { item: 'owner-res-1' } }),
    { code: 'unknown_resource' },
  );

  // Closing owner turn does NOT close peer turn
  ownerTurn.close();
  assert.throws(() => ownerTurn.snapshot(), { code: 'closed' });
  assert.deepEqual(peerTurn.snapshot().directory, ['bili.dm_read_ref']);

  host.dispose();
});

test('createBiliAdapter enforces plugin keys, per-plugin prefix/scene/effect boundaries, service isolation, and read-only gate', async () => {
  // Missing policy
  assert.throws(() => createBiliAdapter({}), { code: 'missing_policy' });

  // Unknown plugin key or prototype key rejected
  assert.throws(() => createBiliAdapter({ plugins: { unknown: () => {} }, policy: () => true }), { code: 'bad_plugin' });
  assert.throws(() => createBiliAdapter({ plugins: { dm: 'not-a-fn' }, policy: () => true }), { code: 'bad_plugin' });

  // Cross-namespace prefix violation
  assert.throws(() => createBiliAdapter({
    plugins: {
      dm: ({ register }) => register(makeCapability({ name: 'bili.browse_sneak', scenes: ['dm'], effect: 'read', params: {} }), () => {}),
    },
    policy: () => true,
  }), { code: 'plugin_boundary' });

  // Cross-scene violation
  assert.throws(() => createBiliAdapter({
    plugins: {
      dm: ({ register }) => register(makeCapability({ name: 'bili.dm_sneak', scenes: ['social'], effect: 'read', params: {} }), () => {}),
    },
    policy: () => true,
  }), { code: 'plugin_boundary' });

  // Disallowed effect per plugin (dm cannot register save/reply/publish/delete; browse cannot register publish)
  for (const badEffect of ['save', 'reply', 'publish', 'delete']) {
    assert.throws(() => createBiliAdapter({
      plugins: {
        dm: ({ register }) => register(makeCapability({ name: 'bili.dm_write', scenes: ['dm'], effect: badEffect, params: {} }), () => {}),
      },
      policy: () => true,
    }), { code: 'plugin_boundary' });
  }
  assert.throws(() => createBiliAdapter({
    plugins: {
      browse: ({ register }) => register(makeCapability({ name: 'bili.browse_post', scenes: ['browse'], effect: 'publish', params: {} }), () => {}),
    },
    policy: () => true,
  }), { code: 'plugin_boundary' });

  // Service isolation + read-only gate across all 3 domains
  const seenServices = {};
  let sideEffectCalled = false;
  const adapter = createBiliAdapter({
    plugins: {
      dm({ register, service }) {
        seenServices.dm = service;
        register(makeCapability({ name: 'bili.dm_read', scenes: ['dm'], effect: 'read', params: {} }), () => service.tag);
      },
      browse({ register, service }) {
        seenServices.browse = service;
        register(makeCapability({ name: 'bili.browse_read', scenes: ['browse', 'watch'], effect: 'read', params: {} }), () => service.tag);
        register(makeCapability({ name: 'bili.browse_save', scenes: ['watch'], effect: 'save', params: {} }), () => {
          sideEffectCalled = true;
        });
      },
      social({ register, service }) {
        seenServices.social = service;
        register(makeCapability({ name: 'bili.social_read', scenes: ['social'], effect: 'read', params: {} }), () => service.tag);
        register(makeCapability({ name: 'bili.social_pub', scenes: ['social'], effect: 'publish', params: {} }), () => {
          sideEffectCalled = true;
        });
        register(makeCapability({ name: 'bili.social_del', scenes: ['social'], effect: 'delete', params: {} }), () => {
          sideEffectCalled = true;
        });
      },
    },
    services: { dm: { tag: 'svc-dm' }, browse: { tag: 'svc-browse' }, social: { tag: 'svc-social' } },
    policy: () => true,
  });

  assert.equal(seenServices.dm.tag, 'svc-dm');
  assert.equal(seenServices.browse.tag, 'svc-browse');
  assert.equal(seenServices.social.tag, 'svc-social');

  // Non-bili platform and invalid scenes rejected
  assert.throws(() => adapter.start(makeEvent({ platform: 'qq' }), { turnId: 'bad-p', scene: 'watch' }), { code: 'wrong_platform_or_scene' });
  assert.throws(() => adapter.start(makeEvent({ platform: 'embedded' }), { turnId: 'bad-p2', scene: 'watch' }), { code: 'wrong_platform_or_scene' });
  assert.throws(() => adapter.start(makeEvent(), { turnId: 'bad-s', scene: 'group' }), { code: 'wrong_platform_or_scene' });
  assert.throws(() => adapter.start(makeEvent(), { turnId: 'bad-s2', scene: '' }), { code: 'wrong_platform_or_scene' });

  // Non-read tools are strictly invisible and unopenable even when policy returns true
  const watchTurn = adapter.start(makeEvent(), { turnId: 't-watch', scene: 'watch' });
  assert.deepEqual(watchTurn.snapshot().directory, ['bili.browse_read']);
  assert.throws(() => watchTurn.whale_open(['bili.browse_save']), { code: 'forbidden' });

  const socialTurn = adapter.start(makeEvent({ id: 'evt-soc' }), { turnId: 't-social', scene: 'social' });
  assert.deepEqual(socialTurn.snapshot().directory, ['bili.social_read']);
  assert.throws(() => socialTurn.whale_open(['bili.social_pub']), { code: 'forbidden' });
  assert.throws(() => socialTurn.whale_open(['bili.social_del']), { code: 'forbidden' });
  socialTurn.whale_open(['bili.social_read']);
  assert.equal(await socialTurn.call({ version: 1, id: 'a-soc', name: 'bili.social_read', args: {} }), 'svc-social');

  assert.equal(sideEffectCalled, false);
  adapter.dispose();
});
