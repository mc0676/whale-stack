import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WhaleBridge,
  cleanOutboundMessage,
  stripIntrospect,
  sanitizeOutboundLeak,
  applyOutboundAtPolicy,
  outboundText,
} from '../src/bridge.mjs';
import { stripBoundaryLeakage } from '../src/filters.mjs';

function makeFakeBridge({ now = 1_700_000_000_000, botQQ = '10001', atCooldownMs = 180_000 } = {}) {
  const upstreamSent = [];
  const primarySent = [];
  const introspects = [];
  const logs = { warn: [], info: [], audit: [] };
  let curNow = now;
  const fake = {
    cfg: {
      behavior: {
        botQQ,
        outbound: { stripBoundaryLeakage: true, dropExactPrefixes: ['✅ 已开启新会话'], atCooldownMs },
        mood: { enabled: false },
      },
    },
    botQQ,
    counters: {
      outboundCleaned: 0,
      outboundBoundaryCleaned: 0,
      outboundThinkFiltered: 0,
      outboundAtAdjusted: 0,
      outboundAtThrottled: 0,
      outboundLeakDropped: 0,
      outboundIntrospectStripped: 0,
    },
    lastOutboundAt: new Map(),
    trackedOutbound: new Map(),
    attention: { groups: new Map() },
    control: { outgoing: () => null, setIntrospect() {} },
    storage: { recordIntrospect: (rec) => introspects.push(rec) },
    recordBotReply() {},
    upstream: { readyState: 1, send: (s) => upstreamSent.push(JSON.parse(s)) },
    primary: { readyState: 1, send: (s) => primarySent.push(JSON.parse(s)) },
    logger: {
      warn: (m) => logs.warn.push(m),
      info: (m) => logs.info.push(m),
      audit: (a) => logs.audit.push(a),
    },
    now: () => curNow,
    setNow: (ms) => { curNow = ms; },
  };
  return { fake, upstreamSent, primarySent, introspects, logs };
}

test('P0-1 pass: attribute-bearing <user_message>, transcript prefix, and </user> stripping isolates boundary counters without leaking secrets', async () => {
  const { fake, upstreamSent, logs } = makeFakeBridge();
  const leaked = 'user[12:00] <user_message qq="999">SECRET_1</user_message>\n正常回复</user>';
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: [{ type: 'text', data: { text: leaked } }] },
    echo: 'e-attr-bound',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(outboundText(upstreamSent[0].params.message), '正常回复');
  assert.equal(fake.counters.outboundBoundaryCleaned, 1);
  assert.equal(fake.counters.outboundCleaned, 1);
  assert.equal(fake.counters.outboundThinkFiltered, 0);
  assert.equal(fake.counters.outboundAtAdjusted, 0);
  assert.equal(JSON.stringify(logs).includes('SECRET_1'), false);
  assert.equal(JSON.stringify(fake.trackedOutbound.get('e-attr-bound')).includes('SECRET_1'), false);
  assert.deepEqual(fake.trackedOutbound.get('e-attr-bound').cleanReasons, ['boundary_leak']);
});

