import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createToolTrace,
  classifyError,
  TOOL_STATES,
  UNKNOWN_TOOL_NAME,
  KNOWN_WHALE_TOOLS,
} from '../index.mjs';
import { analyzeSnapshot } from '../../health-dashboard/analytics.mjs';

const EXPECTED_KEYS = ['id', 'turnId', 'name', 'state', 'startedAt', 'finishedAt', 'retryOf'];

test('basic start/finish lifecycle uses injectable clock and emits frozen 7-field record', () => {
  let clock = 1_700_000_000_000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['whale_memory'],
    emit: (r) => emitted.push(r),
  });

  const started = trace.start({ id: 'call-1', turnId: 'turn-1', name: 'whale_memory' });
  assert.equal(started.accepted, true);
  assert.equal(started.startedAt, 1_700_000_000_000);

  clock += 350;
  const done = trace.finish({ id: 'call-1', state: TOOL_STATES.OK });
  assert.equal(done.emitted, true);
  assert.equal(emitted.length, 1);

  const rec = emitted[0];
  assert.deepEqual(Object.keys(rec), EXPECTED_KEYS);
  assert.equal(Object.isFrozen(rec), true);
  assert.deepEqual(rec, {
    id: 'call-1',
    turnId: 'turn-1',
    name: 'whale_memory',
    state: 'ok',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_000_350,
    retryOf: null,
  });

  trace.close();
});

test('error classification uses only fixed enums and never leaks error messages', () => {
  const secretMsg = 'SENSITIVE_TOKEN_SHOULD_NEVER_LEAK_12345';
  const abortErr = Object.assign(new Error(secretMsg), { name: 'AbortError' });
  const timeoutErr = Object.assign(new Error(secretMsg), { name: 'TimeoutError' });
  const etimedoutErr = Object.assign(new Error(secretMsg), { code: 'ETIMEDOUT' });
  const blockedErr = Object.assign(new Error(secretMsg), { code: 'EACCES' });
  const genericErr = new Error(secretMsg);

  assert.equal(classifyError(abortErr), 'cancelled');
  assert.equal(classifyError(timeoutErr), 'timeout');
  assert.equal(classifyError(etimedoutErr), 'timeout');
  assert.equal(classifyError(blockedErr), 'blocked');
  assert.equal(classifyError(genericErr), 'error');
  assert.equal(classifyError(secretMsg), 'error');

  const emitted = [];
  const trace = createToolTrace({
    now: () => 1000,
    allowedNames: ['whale_browser'],
    emit: (r) => emitted.push(r),
  });

  trace.start({ id: 'e-1', turnId: 't-1', name: 'whale_browser' });
  trace.finish({ id: 'e-1', error: abortErr });
  trace.start({ id: 'e-2', turnId: 't-1', name: 'whale_browser' });
  trace.finish({ id: 'e-2', error: timeoutErr });
  trace.start({ id: 'e-3', turnId: 't-1', name: 'whale_browser' });
  trace.finish({ id: 'e-3', error: blockedErr });
  trace.start({ id: 'e-4', turnId: 't-1', name: 'whale_browser' });
  trace.finish({ id: 'e-4', error: genericErr });

  assert.deepEqual(
    emitted.map((r) => r.state),
    ['cancelled', 'timeout', 'blocked', 'error'],
  );
  assert.equal(JSON.stringify(emitted).includes(secretMsg), false);
});

