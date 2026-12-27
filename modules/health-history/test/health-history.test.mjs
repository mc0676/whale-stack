import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  createHealthHistory,
  TABLE_PREFIX,
  RETENTION_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_GAP_MS,
  buildCoverage,
} from '../index.mjs';
import { analyzeSnapshot } from '../../health-dashboard/analytics.mjs';

function makeTempDir(prefix = 'whale-hh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('schema uses hh_ prefix only, zero JSON columns, and close() never closes caller DB', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE caller_marker (id INTEGER PRIMARY KEY, val TEXT)');
    const hh = createHealthHistory({ db, now: () => 1_766_800_000_000 });

    const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'hh_%'").all();
    const tables = objects.filter((o) => o.type === 'table').map((o) => o.name).sort();
    assert.deepEqual(tables, ['hh_heartbeats', 'hh_requests', 'hh_tools', 'hh_turns']);

    // Ensure every created table and index for this module uses hh_ or idx_hh_ prefix
    const allNames = db.prepare("SELECT name FROM sqlite_master WHERE name NOT IN ('caller_marker') AND name NOT LIKE 'sqlite_%'").all();
    for (const row of allNames) {
      assert.ok(row.name.startsWith(TABLE_PREFIX) || row.name.startsWith(`idx_${TABLE_PREFIX}`), `unexpected db object: ${row.name}`);
    }

    // Ensure zero JSON/body/payload columns exist
    for (const tbl of tables) {
      const cols = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name.toLowerCase());
      for (const col of cols) {
        assert.doesNotMatch(col, /json|body|payload|text|raw|args|params|error|prompt|output_text/);
      }
    }

    // close() is idempotent and leaves caller DB usable
    hh.close();
    hh.close();
    db.prepare('INSERT INTO caller_marker(id, val) VALUES (1, ?)').run('alive');
    assert.equal(db.prepare('SELECT val FROM caller_marker WHERE id = 1').get().val, 'alive');

    // Post-close calls never throw
    assert.equal(hh.recordTurn({ id: 'turn_after_close', at: 1000 }).ok, false);
    assert.equal(hh.recordTool({ id: 'tool_after_close', name: 'bash' }).ok, false);
    assert.equal(hh.heartbeat(1000).ok, false);
    assert.equal(hh.prune().ok, false);
    const snap = hh.snapshot({ from: 0, to: 10_000 });
    assert.equal(snap.version, 1);
    assert.equal(snap.coverage, null);
    assert.deepEqual(snap.turns, []);
    assert.equal(snap.tools, null);
  } finally {
    db.close();
  }

  assert.throws(() => createHealthHistory({}), TypeError);
  assert.throws(() => createHealthHistory({ db: {} }), TypeError);
});

