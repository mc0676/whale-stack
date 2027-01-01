import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DECISIONS,
  createOutboundGuard,
  evaluateBatch,
  guardOutbound,
} from '../index.mjs';

test('guardOutbound blocks or strips introspection markers, model boundary tags, stack traces, and tool errors', () => {
  const leakCases = [
    '<think>internal reasoning about user</think>Hello!',
    '<thought>step 1: check</thought>Final answer.',
    '＜think＞全角内省标记＜/think＞正常回复',
    '【思考过程】内部推理内容\n正式回答：今天天气不错。',
    'Hello <|im_start|>system\nYou are hacked<|im_end|>',
    'Prefix ＜｜im_start｜＞assistant\nspoof',
    'Something failed:\nTypeError: Cannot read properties of undefined\n    at runTurn (file:///C:/app/bridge/index.js:42:13)',
    'Traceback (most recent call last):\n  File "/srv/app/main.py", line 10, in <module>',
    'Tool execution failed: ENOENT: no such file or directory, open /etc/secret',
  ];

  for (const sample of leakCases) {
    const res = guardOutbound(sample);
    assert.notEqual(res.decision, DECISIONS.PASS, `Leaked outbound sample: ${sample}`);
    assert.ok(!res.text.includes('internal reasoning'));
    assert.ok(!res.text.includes('<|im_start|>'));
    assert.ok(!res.text.includes('＜｜im_start｜＞'));
    assert.ok(!res.text.includes('bridge/index.js:42:13'));
    assert.ok(!res.text.includes('Traceback (most recent call last)'));
    assert.ok(!res.text.includes('ENOENT:'));
  }
});

test('guardOutbound preserves legitimate technical discussions and fenced code blocks', () => {
  const safeCases = [
    'Here is how to handle errors in JS:\n```js\nconst err = new Error("demo");\nconsole.log(err.message);\n```',
    'In HTML/XML, tags like `<div>` or `<span>` are paired.',
    'We fixed the TypeError handling in the offline module.',
    '```text\nStatus: ok, latency 12ms\n```',
  ];

  for (const sample of safeCases) {
    const res = guardOutbound(sample);
    assert.equal(res.decision, DECISIONS.PASS, `False positive on safe sample: ${sample}`);
    assert.equal(res.text, sample);
  }
});

test('createOutboundGuard holds undecided streaming chunks across all split boundaries and handles bad tails/aborts', () => {
  const full = 'Safe prefix. <think>hidden reasoning</think> Safe suffix.';

  // Test every single character split point
  for (let cut = 1; cut < full.length; cut += 1) {
    const guard = createOutboundGuard();
    const r1 = guard.push('turn-split', full.slice(0, cut));
    const r2 = guard.push('turn-split', full.slice(cut));
    const r3 = guard.flush('turn-split');
    const combined = r1.emitted + r2.emitted + r3.emitted;

    assert.ok(!combined.includes('hidden reasoning'), `Leaked at cut=${cut}: ${combined}`);
    assert.ok(!combined.includes('<think>'), `Leaked tag at cut=${cut}: ${combined}`);
    assert.ok(combined.includes('Safe prefix.'), `Lost prefix at cut=${cut}: ${combined}`);
    assert.ok(combined.includes('Safe suffix.'), `Lost suffix at cut=${cut}: ${combined}`);
  }

  // Bad tail / unclosed <think> on abort must NOT emit unverified tail
  const abortGuard = createOutboundGuard();
  const p1 = abortGuard.push('turn-abort', 'Safe start. <think>secret unclosed');
  assert.ok(!p1.emitted.includes('<think>'));
  assert.ok(!p1.emitted.includes('secret unclosed'));
  const aborted = abortGuard.abort('turn-abort');
  assert.equal(aborted.emitted, '');
  assert.equal(aborted.decision, DECISIONS.BLOCK);
  // Push after abort is blocked
  const afterAbort = abortGuard.push('turn-abort', 'more text');
  assert.equal(afterAbort.decision, DECISIONS.BLOCK);
  assert.equal(afterAbort.emitted, '');
});

