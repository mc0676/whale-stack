import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { makeEvent, makeMessageEvent, withNetworkGuard } from '../helpers/fixtures.mjs';
import { createOfflineDomainService } from '../helpers/mock-plugins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const REQUIRE_PLUGINS = process.env.R6_REQUIRE_PLUGINS === '1';

const PLUGIN_SPECS = [
  {
    key: 'dm',
    scenes: ['dm'],
    allowedEffects: ['read'],
    entry: 'modules/bili-adapter/dm/index.mjs',
    minimalTool: 'bili.dm_recent',
    minimalScene: 'dm',
    minimalServiceOp: 'recent',
  },
  {
    key: 'browse',
    scenes: ['browse', 'watch'],
    allowedEffects: ['read', 'save'],
    entry: 'modules/bili-adapter/browse/index.mjs',
    minimalTool: 'bili.browse_feed',
    minimalScene: 'browse',
    minimalServiceOp: 'feed',
  },
  {
    key: 'social',
    scenes: ['social'],
    allowedEffects: ['read', 'publish', 'delete'],
    entry: 'modules/bili-adapter/social/index.mjs',
    minimalTool: 'bili.social_notifications',
    minimalScene: 'social',
    minimalServiceOp: 'notifications',
  },
];

async function loadPluginIfPresent(entryRel) {
  const abs = path.join(REPO_ROOT, entryRel);
  if (!fs.existsSync(abs)) return null;
  const mod = await import(pathToFileURL(abs).href);
  const install = typeof mod.install === 'function' ? mod.install : typeof mod.default === 'function' ? mod.default : null;
  return { abs, mod, install };
}

function handleMissingPlugin(t, message) {
  if (REQUIRE_PLUGINS) {
    assert.fail(`R6_REQUIRE_PLUGINS=1: ${message}`);
  }
  t.skip(message);
}

function makeSceneEvent(scene, id) {
  if (scene === 'dm') {
    return makeMessageEvent({
      id,
      platform: 'bili',
      conversation: { id: 'bili:owner', kind: 'dm' },
      sender: { id: 'owner-1', label: 'Owner' },
      content: [{ type: 'text', text: 'offline-dm-ping' }],
    });
  }
  return makeEvent({ id, platform: 'bili', content: [] });
}

test('offline domain service stubs separate callable methods from undefined config properties', () => {
  for (const spec of PLUGIN_SPECS) {
    const callLog = [];
    const sideEffects = [];
    const svc = createOfflineDomainService(spec.key, callLog, sideEffects);
    assert.equal(Object.getPrototypeOf(svc), Object.prototype);
    assert.equal(svc.quietAfterDays, undefined);
    assert.equal(typeof svc[spec.minimalServiceOp], 'function');
    assert.deepEqual(svc[spec.minimalServiceOp](), []);
    assert.equal(callLog.length, 1);
    assert.equal(callLog[0].op, spec.minimalServiceOp);
    assert.equal(sideEffects.length, 0);
  }
});

