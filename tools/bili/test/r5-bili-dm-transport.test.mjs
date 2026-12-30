import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BILI_ERROR_CODES,
  createBiliWebImTransport,
  createDisabledDmTransport,
  createMockDmTransport,
  deriveDevId,
} from '../lib/dm-transport.mjs';
import { videoReminder } from '../plugin/private-windows.js';

function writeTempCreds(dir, data = { sessdata: 's_tok_test', bili_jct: 'csrf_tok_test', buvid3: 'bv3_test' }) {
  const file = path.join(dir, 'credentials.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

test('createBiliWebImTransport encodes form payload without shell commands and parses confirmed msg_key', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-bili-cred-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credPath = writeTempCreds(dir);

  const captured = [];
  const transport = createBiliWebImTransport({
    credPath,
    nowSec: () => 1_767_000_000,
    fetchImpl: async (url, init) => {
      captured.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { msg_key: '745000000001234' } }),
      };
    },
  });

  const text = 'TOKEN_LINE_1\nhttps://www.bilibili.com/video/BV1xx411c7mD?p=2';
  const res = await transport.sendText({
    accountMid: '900001',
    targetMid: '500100',
    text,
    idempotencyKey: 'idem-key-1',
  });
  assert.deepEqual(res, {
    status: 'confirmed',
    msgKey: '745000000001234',
    transportKind: 'bili-web-im',
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://api.vc.bilibili.com/web_im/v1/web_im/send_msg');
  assert.equal(captured[0].init.method, 'POST');
  const params = new URLSearchParams(captured[0].init.body);
  assert.equal(params.get('msg[sender_uid]'), '900001');
  assert.equal(params.get('msg[receiver_id]'), '500100');
  assert.equal(params.get('msg[receiver_type]'), '1');
  assert.equal(params.get('msg[msg_type]'), '1');
  assert.deepEqual(JSON.parse(params.get('msg[content]')), { content: text });
  assert.equal(params.get('csrf_token'), 'csrf_tok_test');
  assert.equal(params.get('csrf'), 'csrf_tok_test');
  assert.equal(params.get('msg[dev_id]'), deriveDevId('idem-key-1'));
  assert.match(params.get('msg[dev_id]'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // Deterministic dev_id for same idempotency key
  assert.equal(deriveDevId('idem-key-1'), deriveDevId('idem-key-1'));
});

test('createBiliWebImTransport fails closed on invalid actors, missing credentials, and classifies API/timeout errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-bili-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missingCred = path.join(dir, 'missing.json');
  const validCred = writeTempCreds(dir);

  const noCredTransport = createBiliWebImTransport({ credPath: missingCred, fetchImpl: async () => assert.fail('must not fetch') });
  assert.equal((await noCredTransport.sendText({ accountMid: '900001', targetMid: '500100', text: 'x' })).errorCode, BILI_ERROR_CODES.CREDENTIALS_MISSING);
  assert.equal((await noCredTransport.sendText({ accountMid: 'bad', targetMid: '500100', text: 'x' })).errorCode, BILI_ERROR_CODES.INVALID_ACCOUNT);
  assert.equal((await noCredTransport.sendText({ accountMid: '900001', targetMid: '900001', text: 'x' })).errorCode, BILI_ERROR_CODES.INVALID_TARGET);

  const matrix = [
    [{ ok: true, status: 200, json: async () => ({ code: -101 }) }, 'failed', BILI_ERROR_CODES.BILI_AUTH_INVALID],
    [{ ok: true, status: 200, json: async () => ({ code: -509 }) }, 'failed', BILI_ERROR_CODES.BILI_RATE_LIMITED],
    [{ ok: true, status: 200, json: async () => ({ code: 21020 }) }, 'failed', BILI_ERROR_CODES.BILI_RATE_LIMITED],
    [{ ok: true, status: 200, json: async () => ({ code: 21000 }) }, 'failed', BILI_ERROR_CODES.BILI_API_REJECTED],
    [{ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }, 'unknown', BILI_ERROR_CODES.RECEIPT_KEY_MISSING],
    [{ ok: false, status: 502, json: async () => ({}) }, 'unknown', BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN],
  ];
  for (const [resp, wantStatus, wantCode] of matrix) {
    const tr = createBiliWebImTransport({ credPath: validCred, fetchImpl: async () => resp });
    const out = await tr.sendText({ accountMid: '900001', targetMid: '500100', text: 'x' });
    assert.equal(out.status, wantStatus, wantCode);
    assert.equal(out.errorCode, wantCode);
    assert.equal(JSON.stringify(out).includes('s_tok_test'), false);
    assert.equal(JSON.stringify(out).includes('csrf_tok_test'), false);
  }

  const timeoutTr = createBiliWebImTransport({
    credPath: validCred,
    fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  });
  assert.deepEqual(await timeoutTr.sendText({ accountMid: '900001', targetMid: '500100', text: 'x' }), {
    status: 'unknown',
    errorCode: BILI_ERROR_CODES.TRANSPORT_TIMEOUT,
    transportKind: 'bili-web-im',
  });

  const netTr = createBiliWebImTransport({
    credPath: validCred,
    fetchImpl: async () => { throw new Error('ECONNRESET'); },
  });
  assert.deepEqual(await netTr.sendText({ accountMid: '900001', targetMid: '500100', text: 'x' }), {
    status: 'unknown',
    errorCode: BILI_ERROR_CODES.TRANSPORT_NETWORK_UNCERTAIN,
    transportKind: 'bili-web-im',
  });
});

test('createBiliWebImTransport verifyReceipt matches self-sent messages by msgKey or content+window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-bili-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credPath = writeTempCreds(dir);
  const t0 = 1_767_000_000;

  const messages = [
    { sender_uid: 500100, timestamp: t0 + 1, msg_seqno: 10, msg_key: 'k-peer', content: '{"content":"EXACT_TEXT"}' },
    { sender_uid: 900001, timestamp: t0 + 2, msg_seqno: 11, msg_key: 'k-self-old', content: '{"content":"OLD_TEXT"}' },
    { sender_uid: 900001, timestamp: t0 + 3, msg_seqno: 12, msg_key: 'k-self-hit', content: '{"content":"EXACT_TEXT"}' },
  ];

  const tr = createBiliWebImTransport({
    credPath,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { messages } }),
    }),
  });

  // Match by explicit msgKey (must be self-sent)
  assert.deepEqual(
    await tr.verifyReceipt({ accountMid: '900001', targetMid: '500100', text: 'IGNORED', msgKey: 'k-self-hit' }),
    { status: 'confirmed', msgKey: 'k-self-hit', seqno: 12, transportKind: 'bili-web-im' },
  );
  assert.equal(
    (await tr.verifyReceipt({ accountMid: '900001', targetMid: '500100', text: 'IGNORED', msgKey: 'k-peer' })).status,
    'not_found',
  );
  // Match by content + time window
  assert.deepEqual(
    await tr.verifyReceipt({ accountMid: '900001', targetMid: '500100', text: 'EXACT_TEXT', sentAfterSec: t0 }),
    { status: 'confirmed', msgKey: 'k-self-hit', seqno: 12, transportKind: 'bili-web-im' },
  );
  assert.equal(
    (await tr.verifyReceipt({ accountMid: '900001', targetMid: '500100', text: 'EXACT_TEXT', sentAfterSec: t0 + 100 })).status,
    'not_found',
  );
});

