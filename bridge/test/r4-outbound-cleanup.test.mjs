import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WhaleBridge,
  cleanOutboundMessage,
  stripIntrospect,
  sanitizeOutboundLeak,
  outboundText,
} from '../src/bridge.mjs';
import { stripBoundaryLeakage } from '../src/filters.mjs';

const textSeg = (text) => ({ type: 'text', data: { text } });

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
      outboundSilentDropped: 0,
      outboundPrefixDropped: 0,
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

test('R4 D1: bare <user_message> variants strip inner payload while preserving safe text', () => {
  assert.equal(stripBoundaryLeakage('<user_message>S_START</user_message> OK'), 'OK');
  assert.equal(stripBoundaryLeakage('A <user_message>S_MID</user_message> B'), 'A B');
  assert.equal(stripBoundaryLeakage('OK <user_message>S_END</user_message>'), 'OK');
  assert.equal(stripBoundaryLeakage('<user_message>S_ONLY</user_message>'), '');
  assert.equal(stripBoundaryLeakage('A <user_message/> B'), 'A B');
  assert.equal(stripBoundaryLeakage('A <USER_MESSAGE>S_CASE</USER_MESSAGE> B'), 'A B');
  assert.equal(
    stripBoundaryLeakage('A <user_message>OUTER<user_message>INNER</user_message>TAIL</user_message> B'),
    'A B',
  );
  assert.equal(
    stripBoundaryLeakage('user[12:00] <user_message>S_PREFIX</user_message>\nSAFE_LINE'),
    'SAFE_LINE',
  );
  assert.equal(
    stripBoundaryLeakage('SAFE_HEAD user[12:00:05] <user_message>S_INLINE_PREFIX</user_message>'),
    'SAFE_HEAD',
  );
});

test('R4 D2: cross-segment, broken, unclosed, orphan, and re-assembly <user_message> fail closed', async () => {
  const block = '<user_message qq="9">S_SPLIT</user_message>';
  for (let i = 0; i <= block.length; i++) {
    const res = cleanOutboundMessage([
      textSeg('SAFE_A ' + block.slice(0, i)),
      textSeg(block.slice(i) + ' SAFE_B'),
    ]);
    assert.equal(res.changed, true, `expected changed at split ${i}`);
    const out = outboundText(res.message);
    assert.equal(out.includes('S_SPLIT'), false, `leaked at split ${i}: ${JSON.stringify(out)}`);
    assert.equal(out, 'SAFE_A SAFE_B', `unexpected output at split ${i}: ${JSON.stringify(out)}`);
  }

  // Three-segment split across tag name and body
  const threeSeg = cleanOutboundMessage([
    textSeg('HEAD <user_'),
    textSeg('message>S_3_SEG'),
    textSeg('</user_message> TAIL'),
  ]);
  assert.equal(threeSeg.changed, true);
  assert.equal(outboundText(threeSeg.message), 'HEAD TAIL');

  // Unclosed with and without attributes, with transcript prefix
  assert.equal(stripBoundaryLeakage('HEAD <user_message>S_UNCLOSED_BARE'), 'HEAD');
  assert.equal(stripBoundaryLeakage('HEAD <user_message qq="9">S_UNCLOSED_ATTR'), 'HEAD');
  assert.equal(stripBoundaryLeakage('HEAD user[12:34] <user_message>S_UNCLOSED_PREFIX'), 'HEAD');
  assert.equal(stripBoundaryLeakage('HEAD <user_message id="1" S_BROKEN_TAG'), 'HEAD');

  // Orphan close tag fails closed
  assert.equal(stripBoundaryLeakage('S_ORPHAN_PREFIX</user_message>SAFE_TAIL'), 'SAFE_TAIL');
  assert.equal(stripBoundaryLeakage('S_ORPHAN_BROKEN</user_message'), '');

  // Re-assembly attack across nested boundary markers
  const reassembled = stripBoundaryLeakage('<user_<user_message>S_X</user_message>message>S_Y</user_message>SAFE_Z');
  assert.equal(reassembled.includes('S_X'), false);
  assert.equal(reassembled.includes('S_Y'), false);
  assert.equal(reassembled, 'SAFE_Z');

  // Pure <user_message> drops through handleDownstreamAction as empty_after_boundary_strip
  const { fake, upstreamSent, primarySent, logs } = makeFakeBridge();
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000010, message: '<user_message>S_PURE_DROP</user_message>' },
    echo: 'e-pure-bound',
  }));
  assert.equal(upstreamSent.length, 0);
  assert.equal(primarySent.length, 1);
  assert.equal(primarySent[0].data.message_id, 0);
  assert.equal(fake.counters.outboundCleaned, 1);
  assert.equal(fake.counters.outboundBoundaryCleaned, 1);
  assert.equal(fake.counters.outboundLeakDropped, 1);
  assert.equal(fake.counters.outboundSilentDropped, 0);
  assert.equal(logs.audit[0].dropReason, 'empty_after_boundary_strip');
  assert.equal(logs.audit[0].textLen, 0);
  assert.equal(JSON.stringify(logs).includes('S_PURE_DROP'), false);
});

