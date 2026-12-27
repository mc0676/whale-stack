import test from 'node:test';
import assert from 'node:assert/strict';
import { historyExcerpt, projectHistory, snapshotProjection } from '../../../bridge/adapters/dsh-bridge-context/history-projection.mjs';
import { observeRequests } from '../../../bridge/adapters/dsh-bridge-context/request-meter.mjs';
import { apply as applyToolHistory } from '../../../bridge/adapters/dsh-bridge-context/tool-history.mjs';
import { deepFreeze, withEnv } from '../helpers/env.mjs';

const onebotUser = (text) => ({
  role: 'user',
  source: { kind: 'plugin:dsh-onebot' },
  content: [{ type: 'text', text }],
});

const toolCallMsg = (...calls) => ({
  role: 'assistant',
  content: calls.map(({ id, name }) => ({ type: 'tool-call', id, name })),
});

const toolResultMsg = (id, text, { isError = false, kind = 'tool', callId = id, extraBlocks = [] } = {}) => ({
  role: 'tool',
  toolCallId: id,
  isError,
  source: { kind, callId },
  content: [{ type: 'text', text }, ...extraBlocks],
});

const finalTextMsg = (text = 'ok') => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});

const completedFillerTurns = (count, tag = 'z') => {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(onebotUser(`${tag}${i}`), finalTextMsg(`r${i}`));
  }
  return out;
};

test('pairing by toolCallId handles out-of-order, interleaved, multi-step calls and ignores duplicates/non-matching tools', () => {
  const blob1 = 'a'.repeat(2400);
  const blob2 = 'b'.repeat(2400);
  const blob3 = 'c'.repeat(2400);
  const blob4 = 'd'.repeat(2400);
  const blobDup = 'e'.repeat(2400);
  const blobWrite = 'f'.repeat(2400);
  const blobBadKind = 'g'.repeat(2400);
  const blobBadCallId = 'h'.repeat(2400);
  const blobMultiBlock = 'i'.repeat(2400);

  const messages = [
    onebotUser('t0'),
    toolCallMsg({ id: 'c1', name: 'bash' }, { id: 'c2', name: 'read' }),
    // Out-of-order results (c2 before c1)
    toolResultMsg('c2', blob2),
    toolCallMsg({ id: 'c3', name: 'write' }, { id: 'c4', name: 'edit' }, { id: 'c5', name: 'whale_memory' }),
    toolResultMsg('c3', blobWrite),
    toolResultMsg('c4', blobWrite),
    toolResultMsg('c5', blobWrite),
    // Interleaved non-tool message
    { role: 'user', source: { kind: 'system-note' }, content: [{ type: 'text', text: 'note' }] },
    toolResultMsg('c1', blob1),
    // Duplicate toolCallId -> ambiguous, must be untouched
    toolCallMsg({ id: 'cdup', name: 'bash' }),
    toolResultMsg('cdup', blobDup),
    toolResultMsg('cdup', blobDup),
    // Bad source.kind / callId / multi-block
    toolCallMsg({ id: 'cbk', name: 'bash' }, { id: 'cbc', name: 'read' }, { id: 'cmb', name: 'read' }),
    toolResultMsg('cbk', blobBadKind, { kind: 'other' }),
    toolResultMsg('cbc', blobBadCallId, { callId: 'wrong-id' }),
    toolResultMsg('cmb', blobMultiBlock, { extraBlocks: [{ type: 'image', data: '' }] }),
    // Multi-step follow-up valid call in same turn
    toolCallMsg({ id: 'c6', name: 'read' }, { id: 'c7', name: 'bash' }),
    toolResultMsg('c6', blob3),
    toolResultMsg('c7', blob4),
    finalTextMsg('done'),
    // 5 completed exchanges -> finished - 0 === 5
    ...completedFillerTurns(5, 'm'),
    onebotUser('scalar_query'),
  ];

  const out = projectHistory(messages, false);
  assert.equal(out.restored, false);
  assert.equal(out.trimmed, 4);

  // Valid bash/read outputs were excerpted
  for (const id of ['c1', 'c2', 'c6', 'c7']) {
    const idx = messages.findIndex((m) => m.toolCallId === id);
    assert.notEqual(out.messages[idx].content[0].text, messages[idx].content[0].text);
    assert.ok(out.messages[idx].content[0].text.includes('历史工具输出节选'));
  }

  // Non-bash/read, duplicates, mismatched source, and multi-block stay identical
  for (const idx of [4, 5, 6, 10, 11, 13, 14, 15]) {
    assert.equal(out.messages[idx], messages[idx]);
  }
});

