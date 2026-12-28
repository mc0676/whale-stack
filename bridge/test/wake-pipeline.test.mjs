import test from 'node:test';
import assert from 'node:assert/strict';
import { SmallLlmClient } from '../src/small-llm.mjs';
import { Attention } from '../src/attention.mjs';
import {
  WakePipeline,
  classifyWakeTier,
  parseWakeGateDecision,
  computeEffectiveGateThresholds,
} from '../src/wake-pipeline.mjs';

function makeMsg(mid, uid, text, { atBot = false, replyId = null, nick = 'u' } = {}) {
  const segs = [];
  if (atBot) segs.push({ type: 'at', data: { qq: '999' } });
  if (replyId) segs.push({ type: 'reply', data: { id: String(replyId) } });
  segs.push({ type: 'text', data: { text } });
  return { message_id: String(mid), user_id: String(uid), sender: { nickname: nick }, message: segs, raw_message: text };
}

test('helper classifiers and mood/window threshold modulation work as designed', () => {
  assert.equal(classifyWakeTier({ triggered: true, reason: 'at' }), 'L1');
  assert.equal(classifyWakeTier({ triggered: true, reason: 'reply_bot' }), 'L1');
  assert.equal(classifyWakeTier({ triggered: true, reason: 'keyword:洄' }), 'L2');
  assert.equal(classifyWakeTier({ triggered: true, reason: 'random_poke' }), 'L3');
  assert.equal(classifyWakeTier({ triggered: false }), 'none');

  assert.deepEqual(
    parseWakeGateDecision({ content: 'prefix {"speak":true,"reason":"topic","targetMid":"42","confidence":0.9} trailing' }),
    { speak: true, score: null, reason: 'topic', confidence: 0.9, targetMid: '42' }
  );

  assert.deepEqual(
    parseWakeGateDecision({ json: { score: 7, speak: false, reason: 'owner_context', targetMid: '88' } }),
    { speak: false, score: 7, reason: 'owner_context', confidence: 0.7, targetMid: '88' }
  );

  const pCheck = new WakePipeline()._buildPrompt({
    chatId: 'group:1',
    history: [{ messageId: '1', userId: '10', nick: 'Owner', isAdmin: true, text: 'hi' }],
    batch: [{ messageId: '1' }],
    gateCfg: { contextLimit: 12, maxContextChars: 1200 },
    moodHint: 'neutral',
    topics: ['红石', '梗图'],
  });
  assert.equal(pCheck.includes('(主人)'), true);
  assert.equal(pCheck.includes('关注话题=红石、梗图'), true);
  assert.equal(pCheck.includes('"confidence":0.2'), false);

  const base = { cooldownMs: 90_000, minMessages: 4 };
  assert.deepEqual(computeEffectiveGateThresholds(base, { moodHint: 'neutral', windowFactor: 1 }), { cooldownMs: 90_000, minMessages: 4 });
  assert.deepEqual(computeEffectiveGateThresholds(base, { moodHint: 'tighten', windowFactor: 1 }), { cooldownMs: 135_000, minMessages: 6 });
  assert.deepEqual(computeEffectiveGateThresholds(base, { moodHint: 'relax', windowFactor: 1 }), { cooldownMs: 67_500, minMessages: 4 });
  assert.deepEqual(computeEffectiveGateThresholds(base, { moodHint: 'neutral', windowFactor: 0.5 }), { cooldownMs: 135_000, minMessages: 4 });
});

test('WakePipeline keeps L1/L2 immediate, runs L2 shadow non-blocking, and tracks core outcomes', async () => {
  const now = 1_000_000;
  let resolveShadow;
  const shadowGate = new Promise((res) => { resolveShadow = res; });
  const smallLlm = new SmallLlmClient({
    now: () => now,
    runner: async () => {
      await shadowGate;
      return { ok: true, json: { speak: false, reason: 'chatter', targetMid: '', confidence: 0.9 } };
    },
  });
  const pipeline = new WakePipeline({ smallLlm, now: () => now });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: { enabled: true, shadow: true, observeKeywords: true },
  };

  const l1 = pipeline.evaluateInbound({
    msg: makeMsg(1, '101', 'hi', { atBot: true }),
    chatId: 'group:1', chatType: 'group', messageId: '1', userId: '101', full: 'hi',
    botQQ: '999', groupMode: { at: true, keyword: true, random: true }, triggerCfg, pokeCfg: { enabled: true }, nowMs: now,
  });
  assert.equal(l1.tier, 'L1');
  assert.equal(l1.trig.triggered, true);

  // L2 returns synchronously without waiting for shadowGate
  const l2 = pipeline.evaluateInbound({
    msg: makeMsg(2, '102', '昨天听说洄去吃饭了'),
    chatId: 'group:1', chatType: 'group', messageId: '2', userId: '102', full: '昨天听说洄去吃饭了',
    botQQ: '999', groupMode: { at: true, keyword: true, random: true }, triggerCfg, pokeCfg: { enabled: true }, nowMs: now,
  });
  assert.equal(l2.tier, 'L2');
  assert.equal(l2.trig.triggered, true);

  resolveShadow();
  await pipeline.flushPending();
  pipeline.recordCoreOutcome('group:1', '2', false);

  const st = pipeline.stats();
  assert.equal(st.tiers.L1, 1);
  assert.equal(st.tiers.L2, 1);
  assert.equal(st.gate.shadowChecks, 1);
  assert.equal(st.gate.shadowWouldBlockSilent, 1);
  assert.equal(st.gate.shadowWouldMissReply, 0);
  pipeline.stop();
});