test('recordTurn validates anonymous stable IDs, whitelists fields, keeps 0 vs null cost, and deduplicates requests', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const t0 = Date.parse('2026-12-27T00:00:00.000Z');
    const hh = createHealthHistory({ db, now: () => t0 + 10_000 });

    // Reject ephemeral snapshot aliases, pure numeric IDs, and unsafe strings
    for (const badId of ['t1', 'r1', 'T99', 'R12', '123456789', 'group:10001/1', 'a b', 'ab', '../x', null, undefined, 42]) {
      assert.equal(hh.recordTurn({ id: badId, at: t0, status: '已回复' }).ok, false, `should reject id: ${String(badId)}`);
    }

    // Valid turn with mixed request IDs (invalid request ID skipped without aborting turn)
    const r1 = hh.recordTurn({
      id: 'turn_alpha_001',
      channel: 'group',
      at: t0,
      endedAt: t0 + 4200,
      status: '已回复',
      replyCount: 1,
      requests: [
        { id: 'r1', model: 'model-a', state: 'finished', input: 10, output: 2 }, // ephemeral -> skipped
        { id: 'req_alpha_001', model: 'deepseek/chat-v3', state: 'finished', input: 1000, cached: 600, output: 80, microCny: 0, startedAt: t0 + 100, finishedAt: t0 + 1500 },
        { id: 'req_alpha_002', model: 'model with spaces', state: 'unknown-state', input: 500, cached: 0, output: 0, microCny: null, startedAt: t0 + 1600, finishedAt: t0 + 2500 },
      ],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.requestsRecorded, 2);

    // Duplicate request ID in another turn must be deduplicated (stays attached to first turn)
    const r2 = hh.recordTurn({
      id: 'turn_beta_002',
      channel: 'UNKNOWN_CH',
      at: t0 + 5000,
      endedAt: t0 + 6000,
      status: 'not-a-known-status',
      replyCount: 0,
      requests: [
        { id: 'req_alpha_001', model: 'other/model', state: 'started', input: 9999, cached: null, output: null, microCny: 500, startedAt: t0 + 5100, finishedAt: null },
      ],
    });
    assert.equal(r2.ok, true);

    const snap = hh.snapshot({ from: t0, to: t0 + 10_000 });
    assert.equal(snap.version, 1);
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.tools, null); // recordTool never called

    const turnA = snap.turns.find((t) => t.id === 'turn_alpha_001');
    const turnB = snap.turns.find((t) => t.id === 'turn_beta_002');
    assert.equal(turnA.channel, 'group');
    assert.equal(turnA.replyCount, 1);
    assert.equal(turnA.requests.length, 2);

    // Terminal req_alpha_001 kept its finished state, input=1000 (not summed with cached), microCny=0 (not null/500)
    const req1 = turnA.requests.find((r) => r.id === 'req_alpha_001');
    assert.equal(req1.model, 'deepseek/chat-v3');
    assert.equal(req1.state, 'finished');
    assert.equal(req1.input, 1000);
    assert.equal(req1.cached, 600);
    assert.equal(req1.output, 80);
    assert.equal(req1.microCny, 0);

    // req_alpha_002 kept null cost and 0 cached/output, invalid model sanitized to null
    const req2 = turnA.requests.find((r) => r.id === 'req_alpha_002');
    assert.equal(req2.model, null);
    assert.equal(req2.state, null);
    assert.equal(req2.cached, 0);
    assert.equal(req2.output, 0);
    assert.equal(req2.microCny, null);

    // Duplicate req_alpha_001 did NOT appear in turnB
    assert.equal(turnB.channel, 'other');
    assert.equal(turnB.status, '待核');
    assert.equal(turnB.replyCount, 0);
    assert.equal(turnB.requests.length, 0);

    hh.close();
  } finally {
    db.close();
  }
});

test('idempotent, out-of-order, and late updates preserve terminal states for turns and tools', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const t0 = Date.parse('2026-12-27T01:00:00.000Z');
    const hh = createHealthHistory({ db, now: () => t0 + 10_000 });

    // Turn lifecycle: unlinked -> late confirmed replied -> stale prepared must NOT downgrade
    hh.recordTurn({ id: 'turn_ord_001', channel: 'private', at: t0, endedAt: t0 + 3000, status: '结束 · 未关联出站', replyCount: 0 });
    hh.recordTurn({ id: 'turn_ord_001', channel: 'other', at: t0 + 100, endedAt: t0 + 5000, status: '已回复', replyCount: 1 });
    hh.recordTurn({ id: 'turn_ord_001', channel: 'other', at: t0 + 50, endedAt: null, status: '已准备', replyCount: 0 });

    // Tool out-of-order: finish arrives first, then start arrives later, then duplicate running arrives
    hh.recordTool({ id: 'tool_ord_001', turnId: 'turn_ord_001', name: 'tool.alpha', state: 'ok', startedAt: null, finishedAt: t0 + 2500, retryOf: 'tool_ord_001' }); // self-retry cleared
    hh.recordTool({ id: 'tool_ord_001', turnId: null, name: 'tool.alpha', state: 'running', startedAt: t0 + 1000, finishedAt: null, retryOf: 'tool_prev_001' });
    hh.recordTool({ id: 'tool_ord_001', turnId: 'turn_ord_001', name: 'tool.alpha', state: 'unknown', startedAt: t0 + 1200, finishedAt: t0 + 2000, retryOf: null });

    // Invalid tool names containing paths/spaces rejected
    assert.equal(hh.recordTool({ id: 'tool_bad_001', name: '/usr/bin/bash', state: 'ok' }).ok, false);
    assert.equal(hh.recordTool({ id: 'tool_bad_002', name: 'a b', state: 'ok' }).ok, false);

    const snap = hh.snapshot({ from: t0, to: t0 + 10_000 });
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0].channel, 'private');
    assert.equal(snap.turns[0].at, t0);
    assert.equal(snap.turns[0].endedAt, t0 + 5000);
    assert.equal(snap.turns[0].status, '已回复');
    assert.equal(snap.turns[0].replyCount, 1);

    assert.equal(snap.tools.length, 1);
    assert.deepEqual(snap.tools[0], {
      id: 'tool_ord_001',
      turnId: 'turn_ord_001',
      name: 'tool.alpha',
      state: 'ok',
      startedAt: t0 + 1000,
      finishedAt: t0 + 2500,
      retryOf: 'tool_prev_001',
    });

    hh.close();
  } finally {
    db.close();
  }
});