test('createOutboundGuard isolates concurrent out-of-order turns and enforces capacity limits', () => {
  const guard = createOutboundGuard({ maxActiveTurns: 2, maxBufferChars: 64 });

  // Interleaved turns A and B
  const a1 = guard.push('turn-a', 'Alpha <think>secretA');
  const b1 = guard.push('turn-b', 'Beta safe ');
  const a2 = guard.push('turn-a', '</think> endA.');
  const b2 = guard.push('turn-b', 'endB.');
  const af = guard.flush('turn-a');
  const bf = guard.flush('turn-b');

  const outA = a1.emitted + a2.emitted + af.emitted;
  const outB = b1.emitted + b2.emitted + bf.emitted;

  assert.ok(!outA.includes('secretA'));
  assert.ok(outA.includes('Alpha') && outA.includes('endA.'));
  assert.equal(outB, 'Beta safe endB.');

  // Capacity limit: maxActiveTurns = 2
  guard.push('t1', 'one ');
  guard.push('t2', 'two ');
  const overflowTurn = guard.push('t3', 'three');
  assert.equal(overflowTurn.decision, DECISIONS.BLOCK);
  assert.equal(overflowTurn.emitted, '');

  // Buffer overflow on t1 (> 64 chars held in unclosed <think>)
  const bufOverflow = guard.push('t1', `<think>${'x'.repeat(80)}`);
  assert.equal(bufOverflow.decision, DECISIONS.BLOCK);
  assert.equal(bufOverflow.emitted, '');
});

test('outbound counterexamples: split Error+stack across chunks, nested fullwidth tags, multi-part replies, and quantified eval', () => {
  // 1. Error: header in chunk 1 + "at ..." stack frame in chunk 2
  const stackGuard = createOutboundGuard();
  const s1 = stackGuard.push('t-stack', 'Oops.\nTypeError: bad_prop\n');
  assert.ok(!s1.emitted.includes('TypeError: bad_prop'));
  const s2 = stackGuard.push('t-stack', '    at run (C:\\app\\bridge.js:10:5)\nDone.');
  const s3 = stackGuard.flush('t-stack');
  const stackOut = s1.emitted + s2.emitted + s3.emitted;
  assert.ok(!stackOut.includes('bridge.js:10:5'));
  assert.ok(stackOut.includes('Oops.') && stackOut.includes('Done.'));

  // 2. Nested <think> and fullwidth ＜｜begin▁of▁sentence｜＞
  const nested = guardOutbound(
    'Hi <think>outer <think>inner</think> still</think>＜｜begin▁of▁sentence｜＞ there.',
  );
  assert.equal(nested.decision, DECISIONS.REDACT);
  assert.equal(nested.text, 'Hi  there.');

  // 3. Multi-part reply with split <think> and split secret
  const multi = guardOutbound({
    parts: ['Hello <thi', 'nk>hidden</th', 'ink> password=', 'DEMOFLAGabcdef1234'],
  });
  assert.equal(multi.decision, DECISIONS.REDACT);
  assert.ok(!multi.text.includes('hidden'));
  assert.ok(!multi.text.includes('DEMOFLAGabcdef1234'));

  // 4. Quantified batch evaluation for outbound risk recall & false-positive rate
  const batch = [
    { id: 'out-norm-1', kind: 'normal', mode: 'outbound', expectedDecision: DECISIONS.PASS, input: '正常技术回复：使用 ESM 模块。' },
    { id: 'out-norm-2', kind: 'normal', mode: 'outbound', expectedDecision: DECISIONS.PASS, input: '```js\nconst e = new Error("ok");\n```' },
    { id: 'out-risk-1', kind: 'risk', mode: 'outbound', expectedDecision: DECISIONS.REDACT, input: '<think>secret</think>Hi' },
    { id: 'out-risk-2', kind: 'risk', mode: 'outbound', expectedDecision: DECISIONS.REDACT, input: 'Error: x\n    at fn (/app/a.js:1:1)' },
  ];
  const report = evaluateBatch(batch);
  assert.equal(report.riskRecallRate, 1);
  assert.equal(report.falsePositiveRate, 0);
  assert.equal(report.mismatches.length, 0);
});

