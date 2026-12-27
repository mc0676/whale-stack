import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { observeRequests } from '../../../bridge/adapters/dsh-bridge-context/request-meter.mjs';
import { apply as applyAdapter } from '../../../bridge/adapters/dsh-bridge-context/index.js';
import { Control } from '../../../bridge/src/control.mjs';
import { GatewayStorage } from '../../../bridge/src/storage.mjs';
import { DayDigest, dayKeyOf } from '../../../bridge/src/day-digest.mjs';
import { ConversationDay } from '../../../bridge/src/conversation-day.mjs';
import { MoodStore } from '../../../bridge/src/mood.mjs';
import { readBudget } from '../../../bridge/src/budget-view.mjs';
import { createFakeBridge, findPython, withEnv, withTempDir } from '../helpers/env.mjs';

const budgetScript = fileURLToPath(new URL('../../../memory/tools/model_budget.py', import.meta.url));

test('observeRequests watchdog: group sends no waiting, whitespace text does not disarm, non-text content disarms, replaced binding cancels stale timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    reports.push(JSON.parse(init.body));
    return { ok: true, body: { cancel: async () => {} } };
  });

  let stream;
  const meter = observeRequests({ on: (name, fn) => { if (name === 'llm/stream') stream = fn; return () => {}; } }, {}, 'http://127.0.0.1:1');

  // Group chat: 35s sends 0 waiting reports; 75s calls cancel once
  let groupCancelled = 0;
  meter.bind('onebot-group-10001', { chatId: 'group:10001', mid: '1', traceId: 't-g', sections: {} }, () => { groupCancelled += 1; });
  for await (const _ of stream({ sessionId: 'onebot-group-10001' }, async function* () {
    t.mock.timers.tick(35_000);
    assert.equal(reports.length, 0);
    t.mock.timers.tick(40_000);
  })) {}
  assert.equal(groupCancelled, 1);
  assert.equal(reports.filter((r) => r.stage === 'waiting').length, 0);

  // Private chat: whitespace-only text-delta does NOT disarm deadline
  let privCancelled = 0;
  meter.bind('onebot-private-20001', { chatId: 'private:20001', mid: '2', traceId: 't-p', sections: {} }, () => { privCancelled += 1; });
  for await (const _ of stream({ sessionId: 'onebot-private-20001' }, async function* () {
    yield { type: 'text-delta', text: '  \n\t ' };
    t.mock.timers.tick(35_000);
    t.mock.timers.tick(40_000);
  })) {}
  assert.equal(privCancelled, 1);
  assert.equal(reports.filter((r) => r.stage === 'waiting').length, 1);

  // Each visible chunk type disarms deadline
  const disarmChunks = [
    { type: 'thinking-delta', text: 'a' },
    { type: 'reasoning-delta', text: 'b' },
    { type: 'tool-call-delta', name: 'bash' },
    { type: 'tool-call-delta', argumentsDelta: '{}' },
    { type: 'block-end' },
  ];
  for (const [idx, chunk] of disarmChunks.entries()) {
    let cancelled = 0;
    meter.bind('onebot-private-20001', { chatId: 'private:20001', mid: `d${idx}`, traceId: `t-d${idx}`, sections: {} }, () => { cancelled += 1; });
    for await (const _ of stream({ sessionId: 'onebot-private-20001' }, async function* () {
      yield chunk;
      t.mock.timers.tick(80_000);
    })) {}
    assert.equal(cancelled, 0, `expected chunk ${JSON.stringify(chunk)} to disarm deadline`);
  }

  // Replaced binding before 35s suppresses stale waiting POST and stale cancel
  let staleCancelled = 0;
  const waitingBefore = reports.filter((r) => r.stage === 'waiting').length;
  meter.bind('onebot-private-20002', { chatId: 'private:20002', mid: 'old', traceId: 't-old', sections: {} }, () => { staleCancelled += 1; });
  for await (const _ of stream({ sessionId: 'onebot-private-20002' }, async function* () {
    meter.bind('onebot-private-20002', { chatId: 'private:20002', mid: 'new', traceId: 't-new', sections: {} }, () => {});
    t.mock.timers.tick(80_000);
  })) {}
  assert.equal(staleCancelled, 0);
  assert.equal(reports.filter((r) => r.stage === 'waiting').length, waitingBefore);

  meter.dispose();
});

