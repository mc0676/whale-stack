import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import {
  createToolTrace,
  wrapToolCall,
  UNOBSERVABLE_KINDS,
} from '../index.mjs';

test('wrapper preserves this, args, exact return reference on sync success', () => {
  let clock = 100;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['sync_tool'],
    emit: (r) => emitted.push(r),
  });

  const sentinelObj = { ok: true, nested: [1, 2, 3] };
  const receiver = {
    factor: 7,
    run(a, b) {
      clock += 25;
      assert.equal(this, receiver);
      assert.equal(a, 3);
      assert.equal(b, 4);
      return sentinelObj;
    },
  };

  receiver.wrapped = wrapToolCall(trace, receiver.run, {
    name: 'sync_tool',
    turnId: 'turn-sync',
  });

  const out = receiver.wrapped(3, 4);
  assert.equal(out, sentinelObj);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].state, 'ok');
  assert.equal(emitted[0].turnId, 'turn-sync');
  assert.equal(emitted[0].finishedAt - emitted[0].startedAt, 25);
});

test('wrapper preserves exact sync thrown error and never retries', () => {
  const emitted = [];
  const trace = createToolTrace({
    now: () => 500,
    allowedNames: ['boom_sync'],
    emit: (r) => emitted.push(r),
  });

  let attempts = 0;
  const err = new Error('SECRET_SYNC_ERR');
  const wrapped = trace.wrap(() => {
    attempts += 1;
    throw err;
  }, { name: 'boom_sync', turnId: 'turn-err' });

  assert.throws(() => wrapped(), (thrown) => thrown === err);
  assert.equal(attempts, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].state, 'error');
  assert.equal(JSON.stringify(emitted[0]).includes('SECRET_SYNC_ERR'), false);
});

test('wrapper preserves exact Promise identity on async success and rejection with no retry', async () => {
  let clock = 1000;
  const emitted = [];
  const trace = createToolTrace({
    now: () => clock,
    allowedNames: ['async_ok', 'async_fail'],
    emit: (r) => emitted.push(r),
  });

  let innerPromise;
  const receiver = { tag: 'ctx' };
  const okFn = function (x) {
    assert.equal(this, receiver);
    innerPromise = new Promise((resolve) => {
      setTimeout(() => {
        clock += 50;
        resolve({ x });
      }, 10);
    });
    return innerPromise;
  };
  const wrappedOk = wrapToolCall(trace, okFn, { name: 'async_ok', turnId: 't-async' });
  const returned = wrappedOk.call(receiver, 99);
  assert.equal(returned, innerPromise);
  assert.deepEqual(await returned, { x: 99 });

  let failAttempts = 0;
  const timeoutErr = Object.assign(new Error('SECRET_TIMEOUT_MSG'), { name: 'TimeoutError' });
  let failPromise;
  const failFn = () => {
    failAttempts += 1;
    failPromise = Promise.reject(timeoutErr);
    return failPromise;
  };
  const wrappedFail = wrapToolCall(trace, failFn, { name: 'async_fail', turnId: 't-async' });
  const returnedFail = wrappedFail();
  assert.equal(returnedFail, failPromise);
  await assert.rejects(() => returnedFail, (e) => e === timeoutErr);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(failAttempts, 1);
  assert.deepEqual(emitted.map((r) => [r.name, r.state]), [
    ['async_ok', 'ok'],
    ['async_fail', 'timeout'],
  ]);
  assert.equal(JSON.stringify(emitted).includes('SECRET_TIMEOUT_MSG'), false);
});

test('wrapper handles AbortSignal cancellation and isolates concurrent turns cleanly', async () => {
  const emitted = [];
  const trace = createToolTrace({
    now: () => 2000,
    allowedNames: ['slow_tool'],
    emit: (r) => emitted.push(r),
  });

  const wrapped = wrapToolCall(
    trace,
    (delayMs, val) => new Promise((resolve) => setTimeout(() => resolve(val), delayMs)),
    {
      name: 'slow_tool',
      getContext: ([, , ctx]) => ctx,
    },
  );

  const ac = new AbortController();
  const p1 = wrapped(30, 'first', { id: 'req-1', turnId: 'turn-A', signal: ac.signal });
  const p2 = wrapped(15, 'second', { id: 'req-2', turnId: 'turn-B' });

  ac.abort();
  assert.equal(await p2, 'second');
  assert.equal(await p1, 'first');
  await new Promise((r) => setTimeout(r, 10));

  const byId = Object.fromEntries(emitted.map((r) => [r.id, r]));
  assert.equal(byId['req-1'].turnId, 'turn-A');
  assert.equal(byId['req-1'].state, 'cancelled');
  assert.equal(byId['req-2'].turnId, 'turn-B');
  assert.equal(byId['req-2'].state, 'ok');
});

