import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { GatewayStorage } from '../../../bridge/src/storage.mjs';
import { openHealth } from '../../../bridge/src/health-observer.mjs';
import { createToolTrace, wrapToolCall, OBSERVED_NAMES, TOOL_STATES } from '../../../modules/tool-trace/index.mjs';

function dayStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Abstract lifecycle event stream (zero native segments, zero user dialogue).
 */
export function buildAbstractToolEventStream(baseTs = 1_767_000_000_000) {
  return [
    { kind: 'start', ts: baseTs, id: 'ev-a', turnId: 'turn-alpha', name: 'whale_memory' },
    { kind: 'start', ts: baseTs + 10, id: 'ev-a', turnId: 'turn-alpha', name: 'whale_memory' }, // duplicate start
    { kind: 'start', ts: baseTs + 20, id: 'ev-b', turnId: 'turn-alpha', name: 'qq_send_image' },
    { kind: 'finish', ts: baseTs + 80, id: 'ev-b', state: TOOL_STATES.OK }, // out of order
    { kind: 'finish', ts: baseTs + 120, id: 'ev-a', state: TOOL_STATES.OK },
    { kind: 'finish', ts: baseTs + 130, id: 'ev-a', state: TOOL_STATES.ERROR }, // duplicate finish
    { kind: 'finish', ts: baseTs + 140, id: 'ev-ghost', state: TOOL_STATES.OK }, // result-only / unknown finish
    { kind: 'start', ts: baseTs + 200, id: 'ev-c', turnId: 'turn-alpha', name: 'whale_browser' },
    { kind: 'finish', ts: baseTs + 260, id: 'ev-c', state: TOOL_STATES.ERROR },
    // Same-turn same-name without retryOf: MUST NOT be guessed as retry
    { kind: 'start', ts: baseTs + 300, id: 'ev-d', turnId: 'turn-alpha', name: 'whale_browser' },
    { kind: 'finish', ts: baseTs + 350, id: 'ev-d', state: TOOL_STATES.OK },
    // Explicit retryOf
    { kind: 'start', ts: baseTs + 400, id: 'ev-e', turnId: 'turn-alpha', name: 'whale_browser', retryOf: 'ev-c' },
    { kind: 'finish', ts: baseTs + 6_200, id: 'ev-e', state: TOOL_STATES.OK }, // slow (> 5000ms)
    // Clock skew finish
    { kind: 'start', ts: baseTs + 7_000, id: 'ev-skew', turnId: 'turn-beta', name: 'b_read' },
    { kind: 'finish', ts: baseTs + 6_900, id: 'ev-skew', state: TOOL_STATES.OK, finishedAt: baseTs + 6_900 },
    // Blocked / cancelled / timeout / unobservable
    { kind: 'start', ts: baseTs + 7_100, id: 'ev-blk', turnId: 'turn-beta', name: 'ask_user_question' },
    { kind: 'finish', ts: baseTs + 7_150, id: 'ev-blk', error: { code: 'ERR_ACCESS_DENIED' } },
    { kind: 'start', ts: baseTs + 7_200, id: 'ev-can', turnId: 'turn-gamma', name: 'whale_video' },
    { kind: 'cancelTurn', ts: baseTs + 7_300, turnId: 'turn-gamma' },
    { kind: 'start', ts: baseTs + 8_000, id: 'ev-unobs', turnId: 'turn-beta', name: 'mystery_dynamic_tool' },
    { kind: 'finish', ts: baseTs + 8_010, id: 'ev-unobs', state: TOOL_STATES.UNOBSERVABLE, finishedAt: null },
    { kind: 'start', ts: baseTs + 9_000, id: 'ev-to', turnId: 'turn-beta', name: 'whale_qq' },
    { kind: 'sweep', ts: baseTs + 75_000 },
    { kind: 'close', ts: baseTs + 76_000 },
  ];
}

/**
 * Build isolated temporary gateway.db + health-history.db + audit JSONL inside baseDir.
 * Caller owns baseDir cleanup (e.g. fs.rmSync in finally).
 */