test('duplicate starts, duplicate finishes, and out-of-order concurrent completions are handled accurately', () => {
  let clock = 5000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['tool_a', 'tool_b'],
    emit: (r) => emitted.push(r),
  });

  // 乱序：先 finish 未 start 的调用
  const unknownRes = trace.finish({ id: 'ghost-1', state: 'ok' });
  assert.equal(unknownRes.emitted, false);
  assert.equal(unknownRes.reason, 'unknown_id');

  // 并发开始 A 与 B
  assert.equal(trace.start({ id: 'call-a', turnId: 'turn-1', name: 'tool_a' }).accepted, true);
  clock += 10;
  assert.equal(trace.start({ id: 'call-b', turnId: 'turn-2', name: 'tool_b' }).accepted, true);

  // 重复 start A
  const dupStart = trace.start({ id: 'call-a', turnId: 'turn-1', name: 'tool_a' });
  assert.equal(dupStart.accepted, false);
  assert.equal(dupStart.reason, 'duplicate_id');

  // 乱序结束：B 先完成，A 后完成
  clock += 40;
  assert.equal(trace.finish({ id: 'call-b', state: 'ok' }).emitted, true);
  clock += 100;
  assert.equal(trace.finish({ id: 'call-a', state: 'ok' }).emitted, true);

  // 重复 finish A
  const dupFinish = trace.finish({ id: 'call-a', state: 'error' });
  assert.equal(dupFinish.emitted, false);
  assert.equal(dupFinish.reason, 'duplicate_finish');

  assert.deepEqual(emitted.map((r) => r.id), ['call-b', 'call-a']);
  assert.equal(emitted[0].finishedAt - emitted[0].startedAt, 40);
  assert.equal(emitted[1].finishedAt - emitted[1].startedAt, 150);

  const st = trace.stats();
  assert.equal(st.duplicateStarts, 1);
  assert.equal(st.duplicateFinishes, 1);
  assert.equal(st.unknownFinishes, 1);
  assert.equal(st.emitted, 2);
  assert.equal(st.pending, 0);
});

test('retries are recorded ONLY when retryOf is explicitly provided and not self-referential', () => {
  const emitted = [];
  const trace = createToolTrace({
    now: () => 2000,
    allowedNames: ['whale_bili_search'],
    emit: (r) => emitted.push(r),
  });

  // 同回合同名调用两次但不传 retryOf：不得猜测为重试
  trace.start({ id: 's-1', turnId: 't-1', name: 'whale_bili_search' });
  trace.finish({ id: 's-1', state: 'error' });
  trace.start({ id: 's-2', turnId: 't-1', name: 'whale_bili_search' });
  trace.finish({ id: 's-2', state: 'ok' });

  // 显式 retryOf：计为重试
  trace.start({ id: 's-3', turnId: 't-1', name: 'whale_bili_search', retryOf: 's-1' });
  trace.finish({ id: 's-3', state: 'ok' });

  // 自引用 retryOf：清零
  trace.start({ id: 's-4', turnId: 't-1', name: 'whale_bili_search', retryOf: 's-4' });
  trace.finish({ id: 's-4', state: 'ok' });

  assert.deepEqual(
    emitted.map((r) => r.retryOf),
    [null, null, 's-1', null],
  );
});

test('cancelTurn cancels only the targeted turn and leaves other turns intact', () => {
  let clock = 10_000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['whale_qq'],
    emit: (r) => emitted.push(r),
  });

  trace.start({ id: 'c-1', turnId: 'turn-alpha', name: 'whale_qq' });
  trace.start({ id: 'c-2', turnId: 'turn-alpha', name: 'whale_qq' });
  trace.start({ id: 'c-3', turnId: 'turn-beta', name: 'whale_qq' });
  trace.start({ id: 'c-4', turnId: null, name: 'whale_qq' });

  // 无效/空 turnId 不得误取消 null turn
  assert.equal(trace.cancelTurn(null), 0);
  assert.equal(trace.cancelTurn('group:123456'), 0);

  clock += 200;
  assert.equal(trace.cancelTurn('turn-alpha'), 2);
  assert.equal(trace.stats().pending, 2);

  clock += 300;
  trace.finish({ id: 'c-3', state: 'ok' });
  trace.finish({ id: 'c-4', state: 'ok' });

  assert.deepEqual(
    emitted.map((r) => [r.id, r.state]),
    [['c-1', 'cancelled'], ['c-2', 'cancelled'], ['c-3', 'ok'], ['c-4', 'ok']],
  );
});

