import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { usageOf, toolResultBytes, biliChannel, observeRequests } from '../../../bridge/adapters/dsh-bridge-context/request-meter.mjs';
import { readBudget } from '../../../bridge/src/budget-view.mjs';
import { TurnTrace } from '../../../bridge/src/turn-context.mjs';
import { findPython, withEnv, withTempDir } from '../helpers/env.mjs';

test('usageOf validates cached, partial cache, zero output, total mismatch, and unsafe numbers', () => {
  assert.deepEqual(usageOf({ inputTokens: 10, outputTokens: 5 }), {
    input: 10, output: 5, cached: null, cacheWrite: null, uncached: null,
  });
  assert.deepEqual(usageOf({ inputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 2, outputTokens: 0, totalTokens: 12 }), {
    input: 12, output: 0, cached: 6, cacheWrite: 2, uncached: 4,
  });
  assert.deepEqual(usageOf({ inputTokens: 5, cacheReadTokens: 3, outputTokens: 2 }), {
    input: 8, output: 2, cached: 3, cacheWrite: null, uncached: null,
  });

  // Invalid inputs
  assert.equal(usageOf(null), null);
  assert.equal(usageOf({ inputTokens: 0, outputTokens: 5 }), null);
  assert.equal(usageOf({ inputTokens: 10, outputTokens: 5, totalTokens: 99 }), null);
  assert.equal(usageOf({ inputTokens: -1, outputTokens: 5 }), null);
  assert.equal(usageOf({ inputTokens: 1.5, outputTokens: 5 }), null);
  assert.equal(usageOf({ inputTokens: NaN, outputTokens: 5 }), null);
  assert.equal(usageOf({ inputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1, outputTokens: 1 }), null);
});

