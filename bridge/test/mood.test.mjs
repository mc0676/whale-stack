import test from 'node:test';
import assert from 'node:assert/strict';
import {
  growthEfficiency,
  applyDelta,
  naturalDecay,
  quantize,
  EMOTIONS,
  BASELINES,
  MoodStore,
} from '../src/mood.mjs';

test('growthEfficiency: 80→50%, 99→1%, linear between, 100→0', () => {
  assert.equal(growthEfficiency(0), 1.0);
  assert.equal(growthEfficiency(79), 1.0);
  assert.equal(growthEfficiency(80), 0.5);
  assert.ok(Math.abs(growthEfficiency(99) - 0.01) < 1e-9);
  assert.equal(growthEfficiency(100), 0);
  assert.ok(Math.abs(growthEfficiency(90) - 0.2421) < 0.001);
});

test('applyDelta: growth follows efficiency (80→81 needs 2, 99→100 needs 100), decrease full', () => {
  assert.equal(applyDelta(80, 2), 81);
  assert.equal(applyDelta(99, 100), 100);
  assert.equal(applyDelta(50, -20), 30);
  assert.equal(applyDelta(99, 100, 100), 100);
  assert.equal(applyDelta(10, 100, 50), 50); // 不越过 ceiling
});

test('naturalDecay: ceil(cur×5%) toward baseline, no overshoot below baseline', () => {
  assert.equal(naturalDecay(78, 15), 74); // ceil(3.9)=4 → 74
  assert.equal(naturalDecay(100, 0), 95); // ceil(5)=5 → 95
  assert.equal(naturalDecay(10, 15), 10); // 低于基线不动
});

test('quantize: round to 2 decimals then ceil to integer', () => {
  assert.equal(quantize(78.34), 79);
  assert.equal(quantize(30.5), 31);
  assert.equal(quantize(30.0), 30);
});

test('MoodStore: seed baselines, applyDelta, setValue, topSlots, overflow cooldown', () => {
  const store = new MoodStore(':memory:');

  // 基线种子
  assert.equal(Number(store.get('global', 'calm').value), BASELINES.calm);
  assert.equal(Number(store.get('global', 'happy').value), BASELINES.happy);
  assert.equal(Number(store.get('global', 'angry').value), BASELINES.angry);

  // applyDelta 走效率曲线：happy 30 + 30 = 60（<80 全额）
  assert.equal(store.applyDelta('global', 'happy', 30), 60);

  // setValue 极端事件抬到 90
  assert.equal(store.setValue('global', 'excited', 90), 90);

  // topSlots：excited(90) 主导（setValue 抬到 90），happy(60) 次之
  const slots = store.topSlots('global', EMOTIONS, 3);
  assert.equal(slots[0].dim, 'excited');
  assert.equal(slots[0].value, 90);
  assert.equal(slots[1].dim, 'happy');
  assert.equal(slots[1].value, 60);

  // 满溢冷却：同 dim 冷却内不重复记录
  const now = Date.now();
  assert.equal(store.recordOverflow({ scope: 'global', dim: 'happy', kind: 'emotion', peak: 95, cooldownMs: 3600_000, now }), true);
  assert.equal(store.recordOverflow({ scope: 'global', dim: 'happy', kind: 'emotion', peak: 96, cooldownMs: 3600_000, now: now + 1000 }), false);

  store.close();
});
