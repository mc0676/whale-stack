import test from 'node:test';
import assert from 'node:assert/strict';
import { SmallLlmClient } from '../src/small-llm.mjs';

test('SmallLlmClient enforces per-origin daily limit and maxTokens cap', async () => {
  let now = Date.parse('2026-12-28T10:00:00+08:00');
  const seen = [];
  const client = new SmallLlmClient({
    now: () => now,
    limits: {
      wake_gate: { maxDailyCalls: 2, maxTokens: 90, circuitFailures: 3, circuitCooldownMs: 60_000 },
    },
    runner: async (payload, ctx) => {
      seen.push({ maxTokens: payload.maxTokens, origin: ctx.origin });
      return { ok: true, json: { speak: false } };
    },
  });

  const r1 = await client.run({ prompt: 'secret-p1', maxTokens: 500 }, { origin: 'wake_gate', turnId: 't1' });
  const r2 = await client.run({ prompt: 'secret-p2', maxTokens: 60 }, { origin: 'wake_gate', turnId: 't2' });
  const r3 = await client.run({ prompt: 'secret-p3', maxTokens: 60 }, { origin: 'wake_gate', turnId: 't3' });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, false);
  assert.equal(r3.err, 'origin-daily-limit');
  assert.equal(r3.skipped, true);
  assert.deepEqual(seen, [
    { maxTokens: 90, origin: 'wake_gate' },
    { maxTokens: 60, origin: 'wake_gate' },
  ]);

  // Separate origin is unaffected
  const rOther = await client.run({ prompt: 'p', maxTokens: 100 }, { origin: 'mood_judge' });
  assert.equal(rOther.ok, true);

  // Next Beijing natural day resets daily quota
  now = Date.parse('2026-12-29T00:01:00+08:00');
  const rNext = await client.run({ prompt: 'p', maxTokens: 80 }, { origin: 'wake_gate' });
  assert.equal(rNext.ok, true);

  // Stats never leak prompt content
  const statsStr = JSON.stringify(client.stats(now));
  assert.equal(statsStr.includes('secret-p'), false);
});

test('SmallLlmClient trips circuit on budget error or repeated failures and supports legacy turnId string', async () => {
  let now = 1_000_000;
  let calls = 0;
  const client = new SmallLlmClient({
    now: () => now,
    limits: {
      wake_gate: { maxDailyCalls: 10, maxTokens: 100, circuitFailures: 2, circuitCooldownMs: 30_000 },
    },
    runner: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, err: 'budget' };
      return { ok: true, json: {} };
    },
  });

  const a = await client.run({ prompt: 'x' }, { origin: 'wake_gate' });
  assert.equal(a.err, 'budget');
  const b = await client.run({ prompt: 'x' }, { origin: 'wake_gate' });
  assert.equal(b.err, 'circuit-open');
  assert.equal(calls, 1);

  now += 31_000;
  const c = await client.run({ prompt: 'x' }, { origin: 'wake_gate' });
  assert.equal(c.ok, true);
  assert.equal(calls, 2);

  // Legacy signature run(input, turnIdString)
  const d = await client.run({ prompt: 'legacy' }, 'legacy-turn-1');
  assert.equal(d.ok, true);
  assert.equal(client.stats(now).origins.unknown.calls, 1);
});