test('toolResultBytes counts only tool results across role/block variants; biliChannel parses IDs', (t) => {
  const utf8Text = '中'; // 3 UTF-8 bytes
  const messages = [
    { role: 'system', content: 'ignored' },
    { role: 'user', content: [{ type: 'text', text: 'ignored' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash' }] },
    { role: 'tool', content: utf8Text },
    { role: 'toolResult', content: 'a' },
    { role: 'tool-result', content: 'b' },
    {
      role: 'user',
      content: [
        { type: 'tool-result', text: '1' },
        { type: 'tool_result', text: '2' },
        { type: 'toolResult', text: '3' },
        { type: 'text', text: 'ignored' },
      ],
    },
  ];
  const expected =
    Buffer.byteLength(JSON.stringify(utf8Text), 'utf8') +
    Buffer.byteLength(JSON.stringify('a'), 'utf8') +
    Buffer.byteLength(JSON.stringify('b'), 'utf8') +
    Buffer.byteLength(JSON.stringify({ type: 'tool-result', text: '1' }), 'utf8') +
    Buffer.byteLength(JSON.stringify({ type: 'tool_result', text: '2' }), 'utf8') +
    Buffer.byteLength(JSON.stringify({ type: 'toolResult', text: '3' }), 'utf8');
  assert.equal(toolResultBytes(messages), expected);
  assert.equal(toolResultBytes(null), 0);

  withEnv(t, { WHALE_BILI_CHAT_SESSION: undefined });
  assert.equal(biliChannel('bili-whale-chat'), 'bili-chat');
  assert.equal(biliChannel('bili-whale-chat-w-' + 'a'.repeat(32)), 'bili-chat');
  assert.equal(biliChannel('bili-whale-peer-12345'), 'bili-peer');
  assert.equal(biliChannel('bili-whale-night'), 'bili-public');
  assert.equal(biliChannel('bili-whale-night-12-34'), 'bili-public');
  assert.equal(biliChannel('onebot-group-10001'), '');
  assert.equal(biliChannel('bili-whale-peer-abc'), '');

  process.env.WHALE_BILI_CHAT_SESSION = 'custom-bili-session';
  assert.equal(biliChannel('custom-bili-session'), 'bili-chat');
  assert.equal(biliChannel('bili-whale-chat'), '');
});

test('readBudget enforces policy dayLeft/autoLeft, clamps overspend, handles corrupt JSON/DB, and never writes', (t) => {
  const dir = withTempDir(t, 'whale-budget-view-');
  const dbFile = path.join(dir, 'ledger.db');
  withEnv(t, { WHALE_BUDGET_DB: dbFile, WHALE_BUDGET_POLICY: undefined });

  const db = new DatabaseSync(dbFile);
  const longOrigin = 'o'.repeat(40);
  db.exec(`
    CREATE TABLE model_usage(day,origin,input,output,total,micro_cny,settled);
    INSERT INTO model_usage VALUES
      (1,'host-stream',10,5,15,100,1),
      (1,'memory-js',10,5,15,50,1),
      (1,'bili-chat',10,5,15,40,1),
      (1,'formation',10,5,15,30,1),
      (1,'autonomous',10,5,15,20,0),
      (1,'${longOrigin}',1,1,2,10,1);
  `);
  db.close();

  const statBefore = fs.statSync(dbFile);
  const tsDay1 = 16 * 3600_000; // day 1 in UTC+8

  process.env.WHALE_BUDGET_POLICY = JSON.stringify({
    day: { micro_cny: 300 },
    autonomous: { micro_cny: 60 },
  });
  const view = readBudget(tsDay1);
  assert.equal(view.state, 'available');
  assert.equal(view.dayLeft, 50); // 300 - (100+50+40+30+20+10) = 50
  assert.equal(view.autoLeft, 0); // 60 - (40+30+20) = -30 -> clamped to 0
  assert.ok(view.entries.every((e) => e.origin.length <= 32));

  // Missing / non-integer policy -> null left values
  process.env.WHALE_BUDGET_POLICY = JSON.stringify({ day: { micro_cny: 12.5 }, autonomous: {} });
  const viewNull = readBudget(tsDay1);
  assert.equal(viewNull.dayLeft, null);
  assert.equal(viewNull.autoLeft, null);

  // Read-only invariant
  const statAfter = fs.statSync(dbFile);
  assert.equal(statAfter.size, statBefore.size);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);

  // Malformed policy JSON
  process.env.WHALE_BUDGET_POLICY = '{bad json';
  const badPolicy = readBudget(tsDay1);
  assert.equal(badPolicy.state, 'unknown');
  assert.equal(badPolicy.code, 'SyntaxError');

  // Corrupt DB file
  const corruptFile = path.join(dir, 'corrupt.db');
  fs.writeFileSync(corruptFile, 'not a sqlite db');
  process.env.WHALE_BUDGET_DB = corruptFile;
  process.env.WHALE_BUDGET_POLICY = '{}';
  assert.equal(readBudget(tsDay1).state, 'unknown');
});

test('TurnTrace.report validates traceId, merges partials, caps at 32, and sanitizes metrics', () => {
  const tt = new TurnTrace(10);
  const sections = { annotationText: 'a', background: 'b', direct: 'c', dayText: 'd', diagnostics: {} };
  tt.start('group:10001', 'm1', 'tr-1', sections, null);

  // Mismatched traceId rejected
  assert.equal(tt.report({ chatId: 'group:10001', mid: 'm1', traceId: 'wrong', stage: 'request', requestId: 'r1' }), false);

  // Partial update merges and sanitizes negative/float metrics + invalid budgetState
  assert.equal(tt.report({
    chatId: 'group:10001', mid: 'm1', traceId: 'tr-1', stage: 'request', requestId: 'r1',
    input: 120, output: -5, cached: 1.5, budgetState: 'bogus', state: 'running',
  }), true);
  assert.equal(tt.report({
    chatId: 'group:10001', mid: 'm1', traceId: 'tr-1', stage: 'request', requestId: 'r1',
    output: 30, budgetState: 'settled', state: 'finished',
  }), true);

  const req = tt.find('group:10001', 'm1').requests[0];
  assert.equal(req.input, 120);
  assert.equal(req.output, 30);
  assert.equal(req.cached, null);
  assert.equal(req.budgetState, 'settled');
  assert.equal(req.state, 'finished');

  // Cap at 32 requests
  for (let i = 2; i <= 32; i++) {
    assert.equal(tt.report({ chatId: 'group:10001', mid: 'm1', traceId: 'tr-1', stage: 'request', requestId: `r${i}` }), true);
  }
  assert.equal(tt.report({ chatId: 'group:10001', mid: 'm1', traceId: 'tr-1', stage: 'request', requestId: 'r33' }), false);
  assert.equal(tt.find('group:10001', 'm1').requests.length, 32);
});

test('observeRequests enforce mode with model_budget.py covers unbound, media, reserve/settle, limits, and bili chatReserve', async (t) => {
  const py = findPython();
  if (!py.available) {
    t.skip('Python 3 interpreter not available for model_budget.py integration');
    return;
  }

  const dir = withTempDir(t, 'whale-budget-enforce-');
  const dbFile = path.join(dir, 'budget.db');
  const basePolicy = {
    prices: { 'mock/m': [2, 3] },
    request: { input: 5000, output: 500, total: 5500, micro_cny: 10000 },
    turn: { input: 10000, output: 1000, total: 11000, micro_cny: 20000, requests: 2, toolBytes: 100 },
    day: { input: 20000, output: 2000, total: 22000, micro_cny: 40000 },
    all: { input: 50000, output: 5000, total: 55000, micro_cny: 100000 },
    autonomous: { input: 2000, output: 200, total: 2200, micro_cny: 5000 },
    chatReserve: { micro_cny: 39000 },
  };
  withEnv(t, {
    WHALE_PYTHON: py.cmd,
    WHALE_BUDGET_DB: dbFile,
    WHALE_BUDGET_POLICY: JSON.stringify(basePolicy),
  });

  const reports = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    reports.push(JSON.parse(init.body));
    return { ok: true, body: { cancel: async () => {} } };
  });

  let stream;
  const meter = observeRequests({ on: (name, fn) => { if (name === 'llm/stream') stream = fn; return () => {}; } }, { budgetMode: 'enforce', enforceUnbound: true }, 'http://127.0.0.1:1');

  const drain = async (opts, chunks) => {
    for await (const _ of stream(opts, async function* () { for (const c of chunks) yield c; })) {}
  };

  // 1. Unbound request rejected
  await assert.rejects(() => drain({ sessionId: 'onebot-group-10001' }, []), /Unbound request/);
  await assert.rejects(() => drain({ sessionId: 'generic-unbound' }, []), /Unbound request/);

  // 2. Media block, maxTokens=0, missing WHALE_BUDGET_DB -> blocked report & throw
  meter.bind('onebot-group-10001', { chatId: 'group:10001', mid: '1', traceId: 't1', sections: {} }, () => {});
  await assert.rejects(() => drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'user', content: [{ type: 'image', data: '' }] }], tools: [], maxTokens: 10,
  }, []), /Missing measurable/);
  assert.equal(reports.at(-1).state, 'blocked');

  await assert.rejects(() => drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [], tools: [], maxTokens: 0,
  }, []), /Missing measurable/);
  assert.equal(reports.at(-1).state, 'blocked');

  const savedDb = process.env.WHALE_BUDGET_DB;
  delete process.env.WHALE_BUDGET_DB;
  await assert.rejects(() => drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [], tools: [], maxTokens: 10,
  }, []), /Missing measurable/);
  assert.equal(reports.at(-1).state, 'blocked');
  process.env.WHALE_BUDGET_DB = savedDb;

  // 3. Happy path reserve -> settle
  await drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 10,
  }, [
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    { type: 'finish', reason: 'stop' },
  ]);
  assert.equal(reports.at(-1).budgetState, 'settled');
  assert.equal(reports.at(-1).microCny, 10 * 2 + 2 * 3);

  // 4. Stream throws after reserve -> ticket remains unsettled (unconfirmed)
  await assert.rejects(async () => {
    for await (const _ of stream({
      sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
      messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 10,
    }, async function* () { throw new Error('boom'); })) {}
  }, /boom/);
  assert.equal(reports.at(-1).budgetState, 'unconfirmed');
  assert.equal(reports.at(-1).microCny, null);

  // 5. Turn requests limit (2 already used on mid=1) -> 3rd blocked
  await assert.rejects(() => drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 10,
  }, []), /Memory budget unavailable/);
  assert.equal(reports.at(-1).state, 'blocked');

  // 6. Turn toolBytes limit (100 bytes) -> blocked
  meter.bind('onebot-group-10001', { chatId: 'group:10001', mid: '2', traceId: 't2', sections: {} }, () => {});
  await assert.rejects(() => drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'tool', content: 'x'.repeat(120) }], tools: [], maxTokens: 10,
  }, []), /Memory budget unavailable/);
  assert.equal(reports.at(-1).state, 'blocked');

  // 7. Usage exceeding reservation -> accounting-error / unconfirmed
  meter.bind('onebot-group-10001', { chatId: 'group:10001', mid: '3', traceId: 't3', sections: {} }, () => {});
  await drain({
    sessionId: 'onebot-group-10001', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 1,
  }, [
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 50 } },
    { type: 'finish', reason: 'stop' },
  ]);
  assert.equal(reports.at(-1).state, 'accounting-error');
  assert.equal(reports.at(-1).budgetState, 'unconfirmed');

  // 8. bili-chat autonomous + chatReserve blocks without calling fetch
  const reportCountBeforeBili = reports.length;
  await assert.rejects(() => drain({
    sessionId: 'bili-whale-chat', provider: 'mock', model: 'm', system: '',
    messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 500,
  }, []), /Memory budget unavailable/);
  assert.equal(reports.length, reportCountBeforeBili);

  // Confirm DB rows directly (read-only)
  const verify = new DatabaseSync(dbFile, { readOnly: true });
  const rows = verify.prepare('SELECT settled, micro_cny FROM model_usage').all();
  verify.close();
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r) => r.settled === 1).length, 2);
  assert.equal(rows.filter((r) => r.settled === 0).length, 1);

  meter.dispose();
});