test('adapter apply maps turn/end reasons to timeout/cancelled/blocked outcomes via mocked fetch', async (t) => {
  const reports = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = String(url);
    if (u.includes('/turn-context')) {
      const qs = new URL(u).searchParams;
      return {
        ok: true,
        json: async () => ({
          chatId: qs.get('chatId'),
          mid: qs.get('mid'),
          nextSeq: 1,
          traceId: `tr-${qs.get('mid')}`,
          sections: { version: 2, annotationText: '', deltaText: '' },
        }),
      };
    }
    if (u.includes('/mood-context')) return { ok: true, json: async () => ({ text: '' }) };
    if (u.includes('/report/turn-stage')) reports.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ ok: true }) };
  });

  const hooks = {};
  const ctx = {
    on: (name, fn) => { hooks[name] = fn; return () => {}; },
    systemPrompt: { context: () => () => {}, section: () => () => {} },
  };
  applyAdapter(ctx, { bridgeUrl: 'http://127.0.0.1:1/bridge', budgetMode: 'off', runtimeRules: false, worldContext: false });

  const cases = [
    { mid: '1', reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'whale-qq-idle' } }, outcome: 'timeout' },
    { mid: '2', reason: { kind: 'error', error: { code: 'ETIMEDOUT', message: '' } }, outcome: 'timeout' },
    { mid: '3', reason: { kind: 'error', error: { message: '等待超时' } }, outcome: 'timeout' },
    { mid: '4', reason: { kind: 'aborted', reason: { kind: 'user' } }, outcome: 'cancelled' },
    { mid: '5', reason: { kind: 'blocked' }, outcome: 'blocked' },
  ];

  for (const c of cases) {
    const agent = { session: { id: 'onebot-group-10001' } };
    await hooks['agent/pre-step']({ agent, signal: new AbortController().signal, turn: c.mid }, async () => ({
      kind: 'enter',
      messages: [{ role: 'user', content: [{ type: 'text', text: `<user_message mid="${c.mid}">x</user_message>` }] }],
    }));
    hooks['session/event'](agent.session, { type: 'turn/end', data: { turn: c.mid, reason: c.reason } });
  }

  // Wait a microtask for fire-and-forget fetches
  await Promise.resolve();
  assert.deepEqual(reports.map((r) => ({ mid: r.mid, outcome: r.outcome })), cases.map((c) => ({ mid: c.mid, outcome: c.outcome })));
});

test('Control timeout/blocked/waiting/cancelled notice gating and outgoing() rejection after timeout', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const sent = [];
  const fakeBridge = { sendDirectReply: (_type, chat, text) => sent.push({ chat, text }), lastInboundByChat: new Map() };
  const c = Object.create(Control.prototype);

  const reset = (extra = {}) => {
    const turn = { trace: 'tr', chat: 'private:20001', mid: '1', adopted: true, at: Date.now() - 35_000, replies: [], ...extra };
    Object.assign(c, { b: fakeBridge, running: new Map([['private:20001', 'tr']]), recent: new Map([['tr', turn]]) });
    return turn;
  };
  const body = { chatId: 'private:20001', traceId: 'tr', mid: '1' };

  // 1. waiting before 30s suppressed
  reset({ at: Date.now() - 29_999 });
  c.turnNotice(body, 'waiting');
  assert.equal(sent.length, 0);

  // 2. waiting once at >=30s, then timeout -> NO second notice, status '等待超时', outgoing returns null
  const t2 = reset();
  c.turnNotice(body, 'waiting');
  assert.equal(sent.length, 1);
  c.stop({ ...body, outcome: 'timeout' });
  t.mock.timers.tick(30_000);
  assert.equal(sent.length, 1);
  assert.equal(t2.status, '等待超时');
  assert.equal(c.outgoing('private:20001', ''), null);

  // 3. cancelled after waiting: reply arriving before 15s cancels delayed notice
  const t3 = reset({ noticeWait: true });
  c.stop({ ...body, outcome: 'cancelled' });
  t.mock.timers.tick(10_000);
  t3.replies.push('r1');
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 1);

  // 4. cancelled after waiting without reply/inbound -> fires at 15s
  reset({ noticeWait: true });
  c.stop({ ...body, outcome: 'cancelled' });
  t.mock.timers.tick(14_999);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 2);

  // 5. blocked -> status '已拦截', 0 notices
  const t5 = reset();
  c.stop({ ...body, outcome: 'blocked' });
  t.mock.timers.tick(30_000);
  assert.equal(t5.status, '已拦截');
  assert.equal(sent.length, 2);
});

