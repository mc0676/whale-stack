import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../../../bridge/src/attention.mjs';
import { SmallLlmClient } from '../../../bridge/src/small-llm.mjs';
import { WakePipeline } from '../../../bridge/src/wake-pipeline.mjs';
import { InboundQueue } from '../../../bridge/src/queue.mjs';

/**
 * Defect characterization tests for current WakePipeline accounting/evaluation semantics.
 * These tests intentionally assert CURRENT observed behavior (zero production changes)
 * so regressions or future fixes are explicitly visible.
 */

function makeMsg(mid, uid, text) {
  return {
    message_id: String(mid),
    user_id: String(uid),
    sender: { nickname: 'u' },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
  };
}

test('D1 defect: recordCoreOutcome arriving before async _runShadowCheck drops the sample and leaves an orphan pendingShadow entry', async () => {
  let resolveShadow;
  const gate = new Promise((r) => { resolveShadow = r; });
  const smallLlm = new SmallLlmClient({
    runner: async () => {
      await gate;
      return { ok: true, json: { score: 3, speak: false, reason: 'chatter', targetMid: '' } };
    },
  });
  const pipeline = new WakePipeline({ smallLlm });
  pipeline.evaluateInbound({
    msg: makeMsg(1, '10', 'k 洄'),
    chatId: 'group:301',
    chatType: 'group',
    messageId: '1',
    userId: '10',
    full: 'k 洄',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg: { at: true, reply: true, keywords: ['洄'], wakeGate: { enabled: true, shadow: true, observeKeywords: true } },
    pokeCfg: { enabled: false },
    nowMs: 1000,
  });

  // Core turn ends quickly before shadow LLM responds
  pipeline.recordCoreOutcome('group:301', '1', true);
  assert.equal(pipeline.stats().gate.shadowChecks, 0);
  assert.equal(pipeline.settledShadow.size, 0);

  // Shadow LLM finishes later -> entry becomes orphaned in pendingShadow
  resolveShadow();
  await pipeline.flushPending();
  assert.equal(pipeline.stats().gate.shadowChecks, 0);
  assert.equal(pipeline.pendingShadow.has('group:301/1'), true);
  pipeline.stop();
});

test('D2 defect: shadow mode _evaluateBatch increments gate.evaluated and fills pendingShadow while _runShadowCheck does not increment gate.evaluated', async () => {
  const smallLlm = new SmallLlmClient({
    runner: async () => ({ ok: true, json: { score: 4, speak: false, reason: 'chatter', targetMid: '' } }),
  });
  const pipeline = new WakePipeline({ smallLlm });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: { enabled: true, shadow: true, observeKeywords: true, minMessages: 2, minMessagesOnWindow: 2, cooldownMs: 1000 },
  };
  const base = {
    chatId: 'group:302',
    chatType: 'group',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg,
    pokeCfg: { enabled: false },
  };

  // One L2 shadow check (does NOT increment gate.evaluated)
  pipeline.evaluateInbound({ ...base, msg: makeMsg(1, '10', 'k 洄'), messageId: '1', userId: '10', full: 'k 洄', nowMs: 1000 });
  // Two non-triggered ambient messages -> _evaluateBatch in shadow mode (DOES increment gate.evaluated & inserts into pendingShadow)
  pipeline.evaluateInbound({ ...base, msg: makeMsg(2, '11', 'a'), messageId: '2', userId: '11', full: 'a', nowMs: 2000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(3, '12', 'b'), messageId: '3', userId: '12', full: 'b', nowMs: 2100 });
  await pipeline.flushPending();

  assert.equal(smallLlm.stats().origins.wake_gate.calls, 2);
  assert.equal(pipeline.stats().gate.evaluated, 1);
  assert.equal(pipeline.pendingShadow.has('group:302/1'), true);
  assert.equal(pipeline.pendingShadow.has('group:302/3'), true);
  pipeline.stop();
});

test('D3 defect: _runShadowCheck omits topics when calling _buildPrompt unlike active _enqueueGateCandidate', async () => {
  const prompts = [];
  const smallLlm = new SmallLlmClient({
    runner: async (payload) => {
      prompts.push(String(payload.prompt || ''));
      return { ok: true, json: { score: 5, speak: false, reason: 'chatter', targetMid: '' } };
    },
  });
  const pipeline = new WakePipeline({ attention: new Attention(), smallLlm });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    attention: { enabled: true, shadow: true, topics: ['主题甲', '主题乙'] },
    wakeGate: { enabled: true, shadow: true, observeKeywords: true, minMessages: 2, minMessagesOnWindow: 2, cooldownMs: 1000 },
  };
  const base = {
    chatId: 'group:303',
    chatType: 'group',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg,
    pokeCfg: { enabled: false },
    inPilot: true,
  };

  pipeline.evaluateInbound({ ...base, msg: makeMsg(1, '10', 'k 洄'), messageId: '1', userId: '10', full: 'k 洄', nowMs: 1000 });
  await pipeline.flushPending();
  pipeline.evaluateInbound({ ...base, msg: makeMsg(2, '11', 'x'), messageId: '2', userId: '11', full: 'x', nowMs: 2000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(3, '12', 'y'), messageId: '3', userId: '12', full: 'y', nowMs: 2100 });
  await pipeline.flushPending();

  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].includes('关注话题='), false);
  assert.equal(prompts[1].includes('关注话题=主题甲、主题乙'), true);
  pipeline.stop();
});