test('R4 D3: cross-segment, unclosed, broken, orphan, mismatched, and reply-only <think>/<thinking> fail closed', () => {
  for (const tag of ['think', 'thinking']) {
    const block = `<${tag}>T_SPLIT</${tag}>`;
    for (let i = 0; i <= block.length; i++) {
      const res = sanitizeOutboundLeak([
        textSeg('SAFE_A ' + block.slice(0, i)),
        textSeg(block.slice(i) + ' SAFE_B'),
      ]);
      assert.equal(res.changed, true, `expected changed for ${tag} at split ${i}`);
      assert.equal(res.drop, false, `unexpected drop for ${tag} at split ${i}`);
      const out = outboundText(res.message);
      assert.equal(out.includes('T_SPLIT'), false, `leaked ${tag} at split ${i}: ${JSON.stringify(out)}`);
      assert.equal(out, 'SAFE_A SAFE_B', `unexpected output for ${tag} at split ${i}: ${JSON.stringify(out)}`);
    }
  }

  // Three-segment split across tag name
  const threeSeg = sanitizeOutboundLeak([
    textSeg('A <thi'),
    textSeg('nking>T_3_SEG'),
    textSeg('</thinking> B'),
  ]);
  assert.equal(threeSeg.changed, true);
  assert.equal(threeSeg.drop, false);
  assert.equal(outboundText(threeSeg.message), 'A B');

  // Unclosed mid-string and broken tag missing '>'
  assert.equal(outboundText(sanitizeOutboundLeak('HEAD <think>T_UNCLOSED').message), 'HEAD');
  assert.equal(outboundText(sanitizeOutboundLeak('HEAD <thinking>T_UNCLOSED').message), 'HEAD');
  assert.equal(outboundText(sanitizeOutboundLeak('HEAD <think T_BROKEN').message), 'HEAD');

  // Orphan close tags
  assert.equal(outboundText(sanitizeOutboundLeak('T_ORPHAN</think>SAFE_OK').message), 'SAFE_OK');
  assert.equal(outboundText(sanitizeOutboundLeak('T_ORPHAN</thinking>SAFE_OK').message), 'SAFE_OK');

  // Mismatched open/close tags
  assert.equal(outboundText(sanitizeOutboundLeak('HEAD <think>T_MIS</thinking> TAIL').message), 'HEAD TAIL');

  // Re-assembly attack
  const reassembled = sanitizeOutboundLeak('<thi<think>T_X</think>nk>T_Y</think>SAFE_Z');
  assert.equal(reassembled.drop, false);
  assert.equal(outboundText(reassembled.message), 'SAFE_Z');

  // [reply, text('<think>ONLY</think>')] drops as empty_after_think_strip
  const replyOnly = sanitizeOutboundLeak([
    { type: 'reply', data: { id: '42' } },
    textSeg('<think>T_ONLY</think>'),
  ]);
  assert.equal(replyOnly.changed, true);
  assert.equal(replyOnly.drop, true);
  assert.equal(replyOnly.reason, 'empty_after_think_strip');
  assert.equal(JSON.stringify(replyOnly.message).includes('T_ONLY'), false);

  // [reply, text('ORPHAN</think>SAFE')] preserves reply and safe body
  const replySafe = sanitizeOutboundLeak([
    { type: 'reply', data: { id: '42' } },
    textSeg('T_ORPHAN_R</think>SAFE_BODY'),
  ]);
  assert.equal(replySafe.changed, true);
  assert.equal(replySafe.drop, false);
  assert.deepEqual(replySafe.message[0], { type: 'reply', data: { id: '42' } });
  assert.equal(outboundText(replySafe.message), 'SAFE_BODY');
});