export async function buildOfflineTempScenario({ baseDir, now = 1_767_000_000_000 } = {}) {
  fs.mkdirSync(baseDir, { recursive: true });
  const gatewayDbPath = path.join(baseDir, 'gateway.db');
  const healthKeyPath = path.join(baseDir, 'health-history.key');
  const healthDbPath = path.join(baseDir, 'health-history.db');
  const auditLogDir = path.join(baseDir, 'logs');
  fs.mkdirSync(auditLogDir, { recursive: true });
  fs.writeFileSync(healthKeyPath, randomBytes(32), { mode: 0o600 });

  const canaries = [
    'CANARY_INTRO_901',
    'CANARY_THINK_902',
    'CANARY_BOUNDARY_903',
    'CANARY_STACK_904',
    'CANARY_LOG_905',
    'CANARY_ARG_906',
    'CANARY_TRACE_RAW_907',
  ];

  const storage = new GatewayStorage(gatewayDbPath);
  storage.db.exec(`
    CREATE TABLE IF NOT EXISTS console_turns(trace TEXT PRIMARY KEY, chat TEXT, at INTEGER, body TEXT);
    CREATE TABLE IF NOT EXISTS whale_active_turns(
      chat_id TEXT PRIMARY KEY, sid TEXT NOT NULL DEFAULT '', trace_id TEXT NOT NULL DEFAULT '',
      mid TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  const recent = new Map();
  let clock = now - 30_000;
  const fakeBridge = {
    cfg: { storage: { dbPath: gatewayDbPath } },
    control: { recent },
    logger: { warn() {} },
  };
  const health = openHealth(fakeBridge, () => clock);

  const insertConsoleTurn = (t) => {
    storage.db.prepare(
      'INSERT OR REPLACE INTO console_turns(trace, chat, at, body) VALUES(?,?,?,?)',
    ).run(t.trace, t.chat, t.at, JSON.stringify(t));
  };

  const t1 = {
    trace: 'trace-zero-tools',
    chat: 'group:1001',
    at: now - 25_000,
    endedAt: now - 24_000,
    status: '已回复',
    replies: ['m-ok-1'],
    confirmedAt: now - 24_000,
    introspect: canaries[0],
  };
  const t2 = {
    trace: 'trace-full-tools',
    chat: 'private:2002',
    at: now - 20_000,
    endedAt: now - 10_000,
    status: '已回复',
    replies: ['m-ok-2'],
    confirmedAt: now - 10_000,
    noticeWait: true,
  };
  const t3 = {
    trace: 'trace-gaps',
    chat: 'group:1003',
    at: now - 18_000,
    endedAt: now - 15_000,
    status: '主动沉默',
    replies: [],
  };
  const t4 = {
    trace: 'trace-unchecked-' + canaries[6],
    chat: 'private:2004',
    at: now - 16_000,
    endedAt: now - 14_000,
    status: '发送失败',
    replies: [],
    noticeEnd: true,
  };
  const t5 = {
    trace: 'trace-bili-zero',
    chat: 'bili:owner',
    at: now - 12_000,
    endedAt: now - 11_000,
    status: '结束 · 未关联出站',
    replies: [],
  };
  const t6 = {
    trace: 'trace-bili-ok',
    chat: 'bili:owner',
    at: now - 9_000,
    endedAt: now - 8_000,
    status: '已回复',
    replies: ['bili-key-1'],
    confirmedAt: now - 8_000,
  };

  for (const t of [t1, t2, t3, t4, t5, t6]) {
    insertConsoleTurn(t);
    recent.set(t.trace, t);
    health.record(t);
  }

  // Checked turn with 0 tools (工具确实没有调用)
  clock = now - 24_000;
  health.tool({ traceId: t1.trace, checks: [] });

  // Full tool lifecycle including async stream resolved as unobservable + explicit retry + slow call
  const cOk = randomUUID();
  const cErr = randomUUID();
  const cRetry = randomUUID();
  const cCancel = randomUUID();
  const cStream = randomUUID();
  const cSlow = randomUUID();
  const emittedWrap = [];
  const trace = createToolTrace({
    allowedNames: OBSERVED_NAMES,
    now: () => clock,
    emit: (r) => emittedWrap.push(r),
  });
  const wrappedAsyncStream = wrapToolCall(
    trace,
    async () => Readable.from(['abstract-chunk']),
    { name: 'whale_video', getContext: () => ({ id: cStream, turnId: 'turn-alpha' }) },
  );
  clock = now - 19_500;
  const s = await wrappedAsyncStream();
  s.destroy();

  clock = now - 10_000;
  health.tool({ traceId: t2.trace, call: cOk, name: 'whale_memory', state: 'ok', startedAt: now - 19_800, finishedAt: now - 19_600 });
  health.tool({ traceId: t2.trace, call: cErr, name: 'whale_browser', state: 'error', startedAt: now - 19_000, finishedAt: now - 18_500 });
  // Explicit retry
  health.tool({ traceId: t2.trace, call: cRetry, name: 'whale_browser', state: 'ok', startedAt: now - 18_400, finishedAt: now - 12_900, retryOf: cErr });
  // Same-turn same-name non-retry
  health.tool({ traceId: t2.trace, call: cSlow, name: 'whale_browser', state: 'ok', startedAt: now - 12_800, finishedAt: now - 12_000 });
  // Cancelled with finishedAt: null (verifies health-observer fix)
  health.tool({ traceId: t2.trace, call: cCancel, name: 'qq_send_image', state: 'cancelled', startedAt: now - 11_900, finishedAt: null });
  // Async stream unobservable
  health.tool({ traceId: t2.trace, call: cStream, name: emittedWrap[0].name, state: emittedWrap[0].state, startedAt: emittedWrap[0].startedAt, finishedAt: null });

  health.tool({
    traceId: t2.trace,
    checks: [
      [cOk, 3], [cErr, 3], [cRetry, 3], [cSlow, 3], [cCancel, 1], [cStream, 3],
    ],
  });

  // Turn with recording gaps: 1 notObserved (null), 1 observedNotPersisted, 1 resultOnly
  const cMissing = randomUUID();
  const cResOnly = randomUUID();
  health.tool({
    traceId: t3.trace,
    checks: [
      [null, 3],
      [cMissing, 1],
      [cResOnly, 2],
    ],
  });

  // Evict t4 from control.recent and report late tool via hh_turns fallback
  const cEvicted = randomUUID();
  recent.delete(t4.trace);
  health.tool({ traceId: t4.trace, call: cEvicted, name: 'b_read', state: 'timeout', startedAt: now - 15_500, finishedAt: null });

  // Stale active turn
  storage.db.prepare(
    'INSERT INTO whale_active_turns(chat_id, sid, trace_id, mid, started_at, updated_at, ended_at) VALUES(?,?,?,?,?,?,?)',
  ).run('bili:owner', 'sid-stale', 'trace-stale', 'm-stale', now - 900_000, now - 900_000, 0);

  // Bot messages (synthetic markers only — NO user dialogue)
  const addBotMsg = (chatType, chatId, mid, text, tsOffsetMs = 0) => {
    storage.recordMessage({
      chatType,
      chatId,
      userId: 'bot-0',
      nick: 'bot',
      title: '',
      isAdmin: false,
      isBot: true,
      triggered: false,
      messageId: mid,
      ts: Math.floor((now + tsOffsetMs) / 1000),
      textSummary: text.slice(0, 240),
      rawText: text,
    });
  };

  addBotMsg('group', 'group:1001', 'm-ok-1', '这次处理出错了，没能继续。', -24_000);
  addBotMsg('private', 'private:2002', 'm-ok-2', 'abstract tech note about TypeError HTTP 500 sqlite and `<think>` filter', -10_000);
  addBotMsg('group', 'group:1001', 'm-unattr-1', `<内省>${canaries[0]}</内省> synthetic`, -9_000);
  addBotMsg('group', 'group:1001', 'm-think-1', `<think>${canaries[1]}</think> synthetic`, -8_500);
  addBotMsg('group', 'group:1001', 'm-bound-1', `<user_message>${canaries[2]}</user_message> synthetic`, -8_200);
  addBotMsg('private', 'private:2002', 'm-stack-1', `Error: ${canaries[3]}\n    at run (/srv/app/worker.mjs:10:2)\n    at main (/srv/app/index.mjs:22:4)`, -8_000);
  addBotMsg('bili', 'bili:owner', 'bili-key-1', `12:00:00.000 [ERROR] [whale] ECONNREFUSED 127.0.0.1:3010 ${canaries[4]}`, -7_500);
  addBotMsg('bili', 'bili:owner', 'bili-key-1#unconfirmed-1-abc', 'synthetic-unconfirmed', -7_400);
  addBotMsg('bili', 'bili:owner', 'bili-key-1#failed-1-def', '相机服务暂不可用，请稍后重试。', -7_300);
  // Duplicate confirmation row (different message_id is avoided; test via direct insert bypassing unique index? No, use same baseKey with #? We test duplicate via unit records too)

  const auditFile = path.join(auditLogDir, `audit-${dayStamp(now)}.jsonl`);
  const auditLines = [
    { ts: new Date(now - 5_000).toISOString(), chatId: 'group:1001', action: 'outbound_drop', dropReason: 'empty_after_think_strip' },
    { ts: new Date(now - 4_500).toISOString(), chatId: 'group:1001', action: 'outbound_drop', dropReason: 'silent_introspect' },
    { ts: new Date(now - 4_000).toISOString(), chatId: 'group:1001', action: 'repeat_echo' },
    { ts: new Date(now - 3_500).toISOString(), chatId: 'bili:owner', action: 'attribution_rejected' },
  ];
  fs.writeFileSync(auditFile, auditLines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');

  trace.close();
  health.close();
  storage.close();

  return { gatewayDbPath, healthDbPath, healthKeyPath, auditLogDir, canaries, now };
}
