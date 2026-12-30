import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  analyzePerDayPacking,
  analyzeSwitchReplay,
  analyzeRotationAndCost,
  runSimulationFromDb,
} from '../simulate-window-metrics.mjs';

test('p0-sim: separates per-day packing, real switch unread replay, and multi-request cache-sensitivity cost model without raw text', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE messages(seq INTEGER PRIMARY KEY, chat_id TEXT, is_bot INTEGER, ts INTEGER, raw_text TEXT);
    CREATE TABLE turn_injections(id INTEGER PRIMARY KEY, ts INTEGER, chat_id TEXT, session_id TEXT, mid TEXT, delta_chars INTEGER);
    CREATE TABLE console_turns(trace TEXT PRIMARY KEY, chat TEXT, at INTEGER, body TEXT);
  `);

  const baseSec = Math.floor(Date.parse('2026-12-29T10:00:00+08:00') / 1000);
  const insMsg = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 6; i++) {
    insMsg.run(i * 2 + 1, 'private:111222333', 0, baseSec + i * 600, `SECRET_USER_${i}_` + '长'.repeat(40));
    insMsg.run(i * 2 + 2, 'private:111222333', 1, baseSec + i * 600 + 5, `SECRET_BOT_${i}_` + '回'.repeat(40));
  }

  const insTi = db.prepare('INSERT INTO turn_injections VALUES (?, ?, ?, ?, ?, ?)');
  insTi.run(1, (baseSec + 100) * 1000, 'private:111222333', 's1', 'm1', 0);
  insTi.run(2, (baseSec + 1900) * 1000, 'private:111222333', 's2', 'm2', 120);

  const insTurn = db.prepare('INSERT INTO console_turns VALUES (?, ?, ?, ?)');
  const turns = [
    { at: baseSec * 1000, sid: 's1', reqs: [{ input: 12000, cached: 4000, output: 300, state: 'ok' }, { input: 15000, cached: 12000, output: 200, state: 'ok' }] },
    { at: (baseSec + 600) * 1000, sid: 's1', reqs: [{ input: 18000, cached: 10000, output: 200, state: 'ok' }] },
    { at: (baseSec + 1200) * 1000, sid: 's1', reqs: [{ input: 24000, cached: 15000, output: 200, state: 'ok' }] },
    { at: (baseSec + 1800) * 1000, sid: 's1', reqs: [{ input: 29000, cached: 18000, output: 200, state: 'ok' }] },
    { at: (baseSec + 4200) * 1000, sid: 's1', reqs: [{ input: 33000, cached: 20000, output: 100, state: 'error' }, { input: 33000, cached: 20000, output: 250, state: 'ok' }] },
    { at: (baseSec + 4800) * 1000, sid: 's1', reqs: [{ input: 41000, cached: 28000, output: 250, state: 'ok' }] },
  ];
  turns.forEach((t, i) => {
    insTurn.run(`tr-${i}`, 'private:111222333', t.at, JSON.stringify({ sid: t.sid, endedAt: t.at + 5000, requests: t.reqs }));
  });

  const msgRows = db.prepare('SELECT seq, chat_id, is_bot, ts, length(CAST(raw_text AS BLOB)) AS blen FROM messages ORDER BY seq ASC').all();
  const turnRows = db.prepare('SELECT trace, chat, at, body FROM console_turns ORDER BY at ASC').all();

  const pack = analyzePerDayPacking(msgRows);
  assert.equal(pack.kind, 'per_day_packing_upper_bound');
  assert.equal(pack.aggregate.EXPERIMENT_8K.total, 6);

  const replay = analyzeSwitchReplay(msgRows, [(baseSec + 1900) * 1000]);
  assert.equal(replay.kind, 'real_switch_unread_replay');
  assert.equal(replay.switchCount, 1);

  const cost = analyzeRotationAndCost(turnRows, msgRows, { mediumTokens: 25000, mediumIdleMin: 30 });
  assert.equal(cost.kind, 'rotation_cost_model');
  assert.equal(cost.measured.multiReqTurns, 2);
  assert.equal(cost.measured.retryOrErrorReqs, 1);
  assert.ok(cost.measured.observedCacheHitRatio > 0);
  assert.equal(cost.simulation.rotationCount, 1);
  assert.ok(cost.simulation.rotations[0].actualDeltaBytes > 0);
  assert.equal(cost.sensitivity.length, 6);

  const full = runSimulationFromDb(db, { behavior: { adminUsers: ['111222333'] }, storage: { todayMaxBytes: 2000, contextMaxBytes: 4800 } }, { lookbackDays: 36500 });
  const serialized = JSON.stringify(full);
  assert.equal(serialized.includes('SECRET_USER_'), false);
  assert.equal(serialized.includes('SECRET_BOT_'), false);
  assert.equal(serialized.includes('111222333'), false);
  db.close();
});
