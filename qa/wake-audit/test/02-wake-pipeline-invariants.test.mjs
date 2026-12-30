import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../../../bridge/src/attention.mjs';
import { SmallLlmClient } from '../../../bridge/src/small-llm.mjs';
import { WakePipeline, computeEffectiveGateThresholds } from '../../../bridge/src/wake-pipeline.mjs';
import { InboundQueue } from '../../../bridge/src/queue.mjs';
import { evaluateTrigger } from '../../../bridge/src/filters.mjs';

function makeMsg(mid, uid, text, { atBot = false, replyId = null, nick = 'u' } = {}) {
  const segs = [];
  if (atBot) segs.push({ type: 'at', data: { qq: '999' } });
  if (replyId) segs.push({ type: 'reply', data: { id: String(replyId) } });
  segs.push({ type: 'text', data: { text } });
  return {
    message_id: String(mid),
    user_id: String(uid),
    sender: { nickname: nick },
    message: segs,
    raw_message: text,
  };
}

test('L1 direct routes bypass active WakeGate even when small model always returns score 0', async () => {
  const smallLlm = new SmallLlmClient({
    runner: async () => ({ ok: true, json: { score: 0, speak: false, reason: 'chatter', targetMid: '' } }),
  });
  const pipeline = new WakePipeline({ smallLlm });
  const triggerCfg = {
    at: true,
    reply: true,
    replyVerifyBotAuthor: true,
    keywords: ['洄'],
    adminMentionIds: ['999'],
    wakeGate: { enabled: true, shadow: false, minConfidence: 0.9, minMessages: 1 },
  };
  const base = {
    chatId: 'group:100',
    chatType: 'group',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg,
    pokeCfg: { enabled: true, rate: 1, cooldownMs: 0 },
  };

  const priv = pipeline.evaluateInbound({
    msg: makeMsg(1, '10', 'anon'),
    chatId: 'private:10',
    chatType: 'private',
    nowMs: 1000,
  });
  assert.equal(priv.tier, 'L1');
  assert.equal(priv.trig.triggered, true);

  const at = pipeline.evaluateInbound({
    ...base,
    msg: makeMsg(2, '10', 'anon', { atBot: true }),
    messageId: '2',
    userId: '10',
    full: 'anon',
    nowMs: 1001,
  });
  assert.equal(at.tier, 'L1');
  assert.equal(at.trig.reason, 'at');

  const replyBot = pipeline.evaluateInbound({
    ...base,
    msg: makeMsg(3, '10', 'anon', { replyId: '2' }),
    messageId: '3',
    userId: '10',
    replyId: '2',
    replyAuthorId: '999',
    full: 'anon',
    nowMs: 1002,
  });
  assert.equal(replyBot.tier, 'L1');
  assert.equal(replyBot.trig.reason, 'reply_bot');

  const adminWake = pipeline.evaluateInbound({
    ...base,
    msg: makeMsg(4, '10', 'ping 999'),
    messageId: '4',
    userId: '10',
    isAdmin: true,
    full: 'ping 999',
    nowMs: 1003,
  });
  assert.equal(adminWake.tier, 'L1');
  assert.equal(adminWake.trig.reason, 'admin_id_wake');

  await pipeline.flushPending();
  assert.equal(pipeline.stats().tiers.L1, 4);
  assert.equal(pipeline.stats().gate.evaluated, 0);
  pipeline.stop();
});

test('L2 keyword wake remains synchronous and unblocked when shadow LLM errors or times out', async () => {
  let rejectFn;
  const gate = new Promise((_, rej) => { rejectFn = rej; });
  const smallLlm = new SmallLlmClient({
    runner: async () => gate,
  });
  const pipeline = new WakePipeline({ smallLlm });
  const res = pipeline.evaluateInbound({
    msg: makeMsg(10, '20', 'token 洄 tail'),
    chatId: 'group:101',
    chatType: 'group',
    messageId: '10',
    userId: '20',
    full: 'token 洄 tail',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg: {
      at: true,
      reply: true,
      keywords: ['洄'],
      wakeGate: { enabled: true, shadow: true, observeKeywords: true },
    },
    pokeCfg: { enabled: true },
    nowMs: 2000,
  });
  assert.equal(res.tier, 'L2');
  assert.equal(res.trig.triggered, true);
  assert.equal(res.trig.reason, 'keyword:洄');

  rejectFn(new Error('timeout'));
  await pipeline.flushPending();
  assert.equal(pipeline.stats().tiers.L2, 1);
  assert.equal(pipeline.stats().gate.shadowChecks, 0);
  pipeline.stop();
});