test('R4 D4: counters and cleanReasons are isolated without leaking fragments, and constructor initializes keys', async () => {
  const bridge = new WhaleBridge({
    storage: { dbPath: ':memory:', moodDbPath: ':memory:' },
    behavior: { botQQ: '10001', inboundQueue: {}, repeatEcho: {}, outbound: {}, mood: { enabled: false }, privateWindow: {} },
    logging: { dir: '' },
  });
  try {
    assert.equal(bridge.counters.outboundIntrospectStripped, 0);
    assert.equal(bridge.counters.outboundSilentDropped, 0);
    assert.equal(bridge.counters.outboundPrefixDropped, 0);
  } finally {
    bridge.storage.close();
    bridge.mood.close();
  }

  const { fake, upstreamSent, logs, introspects } = makeFakeBridge();

  // Combined message: boundary + introspect + think + @
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: {
      group_id: 200000020,
      message: '<think>S_THK</think><内省>S_INT</内省>[[at:123456]] SAFE <user_message>S_BND</user_message>',
    },
    echo: 'e-combo-4',
  }));

  assert.equal(upstreamSent.length, 1);
  assert.equal(introspects.length, 1);
  assert.equal(introspects[0].text, 'S_INT');
  assert.equal(fake.counters.outboundCleaned, 1);
  assert.equal(fake.counters.outboundBoundaryCleaned, 1);
  assert.equal(fake.counters.outboundIntrospectStripped, 1);
  assert.equal(fake.counters.outboundThinkFiltered, 1);
  assert.equal(fake.counters.outboundAtAdjusted, 1);
  assert.equal(fake.counters.outboundSilentDropped, 0);
  assert.equal(fake.counters.outboundPrefixDropped, 0);
  assert.deepEqual(
    fake.trackedOutbound.get('e-combo-4').cleanReasons,
    ['boundary_leak', 'introspect_strip', 'think_filter', 'at_adjust'],
  );

  // Silent introspect + empty + placeholder increment outboundSilentDropped
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000020, message: '<内省>S_SILENT</内省>' },
    echo: 'e-silent',
  }));
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000020, message: '...' },
    echo: 'e-dots',
  }));
  assert.equal(fake.counters.outboundIntrospectStripped, 2);
  assert.equal(fake.counters.outboundSilentDropped, 2);
  assert.equal(fake.counters.outboundLeakDropped, 0);

  // Prefix drop increments outboundPrefixDropped only
  await WhaleBridge.prototype.handleDownstreamAction.call(fake, JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: 300000020, message: '✅ 已开启新会话 S_PREF' },
    echo: 'e-pref',
  }));
  assert.equal(fake.counters.outboundPrefixDropped, 1);
  assert.equal(fake.counters.outboundSilentDropped, 2);
  assert.equal(fake.counters.outboundLeakDropped, 0);

  const leakBlob = JSON.stringify({ logs, tracked: [...fake.trackedOutbound.entries()], upstreamSent });
  for (const secret of ['S_THK', 'S_INT', 'S_BND', 'S_SILENT', 'S_PREF']) {
    assert.equal(leakBlob.includes(secret), false, `secret leaked in logs/tracked/upstream: ${secret}`);
  }
});

