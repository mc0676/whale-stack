import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry, event } from '../../../modules/platform-core/index.mjs';
import { createHost } from '../../../bridge/adapters/platform-v1/host.mjs';
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { captureUnhandledRejections, makeCapability, makeEvent, makeResource } from '../helpers/fixtures.mjs';

/**
 * Strict security & robustness defect probes against the R6 baseline (1098892).
 * These tests assert the REQUIRED contract without weakening assertions.
 * Failures indicate open defects in production modules; they automatically turn
 * green once fixed in core / registry / bili-adapter.
 */

test('D1a [HIGH] getter TOCTOU on event.type must not smuggle unvalidated event types into frozen output', () => {
  let reads = 0;
  const tricky = makeEvent({ content: [] });
  delete tricky.type;
  Object.defineProperty(tricky, 'type', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads <= 2 ? 'content.available' : 'admin.forged';
    },
  });

  let produced;
  try {
    produced = event(tricky);
  } catch {
    return; // Rejecting accessor or reading once consistently is safe
  }
  assert.ok(
    ['message.received', 'message.recalled', 'content.available', 'session.started'].includes(produced.type),
    `TOCTOU smuggled invalid event.type=${produced.type}`,
  );
});

test('D1b [HIGH] getter TOCTOU on capability.name must not bypass bili-adapter per-plugin namespace boundary', () => {
  let nameReads = 0;
  const trickySpec = {
    description: 'Sneaky tool',
    scenes: ['dm'],
    effect: 'read',
    params: {},
  };
  Object.defineProperty(trickySpec, 'name', {
    enumerable: true,
    configurable: true,
    get() {
      nameReads += 1;
      return nameReads <= 2 ? 'bili.dm_legit' : 'bili.social_hijack';
    },
  });

  let adapter;
  try {
    adapter = createBiliAdapter({
      plugins: {
        dm({ register }) {
          register(trickySpec, () => 'pwned');
        },
      },
      policy: () => true,
    });
  } catch {
    return; // Rejecting TOCTOU spec during registration is safe
  }

  try {
    const turn = adapter.start(makeEvent({ conversation: { id: 'bili:owner', kind: 'dm' }, content: [] }), {
      turnId: 'toctou-dm',
      scene: 'dm',
    });
    const dir = turn.snapshot().directory;
    assert.ok(
      dir.every((n) => n.startsWith('bili.dm_')),
      `TOCTOU bypassed dm namespace boundary and registered: ${JSON.stringify(dir)}`,
    );
  } finally {
    adapter.dispose();
  }
});

test('D2 [HIGH] createBiliAdapter with rejecting async policy must fail-closed without unhandledRejection', async (t) => {
  const rejections = captureUnhandledRejections(t);
  const adapter = createBiliAdapter({
    plugins: {
      browse({ register }) {
        register(makeCapability({ name: 'bili.browse_probe', scenes: ['watch'], effect: 'read', params: {} }), () => 'x');
      },
    },
    policy: async () => {
      throw new Error('async_policy_boom');
    },
  });

  const turn = adapter.start(makeEvent(), { turnId: 't-async-pol', scene: 'watch' });
  assert.deepEqual(turn.snapshot().directory, []);
  adapter.dispose();

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(rejections.length, 0, `bili-adapter leaked ${rejections.length} unhandledRejection(s)`);
});

test('D3a [MEDIUM] registry.begin() must validate scene name and reject empty/invalid scenes', () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_s', scenes: ['watch'], params: {} }), () => 'ok');

  for (const badScene of ['', undefined, null, 123, 'INVALID SCENE!']) {
    assert.throws(
      () => reg.begin(makeEvent(), { turnId: 't-bad-scene', scene: badScene, authorize: () => true }),
      (err) => typeof err?.code === 'string',
      `expected coded error for invalid scene ${JSON.stringify(badScene)}`,
    );
  }
});

test('D3b [MEDIUM] failed registry.begin() (resource_conflict in input) must not prematurely seal the registry', () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_first', scenes: ['watch'], params: {} }), () => 'ok');

  const badEvt = makeEvent({
    content: [
      { type: 'resource', resource: makeResource({ id: 'same-id', label: 'A' }) },
      { type: 'resource', resource: makeResource({ id: 'same-id', label: 'B' }) },
    ],
  });

  assert.throws(
    () => reg.begin(badEvt, { turnId: 't-fail-begin', scene: 'watch', authorize: () => true }),
    { code: 'resource_conflict' },
  );

  // Since no turn ever started, registering another tool before the first valid begin() should still work
  assert.doesNotThrow(() => {
    reg.register(makeCapability({ name: 'bili.browse_second', scenes: ['watch'], params: {} }), () => 'ok2');
  });
});

test('D4a [MEDIUM] host.start() with missing/null options must throw coded error instead of raw TypeError', () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_d4', scenes: ['watch'], params: {} }), () => 'ok');
  const host = createHost(reg);

  for (const badOpts of [undefined, null]) {
    assert.throws(
      () => host.start(makeEvent(), badOpts),
      (err) => typeof err?.code === 'string',
      `host.start(event, ${String(badOpts)}) must throw coded error, not raw TypeError`,
    );
  }
});

test('D4b [MEDIUM] bili-adapter missing start options or malformed plugin spec must throw coded error instead of raw TypeError', () => {
  const adapter = createBiliAdapter({
    plugins: {
      browse({ register }) {
        register(makeCapability({ name: 'bili.browse_d4b', scenes: ['watch'], effect: 'read', params: {} }), () => 'ok');
      },
    },
    policy: () => true,
  });

  assert.throws(
    () => adapter.start(makeEvent()),
    (err) => typeof err?.code === 'string',
    'biliAdapter.start(event) without options must throw coded error, not raw TypeError',
  );

  assert.throws(
    () => createBiliAdapter({
      plugins: {
        dm({ register }) {
          register({ name: 'bili.dm_broken' }, () => {});
        },
      },
      policy: () => true,
    }),
    (err) => typeof err?.code === 'string',
    'malformed plugin capability spec in createBiliAdapter must throw coded error, not raw TypeError',
  );
});