test('restart recovery across disk SQLite reopen for GatewayStorage, Control, DayDigest, ConversationDay, MoodStore', (t) => {
  const dir = withTempDir(t, 'whale-restart-all-');
  const gwDb = path.join(dir, 'gw.db');
  const moodDb = path.join(dir, 'mood.db');
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const dk = dayKeyOf(nowSec);

  // Phase 1: populate all stores and close
  const st1 = new GatewayStorage(gwDb);
  st1.recordMessage({ chatType: 'group', chatId: 'group:10001', userId: '20001', nick: '', messageId: '1', ts: nowSec - 20, textSummary: 'a', rawText: 'a' });
  st1.recordMessage({ chatType: 'group', chatId: 'group:10001', userId: '20001', nick: '', messageId: '2', ts: nowSec - 10, textSummary: 'b', rawText: 'b' });
  st1.getTurnContext({ chatId: 'group:10001', mid: '2', consume: true, now: nowMs });
  st1.setGroupMode('group:10001', { at: true, keyword: false, random: false }, nowMs);
  st1.setModelRoute('group:10001', 'mock', 'm1', nowMs);

  const c1 = new Control(createFakeBridge(st1, gwDb));
  st1.db.prepare('INSERT INTO console_versions(at,body) VALUES(?,?)').run(nowMs, JSON.stringify(c1.config));
  st1.db.prepare('INSERT INTO console_drafts(id,base,at,body) VALUES(?,?,?,?)').run('d1', 1, nowMs, '{}');
  st1.db.prepare('INSERT INTO console_balance(provider,currency,amount,at,source) VALUES(?,?,?,?,?)').run('deepseek', 'CNY', 12.5, nowMs, 'manual');
  c1.start('group:10001', '2', 'tr-live', { sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '' }, 's1', 'at', '20001');
  c1.adopt({ traceId: 'tr-live', chatId: 'group:10001', mid: '2' });
  // Seed an expired (>24h) turn row directly in DB to verify purge on load
  st1.db.prepare('INSERT INTO console_turns(trace,chat,at,body) VALUES(?,?,?,?)').run('tr-old', 'group:10001', nowMs - 86_400_000 - 1000, JSON.stringify({ trace: 'tr-old', chat: 'group:10001', at: nowMs - 86_400_000 - 1000 }));

  const d1 = new DayDigest(st1);
  d1.upsertDigest({ dayKey: dk, chatId: 'group:10001', chatType: 'group', label: 'g1', summary: 's', publicSummary: '', lastSeq: 2, msgCount: 2, updatedAt: nowMs });
  d1.applyLoops('group:10001', { newLoops: ['loop-persist'] }, nowMs);
  const sel1 = d1.selectForTurn({ chatId: 'group:10001', sid: 's-ack', fresh: true, now: nowMs, maxBytes: 1200 });
  d1.stage('tr-d1', 's-ack', dk, sel1.items);
  d1.ack('tr-d1');
  // Un-acked stage in s-unack must re-offer after restart
  const selUnack = d1.selectForTurn({ chatId: 'group:10001', sid: 's-unack', fresh: true, now: nowMs, maxBytes: 1200 });
  d1.stage('tr-d2', 's-unack', dk, selUnack.items);

  const conv1 = new ConversationDay(st1);
  conv1.note('90001', { chat_type: 'group', chat_id: 'group:10001', seq: 1, ts: nowSec - 20, message_id: '1', user_id: '20001' }, { targets: ['90001'] });
  conv1.markSeen('90001', 'group:10001', 's1', 1, nowSec);
  st1.close();

  const m1 = new MoodStore(moodDb);
  m1.applyDelta('peer:20001', 'happy', 20, { reason: 'p1', sourceChat: 'group:10001', now: nowMs });
  m1.applyDelta('bond:20001', 'intimacy', 15, { reason: 'b1', sourceChat: 'private:20001', now: nowMs });
  const peerHappy = m1.get('peer:20001', 'happy').value;
  m1.close();

  // Phase 2: reopen and assert recovery invariants
  const st2 = new GatewayStorage(gwDb);
  const m2 = new MoodStore(moodDb);
  try {
    assert.equal(st2.recordMessage({ chatType: 'group', chatId: 'group:10001', userId: '20001', nick: '', messageId: '1', ts: nowSec, textSummary: 'dup', rawText: 'dup' }).inserted, false);
    assert.equal(st2.getTurnContext({ chatId: 'group:10001', mid: '2', consume: false, now: nowMs }).deltaMessages.length, 0);
    assert.deepEqual(st2.getGroupMode('group:10001'), { at: true, keyword: false, random: false });
    assert.equal(st2.getModelRoute('group:10001')?.model, 'm1');

    const c2 = new Control(createFakeBridge(st2, gwDb));
    assert.equal(c2.version, 1);
    assert.equal(st2.db.prepare('SELECT count(*) AS n FROM console_drafts').get().n, 1);
    assert.equal(st2.db.prepare('SELECT count(*) AS n FROM console_balance').get().n, 1);
    assert.equal(c2.recent.has('tr-old'), false);
    assert.equal(c2.recent.get('tr-live')?.ended, true);
    assert.equal(c2.hasActiveTurn('group:10001', nowMs), false);
    assert.equal(c2.running.size, 0);

    const d2 = new DayDigest(st2);
    assert.equal(d2.selectForTurn({ chatId: 'group:10001', sid: 's-ack', fresh: false, now: nowMs + 1000, maxBytes: 1200 }).openLoopCount, 0);
    assert.equal(d2.selectForTurn({ chatId: 'group:10001', sid: 's-unack', fresh: true, now: nowMs + 1000, maxBytes: 1200 }).openLoopCount, 1);

    assert.equal(st2.db.prepare('SELECT count(*) AS n FROM whale_participation').get().n, 1);
    assert.equal(st2.db.prepare('SELECT count(*) AS n FROM whale_day_targets').get().n, 1);
    assert.equal(st2.db.prepare('SELECT count(*) AS n FROM whale_seen').get().n, 1);

    assert.equal(m2.get('peer:20001', 'happy').value, peerHappy);
    assert.equal(m2.get('bond:20001', 'intimacy').value, 15);
    assert.equal(m2.getLastJudgeReasons('peer:20001', ['happy'], 60_000, { sourceChat: 'group:10001', now: nowMs }).happy?.reason, 'p1');
    assert.equal(m2.getLastJudgeReasons('peer:20001', ['happy'], 60_000, { sourceChat: 'group:10002', now: nowMs }).happy, undefined);
  } finally {
    m2.close();
    st2.close();
  }
});

