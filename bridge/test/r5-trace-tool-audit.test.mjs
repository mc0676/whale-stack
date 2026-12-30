import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import {
  createToolTrace,
  wrapToolCall,
  classifyError,
  auditToolEvents,
  auditToolSnapshot,
  OBSERVED_NAMES,
  UNKNOWN_TOOL_NAME,
  UNOBSERVABLE_TOOL_SOURCES,
} from '../../modules/tool-trace/index.mjs';
import { openHealth } from '../src/health-observer.mjs';
import { buildAbstractToolEventStream } from '../../qa/r5-trace/fixtures/abstract-scenario.mjs';

test('R5 T1: OBSERVED_NAMES includes known QQ and host tools while unknown collapses', () => {
  for (const name of ['qq_send_image', 'qq_group_history', 'b_read', 'b_grep', 'ask_user_question', 'whale_catalog']) {
    assert.equal(OBSERVED_NAMES.includes(name), true, `missing ${name}`);
  }
  const emitted = [];
  const trace = createToolTrace({ allowedNames: OBSERVED_NAMES, now: () => 1000, emit: (r) => emitted.push(r) });
  trace.start({ id: 'id-known', turnId: 'turn-1', name: 'qq_send_image' });
  trace.finish({ id: 'id-known', state: 'ok' });
  trace.start({ id: 'id-unknown', turnId: 'turn-1', name: 'dynamic_user_tool_x' });
  trace.finish({ id: 'id-unknown', state: 'ok' });
  assert.deepEqual(emitted.map((r) => r.name), ['qq_send_image', UNKNOWN_TOOL_NAME]);
  trace.close();
});

test('R5 T2: classifyError covers extended timeout/cancel/blocked codes without reading message', () => {
  const secret = 'SECRET_MSG_DO_NOT_READ';
  const make = (name, code) => Object.assign(new Error(secret), { name, code });
  assert.equal(classifyError(make('Error', 'ETIME')), 'timeout');
  assert.equal(classifyError(make('Error', 'ESOCKETTIMEDOUT')), 'timeout');
  assert.equal(classifyError(make('Error', 'ERR_TIMEOUT')), 'timeout');
  assert.equal(classifyError(make('Error', 'ERR_ACCESS_DENIED')), 'blocked');
  assert.equal(classifyError(make('Error', 'ERR_ABORTED')), 'cancelled');
  assert.equal(classifyError(make('Error', 'ECANCELED')), 'cancelled');
  const poison = {
    name: 'Error',
    code: 'ETIMEDOUT',
    get message() { throw new Error('must not read message'); },
    get stack() { throw new Error('must not read stack'); },
  };
  assert.equal(classifyError(poison), 'timeout');
});

test('R5 T3: trace clamps clock skew finish to null and tracks clockSkewFinishes', () => {
  let clock = 5000;
  const emitted = [];
  const trace = createToolTrace({ allowedNames: OBSERVED_NAMES, now: () => clock, emit: (r) => emitted.push(r) });
  trace.start({ id: 'skew-1', turnId: 'turn-1', name: 'b_read', startedAt: 5000 });
  trace.finish({ id: 'skew-1', state: 'ok', finishedAt: 4900 });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].finishedAt, null);
  assert.equal(trace.stats().clockSkewFinishes, 1);
  trace.close();
});