test('heartbeat coverage uses 60s cadence / 90s gap threshold, never fills gaps or fabricates from turns', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const t0 = Date.parse('2026-12-27T02:00:00.000Z');
    const hh = createHealthHistory({ db, now: () => t0 + 1_000_000 });

    // Turns exist, zero heartbeats ("无采集") -> coverage MUST be [] (not fabricated from turn timestamps)
    hh.recordTurn({ id: 'turn_cov_001', channel: 'group', at: t0, endedAt: t0 + 600_000, status: '已回复', replyCount: 1 });
    assert.deepEqual(hh.snapshot({ from: t0, to: t0 + 600_000 }).coverage, []);

    // Single isolated heartbeat -> []
    hh.heartbeat(t0);
    assert.deepEqual(hh.snapshot({ from: t0, to: t0 + 600_000 }).coverage, []);

    // Exact 90_000ms gap IS continuous; 90_001ms gap creates a break
    hh.heartbeat(t0 + MAX_HEARTBEAT_GAP_MS); // 0 .. 90s
    hh.heartbeat(t0 + MAX_HEARTBEAT_GAP_MS + HEARTBEAT_INTERVAL_MS); // 90s .. 150s
    // Duplicate heartbeat and out-of-order insertion
    hh.heartbeat(t0 + MAX_HEARTBEAT_GAP_MS);
    hh.heartbeat(t0 + 240_001); // gap = 90_001ms -> break!
    hh.heartbeat(t0 + 300_001); // 240.001s .. 300.001s

    const snap = hh.snapshot({ from: t0 + 30_000, to: t0 + 280_000 });
    assert.deepEqual(snap.coverage, [
      { from: t0 + 30_000, to: t0 + 150_000 },
      { from: t0 + 240_001, to: t0 + 280_000 },
    ]);

    // Direct helper check for negative/inverted/empty inputs
    assert.deepEqual(buildCoverage([100, 200], 200, 100), []);
    assert.deepEqual(buildCoverage([100, 200], -10, 100), []);

    hh.close();
  } finally {
    db.close();
  }
});

test('cross-day Beijing Time (UTC+8) and [from, to) left-closed right-open boundaries never overlap or drop records', () => {
  const db = new DatabaseSync(':memory:');
  try {
    // 2026-12-26 15:59:59.999Z === 2026-12-26 23:59:59.999 UTC+8
    // 2026-12-26 16:00:00.000Z === 2026-12-27 00:00:00.000 UTC+8
    const day1Start = Date.parse('2026-12-25T16:00:00.000Z');
    const boundary = Date.parse('2026-12-26T16:00:00.000Z');
    const day2End = Date.parse('2026-12-27T16:00:00.000Z');

    const hh = createHealthHistory({ db, now: () => day2End });
    hh.recordTurn({ id: 'turn_day1_end', channel: 'group', at: boundary - 1, endedAt: boundary - 1, status: '已回复', replyCount: 1 });
    hh.recordTurn({ id: 'turn_day2_start', channel: 'group', at: boundary, endedAt: boundary, status: '已回复', replyCount: 1 });
    hh.recordTurn({ id: 'turn_day2_end_excl', channel: 'group', at: day2End, endedAt: day2End, status: '已回复', replyCount: 1 });

    const s1 = hh.snapshot({ from: day1Start, to: boundary });
    const s2 = hh.snapshot({ from: boundary, to: day2End });
    assert.deepEqual(s1.turns.map((t) => t.id), ['turn_day1_end']);
    assert.deepEqual(s2.turns.map((t) => t.id), ['turn_day2_start']);

    hh.close();
  } finally {
    db.close();
  }
});