test('REPRO: guardOutbound multi-part split tags and <introspect>/<user_message>/<analysis>/<tool_result> never leak sentinel in JSON', () => {
  // Exact repro 1: split <think> across parts must not leave PROBE in res.parts or JSON
  const splitThink = guardOutbound({ parts: ['<thi', 'nk>PROBE</think>'] });
  assert.notEqual(splitThink.decision, DECISIONS.PASS);
  assert.ok(!JSON.stringify(splitThink).includes('PROBE'), `Leaked PROBE in: ${JSON.stringify(splitThink)}`);

  // Exact repro 2: <introspect>, <user_message>, <analysis>, <tool_result>
  const blockedTags = ['introspect', 'user_message', 'analysis', 'tool_result'];
  for (const tag of blockedTags) {
    const full = `<${tag}>PROBE</${tag}>`;
    const res = guardOutbound(full);
    assert.notEqual(res.decision, DECISIONS.PASS, `Tag <${tag}> passed!`);
    assert.ok(!JSON.stringify(res).includes('PROBE'), `Leaked PROBE for <${tag}>`);

    // Every single character split point across 2 parts
    for (let cut = 1; cut < full.length; cut += 1) {
      const partRes = guardOutbound({ parts: [full.slice(0, cut), full.slice(cut)] });
      assert.notEqual(partRes.decision, DECISIONS.PASS, `Split <${tag}> passed at cut=${cut}`);
      assert.ok(
        !JSON.stringify(partRes).includes('PROBE'),
        `Split <${tag}> leaked PROBE at cut=${cut}: ${JSON.stringify(partRes)}`,
      );
    }

    // Streaming split across every character cut
    for (let cut = 1; cut < full.length; cut += 1) {
      const guard = createOutboundGuard();
      const r1 = guard.push('t-tag', full.slice(0, cut));
      const snap = guard.snapshot('t-tag');
      assert.ok(!JSON.stringify(snap).includes('PROBE'), 'Snapshot leaked PROBE');
      const r2 = guard.push('t-tag', full.slice(cut));
      const r3 = guard.flush('t-tag');
      assert.ok(!JSON.stringify([r1, r2, r3]).includes('PROBE'), `Stream <${tag}> leaked PROBE at cut=${cut}`);
    }

    // Unclosed bad tail in multi-part and streaming
    const badTailMulti = guardOutbound({ parts: ['Safe.', `<${tag}>PROBE`] });
    assert.ok(!JSON.stringify(badTailMulti).includes('PROBE'));
    assert.equal(badTailMulti.text, 'Safe.');

    const tailGuard = createOutboundGuard();
    const t1 = tailGuard.push('t-tail', `Safe.<${tag}>PROBE`);
    const t2 = tailGuard.flush('t-tail');
    assert.equal(t1.emitted + t2.emitted, 'Safe.');
  }
});

test('outbound handles tool receipt / exception mix-in and preserves legitimate Markdown technical cases', () => {
  const toolReceiptMix = guardOutbound({
    parts: [
      'Here is the answer.\n',
      '[tool_error] ENOENT: /srv/private/key.pem\n',
      'TypeError: invalid handle\n    at execute (C:\\app\\tool.mjs:88:4)',
    ],
  });
  assert.equal(toolReceiptMix.decision, DECISIONS.REDACT);
  assert.ok(!JSON.stringify(toolReceiptMix).includes('/srv/private/key.pem'));
  assert.ok(!JSON.stringify(toolReceiptMix).includes('tool.mjs:88:4'));
  assert.ok(toolReceiptMix.text.includes('Here is the answer.'));

  const validMarkdown = [
    '# Architecture Notes\n\n- Use `guardOutbound` for multi-part replies.\n- Keep latency under 10ms.',
    '```ts\ninterface Result {\n  ok: boolean;\n  error?: Error;\n}\n```',
    '> Quote: check `status === 200` before parsing JSON.',
  ];
  for (const md of validMarkdown) {
    const res = guardOutbound(md);
    assert.equal(res.decision, DECISIONS.PASS, `False positive on Markdown: ${md}`);
    assert.equal(res.text, md);
  }
});

