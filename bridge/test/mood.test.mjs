import test from 'node:test';
import assert from 'node:assert/strict';
import {
  growthEfficiency,
  applyDelta,
  naturalDecay,
  quantize,
  circadianFatigueBaseline,
  repetitionDamping,
  renderMoodContext,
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

test('naturalDecay: bidirectional regression toward baseline without overshoot', () => {
  assert.equal(naturalDecay(78, 15), 74); // ceil(3.9)=4 → 74
  assert.equal(naturalDecay(100, 0), 95); // ceil(5)=5 → 95
  assert.equal(naturalDecay(10, 15), 11); // 低于基线朝 15 回补
  assert.equal(naturalDecay(44, 45), 45); // 不越过基线
  assert.equal(naturalDecay(15, 15), 15);
});

test('quantize: round to 2 decimals then ceil to integer', () => {
  assert.equal(quantize(78.34), 79);
  assert.equal(quantize(30.5), 31);
  assert.equal(quantize(30.0), 30);
});

test('circadianFatigueBaseline and repetitionDamping behave naturally', () => {
  // 2026-12-18 03:00 CST = 2026-12-17 19:00 UTC
  const am3 = Date.UTC(2026, 11, 17, 19, 0, 0);
  // 2026-12-18 15:00 CST = 2026-12-18 07:00 UTC
  const pm3 = Date.UTC(2026, 11, 18, 7, 0, 0);
  assert.equal(circadianFatigueBaseline(am3, 20), 45);
  assert.equal(circadianFatigueBaseline(pm3, 20), 20);

  assert.equal(repetitionDamping(0), 1.0);
  assert.equal(repetitionDamping(1), 0.65);
  assert.equal(repetitionDamping(2), 0.35);
  assert.equal(repetitionDamping(4), 0.15);
});

test('MoodStore: activation topSlots beats calm=50, coupling dampens conflicts, time-aware decayExcess works', () => {
  const store = new MoodStore(':memory:');
  const t0 = 1_700_000_000_000;

  // angry=35 (activation +30) 应排在 calm=50 (activation 0) 前面
  store.applyDelta('global', 'angry', 30, { reason: '被挑衅', source: 'judge', now: t0 });
  const slots = store.topSlots('global', EMOTIONS, 3);
  assert.equal(slots[0].dim, 'angry');
  assert.equal(slots[0].activation, 30);

  // happy 大涨通过耦合压低 angry/gloomy，且不超过各自基线
  store.applyDelta('global', 'happy', 30, { reason: '被夸奖', source: 'judge', now: t0 + 1000 });
  store.applyCoupling('global', 'happy', 30, { now: t0 + 1000 });
  const afterAngry = Number(store.get('global', 'angry').value);
  assert.ok(afterAngry < 35 && afterAngry >= BASELINES.angry);

  // 2 分钟短间隔对开心做轻量衰减，保留 > 90% 超额激活
  store.decayExcess('global', ['happy'], { now: t0 + 121_000 });
  const happyFast = Number(store.get('global', 'happy').value);
  assert.ok(happyFast > 57);

  // 2 小时静默后再次衰减，大幅回落
  store.decayExcess('global', ['happy'], { now: t0 + 7_321_000 });
  const happySlow = Number(store.get('global', 'happy').value);
  assert.ok(happySlow < happyFast - 5);

  // 满溢冷却 + recentBoosts 计数
  assert.equal(store.recentBoosts('global', 'happy', 1_800_000, t0 + 2000), 1);
  assert.equal(store.recordOverflow({ scope: 'global', dim: 'happy', kind: 'emotion', peak: 95, cooldownMs: 3600_000, now: t0 }), true);
  assert.equal(store.recordOverflow({ scope: 'global', dim: 'happy', kind: 'emotion', peak: 96, cooldownMs: 3600_000, now: t0 + 1000 }), false);

  store.close();
});

test('renderMoodContext outputs natural human phrasing without raw numbers, dictionary labels, or judge meta-speak', () => {
  const calmText = renderMoodContext({
    slots: [{ dim: 'calm', value: 50, baseline: 50 }],
  });
  assert.match(calmText, /平常心/);
  assert.doesNotMatch(calmText, /\d/);

  // 单维度傲娇：明确包含「不是真板脸抗拒」软底色，不泄漏判定原因黑话
  const tsunText = renderMoodContext({
    peerSlots: [{ dim: 'tsundere', value: 30, baseline: 15 }],
    peerReasons: { tsundere: { reason: '内省里别扭嘴硬，傲娇略升' } },
  });
  assert.match(tsunText, /不是真板脸抗拒/);
  assert.doesNotMatch(tsunText, /内省里别扭嘴硬|傲娇略升/);

  // 双维度合成：傲娇 + 开心同时在线
  const blendHappy = renderMoodContext({
    peerSlots: [
      { dim: 'tsundere', value: 36, baseline: 15 },
      { dim: 'happy', value: 44, baseline: 30 },
    ],
  });
  assert.match(blendHappy, /表面上有点嘴硬别扭/);
  assert.match(blendHappy, /带着点笑意/);

  // 双维度合成：傲娇 + 委屈同时在线
  const blendWronged = renderMoodContext({
    peerSlots: [
      { dim: 'tsundere', value: 38, baseline: 15 },
      { dim: 'wronged', value: 24, baseline: 10 },
    ],
  });
  assert.match(blendWronged, /收着点刺/);

  const ownerText = renderMoodContext({
    slots: [{ dim: 'angry', value: 42, baseline: 5 }],
    peerSlots: [{ dim: 'happy', value: 60, baseline: 30 }],
    peerReasons: { happy: { reason: '被耐心安慰了' } },
    reasons: { angry: { reason: '刚才群里有人抬杠' } },
    drives: { fatigue: 55, guard: 70, desire: 30 },
    residuals: { afterglow: 10 },
    isOwner: true,
  });
  assert.match(ownerText, /对当前这位：心里挺轻松开心.*（因为被耐心安慰了）/);
  assert.doesNotMatch(ownerText, /刚才群里有人抬杠/);
  assert.match(ownerText, /见到熟悉的人会放松些/);
  assert.match(ownerText, /有点犯困/);
  assert.match(ownerText, /有点想粘着被哄一下/);
  assert.match(ownerText, /余温/);
  assert.doesNotMatch(ownerText, /对这边还有点防备/); // 主人不注入防备
  assert.doesNotMatch(ownerText, /主导：|＝|\d/);
});

test('applyCoupling protects positive baseline floor and getLastJudgeReasons isolates by sourceChat', () => {
  const store = new MoodStore(':memory:');
  const t0 = 1_700_000_000_000;
  // happy 基线 30，floorRatio=0.5 -> 下限 15，不被 angry 压到 0
  store.setValue('global', 'happy', 18);
  store.applyCoupling('global', 'angry', 50, { now: t0, floorRatio: 0.5, sourceChat: 'group:1' });
  assert.equal(Number(store.get('global', 'happy').value), 15);

  store.applyDelta('peer:100', 'happy', 10, { reason: '对对方:私聊秘密开心', source: 'judge', sourceChat: 'private:100', now: t0 });
  assert.equal(Boolean(store.getLastJudgeReasons('peer:100', ['happy'], 3600_000, { sourceChat: 'private:100', now: t0 }).happy), true);
  assert.equal(Boolean(store.getLastJudgeReasons('peer:100', ['happy'], 3600_000, { sourceChat: 'group:1', now: t0 }).happy), false);
  store.close();
});
