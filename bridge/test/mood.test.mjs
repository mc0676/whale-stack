import test from 'node:test';
import assert from 'node:assert/strict';
import {
  growthEfficiency,
  applyDelta,
  naturalDecay,
  quantize,
  circadianFatigueBaseline,
  fatigueTickNext,
  repetitionDamping,
  renderMoodContext,
  EMOTIONS,
  BASELINES,
  BOND_AFTERMATH,
  MoodStore,
} from '../src/mood.mjs';
import { Control } from '../src/control.mjs';
import { WhaleBridge } from '../src/bridge.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';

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

test('peer emotion overflow triggers at 82 after 2 consecutive turns and resets on drop', () => {
  const store = new MoodStore(':memory:');
  const dims = [
    { id: 'happy', name: '开心', description: '开心余韵', template: 'A1', baseline: 30, speed: 1, threshold: 90 },
  ];
  store.defs = Object.fromEntries(dims.map((d) => [d.id, d]));
  const inbox = [];
  const bridge = {
    now: () => 1_700_000_000_000,
    cfg: { behavior: { mood: DEFAULT_CONFIG.behavior.mood } },
    mood: store,
    emotionOverflowCount: new Map(),
    control: { ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id) },
    logger: { info() {}, warn() {} },
    writeOverflowToInbox(entry) { inbox.push(entry); },
  };

  store.setValue('peer:10001', 'happy', 82);
  WhaleBridge.prototype.checkEmotionOverflow.call(bridge, 'peer:10001', 'private:10001', 1_700_000_000_000);
  assert.equal(store.getRecentOverflows('peer:10001', 3, 1_700_000_000_000).length, 0);

  // Drop below 82 resets consecutive counter
  store.setValue('peer:10001', 'happy', 80);
  WhaleBridge.prototype.checkEmotionOverflow.call(bridge, 'peer:10001', 'private:10001', 1_700_000_010_000);
  store.setValue('peer:10001', 'happy', 83);
  WhaleBridge.prototype.checkEmotionOverflow.call(bridge, 'peer:10001', 'private:10001', 1_700_000_020_000);
  assert.equal(store.getRecentOverflows('peer:10001', 3, 1_700_000_020_000).length, 0);

  // Second consecutive turn >= 82 triggers overflow
  store.setValue('peer:10001', 'happy', 84);
  WhaleBridge.prototype.checkEmotionOverflow.call(bridge, 'peer:10001', 'private:10001', 1_700_000_030_000);
  const ov = store.getRecentOverflows('peer:10001', 3, 1_700_000_030_000);
  assert.equal(ov.length, 1);
  assert.equal(ov[0].kind, 'emotion');
  assert.equal(ov[0].dim, 'happy');
  assert.equal(inbox.length, 1);
  store.close();
});