test('sweep expires only entries at or past timeoutMs with finishedAt=null (left-closed right-open)', () => {
  let clock = 1000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['whale_video'],
    timeoutMs: 5000,
    emit: (r) => emitted.push(r),
  });

  trace.start({ id: 'old-1', turnId: 't-1', name: 'whale_video' }); // t=1000
  clock = 1001;
  trace.start({ id: 'new-1', turnId: 't-1', name: 'whale_video' }); // t=1001

  // 边界：t=5999 -> old-1 耗时 4999 < 5000，不得超时
  clock = 5999;
  assert.equal(trace.sweep(), 0);

  // 边界：t=6000 -> old-1 耗时 5000 >= 5000，超时；new-1 耗时 4999 < 5000，保留
  clock = 6000;
  assert.equal(trace.sweep(), 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].id, 'old-1');
  assert.equal(emitted[0].state, 'timeout');
  assert.equal(emitted[0].finishedAt, null);
  assert.equal(trace.stats().pending, 1);
});

test('anonymous sentinels block raw IDs, dynamic tool names, and extra payload fields', () => {
  const emitted = [];
  // 默认不传 allowedNames 时 fail-closed
  const strictDefault = createToolTrace({
    now: () => 100,
    emit: (r) => emitted.push(r),
  });

  const s1 = strictDefault.start({
    id: 'onebot-group-123456789',
    turnId: 'group:123456789',
    name: 'whale_memory', // 未在默认空 allowlist 中
    retryOf: '123456789', // 纯数字疑似账号，拒绝
    args: { secret: 'ARG_LEAK' },
    result: { text: 'RES_LEAK' },
    userId: '987654321',
    chatId: 'private:987654321',
    extra: 'EXTRA_LEAK',
  });

  assert.equal(s1.accepted, true);
  assert.ok(s1.id.startsWith('anon-call-'));
  assert.equal(s1.turnId, null);
  assert.equal(s1.name, UNKNOWN_TOOL_NAME);
  assert.equal(s1.retryOf, null);

  strictDefault.finish({
    id: s1.id,
    state: 'ok',
    result: 'FINISH_LEAK',
    error: { message: 'ERR_LEAK' },
  });

  assert.equal(emitted.length, 1);
  assert.deepEqual(Object.keys(emitted[0]), EXPECTED_KEYS);
  const json = JSON.stringify(emitted[0]);
  for (const forbidden of ['123456789', '987654321', 'ARG_LEAK', 'RES_LEAK', 'EXTRA_LEAK', 'FINISH_LEAK', 'ERR_LEAK', 'onebot-group', 'whale_memory']) {
    assert.equal(json.includes(forbidden), false, `leaked forbidden token: ${forbidden}`);
  }
});

test('maxPending sweeps expired first then drops excess, maxCompletedIds stays bounded, close is idempotent', () => {
  let clock = 1000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['t'],
    maxPending: 2,
    timeoutMs: 1000,
    maxCompletedIds: 2,
    emit: (r) => emitted.push(r),
  });

  assert.equal(trace.start({ id: 'p1', turnId: 't1', name: 't' }).accepted, true);
  assert.equal(trace.start({ id: 'p2', turnId: 't1', name: 't' }).accepted, true);

  // 未超时时超出 maxPending 被丢弃
  const dropped = trace.start({ id: 'p3', turnId: 't1', name: 't' });
  assert.equal(dropped.accepted, false);
  assert.equal(dropped.reason, 'max_pending_exceeded');
  assert.equal(trace.stats().dropped, 1);

  // 时钟推进超过 timeoutMs 后，start 自动触发 sweep 腾出槽位
  clock = 2500;
  assert.equal(trace.start({ id: 'p4', turnId: 't1', name: 't' }).accepted, true);
  assert.equal(trace.stats().timedOut, 2);
  assert.equal(trace.stats().completedTracked, 2);

  // 完成 p4 后，completedIds 保持 <= 2
  trace.finish({ id: 'p4', state: 'ok' });
  assert.equal(trace.stats().completedTracked, 2);

  // close 回收剩余 pending 且幂等
  trace.start({ id: 'p5', turnId: 't1', name: 't' });
  assert.equal(trace.close(), 1);
  assert.equal(trace.close(), 0);
  assert.equal(trace.stats().closed, true);
  assert.equal(trace.start({ id: 'p6', turnId: 't1', name: 't' }).accepted, false);
  assert.equal(trace.finish({ id: 'p5', state: 'ok' }).emitted, false);
  assert.equal(trace.cancelTurn('t1'), 0);
  assert.equal(trace.sweep(), 0);
});

