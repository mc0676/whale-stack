import test from 'node:test';
import assert from 'node:assert/strict';

import { DECISIONS, createOutboundGuard } from '../index.mjs';

function streamChunks(chunks, turnId = 'round') {
  const guard = createOutboundGuard();
  let accumulated = '';
  const stepDecisions = [];
  for (const ch of chunks) {
    const res = guard.push(turnId, ch);
    assert.notEqual(res.decision, DECISIONS.BLOCK, `Unexpected block on chunk: ${JSON.stringify(ch)}`);
    accumulated += res.emitted;
    stepDecisions.push(res.decision);
  }
  const end = guard.flush(turnId);
  accumulated += end.emitted;
  stepDecisions.push(end.decision);
  return { accumulated, stepDecisions };
}

test('P0: 1-char and arbitrary 2-chunk splits never leak password= or email in accumulated emitted output', () => {
  const targets = [
    { raw: 'password=PROBE1234567890', forbidden: ['PROBE1234567890', 'password=PROBE'] },
    { raw: 'emailuserPROBE@example.com', forbidden: ['emailuserPROBE', 'example.com'] },
    { raw: '正文段落结束。\npassword=PROBE1234567890 后续说明', forbidden: ['PROBE1234567890'], mustKeep: ['正文段落结束。', '后续说明'] },
    { raw: '用户联系 emailuserPROBE@example.com 请查收', forbidden: ['emailuserPROBE', 'example.com'], mustKeep: ['用户联系', '请查收'] },
  ];

  for (const t of targets) {
    // 1. 1-char-at-a-time streaming
    const oneChar = streamChunks([...t.raw], 'round');
    for (const bad of t.forbidden) {
      assert.ok(!oneChar.accumulated.includes(bad), `1-char leaked ${bad} in: ${oneChar.accumulated}`);
    }
    for (const keep of t.mustKeep ?? []) {
      assert.ok(oneChar.accumulated.includes(keep), `1-char lost ${keep} in: ${oneChar.accumulated}`);
    }

    // 2. Every 2-chunk split point (by UTF-16 code unit)
    for (let cut = 1; cut < t.raw.length; cut += 1) {
      const twoChunk = streamChunks([t.raw.slice(0, cut), t.raw.slice(cut)], 'round');
      for (const bad of t.forbidden) {
        assert.ok(
          !twoChunk.accumulated.includes(bad),
          `2-chunk cut=${cut} leaked ${bad} in: ${twoChunk.accumulated}`,
        );
      }
    }
  }
});

test('P0: random multi-chunk splits, non-BMP surrogate splits, and normal text preserve exact content', () => {
  const normalSamples = [
    '今天天气不错，准备做模块联合验收。',
    '👨‍👩‍👧‍👦 家庭计划 👍 👩‍💻 调试中',
    'Technical note: token count is 512 and password policy requires 12 chars.',
  ];

  let seed = 424242;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (const sample of normalSamples) {
    // 1. 1-code-unit split (explicitly splits non-BMP surrogate pairs!)
    const codeUnits = Array.from({ length: sample.length }, (_, i) => sample[i]);
    const unitRes = streamChunks(codeUnits, 'round-bmp');
    assert.equal(unitRes.accumulated, sample);

    // 2. Random multi-chunk splits
    const chunks = [];
    let pos = 0;
    while (pos < sample.length) {
      const step = 1 + Math.floor(nextRand() * 5);
      chunks.push(sample.slice(pos, pos + step));
      pos += step;
    }
    const randRes = streamChunks(chunks, 'round-rand');
    assert.equal(randRes.accumulated, sample);
  }
});