test('P0-1 pass: @ policy handles self-@ stripping, [CQ:at], cooldown expiry, pure-@ throttle fallback, and ignores private chat', async () => {
  const start = 1_700_000_000_000;
  const { fake, upstreamSent } = makeFakeBridge({ now: start, botQQ: '10001', atCooldownMs: 180_000 });

  // 1. Self-@ stripped without consuming cooldown
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '@10001 自己不触发冷却' },
    echo: 'e-self-at',
  }));
  assert.equal(upstreamSent[0].params.message.some((s) => s.type === 'at'), false);
  assert.equal(fake.lastOutboundAt.has('group:200000001'), false);

  // 2. [CQ:at,qq=123456] converted to native at segment
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '[CQ:at,qq=123456] 收到' },
    echo: 'e-cq-at',
  }));
  assert.equal(upstreamSent[1].params.message[0].type, 'at');
  assert.equal(upstreamSent[1].params.message[0].data.qq, '123456');
  assert.equal(fake.counters.outboundAtThrottled, 0);

  // 3. Pure native @ within cooldown throttled with text fallback '@123456'
  fake.setNow(start + 60_000);
  const pureAt = applyOutboundAtPolicy([{ type: 'at', data: { qq: '123456' } }], {
    chatType: 'group',
    chatId: 'group:200000001',
    botQQ: '10001',
    now: start + 60_000,
    lastAtMap: fake.lastOutboundAt,
    cooldownMs: 180_000,
  });
  assert.equal(pureAt.throttled, true);
  assert.deepEqual(pureAt.message, [{ type: 'text', data: { text: '@123456' } }]);

  // 4. After exact 180_000ms cooldown expiry, @ allowed again
  fake.setNow(start + 180_000);
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '@123456 冷却结束' },
    echo: 'e-after-cd',
  }));
  assert.equal(upstreamSent[2].params.message[0].type, 'at');
  assert.equal(fake.counters.outboundAtThrottled, 0);

  // 5. Private chat @123456 untouched
  const beforeAdj = fake.counters.outboundAtAdjusted;
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: 300000001, message: '@123456 私聊原样' },
    echo: 'e-priv-at',
  }));
  assert.equal(fake.counters.outboundAtAdjusted, beforeAdj);
  assert.equal(outboundText(upstreamSent[3].params.message), '@123456 私聊原样');
});

test('P0-1 pass: <内省> split across segments extracts note cleanly, silent <内省> and "..." drop without leaking raw text', async () => {
  const { fake, upstreamSent, primarySent, introspects, logs } = makeFakeBridge();

  // Split introspect tag across segments
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: {
      group_id: 200000002,
      message: [
        { type: 'text', data: { text: '<内' } },
        { type: 'text', data: { text: '省>SPLIT_NOTE_SECRET</内省>正文' } },
      ],
    },
    echo: 'e-split-intro',
  }));
  assert.equal(upstreamSent.length, 1);
  assert.equal(outboundText(upstreamSent[0].params.message), '正文');
  assert.equal(introspects.length, 1);
  assert.equal(introspects[0].text, 'SPLIT_NOTE_SECRET');
  assert.equal(JSON.stringify(upstreamSent).includes('SPLIT_NOTE_SECRET'), false);
  assert.equal(JSON.stringify(logs).includes('SPLIT_NOTE_SECRET'), false);

  // Silent pure <内省> drops cleanly with ok echo
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000002, message: '<内省>SILENT_NOTE_SECRET</内省>' },
    echo: 'e-silent-intro',
  }));
  // Tool placeholder '...' drops cleanly with ok echo
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000002, message: '...' },
    echo: 'e-dots',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(primarySent.length, 2);
  assert.equal(primarySent[0].data.message_id, 0);
  assert.equal(primarySent[1].data.message_id, 0);
  assert.equal(JSON.stringify(logs).includes('SILENT_NOTE_SECRET'), false);
  assert.equal(logs.audit[0].dropReason, 'silent_introspect');
  assert.equal(logs.audit[1].dropReason, 'tool_placeholder');
});

test('P0-1 pass: media + <内省> preserves non-text image segment and strips introspect', () => {
  const img = { type: 'image', data: { file: 'synthetic-1.png' } };
  const res = stripIntrospect([img, { type: 'text', data: { text: '<内省>IMG_NOTE</内省>' } }]);
  assert.equal(res.changed, true);
  assert.equal(res.introspect, 'IMG_NOTE');
  assert.deepEqual(res.message, [img]);
});

// ── Real Defect Reproductions (baseline 0e730f99c8) ─────────────────────────

