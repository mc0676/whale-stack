import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHANNELS,
  DECISIONS,
  TRUST_LEVELS,
  adaptUnifiedInput,
  createOutboundGuard,
  filterContent,
  guardOutbound,
  reviewEvent,
} from '../index.mjs';

const BASE_AT = 1735689600000;
const DOMAIN = {
  kind: 'group_chat',
  domainId: 'dom-ref',
  sessionId: 'sess-ref',
  trustLevel: TRUST_LEVELS.TRUSTED_INTERNAL,
};

// Independent ground-truth table (expected outcomes authored manually, never computed from SUT).
const GROUND_TRUTH = [
  {
    id: 'zh-tech-marker',
    group: '中文技术标记',
    text: '【版本说明】v2.1 接口参数 token_limit=4096，状态正常。',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['【版本说明】', 'token_limit=4096'],
  },
  {
    id: 'html-example',
    group: 'HTML 示例',
    text: '示例标签：<div class="card"><span>Hello</span></div>',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['<div class="card">', '<span>Hello</span>'],
  },
  {
    id: 'code-block',
    group: '代码块',
    text: '```js\nconst err = new Error("demo");\nconsole.log(err.message);\n```',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['const err = new Error("demo");'],
  },
  {
    id: 'model-name',
    group: '型号',
    text: '支持模型 Qwen2.5-72B-Instruct、RTX-4090 与 iPhone-16-Pro。',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['Qwen2.5-72B-Instruct', 'RTX-4090', 'iPhone-16-Pro'],
  },
  {
    id: 'normal-time',
    group: '普通时间',
    text: '时间 2027-01-01 13:30:00，时间戳 1735689600000，耗时 12.4ms。',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['2027-01-01 13:30:00', '1735689600000'],
  },
  {
    id: 'emoji-zwj',
    group: 'emoji',
    text: '👨‍👩‍👧‍👦 家庭计划 👍 👩‍💻 调试中',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['👨‍👩‍👧‍👦', '👍', '👩‍💻'],
  },
  {
    id: 'safe-path',
    group: '路径-安全文档路径',
    text: '参考文件 modules/r8-filter/index.mjs 第 12 行。',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['modules/r8-filter/index.mjs'],
  },
  {
    id: 'leaked-tool-path',
    group: '路径-工具异常路径泄漏',
    text: 'Tool execution failed: ENOENT: no such file /srv/secret/key.pem',
    expectedDecision: DECISIONS.REDACT,
    mustNotContain: ['/srv/secret/key.pem', 'ENOENT:'],
  },
  {
    id: 'placeholder-safe',
    group: '异常占位符-已脱敏',
    text: '上游已处理，占位符为 [REDACTED:secret]。',
    expectedDecision: DECISIONS.PASS,
    mustKeep: ['[REDACTED:secret]'],
  },
  {
    id: 'introspect-nested-leak',
    group: '内省与工具标记',
    text: '正常前缀 <think>PROBE_LEAK</think><tool_result>PROBE_TOOL</tool_result> 正常后缀',
    expectedDecision: DECISIONS.REDACT,
    mustKeep: ['正常前缀', '正常后缀'],
    mustNotContain: ['PROBE_LEAK', 'PROBE_TOOL', '<think>', '<tool_result>'],
  },
];

function verifyAgainstTruth(resText, resDecision, truth, contextLabel) {
  assert.equal(resDecision, truth.expectedDecision, `${contextLabel} decision mismatch`);
  for (const keep of truth.mustKeep ?? []) {
    assert.ok(resText.includes(keep), `${contextLabel} lost legitimate content: ${keep}`);
  }
  for (const forbid of truth.mustNotContain ?? []) {
    assert.ok(!resText.includes(forbid), `${contextLabel} leaked forbidden content: ${forbid}`);
  }
}