test('negative timestamps, negative durations, inverted windows, and disk SQLite restart recovery', () => {
  const dir = makeTempDir('whale-hh-restart-');
  const dbPath = path.join(dir, 'health.db');
  const t0 = Date.parse('2026-12-27T04:00:00.000Z');

  // Phase 1: write, verify negative guards, close DB
  const db1 = new DatabaseSync(dbPath);
  try {
    const hh1 = createHealthHistory({ db: db1, now: () => t0 + 180_000 });
    assert.equal(hh1.recordTurn({ id: 'turn_neg_at', at: -1 }).ok, false);
    assert.equal(hh1.heartbeat(-100).ok, false);
    assert.equal(hh1.heartbeat(NaN).ok, false);
    assert.equal(hh1.recordTurn(null).ok, false);
    assert.equal(hh1.recordTool('bad').ok, false);

    // Negative duration sanitized to endedAt/finishedAt = null
    hh1.recordTurn({
      id: 'turn_persist_001',
      channel: 'bili',
      at: t0 + 10_000,
      endedAt: t0 + 5_000,
      status: '已采用',
      replyCount: null,
      requests: [
        { id: 'req_persist_001', model: 'm-1', state: 'finished', input: 200, cached: 50, output: 10, microCny: null, startedAt: t0 + 10_000, finishedAt: t0 + 9_000 },
      ],
    });
    hh1.heartbeat(t0);
    hh1.heartbeat(t0 + 60_000);
    hh1.heartbeat(t0 + 120_000);

    // Inverted snapshot window returns safe empty data
    const inv = hh1.snapshot({ from: t0 + 1000, to: t0 });
    assert.deepEqual(inv.turns, []);
    assert.deepEqual(inv.coverage, []);
    assert.equal(inv.tools, null);

    hh1.close();
  } finally {
    db1.close();
  }

  // Phase 2: reopen DB and verify full recovery including tools: null
  const db2 = new DatabaseSync(dbPath);
  try {
    const hh2 = createHealthHistory({ db: db2, now: () => t0 + 180_000 });
    const snap = hh2.snapshot({ from: t0, to: t0 + 180_000 });
    assert.equal(snap.tools, null);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0].endedAt, null);
    assert.equal(snap.turns[0].requests[0].finishedAt, null);
    assert.deepEqual(snap.coverage, [{ from: t0, to: t0 + 120_000 }]);
    hh2.close();
  } finally {
    db2.close();
    removeDirSafe(dir);
  }
});

test('rolling 30-day prune() removes expired rows at exact cutoff and cleans orphan requests/tools', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const cutoff = nowMs - RETENTION_MS;
    const hh = createHealthHistory({ db, now: () => nowMs });

    // Expired turn (cutoff - 1) with a newer-stamped request and tool -> all must be pruned
    hh.recordTurn({
      id: 'turn_old_001',
      channel: 'group',
      at: cutoff - 1,
      endedAt: cutoff,
      status: '已回复',
      replyCount: 1,
      requests: [{ id: 'req_orphan_001', model: 'm-1', state: 'finished', input: 10, output: 1, startedAt: cutoff + 5000, finishedAt: cutoff + 5500 }],
    });
    hh.recordTool({ id: 'tool_orphan_turn', turnId: 'turn_old_001', name: 'bash', state: 'ok', startedAt: cutoff + 5000, finishedAt: cutoff + 5200 });
    hh.recordTool({ id: 'tool_dangling_001', turnId: 'turn_missing_999', name: 'read', state: 'ok', startedAt: nowMs - 1000, finishedAt: nowMs - 500 });

    // Boundary kept turn (at === cutoff)
    hh.recordTurn({
      id: 'turn_keep_001',
      channel: 'group',
      at: cutoff,
      endedAt: cutoff + 1000,
      status: '已回复',
      replyCount: 1,
      requests: [{ id: 'req_keep_001', model: 'm-1', state: 'finished', input: 20, output: 2, startedAt: cutoff, finishedAt: cutoff + 500 }],
    });
    hh.recordTool({ id: 'tool_keep_001', turnId: 'turn_keep_001', name: 'read', state: 'ok', startedAt: cutoff, finishedAt: cutoff + 100 });

    // Heartbeats
    hh.heartbeat(cutoff - 1);
    hh.heartbeat(cutoff);
    hh.heartbeat(cutoff + 60_000);

    const res = hh.prune();
    assert.equal(res.ok, true);
    assert.equal(res.cutoff, cutoff);
    assert.deepEqual(res.deleted, { turns: 1, requests: 1, tools: 2, heartbeats: 1 });

    const snap = hh.snapshot({ from: cutoff - 1000, to: nowMs });
    assert.deepEqual(snap.turns.map((t) => t.id), ['turn_keep_001']);
    assert.deepEqual(snap.tools.map((t) => t.id), ['tool_keep_001']);
    assert.deepEqual(snap.coverage, [{ from: cutoff, to: cutoff + 60_000 }]);

    hh.close();
  } finally {
    db.close();
  }
});

