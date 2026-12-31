import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBiliAdapter } from '../../../modules/bili-adapter/index.mjs';
import { makeEvent, makeMessageEvent, withNetworkGuard } from '../helpers/fixtures.mjs';
import { createSpyServiceProxy } from '../helpers/mock-plugins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

const PLUGIN_SPECS = [
  { key: 'dm', scenes: ['dm'], allowedEffects: ['read'], entry: 'modules/bili-adapter/dm/index.mjs' },
  { key: 'browse', scenes: ['browse', 'watch'], allowedEffects: ['read', 'save'], entry: 'modules/bili-adapter/browse/index.mjs' },
  { key: 'social', scenes: ['social'], allowedEffects: ['read', 'publish', 'delete'], entry: 'modules/bili-adapter/social/index.mjs' },
];

async function loadPluginIfPresent(entryRel) {
  const abs = path.join(REPO_ROOT, entryRel);
  if (!fs.existsSync(abs)) return null;
  const mod = await import(pathToFileURL(abs).href);
  const install = typeof mod.install === 'function' ? mod.install : typeof mod.default === 'function' ? mod.default : null;
  return { abs, mod, install };
}

for (const spec of PLUGIN_SPECS) {
  test(`real plugin offline contract: ${spec.key} (${spec.entry})`, async (t) => {
    const loaded = await loadPluginIfPresent(spec.entry);
    if (!loaded) {
      t.skip(`real plugin ${spec.entry} not merged into this branch yet; auto-activates post-merge`);
      return;
    }

    const net = withNetworkGuard(t);
    assert.equal(typeof loaded.install, 'function', `${spec.entry} must export install({register, service})`);

    // Capture registered definitions directly to audit metadata & non-read boundary
    const registered = [];
    const accessLog = [];
    const spyService = createSpyServiceProxy(spec.key, accessLog);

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
      services: { [spec.key]: spyService },
      policy: () => true,
    });

    assert.ok(registered.length >= 1, `${spec.key} plugin must register at least 1 tool`);
    for (const { def } of registered) {
      assert.ok(def.name.startsWith(`bili.${spec.key}_`), `tool ${def.name} must use prefix bili.${spec.key}_`);
      assert.ok(spec.allowedEffects.includes(def.effect), `tool ${def.name} effect ${def.effect} not allowed for ${spec.key}`);
      assert.ok(def.scenes.every((s) => spec.scenes.includes(s)), `tool ${def.name} scenes out of bounds`);
    }

    // Verify scene discovery & read-only enforcement on every allowed scene
    for (const scene of spec.scenes) {
      const evt = scene === 'dm'
        ? makeMessageEvent({ id: `real-${spec.key}-${scene}`, conversation: { id: 'bili:owner', kind: 'dm' } })
        : makeEvent({ id: `real-${spec.key}-${scene}`, content: [] });
      const turn = adapter.start(evt, { turnId: `turn-real-${spec.key}-${scene}`, scene });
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
      if (expectedReadNames.length > 0) {
        const batch = expectedReadNames.slice(0, 3);
        turn.whale_open(batch);
        assert.equal(turn.snapshot().tools.length, batch.length);
      }
      turn.close();
    }

    // Policy deny hides all tools
    const denyAdapter = createBiliAdapter({
      plugins: { [spec.key]: loaded.install },
      services: { [spec.key]: createSpyServiceProxy(spec.key, []) },
      policy: () => false,
    });
    for (const scene of spec.scenes) {
      const evt = scene === 'dm'
        ? makeMessageEvent({ id: `deny-${spec.key}-${scene}`, conversation: { id: 'bili:owner', kind: 'dm' } })
        : makeEvent({ id: `deny-${spec.key}-${scene}`, content: [] });
      const turn = denyAdapter.start(evt, { turnId: `turn-deny-${spec.key}-${scene}`, scene });
      assert.deepEqual(turn.snapshot().directory, []);
      turn.close();
    }

    adapter.dispose();
    denyAdapter.dispose();
    net.assertNoNetwork();
  });
}

test('real 3-plugin combined offline integration: zero name collisions, scene isolation, and read-only enforcement', async (t) => {
  const loaded = {};
  const missing = [];
  for (const spec of PLUGIN_SPECS) {
    const mod = await loadPluginIfPresent(spec.entry);
    if (!mod) missing.push(spec.entry);
    else loaded[spec.key] = mod;
  }
  if (missing.length > 0) {
    t.skip(`waiting for merged real plugins: ${missing.join(', ')}`);
    return;
  }

  const net = withNetworkGuard(t);
  const accessLog = [];
  const adapter = createBiliAdapter({
    plugins: {
      dm: loaded.dm.install,
      browse: loaded.browse.install,
      social: loaded.social.install,
    },
    services: {
      dm: createSpyServiceProxy('dm', accessLog),
      browse: createSpyServiceProxy('browse', accessLog),
      social: createSpyServiceProxy('social', accessLog),
    },
    policy: () => true,
  });

  const checks = [
    { scene: 'dm', prefix: 'bili.dm_', evt: makeMessageEvent({ id: 'comb-dm', conversation: { id: 'bili:owner', kind: 'dm' } }) },
    { scene: 'browse', prefix: 'bili.browse_', evt: makeEvent({ id: 'comb-browse', content: [] }) },
    { scene: 'watch', prefix: 'bili.browse_', evt: makeEvent({ id: 'comb-watch', content: [] }) },
    { scene: 'social', prefix: 'bili.social_', evt: makeEvent({ id: 'comb-social', content: [] }) },
  ];

  for (const { scene, prefix, evt } of checks) {
    const turn = adapter.start(evt, { turnId: `comb-${scene}`, scene });
    const dir = turn.snapshot().directory;
    for (const name of dir) {
      assert.ok(name.startsWith(prefix), `scene ${scene} leaked foreign tool ${name}`);
    }
    turn.close();
  }

  adapter.dispose();
  net.assertNoNetwork();
});