test('bond overflow triggers at >=95 in owner private chat, rebounds to 80 with 24h cooldown, and ignores groups', () => {
  const store = new MoodStore(':memory:');
  const dims = [
    { id: 'companionship', name: '陪伴满足度', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
    { id: 'intimacy', name: '亲密', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
  ];
  store.defs = Object.fromEntries(dims.map((d) => [d.id, d]));
  const inbox = [];
  const t0 = 1_700_000_000_000;
  const bridge = {
    now: () => t0,
    cfg: { behavior: { mood: DEFAULT_CONFIG.behavior.mood } },
    mood: store,
    control: { ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id) },
    logger: { info() {}, warn() {} },
    writeBondOverflowToInbox(entry) { inbox.push(entry); },
  };

  store.setValue('bond:100000001', 'companionship', 99.1);
  // Group chat must NOT trigger bond overflow
  WhaleBridge.prototype.checkBondOverflow.call(bridge, 'bond:100000001', '100000001', 'group:200000001', t0);
  assert.equal(Number(store.get('bond:100000001', 'companionship').value), 99.1);
  assert.equal(store.getRecentOverflows('bond:100000001', 3, t0).length, 0);

  // Owner private chat triggers overflow + rebound to 80
  WhaleBridge.prototype.checkBondOverflow.call(bridge, 'bond:100000001', '100000001', 'private:100000001', t0);
  assert.equal(Number(store.get('bond:100000001', 'companionship').value), 80);
  const ov = store.getRecentOverflows('bond:100000001', 3, t0);
  assert.equal(ov.length, 1);
  assert.equal(ov[0].kind, 'bond');
  assert.equal(inbox.length, 1);
  const ledger = store.getLedger('bond:100000001', 5);
  assert.equal(ledger[0].source, 'bond_overflow_rebound');
  assert.equal(ledger[0].after, 80);

  // Cooldown blocks second trigger within 24h
  store.setValue('bond:100000001', 'companionship', 96);
  WhaleBridge.prototype.checkBondOverflow.call(bridge, 'bond:100000001', '100000001', 'private:100000001', t0 + 3600_000);
  assert.equal(Number(store.get('bond:100000001', 'companionship').value), 96);
  store.close();
});

test('renderMoodContext renders bond resonance only for owner without digits', () => {
  const bondOv = [{ dim: 'companionship', kind: 'bond', aftermath: BOND_AFTERMATH.companionship }];
  const ownerText = renderMoodContext({
    slots: [{ dim: 'calm', value: 50, baseline: 50 }],
    overflows: bondOv,
    isOwner: true,
  });
  assert.match(ownerText, /\[羁绊共鸣\]/);
  assert.match(ownerText, /陪伴满足度/);
  assert.doesNotMatch(ownerText, /\d/);

  const guestText = renderMoodContext({
    slots: [{ dim: 'calm', value: 50, baseline: 50 }],
    overflows: bondOv,
    isOwner: false,
  });
  assert.match(guestText, /平常心/);
  assert.doesNotMatch(guestText, /羁绊共鸣/);
});

test('light happy boosts afterglow when happy>=55 and owner attachment when companionship>=60', async () => {
  const store = new MoodStore(':memory:');
  const dims = [
    { id: 'calm', name: '平静', description: '', template: 'A1', baseline: 50, speed: 1, threshold: 90 },
    { id: 'happy', name: '开心', description: '', template: 'A1', baseline: 30, speed: 1, threshold: 90 },
    { id: 'afterglow', name: '余温', description: '', template: 'D1', baseline: 0, speed: 1, threshold: 90 },
    { id: 'companionship', name: '陪伴满足度', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
    { id: 'attachment', name: '依恋', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
  ];
  store.defs = Object.fromEntries(dims.map((d) => [d.id, d]));
  const t0 = 1_700_000_000_000;
  store.setValue('peer:100000001', 'happy', 58);
  store.setValue('bond:100000001', 'companionship', 65);

  const bridge = {
    now: () => t0,
    cfg: { behavior: { adminUsers: ['100000001'], mood: DEFAULT_CONFIG.behavior.mood } },
    lastInboundByChat: new Map([
      ['private:100000001', { userId: '100000001', nick: 'Owner', isAdmin: true, text: '搞定啦', ts: t0 }],
    ]),
    lastBotReplyAt: new Map(),
    control: { recent: new Map(), saveTurn() {}, version: 0, dims, ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id) },
    mood: store,
    emotionOverflowCount: new Map(),
    storage: { getHistory: () => [], recordJudgeLog() {} },
    resolveMoodActor: WhaleBridge.prototype.resolveMoodActor,
    checkEmotionOverflow() {},
    checkBondOverflow() {},
    async runLlm() {
      return { ok: true, json: { changes: [{ dim: 'happy', direction: 1, level: 'light' }], event: '顺利搞定' } };
    },
    logger: { debug() {}, warn(m) { assert.fail(m); } },
  };

  await WhaleBridge.prototype.judgeMood.call(bridge, {
    chatId: 'private:100000001', replyText: '好耶', introspect: '挺开心',
  });
  assert.equal(Number(store.get('global', 'afterglow').value), 2.5);
  assert.equal(Number(store.get('bond:100000001', 'attachment').value), 0.5);

  // Second light happy within 60m adds afterglow (now 5.0 >= threshold 5), attachment stays cooled at 0.5
  bridge.now = () => t0 + 60_000;
  await WhaleBridge.prototype.judgeMood.call(bridge, {
    chatId: 'private:100000001', replyText: '不错', introspect: '又顺利一步',
  });
  assert.equal(Number(store.get('global', 'afterglow').value), 5);
  assert.equal(Number(store.get('bond:100000001', 'attachment').value), 0.5);
  const rendered = renderMoodContext({
    slots: [{ dim: 'calm', value: 50, baseline: 50 }],
    residuals: { afterglow: Number(store.get('global', 'afterglow').value) },
    isOwner: true,
  });
  assert.match(rendered, /余温/);
  store.close();
});

test('fatigueTickNext and Control.tick implement idle (-10/h) and undisturbed night-sleep (-22/h) recovery', () => {
  // 2026-12-29 15:00 CST = 07:00 UTC
  const dayMs = Date.UTC(2026, 11, 29, 7, 0, 0);
  // 2026-12-29 22:30 CST = 14:30 UTC
  const eveMs = Date.UTC(2026, 11, 29, 14, 30, 0);
  // 2026-12-30 03:00 CST = 2026-12-29 19:00 UTC
  const nightMs = Date.UTC(2026, 11, 29, 19, 0, 0);

  // Daytime idle (>=15m): -10/h down to baseline 20
  assert.deepEqual(fatigueTickNext({ value: 62, baseline: 20, speed: 1, now: dayMs, lastActiveAt: dayMs - 20 * 60_000 }), { next: 52, reason: '静默恢复' });
  assert.deepEqual(fatigueTickNext({ value: 25, baseline: 20, speed: 1, now: dayMs, lastActiveAt: dayMs - 20 * 60_000 }), { next: 20, reason: '静默恢复' });
  // Evening idle: stops at evening baseline 32
  assert.deepEqual(fatigueTickNext({ value: 38, baseline: 20, speed: 1, now: eveMs, lastActiveAt: eveMs - 20 * 60_000 }), { next: 32, reason: '静默恢复' });
  // Active chat (<15m): gentle 5% decay
  assert.deepEqual(fatigueTickNext({ value: 62, baseline: 20, speed: 1, now: dayMs, lastActiveAt: dayMs - 5 * 60_000 }), { next: 58, reason: '定时变化' });
  // Undisturbed night sleep (01:30-07:30 CST, idle >=30m): -22/h down to daytime baseline 20 (never pulled up to 45)
  assert.deepEqual(fatigueTickNext({ value: 62, baseline: 20, speed: 1, now: nightMs, lastActiveAt: nightMs - 45 * 60_000 }), { next: 40, reason: '夜间休眠恢复' });
  assert.deepEqual(fatigueTickNext({ value: 30, baseline: 20, speed: 1, now: nightMs, lastActiveAt: nightMs - 60 * 60_000 }), { next: 20, reason: '夜间休眠恢复' });
  // Active late-night chat (<15m idle): no sleep drop, respects 45 baseline
  assert.deepEqual(fatigueTickNext({ value: 62, baseline: 20, speed: 1, now: nightMs, lastActiveAt: nightMs - 5 * 60_000 }), { next: 58, reason: '定时变化' });
  assert.deepEqual(fatigueTickNext({ value: 35, baseline: 20, speed: 1, now: nightMs, lastActiveAt: nightMs - 5 * 60_000 }), { next: 37, reason: '定时变化' });

  // Integration with Control.tick
  const store = new MoodStore(':memory:');
  store.setValue('global', 'fatigue', 62);
  const ctrl = new Control({
    storage: { db: null },
    runtimePaths: {},
    mood: store,
    lastBotReplyAt: new Map([['private:1', dayMs - 20 * 60_000]]),
    cfg: { storage: { dbPath: ':memory:' }, behavior: { scenes: {}, commands: {}, trigger: {} } },
  });
  ctrl.tick(dayMs);
  assert.equal(Number(store.get('global', 'fatigue').value), 52);
  assert.equal(store.getLedger('global', 1)[0].reason, '静默恢复');

  ctrl.b.lastBotReplyAt.set('private:1', nightMs - 45 * 60_000);
  ctrl.tick(nightMs);
  assert.equal(Number(store.get('global', 'fatigue').value), 30);
  assert.equal(store.getLedger('global', 1)[0].reason, '夜间休眠恢复');
  store.close();
});
