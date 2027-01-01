import test from 'node:test';
import assert from 'node:assert/strict';

import { DECISIONS, createOutboundGuard } from '../index.mjs';

test('stream cancel + late fragments cannot reassemble raw text, duplicate end is blocked, and recovery never silently leaks', () => {
  const guard = createOutboundGuard({ maxActiveTurns: 2 });

  // 1. Cancel + late fragments
  const p1 = guard.push('t-cancel', 'Safe <think>HIDDEN_PART_1');
  assert.ok(!p1.emitted.includes('HIDDEN_PART_1'));
  const aborted = guard.abort('t-cancel');
  assert.equal(aborted.decision, DECISIONS.BLOCK);
  assert.equal(aborted.emitted, '');

  const late1 = guard.push('t-cancel', 'HIDDEN_PART_2</think>TAIL');
  const late2 = guard.flush('t-cancel');
  assert.equal(late1.decision, DECISIONS.BLOCK);
  assert.equal(late1.emitted, '');
  assert.equal(late2.decision, DECISIONS.BLOCK);
  assert.equal(late2.emitted, '');

  // 2. Duplicate flush / abort after flush
  const pDup = guard.push('t-dup', 'Clean message.');
  const f1 = guard.flush('t-dup');
  const f2 = guard.flush('t-dup');
  const pAfter = guard.push('t-dup', 'Late chunk');
  assert.equal(pDup.emitted + f1.emitted, 'Clean message.');
  assert.equal(f2.decision, DECISIONS.BLOCK);
  assert.equal(f2.emitted, '');
  assert.equal(pAfter.decision, DECISIONS.BLOCK);

  // 3. Capacity full -> recovery after flush still enforces filtering (no silent leak)
  guard.push('t-cap-1', 'one ');
  guard.push('t-cap-2', 'two ');
  const full = guard.push('t-cap-3', 'overflow');
  assert.equal(full.decision, DECISIONS.BLOCK);

  guard.flush('t-cap-1');
  assert.equal(guard.activeCount(), 1);
  const recovered = guard.push('t-cap-4', 'Recover <think>PROBE_REC</think>OK');
  const recFlush = guard.flush('t-cap-4');
  const recOut = recovered.emitted + recFlush.emitted;
  assert.ok(!recOut.includes('PROBE_REC'));
  assert.equal(recOut, 'Recover OK');
});

test('same turnId from different sourceKey is blocked to prevent cross-stream mixing', () => {
  const guard = createOutboundGuard();

  const a1 = guard.push('shared-turn', 'Source A prefix ', { sourceKey: 'qq:dom-1:sess-1' });
  assert.equal(a1.decision, DECISIONS.PASS);

  // Different sourceKey reusing the same turnId must be blocked and clear state
  const b1 = guard.push('shared-turn', 'Source B <think>SECRET</think>', {
    sourceKey: 'bili:dom-2:sess-2',
  });
  assert.equal(b1.decision, DECISIONS.BLOCK);
  assert.equal(b1.emitted, '');
  assert.equal(guard.activeCount(), 0);
});

test('paused/stale turns expire via offline virtual clock sweep and block late fragments', () => {
  let fakeNow = 1000;
  const guard = createOutboundGuard({
    now: () => fakeNow,
    turnTimeoutMs: 500,
  });

  guard.push('t-stale', 'Prefix <think>STALE_SECRET');
  assert.equal(guard.activeCount(), 1);

  // Advance virtual clock past timeout
  fakeNow = 1500;
  const expiredCount = guard.sweep();
  assert.equal(expiredCount, 1);
  assert.equal(guard.activeCount(), 0);
  assert.equal(guard.snapshot('t-stale').state, 'closed');

  // Late fragment after sweep must be blocked
  const late = guard.push('t-stale', '</think>LEAK');
  assert.equal(late.decision, DECISIONS.BLOCK);
  assert.equal(late.emitted, '');
});