test('age boundary keeps finished-age === 4 and trims at === 5; pending end turn is never folded', () => {
  const blob = 'k'.repeat(2400);
  const build = (extraCompleted) => [
    onebotUser('t0'),
    toolCallMsg({ id: 'k1', name: 'bash' }),
    toolResultMsg('k1', blob),
    finalTextMsg('done'),
    ...completedFillerTurns(extraCompleted, 'p'),
    onebotUser('scalar_next'),
  ];

  const at4 = projectHistory(build(3));
  assert.equal(at4.trimmed, 0);
  assert.equal(at4.restored, false);

  const at5 = projectHistory(build(4));
  assert.equal(at5.trimmed, 1);
  assert.equal(at5.restored, false);

  // Unfinished turn at end of history (no final assistant text)
  const pendingTail = [
    onebotUser('t0'),
    toolCallMsg({ id: 'k2', name: 'bash' }),
    toolResultMsg('k2', blob),
  ];
  const outTail = projectHistory(pendingTail);
  assert.equal(outTail.trimmed, 0);
  assert.equal(outTail.restored, false);
  assert.equal(outTail.messages, pendingTail);
});

test('strict contract: interrupted originating turn without final assistant response must not fold its call', () => {
  const blob = 'q'.repeat(2400);
  const messages = [
    // Turn 0 has a tool-call + tool-result but NO final assistant text
    onebotUser('t0'),
    toolCallMsg({ id: 'orphan-1', name: 'bash' }),
    toolResultMsg('orphan-1', blob),
    // 5 subsequent completed turns (Turns 1..5)
    ...completedFillerTurns(5, 'n'),
    // Active Turn 6
    onebotUser('scalar_current'),
  ];

  const out = projectHistory(messages, false);
  // Contract: "Require a final assistant response in the originating turn... Never fold a pending call."
  assert.equal(out.trimmed, 0);
  assert.equal(out.messages, messages);
});

test('failure retention, non-false isError, pending keywords, and status line extraction cap', () => {
  const blob = 'm'.repeat(2400);
  const cases = [
    toolResultMsg('e1', blob, { isError: true }),
    { role: 'tool', toolCallId: 'e2', source: { kind: 'tool', callId: 'e2' }, content: [{ type: 'text', text: blob }] },
    toolResultMsg('e3', 'still running\n' + blob),
    toolResultMsg('e4', 'in progress\n' + blob),
    toolResultMsg('e5', 'waiting for\n' + blob),
    toolResultMsg('e6', 'timeout\n' + blob),
    toolResultMsg('e7', '未完成\n' + blob),
    toolResultMsg('e8', '处理中\n' + blob),
    toolResultMsg('e9', '失败\n' + blob),
    toolResultMsg('e10', '出错\n' + blob),
  ];

  const ids = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10'];
  const messages = [
    onebotUser('t0'),
    toolCallMsg(...ids.map((id) => ({ id, name: 'bash' }))),
    ...cases,
    finalTextMsg('done'),
    ...completedFillerTurns(5, 'x'),
    onebotUser('scalar_go'),
  ];

  const out = projectHistory(messages);
  assert.equal(out.trimmed, 0);
  assert.equal(out.messages, messages);

  // Status line extraction: at most 2 matching lines <= 100 chars; >100 chars skipped
  const longPath = 'path: ' + 'p'.repeat(110);
  const textWithStatuses = [
    'h'.repeat(120),
    longPath,
    'exit code: 0',
    'status: ok',
    'saved to: /tmp/out.bin',
    'z'.repeat(2400),
  ].join('\n');
  const excerpt = historyExcerpt(textWithStatuses);
  assert.ok(excerpt);
  assert.ok(!excerpt.includes(longPath));
  assert.ok(excerpt.includes('exit code: 0'));
  assert.ok(excerpt.includes('status: ok'));
  assert.ok(!excerpt.includes('saved to: /tmp/out.bin'));
});