test('[DEFECT D1] P0-1 defect: bare <user_message>LEAKED</user_message> without attributes must strip inner leaked body', async () => {
  const { fake, upstreamSent } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '行 <user_message>LEAKED_BODY_D1</user_message>' },
    echo: 'e-d1',
  }));
  assert.equal(upstreamSent.length, 1);
  const out = outboundText(upstreamSent[0].params.message);
  assert.equal(
    out.includes('LEAKED_BODY_D1'),
    false,
    `expected bare <user_message> inner body to be stripped, got: ${JSON.stringify(out)}`,
  );
});

test('[DEFECT D2] P0-1 defect: <user_message> split across OneBot text segments and unclosed <user_message> must fail closed', () => {
  const splitRes = cleanOutboundMessage([
    { type: 'text', data: { text: '好的 <user_message qq="999">' } },
    { type: 'text', data: { text: 'SPLIT_SECRET_D2</user_message>' } },
  ]);
  const splitOut = outboundText(splitRes.message);
  assert.equal(
    splitOut.includes('SPLIT_SECRET_D2'),
    false,
    `expected split <user_message> payload to be stripped, got: ${JSON.stringify(splitOut)}`,
  );

  const unclosedOut = stripBoundaryLeakage('好的 <user_message qq="999">UNCLOSED_SECRET_D2');
  assert.equal(
    unclosedOut.includes('UNCLOSED_SECRET_D2'),
    false,
    `expected unclosed <user_message> payload to be stripped, got: ${JSON.stringify(unclosedOut)}`,
  );
});

test('[DEFECT D3] P0-1 defect: <think>/<thinking> split across segments, unclosed mid-string, or orphan </think> must fail closed', () => {
  const splitRes = sanitizeOutboundLeak([
    { type: 'text', data: { text: '<think>SPLIT_THOUGHT_A' } },
    { type: 'text', data: { text: 'SPLIT_THOUGHT_B</think>你好' } },
  ]);
  const splitOut = outboundText(splitRes.message);
  assert.equal(splitOut.includes('SPLIT_THOUGHT_A'), false, `split open leaked: ${JSON.stringify(splitOut)}`);
  assert.equal(splitOut.includes('SPLIT_THOUGHT_B'), false, `split close leaked: ${JSON.stringify(splitOut)}`);

  const midUnclosed = sanitizeOutboundLeak('先说一句 <think>UNCLOSED_MID_D3');
  assert.equal(
    outboundText(midUnclosed.message).includes('UNCLOSED_MID_D3'),
    false,
    `mid-string unclosed <think> leaked: ${JSON.stringify(outboundText(midUnclosed.message))}`,
  );

  const orphanClose = sanitizeOutboundLeak('ORPHAN_THOUGHT_D3</think>公开正文');
  assert.equal(
    outboundText(orphanClose.message).includes('ORPHAN_THOUGHT_D3'),
    false,
    `orphan </think> prefix leaked: ${JSON.stringify(outboundText(orphanClose.message))}`,
  );
});

test('[DEFECT D4] P0-1 defect: introspect extraction and non-leak drops must have separate counters and cleanReasons reporting', async () => {
  const { fake } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000003, message: '<内省>NOTE_D4</内省>你好' },
    echo: 'e-intro',
  }));
  assert.equal(fake.counters.outboundIntrospectStripped, 1, 'expected separate outboundIntrospectStripped counter');
  assert.equal(
    fake.trackedOutbound.get('e-intro').cleanReasons.includes('introspect_strip'),
    true,
    'expected cleanReasons to include introspect_strip',
  );

  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000003, message: '<内省>SILENT_D4</内省>' },
    echo: 'e-silent-d4',
  }));
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: 300000001, message: '✅ 已开启新会话' },
    echo: 'e-prefix-d4',
  }));
  assert.ok(
    (fake.counters.outboundSilentDropped || 0) >= 1 && (fake.counters.outboundPrefixDropped || 0) >= 1,
    `expected dedicated non-leak drop counters, got: ${JSON.stringify(fake.counters)}`,
  );
});
