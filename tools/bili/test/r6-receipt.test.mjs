import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createBiliWebImTransport, BILI_ERROR_CODES } from '../lib/dm-transport.mjs';

const base = { accountMid: '123', targetMid: '456', text: 'TOKEN_A', sentAfterSec: 200 };
function transport(t, fetchImpl, timeoutMs = 8000) {
  const credPath = 'abstract:no-real-file';
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === credPath
    ? JSON.stringify({ sessdata: 'fixture', bili_jct: 'fixture', buvid3: 'fixture' })
    : original(file, ...args));
  return createBiliWebImTransport({ credPath, fetchImpl, timeoutMs });
}

test('both POST and receipt lookup stop at the deadline when the body never resolves', {timeout: 3000}, async t => {
  const signals = [];
  const tr = transport(t, async (_, options) => {
    signals.push(options.signal);
    return { ok: true, status: 200, json: () => new Promise(() => {}) };
  }, 500);
  const results = await Promise.all([tr.sendText(base), tr.verifyReceipt(base)]);
  assert.equal(signals.length, 2);
  for (const signal of signals) assert.equal(signal.aborted, true);
  for (const result of results) {
    assert.equal(result.status, 'unknown');
    assert.equal(result.errorCode, BILI_ERROR_CODES.TRANSPORT_TIMEOUT);
  }
});

test('verification never promotes a prior, ambiguous, unkeyed or wrong-target match', async t => {
  let messages = [];
  const tr = transport(t, async () => ({
    ok: true, status: 200, json: async () => ({ code: 0, data: { messages } }),
  }));
  const row = (timestamp, msg_key, receiver_id = 456) => ({
    timestamp, msg_key, receiver_id, sender_uid: 123, content: JSON.stringify({ content: base.text }),
  });
  for (const records of [[row(199,'a')], [row(200,'a')], [row(299,'a')], [row(201,'a'),row(202,'b')],
    [row(201,'')], [row(201,'0')], [row(201,'a',789)]]) {
    messages = records;
    assert.notEqual((await tr.verifyReceipt(base)).status, 'confirmed');
  }
  messages = [row(201,'a'), row(202,'b')];
  assert.equal((await tr.verifyReceipt({...base,msgKey:'b'})).msgKey, 'b');
  messages = [row(201,'a')];
  assert.equal((await tr.verifyReceipt({...base,sentAfterSec:0})).status, 'unknown');
  assert.equal((await tr.verifyReceipt(base)).msgKey, 'a');
});