test('throwing, rejecting, and hanging emit callbacks never break or block caller', async () => {
  const errorReasons = [];
  const traceThrow = createToolTrace({
    now: () => 100,
    allowedNames: ['t'],
    emit: () => { throw new Error('emit boom'); },
    onEmitError: (r) => errorReasons.push(r),
  });
  traceThrow.start({ id: 'x1', name: 't' });
  assert.doesNotThrow(() => traceThrow.finish({ id: 'x1', state: 'ok' }));

  const traceReject = createToolTrace({
    now: () => 100,
    allowedNames: ['t'],
    emit: () => Promise.reject(new Error('emit reject')),
    onEmitError: (r) => errorReasons.push(r),
  });
  traceReject.start({ id: 'x2', name: 't' });
  assert.doesNotThrow(() => traceReject.finish({ id: 'x2', state: 'ok' }));

  const traceHang = createToolTrace({
    now: () => 100,
    allowedNames: ['t'],
    emit: () => new Promise(() => {}), // 永不 resolve
  });
  traceHang.start({ id: 'x3', name: 't' });
  assert.equal(traceHang.finish({ id: 'x3', state: 'ok' }).emitted, true);

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(errorReasons, ['emit_threw', 'emit_rejected']);
});

test('emitted records are directly compatible with modules/health-dashboard/analytics.mjs', () => {
  let clock = 1_700_000_000_000;
  const records = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: KNOWN_WHALE_TOOLS,
    emit: (r) => records.push(r),
  });

  trace.start({ id: 'k1', turnId: 'turn-1', name: 'whale_memory' });
  clock += 200;
  trace.finish({ id: 'k1', state: TOOL_STATES.OK });

  trace.start({ id: 'k2', turnId: 'turn-1', name: 'whale_video' });
  clock += 500;
  trace.finish({ id: 'k2', state: TOOL_STATES.ERROR });

  trace.start({ id: 'k3', turnId: 'turn-1', name: 'whale_video', retryOf: 'k2' });
  clock += 6000;
  trace.finish({ id: 'k3', state: TOOL_STATES.OK });

  trace.start({ id: 'k4', turnId: 'turn-1', name: 'whale_browser' });
  clock += 100;
  trace.finish({ id: 'k4', state: TOOL_STATES.CANCELLED });

  trace.start({ id: 'k5', turnId: 'turn-1', name: 'whale_qq' });
  trace.finish({ id: 'k5', state: TOOL_STATES.UNOBSERVABLE, finishedAt: null });

  const view = analyzeSnapshot({
    version: 1,
    from: 1_700_000_000_000,
    to: clock + 1000,
    coverage: [{ from: 1_700_000_000_000, to: clock + 1000 }],
    services: [],
    turns: [{
      id: 'turn-1',
      channel: 'ch-test',
      at: 1_700_000_000_000,
      endedAt: clock + 500,
      status: '已回复',
      replyCount: 1,
      requests: [],
    }],
    tools: records,
  }, { slowThresholdMs: 5000 });

  assert.equal(view.tools.totals.calls, 5);
  assert.equal(view.tools.totals.successes, 2); // k1, k3
  assert.equal(view.tools.totals.failures, 1); // k2
  assert.equal(view.tools.totals.cancelled, 1); // k4
  assert.equal(view.tools.totals.unknownState, 1); // k5 unobservable
  assert.equal(view.tools.totals.retries, 1); // k3 retryOf k2
  assert.equal(view.tools.totals.slowCalls, 1); // k3 6000ms
  assert.equal(view.tools.totals.missingFinishedAtCount, 1); // k5
  // 有效耗时 [100, 200, 500, 6000] -> P50=200, P95=6000
  assert.equal(view.tools.totals.p50Ms, 200);
  assert.equal(view.tools.totals.p95Ms, 6000);
});