test('R4 false-positive guard: similar tags, quotes, comparisons, and timestamps stay untouched', () => {
  const safeInputs = [
    '<user_messages>KEEP_1</user_messages>',
    '<user_message_id>KEEP_2</user_message_id>',
    '<thinker>KEEP_3</thinker>',
    '<thinking_fast>KEEP_4</thinking_fast>',
    'inline <user> token kept',
    '> normal markdown quote line',
    '「正常引用文本」',
    'user[12:00] note without tag',
    '1 < 2 && 3 > 1',
    'plain words think thinking user_message',
    '  padded safe text  ',
  ];
  for (const input of safeInputs) {
    assert.equal(stripBoundaryLeakage(input), input, `boundary FP: ${JSON.stringify(input)}`);
    const bRes = cleanOutboundMessage(input);
    assert.equal(bRes.changed, false, `cleanOutboundMessage FP: ${JSON.stringify(input)}`);
    assert.equal(bRes.message, input);
    const tRes = sanitizeOutboundLeak(input);
    assert.equal(tRes.changed, false, `sanitizeOutboundLeak FP: ${JSON.stringify(input)}`);
    assert.equal(tRes.drop, false);
    assert.equal(tRes.message, input);
  }
});

test('R4 segment ordering: non-text segments preserve exact order across combined cleanup', () => {
  const reply = { type: 'reply', data: { id: '900' } };
  const img = { type: 'image', data: { file: 'synthetic-order.png' } };
  const face = { type: 'face', data: { id: 14 } };
  const raw = [
    reply,
    textSeg('A <user_message>S_BND_1'),
    img,
    textSeg('S_BND_2</user_message> B <think>S_THK_1'),
    face,
    textSeg('S_THK_2</think> C'),
  ];

  const b = cleanOutboundMessage(raw);
  assert.equal(b.changed, true);
  const t = sanitizeOutboundLeak(b.message);
  assert.equal(t.changed, true);
  assert.equal(t.drop, false);

  const nonText = t.message.filter((s) => s.type !== 'text');
  assert.deepEqual(nonText, [reply, img, face]);
  assert.equal(outboundText(t.message), 'A B C');
});

test('R4 idempotency: second pass of all outbound cleaners is a no-op', () => {
  const strCases = [
    'OK <user_message>S1</user_message> TAIL',
    'OK <user_message qq="9">S2',
    'OK <think>T1</think> TAIL',
    'T2</think>OK',
    'OK <内省>I1</内省> TAIL',
  ];
  for (const s of strCases) {
    const b1 = stripBoundaryLeakage(s);
    assert.equal(stripBoundaryLeakage(b1), b1);
    const c1 = cleanOutboundMessage(s);
    const c2 = cleanOutboundMessage(c1.message);
    assert.equal(c2.changed, false);
    assert.equal(c2.message, c1.message);
    const i1 = stripIntrospect(s);
    const i2 = stripIntrospect(i1.message);
    assert.equal(i2.changed, false);
    assert.equal(i2.message, i1.message);
    const t1 = sanitizeOutboundLeak(s);
    const t2 = sanitizeOutboundLeak(t1.message);
    assert.equal(t2.changed, false);
    assert.equal(t2.message, t1.message);
  }

  const arr = [
    { type: 'reply', data: { id: '7' } },
    textSeg('HEAD <user_message>S_A'),
    { type: 'image', data: { file: 'synthetic.png' } },
    textSeg('S_B</user_message> <think>T_A'),
    textSeg('T_B</think> <内省>I_A'),
    textSeg('I_B</内省> TAIL'),
  ];
  const cb1 = cleanOutboundMessage(arr);
  const cb2 = cleanOutboundMessage(cb1.message);
  assert.equal(cb2.changed, false);
  assert.deepEqual(cb2.message, cb1.message);

  const ci1 = stripIntrospect(cb1.message);
  const ci2 = stripIntrospect(ci1.message);
  assert.equal(ci2.changed, false);
  assert.deepEqual(ci2.message, ci1.message);

  const ct1 = sanitizeOutboundLeak(ci1.message);
  const ct2 = sanitizeOutboundLeak(ct1.message);
  assert.equal(ct2.changed, false);
  assert.deepEqual(ct2.message, ct1.message);
});