test('WakePipeline Mode A replaces random_poke, batches multi-user burst into one targetMid, and rejects invalid targets', async () => {
  let now = 2_000_000;
  const woke = [];
  let response = { speak: true, reason: 'topic', targetMid: '13', confidence: 0.88 };
  const smallLlm = new SmallLlmClient({
    now: () => now,
    runner: async () => ({ ok: true, json: response }),
  });
  let active = false;
  const pipeline = new WakePipeline({
    attention: new Attention(),
    smallLlm,
    now: () => now,
    random: () => 0, // would always trigger legacy random_poke if not replaced
    hasActiveTurn: () => active,
    onWake: async (item) => { woke.push(item); },
  });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: { enabled: true, shadow: false, minMessages: 4, minMessagesOnWindow: 2, windowMs: 20_000, cooldownMs: 90_000, hourlyLimit: 6, minConfidence: 0.6 },
  };
  const base = {
    chatId: 'group:2', chatType: 'group', botQQ: '999',
    groupMode: { at: true, keyword: true, random: true }, triggerCfg,
    pokeCfg: { enabled: true, rate: 1, cooldownMs: 0 },
  };

  for (let i = 10; i <= 12; i++) {
    const res = pipeline.evaluateInbound({
      ...base, msg: makeMsg(i, String(200 + i), `chat ${i}`),
      messageId: String(i), userId: String(200 + i), full: `chat ${i}`, nowMs: now + (i - 10) * 1000,
    });
    assert.equal(res.trig.triggered, false); // random_poke disabled in Mode A
  }
  assert.equal(woke.length, 0);

  // 4th message triggers single batch eval and delivers only targetMid='13'
  pipeline.evaluateInbound({
    ...base, msg: makeMsg(13, '213', 'interesting topic'),
    messageId: '13', userId: '213', full: 'interesting topic', nowMs: now + 3000,
  });
  await pipeline.flushPending();
  assert.equal(woke.length, 1);
  assert.equal(woke[0].meta.messageId, '13');
  assert.equal(woke[0].meta.triggerReason, 'wake_gate');

  // Invalid targetMid pointing to bot message is rejected
  now += 100_000;
  response = { speak: true, reason: 'topic', targetMid: '9999', confidence: 0.95 };
  for (let i = 20; i <= 23; i++) {
    pipeline.evaluateInbound({
      ...base, msg: makeMsg(i, String(200 + i), `burst ${i}`),
      messageId: String(i), userId: String(200 + i), full: `burst ${i}`, nowMs: now + (i - 20) * 500,
    });
  }
  await pipeline.flushPending();
  assert.equal(woke.length, 1);
  assert.equal(pipeline.stats().gate.invalidTarget, 1);

  // Active core turn skips gate evaluation cleanly
  now += 100_000;
  active = true;
  for (let i = 30; i <= 33; i++) {
    pipeline.evaluateInbound({
      ...base, msg: makeMsg(i, String(200 + i), `active ${i}`),
      messageId: String(i), userId: String(200 + i), full: `active ${i}`, nowMs: now + (i - 30) * 500,
    });
  }
  await pipeline.flushPending();
  assert.equal(pipeline.stats().gate.skippedActiveTurn >= 1, true);
  pipeline.stop();
});

test('WakePipeline preserves legacy random_poke path when wakeGate is disabled', () => {
  const now = 3_000_000;
  const pipeline = new WakePipeline({ now: () => now, random: () => 0 });
  const res = pipeline.evaluateInbound({
    msg: makeMsg(50, '301', 'random chatter'),
    chatId: 'group:3', chatType: 'group', messageId: '50', userId: '301', full: 'random chatter',
    botQQ: '999', groupMode: { at: true, keyword: true, random: true },
    triggerCfg: { at: true, reply: true, keywords: ['洄'], wakeGate: { enabled: false } },
    pokeCfg: { enabled: true, rate: 0.5, cooldownMs: 0 },
    nowMs: now,
  });
  assert.equal(res.trig.triggered, true);
  assert.equal(res.trig.reason, 'random_poke');
  assert.equal(res.tier, 'L3');
  pipeline.stop();
});

test('WakePipeline upgrades shadow outcome idempotently when delivery receipt arrives after stop()', () => {
  const pipeline = new WakePipeline();
  pipeline.pendingShadow.set('group:9/101', { speak: true, tier: 'L3', reason: 'topic', at: 1 });
  pipeline.pendingShadow.set('group:9/102', { speak: false, tier: 'L3', reason: 'chatter', at: 2 });

  // stop() fires before receipt arrives -> initially recorded as silent (false)
  pipeline.recordCoreOutcome('group:9', '101', false);
  pipeline.recordCoreOutcome('group:9', '102', false);
  assert.equal(pipeline.stats().gate.shadowChecks, 2);
  assert.equal(pipeline.stats().gate.shadowMatchedCore, 1);
  assert.equal(pipeline.stats().gate.shadowWouldBlockSilent, 1);
  assert.equal(pipeline.stats().gate.shadowWouldMissReply, 0);

  // Late OneBot receipt arrives -> upgrade both idempotently without incrementing shadowChecks
  pipeline.recordCoreOutcome('group:9', '101', true);
  pipeline.recordCoreOutcome('group:9', '101', true); // duplicate receipt
  pipeline.recordCoreOutcome('group:9', '102', true);
  const g = pipeline.stats().gate;
  assert.equal(g.shadowChecks, 2);
  assert.equal(g.shadowMatchedCore, 2);
  assert.equal(g.shadowWouldBlockSilent, 0);
  assert.equal(g.shadowWouldMissReply, 1);
  pipeline.stop();
});