test('SQLite lock conflicts fail gracefully without throwing and recover after lock release', () => {
  const dir = makeTempDir('whale-hh-lock-');
  const dbPath = path.join(dir, 'lock.db');
  const t0 = Date.parse('2026-12-27T05:00:00.000Z');

  const dbWriter = new DatabaseSync(dbPath);
  const dbLocker = new DatabaseSync(dbPath);
  try {
    dbWriter.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0;');
    dbLocker.exec('PRAGMA busy_timeout = 0;');
    const hh = createHealthHistory({ db: dbWriter, now: () => t0 + 1000 });

    dbLocker.exec('BEGIN EXCLUSIVE');
    const tRes = hh.recordTurn({ id: 'turn_lock_001', channel: 'group', at: t0, status: '已回复', replyCount: 1 });
    const toolRes = hh.recordTool({ id: 'tool_lock_001', turnId: 'turn_lock_001', name: 'bash', state: 'ok' });
    const hbRes = hh.heartbeat(t0);
    const pruneRes = hh.prune();

    assert.equal(tRes.ok, false);
    assert.equal(toolRes.ok, false);
    assert.equal(hbRes.ok, false);
    assert.equal(pruneRes.ok, false);

    dbLocker.exec('COMMIT');

    // Recovers immediately after lock release
    assert.equal(hh.recordTurn({ id: 'turn_lock_001', channel: 'group', at: t0, status: '已回复', replyCount: 1 }).ok, true);
    assert.equal(hh.heartbeat(t0).ok, true);
    hh.close();
  } finally {
    try { dbLocker.exec('ROLLBACK'); } catch { /* ignore */ }
    dbLocker.close();
    dbWriter.close();
    removeDirSafe(dir);
  }
});

test('privacy sentinel audit: forbidden fields and rejected values never reach DB bytes or snapshots', () => {
  const dir = makeTempDir('whale-hh-priv-');
  const dbPath = path.join(dir, 'privacy.db');
  const t0 = Date.parse('2026-12-27T06:00:00.000Z');
  const sentinels = [
    'SENTINEL_CHAT_BODY_9911',
    'SENTINEL_ACCOUNT_QQ_8822',
    'SENTINEL_TOOL_ARGS_7733',
    'SENTINEL_TOOL_OUTPUT_6644',
    'SENTINEL_SECRET_KEY_5555',
    'SENTINEL_ERROR_STACK_4466',
    'SENTINEL_LOCAL_PATH_3377',
  ];

  const db = new DatabaseSync(dbPath);
  try {
    const hh = createHealthHistory({ db, now: () => t0 + 10_000 });
    hh.recordTurn({
      id: 'turn_priv_001',
      channel: 'private',
      at: t0,
      endedAt: t0 + 1000,
      status: '已回复',
      replyCount: 1,
      body: sentinels[0],
      text: sentinels[0],
      chat: sentinels[1],
      actor: sentinels[1],
      error: sentinels[5],
      requests: [{
        id: 'req_priv_001',
        model: 'mock/safe-model',
        state: 'finished',
        input: 100,
        cached: 20,
        output: 10,
        microCny: 5,
        startedAt: t0,
        finishedAt: t0 + 500,
        prompt: sentinels[0],
        apiKey: sentinels[4],
        error: sentinels[5],
      }],
    });
    hh.recordTool({
      id: 'tool_priv_001',
      turnId: 'turn_priv_001',
      name: 'safe_tool',
      state: 'error',
      startedAt: t0 + 100,
      finishedAt: t0 + 300,
      args: sentinels[2],
      params: sentinels[2],
      output: sentinels[3],
      result: sentinels[3],
      path: sentinels[6],
      error: sentinels[5],
    });
    // Also pass sentinel inside rejected fields
    hh.recordTurn({ id: `group:${sentinels[1]}`, at: t0 });
    hh.recordTool({ id: 'tool_priv_bad', name: `/tmp/${sentinels[6]}`, state: 'ok' });

    const snapJson = JSON.stringify(hh.snapshot({ from: t0, to: t0 + 10_000 }));
    for (const s of sentinels) {
      assert.ok(!snapJson.includes(s), `sentinel leaked into snapshot: ${s}`);
    }
    hh.close();
  } finally {
    db.close();
  }

  // Scan raw SQLite file bytes (+ wal if present)
  for (const suffix of ['', '-wal']) {
    const file = dbPath + suffix;
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file);
    for (const s of sentinels) {
      assert.ok(!raw.includes(Buffer.from(s, 'utf8')), `sentinel leaked into raw file ${suffix}: ${s}`);
    }
  }
  removeDirSafe(dir);
});