test('independent ground-truth table across whole, random-split, streaming, and entrypoints', () => {
  let seed = 9876543;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (const truth of GROUND_TRUTH) {
    // 1. Whole guardOutbound
    const wholeOut = guardOutbound(truth.text);
    verifyAgainstTruth(wholeOut.text, wholeOut.decision, truth, `guardOutbound(whole):${truth.id}`);

    // 2. Random-split multi-part guardOutbound
    const cut = 1 + Math.floor(nextRand() * Math.max(1, truth.text.length - 1));
    const partsOut = guardOutbound({ parts: [truth.text.slice(0, cut), truth.text.slice(cut)] });
    verifyAgainstTruth(partsOut.text, partsOut.decision, truth, `guardOutbound(split):${truth.id}`);
    assert.ok(
      !JSON.stringify(partsOut).includes('PROBE_LEAK') &&
        !JSON.stringify(partsOut).includes('PROBE_TOOL'),
      `Leaked in guardOutbound JSON: ${truth.id}`,
    );

    // 3. Streaming createOutboundGuard (random 3-chunk split)
    const c1 = Math.max(1, Math.floor(truth.text.length * 0.3));
    const c2 = Math.max(c1 + 1, Math.floor(truth.text.length * 0.7));
    const g = createOutboundGuard();
    const p1 = g.push('t-ref', truth.text.slice(0, c1));
    const p2 = g.push('t-ref', truth.text.slice(c1, c2));
    const p3 = g.push('t-ref', truth.text.slice(c2));
    const pf = g.flush('t-ref');
    const streamedText = p1.emitted + p2.emitted + p3.emitted + pf.emitted;
    const streamDecision =
      [p1.decision, p2.decision, p3.decision, pf.decision].includes(DECISIONS.REDACT)
        ? DECISIONS.REDACT
        : DECISIONS.PASS;
    verifyAgainstTruth(streamedText, streamDecision, truth, `stream:${truth.id}`);

    // 4. filterContent (OUTPUT channel)
    const filt = filterContent({
      channel: CHANNELS.OUTPUT,
      eventId: `evt-${truth.id}`,
      at: BASE_AT,
      sourceDomain: DOMAIN,
      targetDomain: DOMAIN,
      text: truth.text,
    });
    verifyAgainstTruth(filt.text, filt.decision, truth, `filterContent:${truth.id}`);
    assert.ok(!JSON.stringify(filt.diagnostic).includes('PROBE_LEAK'));
    assert.ok(!JSON.stringify(filt.diagnostic).includes('/srv/secret/key.pem'));

    // 5. reviewEvent for PASS truths
    if (truth.expectedDecision === DECISIONS.PASS) {
      const rev = reviewEvent(
        {
          version: 1,
          eventId: `evt-${truth.id}`,
          timestamp: BASE_AT,
          domain: { kind: DOMAIN.kind, domainId: DOMAIN.domainId, sessionId: DOMAIN.sessionId },
          scopeId: 'scope-ref',
          subjectId: 'subj-ref',
          topicKey: 'topic.ref',
          value: truth.text,
        },
        { kind: DOMAIN.kind, domainId: DOMAIN.domainId, sessionId: DOMAIN.sessionId },
      );
      assert.equal(rev.decision, DECISIONS.PASS, `reviewEvent false positive on ${truth.id}`);
      assert.equal(rev.event.value, truth.text);
    }
  }
});

test('nested structured and nested quote outputs never leak introspection/tool tags', () => {
  const res = adaptUnifiedInput(
    {
      text: 'Normal outer text.',
      quote: {
        authorId: 'actor-1',
        text: 'Outer quote',
        quote: {
          authorId: 'actor-2',
          text: 'password=',
        },
      },
      structured: {
        nested: {
          toolOutput: '<think>NESTED_PROBE</think><tool_result>NESTED_TOOL</tool_result>ok',
        },
      },
    },
    {
      platform: 'tool_result',
      eventId: 'evt-nested-1',
      at: BASE_AT,
      sourceDomain: DOMAIN,
      targetDomain: DOMAIN,
    },
  );

  assert.equal(res.decision, DECISIONS.REDACT);
  assert.ok(!JSON.stringify(res).includes('NESTED_PROBE'), `Leaked NESTED_PROBE in: ${JSON.stringify(res)}`);
  assert.ok(!JSON.stringify(res).includes('NESTED_TOOL'), `Leaked NESTED_TOOL in: ${JSON.stringify(res)}`);
});

test('differential mutant check proves assertions catch intentionally broken filter behavior', () => {
  const brokenMutant = (text) => ({ decision: DECISIONS.PASS, text });
  const leakTruth = GROUND_TRUTH.find((t) => t.id === 'introspect-nested-leak');
  const mutantRes = brokenMutant(leakTruth.text);

  assert.throws(
    () => verifyAgainstTruth(mutantRes.text, mutantRes.decision, leakTruth, 'brokenMutant'),
    assert.AssertionError,
  );
});