test('R5 T4: wrapToolCall detects Promise resolving to Node stream, Web stream, or async generator as unobservable', async () => {
  const emitted = [];
  const notes = [];
  const trace = createToolTrace({
    allowedNames: OBSERVED_NAMES,
    now: () => 2000,
    emit: (r) => emitted.push(r),
  });

  const nodeStreamFn = wrapToolCall(
    trace,
    async () => Readable.from(['chunk-a']),
    { name: 'whale_video', turnId: 'turn-s', onUnobservable: (n) => notes.push(n) },
  );
  const webStreamFn = wrapToolCall(
    trace,
    async () => new ReadableStream({ start(c) { c.enqueue('b'); c.close(); } }),
    { name: 'whale_browser', turnId: 'turn-s', onUnobservable: (n) => notes.push(n) },
  );
  const asyncGenFn = wrapToolCall(
    trace,
    async () => (async function* gen() { yield 1; })(),
    { name: 'read_page', turnId: 'turn-s', onUnobservable: (n) => notes.push(n) },
  );

  const s1 = await nodeStreamFn();
  const s2 = await webStreamFn();
  const s3 = await asyncGenFn();
  await new Promise((r) => setImmediate(r));

  assert.equal(s1.readableEnded, false);
  assert.equal(s2.locked, false);
  s1.destroy();
  await s2.cancel();
  await s3.return();

  assert.deepEqual(emitted.map((r) => r.state), ['unobservable', 'unobservable', 'unobservable']);
  assert.deepEqual(emitted.map((r) => r.finishedAt), [null, null, null]);
  assert.deepEqual(notes.map((n) => n.kind), ['stream', 'stream', 'async_iterable']);
  trace.close();
});

test('R5 T5: failing, rejecting, or hanging emit does not block caller', async () => {
  const errors = [];
  const trace = createToolTrace({
    allowedNames: OBSERVED_NAMES,
    now: () => 1000,
    emit: () => new Promise(() => {}),
    onEmitError: (r) => errors.push(r),
  });
  const fn = wrapToolCall(trace, () => 'sync-value', { name: 'whale_memory', turnId: 'turn-1' });
  const t0 = Date.now();
  assert.equal(fn(), 'sync-value');
  assert.ok(Date.now() - t0 < 200);
  assert.deepEqual(errors, []);
  trace.close();
});

test('R5 T6: health-observer persists cancelled null finish, explicit retryOf, and evicted turn fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-r5-ho-'));
  const clock = 1_767_000_000_000;
  const recent = new Map();
  const b = {
    cfg: { storage: { dbPath: join(dir, 'gateway.db') } },
    control: { recent },
    logger: { warn() {} },
  };
  writeFileSync(join(dir, 'health-history.key'), randomBytes(32));
  const health = openHealth(b, () => clock);
  t.after(() => { health.close(); rmSync(dir, { recursive: true, force: true }); });

  const turn = { trace: 'trace-evict', chat: 'group:100', at: clock - 10_000, endedAt: clock - 1_000, status: '已回复', replies: ['r1'] };
  recent.set(turn.trace, turn);
  assert.equal(health.record(turn), true);

  const c1 = randomUUID();
  const c2 = randomUUID();
  const c3 = randomUUID();

  // Valid cancelled with finishedAt: null
  assert.equal(health.tool({ traceId: turn.trace, call: c1, name: 'qq_send_image', state: 'cancelled', startedAt: clock - 8000, finishedAt: null }), true);
  // Reject self-ref retryOf and malformed retryOf
  assert.equal(health.tool({ traceId: turn.trace, call: c2, name: 'whale_browser', state: 'ok', startedAt: clock - 7000, finishedAt: clock - 6500, retryOf: c2 }), false);
  assert.equal(health.tool({ traceId: turn.trace, call: c2, name: 'whale_browser', state: 'ok', startedAt: clock - 7000, finishedAt: clock - 6500, retryOf: 'not-a-uuid' }), false);

  // Evict turn from control.recent; late report & checks should still succeed via hh_turns fallback
  recent.delete(turn.trace);
  assert.equal(health.tool({ traceId: turn.trace, call: c2, name: 'whale_browser', state: 'ok', startedAt: clock - 7000, finishedAt: clock - 6500, retryOf: c1 }), true);
  assert.equal(health.tool({ traceId: turn.trace, call: c3, name: 'b_read', state: 'error', startedAt: clock - 6000, finishedAt: clock - 5800 }), true);
  assert.equal(health.tool({ traceId: turn.trace, checks: [[c1, 1], [c2, 3], [c3, 2]] }), true);
  // Absent traceId must still be rejected
  assert.equal(health.tool({ traceId: 'absent-trace-xyz', call: randomUUID(), name: 'b_read', state: 'ok', startedAt: clock - 5000, finishedAt: clock - 4900 }), false);

  const snap = health.snapshot(clock - 20_000, clock + 1000);
  const audit = auditToolSnapshot(snap, { slowMs: 5000 });
  assert.equal(audit.turns.checked, 1);
  assert.equal(audit.completeness.denominator, 3);
  assert.equal(audit.completeness.numerator, 3);
  assert.equal(audit.completeness.rate, 1);
  assert.equal(audit.completeness.noResult, 1);
  assert.equal(audit.completeness.resultOnly, 1);
  assert.equal(audit.retries.explicitRetries, 1);
  assert.equal(audit.failureBreakdown.cancelled, 1);
  assert.equal(audit.failureBreakdown.error, 1);
});