test('wrapper detects and does NOT consume async generators, sync generators, Node streams, or Web streams', async () => {
  const emitted = [];
  const unobsEvents = [];
  const trace = createToolTrace({
    now: () => 3000,
    allowedNames: ['stream_tool'],
    emit: (r) => emitted.push(r),
  });

  let asyncPulls = 0;
  async function* makeAsyncGen() {
    asyncPulls += 1;
    yield 'chunk-1';
    yield 'chunk-2';
  }
  let syncPulls = 0;
  function* makeSyncGen() {
    syncPulls += 1;
    yield 1;
  }

  const wrapStream = (fn) => wrapToolCall(trace, fn, {
    name: 'stream_tool',
    turnId: 'turn-stream',
    onUnobservable: (e) => unobsEvents.push(e),
  });

  // 1. AsyncGenerator
  let agRef;
  const agOut = wrapStream(() => (agRef = makeAsyncGen()))();
  assert.equal(agOut, agRef);
  assert.equal(asyncPulls, 0);

  // 2. SyncGenerator
  let sgRef;
  const sgOut = wrapStream(() => (sgRef = makeSyncGen()))();
  assert.equal(sgOut, sgRef);
  assert.equal(syncPulls, 0);

  // 3. Node Readable stream
  const nodeStream = Readable.from(['hello']);
  const nodeOut = wrapStream(() => nodeStream)();
  assert.equal(nodeOut, nodeStream);
  assert.equal(nodeOut.readableFlowing, null);

  // 4. Web ReadableStream
  const webStream = new ReadableStream({
    start(controller) {
      controller.enqueue('part');
      controller.close();
    },
  });
  const webOut = wrapStream(() => webStream)();
  assert.equal(webOut, webStream);
  assert.equal(webOut.locked, false);

  assert.equal(emitted.length, 4);
  for (const rec of emitted) {
    assert.equal(rec.state, 'unobservable');
    assert.equal(rec.finishedAt, null);
  }
  assert.deepEqual(
    unobsEvents.map((e) => e.kind),
    [
      UNOBSERVABLE_KINDS.ASYNC_ITERABLE,
      UNOBSERVABLE_KINDS.SYNC_GENERATOR,
      UNOBSERVABLE_KINDS.STREAM,
      UNOBSERVABLE_KINDS.STREAM,
    ],
  );

  // 确认调用方仍可完整消费返回的异步生成器
  const collected = [];
  for await (const chunk of agOut) collected.push(chunk);
  assert.deepEqual(collected, ['chunk-1', 'chunk-2']);
});

test('wrapper isolates getContext/emit failures and leaves function and global prototypes untouched', async () => {
  const fnProtoKeys = Object.getOwnPropertyNames(Function.prototype);
  const objProtoKeys = Object.getOwnPropertyNames(Object.prototype);
  const promProtoKeys = Object.getOwnPropertyNames(Promise.prototype);

  const trace = createToolTrace({
    now: () => 4000,
    allowedNames: ['safe_fn'],
    emit: () => { throw new Error('emit failed'); },
  });

  const orig = function (v) { return v * 2; };
  const origKeys = Object.getOwnPropertyNames(orig);

  const wrapped = wrapToolCall(trace, orig, {
    name: 'safe_fn',
    getContext: () => { throw new Error('ctx failed'); },
  });

  assert.equal(wrapped(21), 42);
  assert.deepEqual(Object.getOwnPropertyNames(orig), origKeys);
  assert.deepEqual(Object.getOwnPropertyNames(Function.prototype), fnProtoKeys);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), objProtoKeys);
  assert.deepEqual(Object.getOwnPropertyNames(Promise.prototype), promProtoKeys);
});