test('restoration triggers and selective term overlap exemption', () => {
  const blob1 = 'alpha_beta_01 ' + 'r'.repeat(2400);
  const blob2 = 'gamma_delta_02 ' + 's'.repeat(2400);
  const blob3 = '中文词组示例 ' + 't'.repeat(2400);
  const base = [
    onebotUser('t0'),
    toolCallMsg({ id: 'r1', name: 'bash' }, { id: 'r2', name: 'read' }, { id: 'r3', name: 'read' }),
    toolResultMsg('r1', blob1),
    toolResultMsg('r2', blob2),
    toolResultMsg('r3', blob3),
    finalTextMsg('done'),
    ...completedFillerTurns(5, 'w'),
  ];

  // quoted=true forces restore
  const qOut = projectHistory([...base, onebotUser('scalar')], true);
  assert.equal(qOut.restored, true);
  assert.equal(qOut.trimmed, 0);

  // Follow-up keywords force restore
  for (const kw of ['原文', '详情', '日志', 'retry', 'previous', '第12行']) {
    const out = projectHistory([...base, onebotUser(kw)]);
    assert.equal(out.restored, true, `expected restore for keyword: ${kw}`);
    assert.equal(out.trimmed, 0);
  }

  // Non-text-only active user message forces restore
  const multiBlockUser = {
    role: 'user',
    source: { kind: 'plugin:dsh-onebot' },
    content: [{ type: 'text', text: 'scalar' }, { type: 'image', data: '' }],
  };
  assert.equal(projectHistory([...base, multiBlockUser]).restored, true);

  // Selective term exemption: ASCII 5+ token protects only r1; CJK 4+ token protects only r3
  const asciiOut = projectHistory([...base, onebotUser('alpha_beta_01')]);
  assert.equal(asciiOut.restored, false);
  assert.equal(asciiOut.trimmed, 2);
  assert.equal(asciiOut.messages[2], base[2]);
  assert.notEqual(asciiOut.messages[3], base[3]);
  assert.notEqual(asciiOut.messages[4], base[4]);

  const cjkOut = projectHistory([...base, onebotUser('中文词组')]);
  assert.equal(cjkOut.restored, false);
  assert.equal(cjkOut.trimmed, 2);
  assert.notEqual(cjkOut.messages[2], base[2]);
  assert.notEqual(cjkOut.messages[3], base[3]);
  assert.equal(cjkOut.messages[4], base[4]);
});

test('original deeply frozen array and untouched elements stay completely immutable', () => {
  const blob1 = 'u'.repeat(2400);
  const blob2 = 'v'.repeat(2400);
  const raw = deepFreeze([
    onebotUser('t0'),
    toolCallMsg({ id: 'u1', name: 'bash' }, { id: 'u2', name: 'read' }),
    toolResultMsg('u1', blob1),
    toolResultMsg('u2', 'short'),
    finalTextMsg('done'),
    ...completedFillerTurns(5, 'y'),
    onebotUser('scalar_imm'),
  ]);

  const out = projectHistory(raw);
  assert.notEqual(out.messages, raw);
  assert.equal(out.trimmed, 1);
  // Untouched entries preserve identity
  assert.equal(out.messages[3], raw[3]);
  assert.equal(out.messages[0], raw[0]);
  // Original remains unchanged
  assert.equal(raw[2].content[0].text, blob1);
  assert.equal(blob2.length, 2400);
});