test('model_budget.py reservations and settlements persist across process restarts', (t) => {
  const py = findPython();
  if (!py.available) {
    t.skip('Python 3 interpreter not available for model_budget.py persistence check');
    return;
  }

  const dir = withTempDir(t, 'whale-budget-persist-');
  const dbFile = path.join(dir, 'ledger.db');
  const policy = {
    prices: { 'mock/m': [2, 3] },
    request: { input: 1000, output: 100, total: 1100, micro_cny: 5000 },
    turn: { input: 2000, output: 200, total: 2200, micro_cny: 10000 },
    day: { input: 5000, output: 500, total: 5500, micro_cny: 20000 },
    all: { input: 10000, output: 1000, total: 11000, micro_cny: 40000 },
  };
  withEnv(t, { WHALE_BUDGET_DB: dbFile, WHALE_BUDGET_POLICY: JSON.stringify(policy) });

  const runPy = (payload) => execFileSync(py.cmd, ['-B', budgetScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 6000,
    env: process.env,
  }).trim();

  const t1 = runPy({ action: 'reserve', origin: 'host-stream', model: 'mock/m', size: 100, maximum: 10, turn: 'turn-1' });
  const t2 = runPy({ action: 'reserve', origin: 'host-stream', model: 'mock/m', size: 200, maximum: 20, turn: 'turn-2' });
  assert.ok(t1 && t2 && t1 !== t2);
  const charge1 = runPy({ action: 'settle', ticket: t1, usage: { prompt_tokens: 80, completion_tokens: 5 } });
  assert.equal(Number(charge1), 80 * 2 + 5 * 3);

  const view = readBudget();
  assert.equal(view.state, 'available');
  assert.equal(view.entries[0].calls, 2);
  assert.equal(view.entries[0].pending, 1);
  assert.equal(view.entries[0].reserved, 200 * 2 + 20 * 3);
  assert.equal(view.entries[0].charge, 175 + 460);
});