test('replaceable mock and disabled transports label transportKind explicitly', async () => {
  const mock = createMockDmTransport(async () => ({ status: 'confirmed', msgKey: 'm-1' }));
  assert.deepEqual(await mock.sendText({ accountMid: '1', targetMid: '2', text: 'ok' }), {
    status: 'confirmed',
    msgKey: 'm-1',
    transportKind: 'mock',
  });
  const disabled = createDisabledDmTransport();
  assert.equal((await disabled.sendText({ accountMid: '1', targetMid: '2', text: 'x' })).errorCode, BILI_ERROR_CODES.AUTO_SEND_DISABLED);
  assert.equal(disabled.transportKind, 'disabled');
});

test('scheduler.js and private-windows.js contain zero manual dm --msg/--go instructions and use zero shell execution in dm-transport.mjs', () => {
  const transportSrc = fs.readFileSync(new URL('../lib/dm-transport.mjs', import.meta.url), 'utf8');
  const transportCode = transportSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(transportCode, /child_process|execFile|execSync|spawn/);

  const schedSrc = fs.readFileSync(new URL('../plugin/scheduler.js', import.meta.url), 'utf8');
  assert.doesNotMatch(schedSrc, /dm --msg/);
  assert.doesNotMatch(schedSrc, /本轮必须通过执行工具运行/);
  assert.match(schedSrc, /<user_message channel="bili" mid=/);
  assert.match(schedSrc, /DM_OWNER_MISMATCH/);

  assert.doesNotMatch(videoReminder, /发送 dm 或 notify 前/);
  assert.match(videoReminder, /https:\/\/www\.bilibili\.com\/video\//);
});