for (const spec of PLUGIN_SPECS) {
  test(`real plugin offline contract & minimal tool invocation: ${spec.key} (${spec.entry})`, async (t) => {
    const loaded = await loadPluginIfPresent(spec.entry);
    if (!loaded) {
      handleMissingPlugin(t, `real plugin ${spec.entry} not merged into this branch yet; auto-activates post-merge`);
      return;
    }

    const net = withNetworkGuard(t);
    assert.equal(typeof loaded.install, 'function', `${spec.entry} must export install({register, service})`);

    const registered = [];
    const callLog = [];
    const sideEffects = [];
    let allowExecute = true;

    const adapter = createBiliAdapter({
      plugins: {
        [spec.key]({ register, service }) {
          return loaded.install({
            register(def, fn) {
              registered.push({ def, fn });
              register(def, fn);
            },
            service,
          });
        },
      },
      services: { [spec.key]: createOfflineDomainService(spec.key, callLog, sideEffects) },
      policy: (ctx) => (ctx.phase === 'execute' ? allowExecute : true),
    });

    assert.ok(registered.length >= 1, `${spec.key} plugin must register at least 1 tool`);
    for (const { def } of registered) {
      assert.ok(def.name.startsWith(`bili.${spec.key}_`), `tool ${def.name} must use prefix bili.${spec.key}_`);
      assert.ok(spec.allowedEffects.includes(def.effect), `tool ${def.name} effect ${def.effect} not allowed for ${spec.key}`);
      assert.ok(def.scenes.every((s) => spec.scenes.includes(s)), `tool ${def.name} scenes out of bounds`);
    }

    // Verify scene discovery & read-only enforcement on every allowed scene
    for (const scene of spec.scenes) {
      const turn = adapter.start(makeSceneEvent(scene, `real-${spec.key}-${scene}`), {
        turnId: `turn-real-${spec.key}-${scene}`,
        scene,
      });
      const dir = turn.snapshot().directory;
      const expectedReadNames = registered
        .filter(({ def }) => def.effect === 'read' && def.scenes.includes(scene))
        .map(({ def }) => def.name)
        .sort();
      const blockedNonReadNames = registered
        .filter(({ def }) => def.effect !== 'read' && def.scenes.includes(scene))
        .map(({ def }) => def.name);

      assert.deepEqual([...dir].sort(), expectedReadNames, `directory for ${spec.key}/${scene} must expose only read tools`);
      for (const blocked of blockedNonReadNames) {
        assert.throws(() => turn.whale_open([blocked]), { code: 'forbidden' }, `non-read tool ${blocked} must stay blocked`);
      }
      turn.close();
    }

    // Verify minimal tool can be opened, denied with zero service calls, then invoked with empty args
    const invokeTurn = adapter.start(makeSceneEvent(spec.minimalScene, `real-invoke-${spec.key}`), {
      turnId: `turn-invoke-${spec.key}`,
      scene: spec.minimalScene,
    });
    assert.ok(
      invokeTurn.snapshot().directory.includes(spec.minimalTool),
      `${spec.key} must expose minimal read tool ${spec.minimalTool} in scene ${spec.minimalScene}`,
    );

    // Execute-phase denial must NOT reach the mock service
    allowExecute = false;
    invokeTurn.whale_open([spec.minimalTool]);
    await assert.rejects(
      invokeTurn.call({ version: 1, id: `act-deny-${spec.key}`, name: spec.minimalTool, args: {} }),
      { code: 'forbidden' },
    );
    assert.equal(callLog.length, 0, `${spec.minimalTool} must make zero service calls when execute policy denies`);

    // Re-open with execute allowed and invoke with empty args
    allowExecute = true;
    invokeTurn.whale_open([spec.minimalTool]);
    assert.equal(invokeTurn.snapshot().tools.some((tool) => tool.name === spec.minimalTool), true);
    const result = await invokeTurn.call({
      version: 1,
      id: `act-min-${spec.key}`,
      name: spec.minimalTool,
      args: {},
    });
    assert.notEqual(result, undefined, `${spec.minimalTool} must return a defined result`);
    assert.ok(
      callLog.some((entry) => entry.domain === spec.key && entry.op === spec.minimalServiceOp),
      `${spec.minimalTool} must invoke service.${spec.minimalServiceOp} (observed: ${JSON.stringify(callLog)})`,
    );
    assert.equal(sideEffects.length, 0, `${spec.key} read invocation must not trigger write side effects`);
    invokeTurn.close();

    // Policy deny at list/open hides all tools and triggers zero service calls
    const denyCalls = [];
    const denySideEffects = [];
    const denyAdapter = createBiliAdapter({
      plugins: { [spec.key]: loaded.install },
      services: { [spec.key]: createOfflineDomainService(spec.key, denyCalls, denySideEffects) },
      policy: () => false,
    });
    for (const scene of spec.scenes) {
      const turn = denyAdapter.start(makeSceneEvent(scene, `deny-${spec.key}-${scene}`), {
        turnId: `turn-deny-${spec.key}-${scene}`,
        scene,
      });
      assert.deepEqual(turn.snapshot().directory, []);
      assert.throws(() => turn.whale_open([spec.minimalTool]), { code: 'forbidden' });
      turn.close();
    }
    assert.equal(denyCalls.length, 0);
    assert.equal(denySideEffects.length, 0);

    adapter.dispose();
    denyAdapter.dispose();
    net.assertNoNetwork();
  });
}

