import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compare } from './cost.mjs';

const data = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const near = (a, b) => assert.ok(Math.abs(a - b) <= 1e-9, `${a} vs ${b}`);

data.cases.forEach((c, i) => test(`case ${i}`, () => {
  const r = compare(data.before, c.after, data.rates);
  for (const k of ['beforeUsd', 'afterUsd', 'savedUsd']) near(r[k], c.expected[k]);
}));

test('zero rates and zero usage', () => {
  const z = { input: 0, cached: 0, output: 0 };
  assert.deepEqual(compare(z, z, data.rates), { beforeUsd: 0, afterUsd: 0, savedUsd: 0 });
  assert.deepEqual(compare(data.before, data.before, z), { beforeUsd: 0, afterUsd: 0, savedUsd: 0 });
});

test('invalid input throws', () => {
  const ok = { input: 10, cached: 5, output: 1 };
  const bad = [undefined, null, {}, { ...ok, input: null }, { ...ok, cached: undefined }, { ...ok, output: '1' },
    { ...ok, input: NaN }, { ...ok, input: Infinity }, { ...ok, output: -1 }, { ...ok, input: 1.5 },
    { ...ok, input: 2 ** 53 }, { input: 5, cached: 6, output: 0 }];
  for (const b of bad) {
    assert.throws(() => compare(b, ok, data.rates));
    assert.throws(() => compare(ok, b, data.rates));
  }
  for (const r of [null, { ...data.rates, input: -1 }, { ...data.rates, cached: NaN }, { ...data.rates, output: undefined }])
    assert.throws(() => compare(ok, ok, r));
});