test('nick pattern only halves random_poke while userId skip suppresses keyword and L3 but not explicit @', () => {
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeSkipNickPatterns: ['botnick'],
    wakeSkipUserIds: ['555'],
  };

  // Nick hint does NOT block keyword wake
  const nickKw = evaluateTrigger(makeMsg(1, '100', 'k 洄', { nick: 'botnick' }), {
    botQQ: '999',
    triggerCfg,
    canRandomPoke: true,
    random: () => 0.99,
  });
  assert.equal(nickKw.triggered, true);
  assert.equal(nickKw.reason, 'keyword:洄');

  // Nick hint halves random_poke (random >= 0.5 skips, random < 0.5 triggers)
  const nickPokeSkip = evaluateTrigger(makeMsg(2, '100', 'plain', { nick: 'botnick' }), {
    botQQ: '999',
    triggerCfg,
    canRandomPoke: true,
    random: () => 0.6,
  });
  assert.equal(nickPokeSkip.triggered, false);

  const nickPokePass = evaluateTrigger(makeMsg(3, '100', 'plain', { nick: 'botnick' }), {
    botQQ: '999',
    triggerCfg,
    canRandomPoke: true,
    random: () => 0.4,
  });
  assert.equal(nickPokePass.triggered, true);
  assert.equal(nickPokePass.reason, 'random_poke');

  // userId skip blocks keyword and random_poke, keeps explicit @
  const idKw = evaluateTrigger(makeMsg(4, '555', 'k 洄'), {
    botQQ: '999',
    triggerCfg,
    canRandomPoke: true,
    random: () => 0,
  });
  assert.equal(idKw.triggered, false);
  assert.equal(idKw.wakeSkipped, true);

  const idAt = evaluateTrigger(makeMsg(5, '555', 'ping', { atBot: true }), {
    botQQ: '999',
    triggerCfg,
    canRandomPoke: true,
    random: () => 0,
  });
  assert.equal(idAt.triggered, true);
  assert.equal(idAt.reason, 'at');
});

test('InboundQueue preserves direct @ and keyword trigger priority when merging same-sender bursts', async () => {
  const delivered = [];
  const q = new InboundQueue({
    initialDelayMs: 5000,
    onDeliver: async (batch) => { delivered.push(batch); },
  });

  q.push('group:102', {
    event: makeMsg(10, '42', 'at msg', { atBot: true }),
    meta: { messageId: '10', triggered: true, triggerReason: 'at', sceneTag: 'group-at', flags: [] },
  }, { isTrigger: true });
  q.push('group:102', {
    event: makeMsg(11, '42', 'poke msg'),
    meta: { messageId: '11', triggered: true, triggerReason: 'random_poke', sceneTag: 'group-random', flags: ['random_poke'] },
  }, { isTrigger: true });
  q.flush('group:102');
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].meta.triggerReason, 'at');
  assert.equal(delivered[0].meta.sceneTag, 'group-at');
  assert.equal(delivered[0].meta.mergedCount, 2);
  q.stop();
});