test('snapshotProjection clear, re-arm, 10s timer release, guarded invocations, and metrics', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const proj = snapshotProjection();
  const blob = 'w'.repeat(2400);
  const sample = [
    onebotUser('t0'),
    toolCallMsg({ id: 's1', name: 'bash' }),
    toolResultMsg('s1', blob),
    finalTextMsg('done'),
    ...completedFillerTurns(5, 's'),
    onebotUser('scalar_snap'),
  ];

  class Host {
    constructor(id) { this.id = id; }
    deriveMessages(..._args) { return sample; }
  }

  const s = new Host('sid-1');
  const c1 = new AbortController();
  const c2 = new AbortController();

  // clear(sid) restores prototype
  proj.arm(s, c1.signal, false);
  assert.notEqual(s.deriveMessages, Host.prototype.deriveMessages);
  proj.clear('sid-1');
  assert.equal(s.deriveMessages, Host.prototype.deriveMessages);

  // Re-arm replaces prior override cleanly; aborting old signal does not affect new arm
  proj.arm(s, c1.signal, false);
  proj.arm(s, c2.signal, false);
  c1.abort();
  assert.notEqual(s.deriveMessages, Host.prototype.deriveMessages);
  c2.abort();
  assert.equal(s.deriveMessages, Host.prototype.deriveMessages);

  // 10,000 ms auto-release
  proj.arm(s, undefined, false);
  t.mock.timers.tick(9999);
  assert.notEqual(s.deriveMessages, Host.prototype.deriveMessages);
  t.mock.timers.tick(1);
  assert.equal(s.deriveMessages, Host.prototype.deriveMessages);

  // Calling with arguments passes through original without projecting
  proj.arm(s, undefined, false);
  const withArg = s.deriveMessages('arg');
  assert.equal(withArg, sample);
  assert.equal(proj.metrics.get(withArg), undefined);

  // Calling with wrong `this` passes through original without projecting
  proj.arm(s, undefined, false);
  const wrongThis = s.deriveMessages.call(new Host('other'));
  assert.equal(wrongThis, sample);
  assert.equal(proj.metrics.get(wrongThis), undefined);

  // Trimmed invocation records metrics with historySaved > 0
  proj.arm(s, undefined, false);
  const trimmed = s.deriveMessages();
  assert.notEqual(trimmed, sample);
  const mTrim = proj.metrics.get(trimmed);
  assert.equal(mTrim.historyTrimmed, 1);
  assert.ok(mTrim.historySaved > 0);
  assert.equal(mTrim.historyRestored, 0);

  // Restored invocation records metrics with historySaved === 0
  proj.arm(s, undefined, true);
  const restored = s.deriveMessages();
  assert.equal(restored, sample);
  const mRest = proj.metrics.get(restored);
  assert.equal(mRest.historyTrimmed, 0);
  assert.equal(mRest.historySaved, 0);
  assert.equal(mRest.historyRestored, 1);

  proj.dispose();
});

