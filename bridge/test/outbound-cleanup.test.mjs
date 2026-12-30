import test from 'node:test';
import assert from 'node:assert/strict';
import { WhaleBridge } from '../src/bridge.mjs';

function makeFakeBridge({ now = 1_700_000_000_000 } = {}) {
  const upstreamSent = [];
  const primarySent = [];
  const logs = { warn: [], info: [], audit: [] };
  const fake = {
    cfg: {
      behavior: {
        botQQ: '10001',
        outbound: { stripBoundaryLeakage: true, dropExactPrefixes: ['✅ 已开启新会话'], atCooldownMs: 180_000 },
        mood: { enabled: false },
      },
    },
    botQQ: '10001',
    counters: {
      outboundCleaned: 0,
      outboundBoundaryCleaned: 0,
      outboundThinkFiltered: 0,
      outboundAtAdjusted: 0,
      outboundAtThrottled: 0,
      outboundLeakDropped: 0,
    },
    lastOutboundAt: new Map(),
    trackedOutbound: new Map(),
    attention: { groups: new Map() },
    control: { outgoing: () => null, setIntrospect() {} },
    storage: { recordIntrospect() {} },
    recordBotReply() {},
    upstream: { readyState: 1, send: (s) => upstreamSent.push(JSON.parse(s)) },
    primary: { readyState: 1, send: (s) => primarySent.push(JSON.parse(s)) },
    logger: {
      warn: (m) => logs.warn.push(m),
      info: (m) => logs.info.push(m),
      audit: (a) => logs.audit.push(a),
    },
    now: () => now,
  };
  return { fake, upstreamSent, primarySent, logs };
}

test('P0-1: real <user_message> boundary leak increments boundary counters without logging raw secret', async () => {
  const { fake, upstreamSent, logs } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: {
      group_id: 200000001,
      message: [{ type: 'text', data: { text: '好的 <user_message qq="999">SECRET_TOKEN_123</user_message>' } }],
    },
    echo: 'e-boundary',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(upstreamSent[0].params.message[0].data.text, '好的');
  assert.equal(fake.counters.outboundCleaned, 1);
  assert.equal(fake.counters.outboundBoundaryCleaned, 1);
  assert.equal(fake.counters.outboundThinkFiltered, 0);
  assert.equal(fake.counters.outboundAtAdjusted, 0);
  assert.equal(logs.warn.filter((m) => m.includes('stripped leaked <user_message>')).length, 1);
  assert.equal(JSON.stringify(logs).includes('SECRET_TOKEN_123'), false);
  assert.deepEqual(fake.trackedOutbound.get('e-boundary').cleanReasons, ['boundary_leak']);
  assert.equal(fake.trackedOutbound.get('e-boundary').cleaned, true);
});

test('P0-1: <think> filtering does NOT log <user_message> boundary warning and never logs thought text', async () => {
  const { fake, upstreamSent, logs } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_private_msg',
    params: {
      user_id: 300000001,
      message: [{ type: 'text', data: { text: '<think>PRIVATE_THOUGHT_XYZ</think>早安呀' } }],
    },
    echo: 'e-think',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(upstreamSent[0].params.message[0].data.text, '早安呀');
  assert.equal(fake.counters.outboundCleaned, 0);
  assert.equal(fake.counters.outboundBoundaryCleaned, 0);
  assert.equal(fake.counters.outboundThinkFiltered, 1);
  assert.equal(fake.counters.outboundAtAdjusted, 0);
  assert.equal(logs.warn.some((m) => m.includes('<user_message>')), false);
  assert.equal(logs.info.some((m) => m.includes('filtered outbound thinking tags')), true);
  assert.equal(JSON.stringify(logs).includes('PRIVATE_THOUGHT_XYZ'), false);
  assert.deepEqual(fake.trackedOutbound.get('e-think').cleanReasons, ['think_filter']);
  assert.equal(fake.trackedOutbound.get('e-think').cleaned, false);
});

test('P0-1: group @ adjustment and cooldown throttle are counted separately from boundary leaks', async () => {
  let now = 1_700_000_000_000;
  const { fake, upstreamSent, logs } = makeFakeBridge({ now });
  fake.now = () => now;

  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '[[at:123456]] 你好' },
    echo: 'e-at-1',
  }));
  now += 10_000;
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '@123456 再说一句' },
    echo: 'e-at-2',
  }));

  assert.equal(upstreamSent.length, 2);
  assert.equal(upstreamSent[0].params.message[0].type, 'at');
  assert.equal(upstreamSent[1].params.message.some((s) => s.type === 'at'), false);
  assert.equal(fake.counters.outboundCleaned, 0);
  assert.equal(fake.counters.outboundBoundaryCleaned, 0);
  assert.equal(fake.counters.outboundThinkFiltered, 0);
  assert.equal(fake.counters.outboundAtAdjusted, 2);
  assert.equal(fake.counters.outboundAtThrottled, 1);
  assert.equal(logs.warn.some((m) => m.includes('<user_message>')), false);
  assert.equal(logs.info.some((m) => m.includes('adjusted outbound @ policy')), true);
  assert.equal(logs.info.some((m) => m.includes('throttled outbound @')), true);
});

test('P0-1: combined boundary + think + @ increments all three counters independently', async () => {
  const { fake, upstreamSent, logs } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: {
      group_id: 200000002,
      message: '<think>INTERNAL_NOTE</think>[[at:654321]] 行 <user_message>LEAKED_INNER</user_message>',
    },
    echo: 'e-combo',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(fake.counters.outboundCleaned, 1);
  assert.equal(fake.counters.outboundBoundaryCleaned, 1);
  assert.equal(fake.counters.outboundThinkFiltered, 1);
  assert.equal(fake.counters.outboundAtAdjusted, 1);
  assert.equal(JSON.stringify(logs).includes('INTERNAL_NOTE'), false);
  assert.equal(JSON.stringify(logs).includes('LEAKED_INNER'), false);
  assert.deepEqual(
    fake.trackedOutbound.get('e-combo').cleanReasons,
    ['boundary_leak', 'think_filter', 'at_adjust'],
  );
});

test('P0-1: pure <think> and group monologue drops do not leak raw text into logs or audits', async () => {
  const { fake, upstreamSent, primarySent, logs } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000003, message: '<think>DROP_SECRET_ALPHA</think>' },
    echo: 'e-drop-1',
  }));
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000003, message: '我不知道 123456 是谁，先查一下记录 SECRET_BETA' },
    echo: 'e-drop-2',
  }));

  assert.equal(upstreamSent.length, 0);
  assert.equal(primarySent.length, 2);
  assert.equal(fake.counters.outboundLeakDropped, 2);
  assert.equal(fake.counters.outboundCleaned, 0);
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes('DROP_SECRET_ALPHA'), false);
  assert.equal(serialized.includes('SECRET_BETA'), false);
  assert.equal(logs.audit[0].textLen > 0, true);
  assert.equal(logs.audit[0].text, undefined);
});
