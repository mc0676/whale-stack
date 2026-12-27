import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

import { createHealthHistory, HEARTBEAT_INTERVAL_MS, RETENTION_MS } from '../index.mjs';
import { analyzeSnapshot } from '../../health-dashboard/analytics.mjs';

const DAY_MS = 86_400_000;
const DAYS = 30;
const TURNS_PER_DAY = 300; // 9,000 turns total
const BASE_TS = Date.parse('2026-11-27T16:00:00.000Z'); // 2026-11-28 00:00:00 UTC+8
const END_TS = BASE_TS + DAYS * DAY_MS;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-hh-bench-'));
const dbPath = path.join(dir, 'bench.db');
const db = new DatabaseSync(dbPath);

try {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  let clock = END_TS;
  const hh = createHealthHistory({ db, now: () => clock });

  // 1. Seed 43,200 heartbeats (1/min across 30 days) with two deliberate 10-min downtime gaps
  const tHbStart = performance.now();
  let hbCount = 0;
  db.exec('BEGIN');
  for (let ts = BASE_TS; ts < END_TS; ts += HEARTBEAT_INTERVAL_MS) {
    const offset = ts - BASE_TS;
    if ((offset >= 5 * DAY_MS && offset < 5 * DAY_MS + 600_000) || (offset >= 20 * DAY_MS && offset < 20 * DAY_MS + 600_000)) {
      continue;
    }
    hh.heartbeat(ts);
    hbCount += 1;
  }
  db.exec('COMMIT');
  const hbWriteMs = performance.now() - tHbStart;

  // 2. Seed 9,000 turns, 13,500 requests, 4,500 tool calls
  const channels = ['group', 'private', 'bili', 'other'];
  const models = ['model-a', 'model-b', 'model-c'];
  const statuses = ['已回复', '已回复', '已回复', '主动沉默', '等待超时', '请求失败', '已取消'];
  const toolNames = ['tool_a', 'tool_b', 'tool_c', 'tool_d'];

  let reqCount = 0;
  let toolCount = 0;
  const tTurnStart = performance.now();
  db.exec('BEGIN');
  for (let i = 0; i < DAYS * TURNS_PER_DAY; i++) {
    const at = BASE_TS + Math.floor((i * (DAYS * DAY_MS)) / (DAYS * TURNS_PER_DAY));
    const turnId = `turn_b_${String(i).padStart(6, '0')}`;
    const numReqs = i % 2 === 0 ? 2 : 1;
    const requests = [];
    for (let j = 0; j < numReqs; j++) {
      const reqId = `req_b_${String(reqCount).padStart(6, '0')}`;
      const input = 800 + ((i + j) % 20) * 100;
      const cached = Math.floor(input * 0.4);
      const microCny = (reqCount % 5 === 0) ? null : (reqCount % 7 === 0 ? 0 : 120 + (reqCount % 50));
      requests.push({
        id: reqId,
        model: models[reqCount % models.length],
        state: i % 19 === 0 ? 'failed' : 'finished',
        input,
        cached,
        output: 60 + (j * 20),
        microCny,
        startedAt: at + j * 1200,
        finishedAt: at + j * 1200 + 900,
      });
      reqCount += 1;
    }
    hh.recordTurn({
      id: turnId,
      channel: channels[i % channels.length],
      at,
      endedAt: at + 2500 + (i % 10) * 1000,
      status: statuses[i % statuses.length],
      replyCount: statuses[i % statuses.length] === '已回复' ? 1 : 0,
      requests,
    });
    if (i % 2 === 0) {
      const toolId = `tool_b_${String(toolCount).padStart(6, '0')}`;
      hh.recordTool({
        id: toolId,
        turnId,
        name: toolNames[toolCount % toolNames.length],
        state: toolCount % 11 === 0 ? 'error' : 'ok',
        startedAt: at + 300,
        finishedAt: at + 300 + (toolCount % 15 === 0 ? 6200 : 450),
        retryOf: toolCount > 0 && toolCount % 17 === 0 ? `tool_b_${String(toolCount - 1).padStart(6, '0')}` : null,
      });
      toolCount += 1;
    }
  }
  db.exec('COMMIT');
  const turnWriteMs = performance.now() - tTurnStart;

  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const dbBytes = fs.statSync(dbPath).size;

  // 3. Measure snapshot & analyzeSnapshot latencies
  const measure = (fn) => {
    const s = performance.now();
    const out = fn();
    return { ms: Number((performance.now() - s).toFixed(2)), out };
  };

  const s24h = measure(() => hh.snapshot({ from: END_TS - DAY_MS, to: END_TS }));
  const a24h = measure(() => analyzeSnapshot(s24h.out));
  const s7d = measure(() => hh.snapshot({ from: END_TS - 7 * DAY_MS, to: END_TS }));
  const s30d = measure(() => hh.snapshot({ from: BASE_TS, to: END_TS }));
  const a30d = measure(() => analyzeSnapshot(s30d.out));

  // 4. Advance clock by 1 day and measure prune()
  clock = END_TS + DAY_MS; // cutoff = BASE_TS + DAY_MS
  const pr = measure(() => hh.prune());

  console.log(JSON.stringify({
    dataset: { days: DAYS, heartbeats: hbCount, turns: DAYS * TURNS_PER_DAY, requests: reqCount, tools: toolCount },
    writeMs: { heartbeats: Number(hbWriteMs.toFixed(2)), turnsRequestsTools: Number(turnWriteMs.toFixed(2)) },
    snapshotMs: { '24h': s24h.ms, '7d': s7d.ms, '30d': s30d.ms },
    analyzeMs: { '24h': a24h.ms, '30d': a30d.ms },
    prune1Day: { ms: pr.ms, deleted: pr.out.deleted },
    countsCheck: {
      s24hTurns: s24h.out.turns.length,
      s30dTurns: s30d.out.turns.length,
      s30dGaps: s30d.out.coverage.length,
      a30dVersionValid: a30d.out.versionValid,
    },
    dbSize: { bytes: dbBytes, mb: Number((dbBytes / (1024 * 1024)).toFixed(2)), expectedRetentionDays: RETENTION_MS / DAY_MS },
  }, null, 2));

  hh.close();
} finally {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