test('D4 defect: same-sender burst merge rewrites message_id to last item and misses shadow key registered on first message', async () => {
  const smallLlm = new SmallLlmClient({
    runner: async () => ({ ok: true, json: { score: 4, speak: false, reason: 'chatter', targetMid: '' } }),
  });
  const pipeline = new WakePipeline({ smallLlm });
  const delivered = [];
  const q = new InboundQueue({
    initialDelayMs: 5000,
    onDeliver: async (batch) => { delivered.push(batch); },
  });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: { enabled: true, shadow: true, observeKeywords: true },
  };

  const m10 = makeMsg(10, '42', 'k 洄');
  const r10 = pipeline.evaluateInbound({
    msg: m10, chatId: 'group:304', chatType: 'group', messageId: '10', userId: '42', full: 'k 洄',
    botQQ: '999', groupMode: { at: true, keyword: true, random: true }, triggerCfg, pokeCfg: { enabled: false }, nowMs: 1000,
  });
  q.push('group:304', { event: m10, meta: { messageId: '10', triggered: r10.trig.triggered, triggerReason: r10.trig.reason, flags: [] } }, { isTrigger: true });

  const m11 = makeMsg(11, '42', 'follow');
  q.push('group:304', { event: m11, meta: { messageId: '11', triggered: false, triggerReason: undefined, flags: [] } }, { isTrigger: false });
  await pipeline.flushPending();

  q.flush('group:304');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered.length, 1);
  assert.equal(String(delivered[0].event.message_id), '11');

  // Core reports outcome with merged event message_id ('11'), but pendingShadow holds '10'
  pipeline.recordCoreOutcome('group:304', String(delivered[0].event.message_id), true);
  assert.equal(pipeline.stats().gate.shadowChecks, 0);
  assert.equal(pipeline.pendingShadow.has('group:304/10'), true);
  q.stop();
  pipeline.stop();
});

test('D5 defect: skippedCooldown returns without clearing st.buffer, inflating counter on every subsequent message', async () => {
  const smallLlm = new SmallLlmClient({
    runner: async () => ({ ok: true, json: { score: 3, speak: false, reason: 'chatter', targetMid: '' } }),
  });
  const pipeline = new WakePipeline({ smallLlm });
  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: { enabled: true, shadow: false, minMessages: 2, minMessagesOnWindow: 2, windowMs: 20_000, cooldownMs: 60_000 },
  };
  const base = {
    chatId: 'group:305',
    chatType: 'group',
    botQQ: '999',
    groupMode: { at: true, keyword: true, random: true },
    triggerCfg,
    pokeCfg: { enabled: false },
  };

  // First 2 messages trigger evaluation and set lastEvalAt=100_000 (must exceed cooldownMs from initial lastEvalAt=0)
  pipeline.evaluateInbound({ ...base, msg: makeMsg(1, '10', 'a'), messageId: '1', userId: '10', full: 'a', nowMs: 100_000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(2, '11', 'b'), messageId: '2', userId: '11', full: 'b', nowMs: 100_010 });
  await pipeline.flushPending();
  assert.equal(pipeline.stats().gate.evaluated, 1);

  // During cooldown, 4 messages arrive: expected at most 2 skippedCooldown batches if cleared,
  // actual is 3 because buffer grows 1 -> 2 (skip) -> 3 (skip) -> 4 (skip)
  pipeline.evaluateInbound({ ...base, msg: makeMsg(3, '12', 'c'), messageId: '3', userId: '12', full: 'c', nowMs: 101_000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(4, '13', 'd'), messageId: '4', userId: '13', full: 'd', nowMs: 102_000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(5, '14', 'e'), messageId: '5', userId: '14', full: 'e', nowMs: 103_000 });
  pipeline.evaluateInbound({ ...base, msg: makeMsg(6, '15', 'f'), messageId: '6', userId: '15', full: 'f', nowMs: 104_000 });
  await pipeline.flushPending();

  assert.equal(pipeline.stats().gate.skippedCooldown, 3);
  assert.equal(pipeline.chats.get('group:305').buffer.length, 4);
  pipeline.stop();
});