test('R5 T7: auditToolEvents reconciles lifecycle, retries, clock skew, out-of-order, and slow calls', () => {
  const res = auditToolEvents(buildAbstractToolEventStream(), { slowMs: 5000 });
  assert.equal(res.neverInferFromDirectory, true);
  assert.equal(res.integrity.duplicateStarts, 1);
  assert.equal(res.integrity.duplicateFinishes, 1);
  assert.equal(res.integrity.unknownFinishes, 1);
  assert.equal(res.integrity.clockSkewFinishes, 1);
  assert.equal(res.integrity.outOfOrderCompletions, 1);
  assert.equal(res.integrity.unknownToolCount, 1);
  assert.equal(res.retries.explicitRetries, 1);
  assert.equal(res.retries.sameTurnSameNameRepeats, 1);
  assert.equal(res.retries.notInferredAsRetry, true);
  assert.equal(res.latency.slowCount, 1);
  assert.equal(res.failureBreakdown.error, 1);
  assert.equal(res.failureBreakdown.blocked, 1);
  assert.equal(res.failureBreakdown.cancelled, 1);
  assert.equal(res.failureBreakdown.unobservable, 1);
  assert.equal(res.failureBreakdown.timeout, 1);
  assert.ok(UNOBSERVABLE_TOOL_SOURCES.length >= 6);
});

test('R5 T8: auditToolSnapshot excludes unchecked turns from denominator and distinguishes 0-tool turns', () => {
  const snap = {
    from: 0,
    to: 100_000,
    turns: [
      { id: 't_zero', channel: 'group', at: 1000, endedAt: 2000, status: '已回复', audit: { expected: 0, matched: 0, noResult: 0, resultOnly: 0, notObserved: 0 } },
      { id: 't_checked', channel: 'private', at: 3000, endedAt: 10_000, status: '已回复', audit: { expected: 3, matched: 1, noResult: 1, resultOnly: 0, notObserved: 1 } },
      { id: 't_unchecked', channel: 'bili', at: 11_000, endedAt: 12_000, status: '结束 · 未关联出站', audit: null },
    ],
    tools: [
      { id: 'c1', turnId: 't_checked', name: 'whale_memory', state: 'ok', startedAt: 3100, finishedAt: 8600, retryOf: null },
      { id: 'c_dup', turnId: 't_checked', name: 'whale_memory', state: 'ok', startedAt: 3200, finishedAt: 3300, retryOf: null },
      { id: 'c_dup', turnId: 't_checked', name: 'whale_memory', state: 'ok', startedAt: 3200, finishedAt: 3300, retryOf: null },
      { id: 'c_orphan', turnId: 't_missing', name: 'b_read', state: 'error', startedAt: 4000, finishedAt: 4100, retryOf: null },
    ],
  };
  const res = auditToolSnapshot(snap, { slowMs: 5000 });
  assert.equal(res.turns.total, 3);
  assert.equal(res.turns.checked, 2);
  assert.equal(res.turns.unchecked, 1);
  assert.equal(res.turns.checkedZeroTools, 1);
  assert.equal(res.completeness.denominator, 3);
  assert.equal(res.completeness.numerator, 1);
  assert.equal(res.completeness.missedTotal, 2);
  assert.equal(res.completeness.notObservedByListener, 1);
  assert.equal(res.completeness.observedNotPersisted, 1);
  assert.equal(res.completeness.extraPersisted, 1);
  assert.equal(res.integrity.orphanMissingTurnId, 1);
  assert.equal(res.integrity.duplicateCallIds, 1);
  assert.equal(res.latency.slowCount, 1);
});