test('observeRequests arms/disarms projection and reports history metrics; WHALE_TOOL_HISTORY=off disables', async (t) => {
  withEnv(t, { WHALE_TOOL_HISTORY: undefined });
  const reports = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    reports.push(JSON.parse(init.body));
    return { ok: true, body: { cancel: async () => {} } };
  });

  const hooks = {};
  const meter = observeRequests({ on: (name, fn) => { hooks[name] = fn; return () => {}; } }, {}, 'http://127.0.0.1:1');
  const blob = 'z'.repeat(2400);
  const sample = [
    onebotUser('t0'),
    toolCallMsg({ id: 'o1', name: 'bash' }),
    toolResultMsg('o1', blob),
    finalTextMsg('done'),
    ...completedFillerTurns(5, 'o'),
    onebotUser('scalar_obs'),
  ];
  class Session {
    constructor(id) { this.id = id; }
    deriveMessages() { return sample; }
  }

  const sess = new Session('onebot-group-10001');
  meter.bind(sess.id, { chatId: 'group:10001', mid: '1', traceId: 'tr-1', sections: {} }, () => {});

  // agent/request arms projection
  await hooks['agent/request']({ agent: { session: sess }, signal: new AbortController().signal }, async () => ({}));
  assert.notEqual(sess.deriveMessages, Session.prototype.deriveMessages);

  // bind(sid, null) clears armed projection
  meter.bind(sess.id, null);
  assert.equal(sess.deriveMessages, Session.prototype.deriveMessages);

  // Re-bind and run agent/request -> deriveMessages -> llm/stream reports metrics
  meter.bind(sess.id, { chatId: 'group:10001', mid: '2', traceId: 'tr-2', sections: {} }, () => {});
  await hooks['agent/request']({ agent: { session: sess }, signal: new AbortController().signal }, async () => ({}));
  const projected = sess.deriveMessages();
  for await (const _chunk of hooks['llm/stream'](
    { sessionId: sess.id, provider: 'mock', model: 'm', system: '', messages: projected, tools: [], maxTokens: 16 },
    async function* () { yield { type: 'finish', reason: 'stop' }; }
  )) {}
  assert.equal(reports.length, 1);
  assert.equal(reports[0].shapes.historyTrimmed, 1);
  assert.ok(reports[0].shapes.historySaved > 0);
  assert.equal(reports[0].shapes.historyRestored, 0);

  // WHALE_TOOL_HISTORY='off' prevents arming
  process.env.WHALE_TOOL_HISTORY = 'off';
  await hooks['agent/request']({ agent: { session: sess }, signal: new AbortController().signal }, async () => ({}));
  assert.equal(sess.deriveMessages, Session.prototype.deriveMessages);

  // Stale binding (>= 300000ms) skips arming
  delete process.env.WHALE_TOOL_HISTORY;
  const baseNow = Date.now();
  t.mock.method(Date, 'now', () => baseNow);
  meter.bind(sess.id, { chatId: 'group:10001', mid: '3', traceId: 'tr-3', sections: {} }, () => {});
  t.mock.method(Date, 'now', () => baseNow + 300_000);
  await hooks['agent/request']({ agent: { session: sess }, signal: new AbortController().signal }, async () => ({}));
  assert.equal(sess.deriveMessages, Session.prototype.deriveMessages);

  meter.dispose();
});

test('whale-tool-history counts text-only bytes (32767 vs 32768), checks gates, and fails open', async (t) => {
  withEnv(t, { WHALE_PILOT_CHAT: 'group:10001', WHALE_ALL_QQ: undefined });
  let preStep;
  let pruned = 0;
  let shouldThrow = false;
  const ctx = {
    on: (name, fn) => { if (name === 'agent/pre-step') preStep = fn; },
    toolResultPruner: {
      pruneSession() {
        if (shouldThrow) throw new Error('pruner failed');
        pruned += 1;
      },
    },
  };
  applyToolHistory(ctx);

  const makeSession = (id, textBytes, extraBlocks = []) => {
    const ev = {
      type: 'tool/result',
      content: [{ type: 'text', text: 'x'.repeat(textBytes) }, ...extraBlocks],
    };
    return {
      id,
      surface: { nodes: [0] },
      eventAt: () => ev,
      deriveEventMessage: (e) => e,
    };
  };

  const enterDecision = { kind: 'enter', messages: [onebotUser('u')] };
  const run = (session, step = 1, signal = undefined, decision = enterDecision) =>
    preStep({ agent: { session }, step, signal }, async () => decision);

  // 32767 text bytes + huge non-text block -> NOT pruned
  await run(makeSession('onebot-group-10001', 32767, [{ type: 'image', data: 'z'.repeat(100000) }]));
  assert.equal(pruned, 0);

  // 32768 text bytes -> pruned once
  await run(makeSession('onebot-group-10001', 32768));
  assert.equal(pruned, 1);

  // Gates: step !== 1, aborted, non-enter, non-pilot, missing dsh-onebot message
  const ac = new AbortController();
  ac.abort();
  await run(makeSession('onebot-group-10001', 40000), 2);
  await run(makeSession('onebot-group-10001', 40000), 1, ac.signal);
  await run(makeSession('onebot-group-10001', 40000), 1, undefined, { kind: 'skip', messages: enterDecision.messages });
  await run(makeSession('onebot-group-10002', 40000));
  await run(makeSession('onebot-group-10001', 40000), 1, undefined, { kind: 'enter', messages: [{ role: 'user', content: [] }] });
  assert.equal(pruned, 1);

  // pruneSession throwing is caught (fail-open)
  shouldThrow = true;
  const origWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = origWarn; });
  const res = await run(makeSession('onebot-group-10001', 40000));
  assert.equal(res, enterDecision);
});