test('Mode A rejects bot/skipUser/unknown targetMid and falls back to latest allowed candidate when targetMid is empty', async () => {
  let now = 5_000_000;
  let nextResp = { score: 8, speak: true, reason: 'topic', targetMid: '999' };
  const woke = [];
  const smallLlm = new SmallLlmClient({
    now: () => now,
    runner: async () => ({ ok: true, json: nextResp }),
  });
  const pipeline = new WakePipeline({
    attention: new Attention(),
    smallLlm,
    now: () => now,
    onWake: async (item) => { woke.push(item.meta.messageId); },
  });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeSkipUserIds: ['777'],
    wakeGate: { enabled: true, shadow: false, minMessages: 2, minMessagesOnWindow: 2, windowMs: 20_000, cooldownMs: 1000, minConfidence: 0.5 },
  };
  const base = {
    chatId: 'group:103',
    chatType: 'group',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg,
    pokeCfg: { enabled: true, rate: 1, cooldownMs: 0 },
  };

  // Seed history directly with bot message (mid=999) and skipUser message (mid=777)
  // so batch boundaries stay aligned on human candidates.
  const st = pipeline._chatState('group:103');
  st.history.push(
    { messageId: '999', userId: '999', nick: 'bot', text: 'b', ts: now, wakeSkipped: false },
    { messageId: '777', userId: '777', nick: 's', text: 's', ts: now + 100, wakeSkipped: true }
  );

  // Case 1: targetMid points to skipUser -> invalidTarget
  nextResp = { score: 8, speak: true, reason: 'topic', targetMid: '777' };
  now += 5000;
  pipeline.evaluateInbound({ ...base, msg: makeMsg(1, '11', 'm1'), messageId: '1', userId: '11', full: 'm1', nowMs: now });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(2, '12', 'm2'), messageId: '2', userId: '12', full: 'm2', nowMs: now + 10 });
  await pipeline.flushPending();
  assert.equal(woke.length, 0);
  assert.equal(pipeline.stats().gate.invalidTarget, 1);

  // Case 2: targetMid points to bot self message -> invalidTarget
  nextResp = { score: 8, speak: true, reason: 'topic', targetMid: '999' };
  now += 5000;
  pipeline.evaluateInbound({ ...base, msg: makeMsg(3, '11', 'm3'), messageId: '3', userId: '11', full: 'm3', nowMs: now });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(4, '12', 'm4'), messageId: '4', userId: '12', full: 'm4', nowMs: now + 10 });
  await pipeline.flushPending();
  assert.equal(woke.length, 0);
  assert.equal(pipeline.stats().gate.invalidTarget, 2);

  // Case 3: targetMid is empty -> falls back to latest valid batch candidate ('6')
  nextResp = { score: 7, speak: true, reason: 'topic', targetMid: '' };
  now += 5000;
  pipeline.evaluateInbound({ ...base, msg: makeMsg(5, '11', 'm5'), messageId: '5', userId: '11', full: 'm5', nowMs: now });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(6, '12', 'm6'), messageId: '6', userId: '12', full: 'm6', nowMs: now + 10 });
  await pipeline.flushPending();
  assert.deepEqual(woke, ['6']);
  pipeline.stop();
});

test('mood/window threshold modulation, SmallLlmClient circuit breaker, and idempotent late receipt upgrade work', async () => {
  const th = computeEffectiveGateThresholds({ cooldownMs: 180_000, minMessages: 6 }, { moodHint: 'tighten', windowFactor: 0.5 });
  assert.deepEqual(th, { cooldownMs: 405_000, minMessages: 8 });

  let calls = 0;
  const now = 10_000;
  const smallLlm = new SmallLlmClient({
    now: () => now,
    limits: { wake_gate: { maxDailyCalls: 10, maxTokens: 100, circuitFailures: 2, circuitCooldownMs: 60_000 } },
    runner: async () => { calls += 1; return { ok: false, err: 'network' }; },
  });
  await smallLlm.run({ prompt: 'a' }, { origin: 'wake_gate' });
  await smallLlm.run({ prompt: 'b' }, { origin: 'wake_gate' });
  const tripped = await smallLlm.run({ prompt: 'c' }, { origin: 'wake_gate' });
  assert.equal(calls, 2);
  assert.equal(tripped.err, 'circuit-open');
  assert.equal(smallLlm.stats(now).origins.wake_gate.skippedCircuit, 1);

  const pipeline = new WakePipeline();
  pipeline.pendingShadow.set('group:200/50', { speak: false, tier: 'L3', reason: 'chatter', at: now });
  pipeline.recordCoreOutcome('group:200', '50', false);
  pipeline.recordCoreOutcome('group:200', '50', true);
  pipeline.recordCoreOutcome('group:200', '50', true);
  const g = pipeline.stats().gate;
  assert.equal(g.shadowChecks, 1);
  assert.equal(g.shadowWouldBlockSilent, 0);
  assert.equal(g.shadowWouldMissReply, 1);
  pipeline.stop();
});