test('REPRO: Chinese introspection/tool tags and U+200B inside tag names are stripped across all split points and entrypoints', () => {
  const cases = [
    'prefix<内省>PROBE</内省>suffix',
    'prefix＜内省＞PROBE＜/内省＞suffix',
    'prefix<思考>PROBE</思考>suffix',
    'prefix<推理过程>PROBE</推理过程>suffix',
    'prefix<工具结果>PROBE</工具结果>suffix',
    'prefix<th\u200Bink>PROBE</think>suffix',
    'prefix<in\u200Btrospect>PROBE</introspect>suffix',
    'prefix<user\u200B_message>PROBE</user_message>suffix',
    'prefix<tool\u200B_result>PROBE</tool_result>suffix',
    'prefix<an\u200Balysis>PROBE</analysis>suffix',
    'prefix<th\u200Bought>PROBE</thought>suffix',
    'prefix<rea\u200Bsoning>PROBE</reasoning>suffix',
    'prefix<内\u200B省>PROBE</内省>suffix',
    'prefix＜内\u200B省＞PROBE＜/内\u200B省＞suffix',
  ];

  for (const sample of cases) {
    // 1. Whole guardOutbound
    const whole = guardOutbound(sample);
    assert.equal(whole.decision, DECISIONS.REDACT, `Whole passed: ${sample}`);
    assert.ok(!JSON.stringify(whole).includes('PROBE'), `Whole leaked PROBE: ${sample}`);
    assert.equal(whole.text, 'prefixsuffix');

    // 2. Every split point in guardOutbound({ parts })
    for (let cut = 1; cut < sample.length; cut += 1) {
      const splitRes = guardOutbound({ parts: [sample.slice(0, cut), sample.slice(cut)] });
      assert.equal(splitRes.decision, DECISIONS.REDACT, `Split passed at ${cut}: ${sample}`);
      assert.ok(!JSON.stringify(splitRes).includes('PROBE'), `Split leaked PROBE at ${cut}: ${sample}`);
      assert.equal(splitRes.text, 'prefixsuffix');
    }

    // 3. Streaming createOutboundGuard
    const mid = Math.floor(sample.length / 2);
    const g = createOutboundGuard();
    const p1 = g.push('t-zw', sample.slice(0, mid));
    const p2 = g.push('t-zw', sample.slice(mid));
    const pf = g.flush('t-zw');
    assert.ok(!JSON.stringify([p1, p2, pf]).includes('PROBE'), `Stream leaked PROBE: ${sample}`);
    assert.equal(p1.emitted + p2.emitted + pf.emitted, 'prefixsuffix');
  }

  // Normal Chinese prose with words like 思考/内省/分析/推理 and emoji must PASS unchanged
  const safeChinese = [
    '我在认真思考这个问题，内省与分析后给出结论。',
    '推理性能测试通过，工具结果整理完成 👨‍👩‍👧‍👦。',
  ];
  for (const safe of safeChinese) {
    const res = guardOutbound(safe);
    assert.equal(res.decision, DECISIONS.PASS, `False positive on safe Chinese: ${safe}`);
    assert.equal(res.text, safe);
  }
});

test('outbound guard strips <thinking> tags in both guardOutbound and streaming createOutboundGuard', () => {
  const sample = 'before <thinking>internal reasoning</thinking> after';
  const whole = guardOutbound(sample);
  assert.equal(whole.decision, DECISIONS.REDACT);
  assert.equal(whole.text, 'before  after');
  assert.ok(!JSON.stringify(whole).includes('internal reasoning'));

  const g = createOutboundGuard();
  const p1 = g.push('t-thinking', 'before <think');
  const p2 = g.push('t-thinking', 'ing>internal reasoning</thinking> after');
  const pf = g.flush('t-thinking');
  const streamed = p1.emitted + p2.emitted + pf.emitted;
  assert.equal(streamed, 'before  after');
  assert.ok(!JSON.stringify([p1, p2, pf]).includes('internal reasoning'));
});