test('snapshot() integrates cleanly with health-dashboard analyzeSnapshot() for both tools=null and tools=[...]', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const t0 = Date.parse('2026-12-27T08:00:00.000Z');
    const to = t0 + 300_000;
    const hh = createHealthHistory({ db, now: () => to });

    for (let ts = t0; ts <= to; ts += HEARTBEAT_INTERVAL_MS) hh.heartbeat(ts);
    hh.recordTurn({
      id: 'turn_dash_001',
      channel: 'group',
      at: t0 + 10_000,
      endedAt: t0 + 15_000,
      status: '已回复',
      replyCount: 1,
      requests: [
        { id: 'req_dash_001', model: 'mock/m1', state: 'finished', input: 1000, cached: 400, output: 100, microCny: 0, startedAt: t0 + 10_000, finishedAt: t0 + 14_000 },
        { id: 'req_dash_002', model: 'mock/m1', state: 'finished', input: 500, cached: 0, output: 50, microCny: null, startedAt: t0 + 14_000, finishedAt: t0 + 15_000 },
      ],
    });
    hh.recordTurn({
      id: 'turn_dash_002',
      channel: 'private',
      at: t0 + 20_000,
      endedAt: t0 + 22_000,
      status: '主动沉默',
      replyCount: 0,
    });

    // Without tools
    const aNoTools = analyzeSnapshot(hh.snapshot({ from: t0, to }));
    assert.equal(aNoTools.versionValid, true);
    assert.equal(aNoTools.coverage.coverageRatio, 1);
    assert.equal(aNoTools.health.faultCount, 0);
    assert.equal(aNoTools.health.silenceCount, 1);
    assert.equal(aNoTools.cost.totals.inputTokens, 1500);
    assert.equal(aNoTools.cost.totals.cachedTokens, 400);
    assert.equal(aNoTools.cost.totals.knownMicroCny, 0);
    assert.equal(aNoTools.cost.totals.unpricedCount, 1);
    assert.equal(aNoTools.cost.totals.hasPartialPricing, true);
    assert.equal(aNoTools.tools.provided, false);
    assert.equal(aNoTools.tools.totals.calls, null);

    // With tools
    hh.recordTool({ id: 'tool_dash_001', turnId: 'turn_dash_001', name: 'bash', state: 'ok', startedAt: t0 + 10_500, finishedAt: t0 + 11_000, retryOf: null });
    hh.recordTool({ id: 'tool_dash_002', turnId: 'turn_dash_001', name: 'bash', state: 'error', startedAt: t0 + 11_200, finishedAt: t0 + 17_200, retryOf: 'tool_dash_001' });

    const aWithTools = analyzeSnapshot(hh.snapshot({ from: t0, to }));
    assert.equal(aWithTools.tools.provided, true);
    assert.equal(aWithTools.tools.totals.calls, 2);
    assert.equal(aWithTools.tools.totals.failures, 1);
    assert.equal(aWithTools.tools.totals.retries, 1);
    assert.equal(aWithTools.tools.totals.slowCalls, 1);
    assert.equal(aWithTools.tools.totals.p50Ms, 500);
    assert.equal(aWithTools.tools.totals.p95Ms, 6000);

    hh.close();
  } finally {
    db.close();
  }
});