test('real plugin invalid config rejection: social rejects non-numeric quietAfterDays', async (t) => {
  const loaded = await loadPluginIfPresent('modules/bili-adapter/social/index.mjs');
  if (!loaded) {
    handleMissingPlugin(t, 'real plugin modules/bili-adapter/social/index.mjs not merged into this branch yet');
    return;
  }

  const net = withNetworkGuard(t);
  const badService = createOfflineDomainService('social', [], [], {
    quietAfterDays: async () => ({}),
  });
  assert.throws(
    () => createBiliAdapter({
      plugins: { social: loaded.install },
      services: { social: badService },
      policy: () => true,
    }),
    { code: 'invalid_quiet_days' },
  );
  net.assertNoNetwork();
});

test('real 3-plugin combined offline integration: scene isolation, minimal-tool calls, and read-only enforcement', async (t) => {
  const loaded = {};
  const missing = [];
  for (const spec of PLUGIN_SPECS) {
    const mod = await loadPluginIfPresent(spec.entry);
    if (!mod) missing.push(spec.entry);
    else loaded[spec.key] = mod;
  }
  if (missing.length > 0) {
    handleMissingPlugin(t, `waiting for merged real plugins: ${missing.join(', ')}`);
    return;
  }

  const net = withNetworkGuard(t);
  const callLog = [];
  const sideEffects = [];
  const adapter = createBiliAdapter({
    plugins: {
      dm: loaded.dm.install,
      browse: loaded.browse.install,
      social: loaded.social.install,
    },
    services: {
      dm: createOfflineDomainService('dm', callLog, sideEffects),
      browse: createOfflineDomainService('browse', callLog, sideEffects),
      social: createOfflineDomainService('social', callLog, sideEffects),
    },
    policy: () => true,
  });

  const checks = [
    { scene: 'dm', prefix: 'bili.dm_', minTool: 'bili.dm_recent', domain: 'dm', op: 'recent' },
    { scene: 'browse', prefix: 'bili.browse_', minTool: 'bili.browse_feed', domain: 'browse', op: 'feed' },
    { scene: 'watch', prefix: 'bili.browse_', minTool: null, domain: 'browse', op: null },
    { scene: 'social', prefix: 'bili.social_', minTool: 'bili.social_notifications', domain: 'social', op: 'notifications' },
  ];

  for (const { scene, prefix, minTool, domain, op } of checks) {
    const turn = adapter.start(makeSceneEvent(scene, `comb-${scene}`), { turnId: `comb-${scene}`, scene });
    const dir = turn.snapshot().directory;
    assert.ok(dir.length > 0, `scene ${scene} must expose at least one read tool`);
    for (const name of dir) {
      assert.ok(name.startsWith(prefix), `scene ${scene} leaked foreign tool ${name}`);
    }
    if (minTool) {
      assert.ok(dir.includes(minTool), `scene ${scene} missing minimal tool ${minTool}`);
      turn.whale_open([minTool]);
      const res = await turn.call({ version: 1, id: `comb-act-${scene}`, name: minTool, args: {} });
      assert.notEqual(res, undefined);
      assert.ok(
        callLog.some((entry) => entry.domain === domain && entry.op === op),
        `combined call to ${minTool} must reach ${domain}.${op}`,
      );
    }
    turn.close();
  }

  assert.equal(sideEffects.length, 0);
  adapter.dispose();
  net.assertNoNetwork();
});
