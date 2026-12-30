import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { calendarDayCst, anonymizeScope, assertNoRawLeak } from '../lib/anonymize.mjs';
import { runAllDetectors } from '../lib/detectors.mjs';
import { sliceByDate, sliceByKind, sliceByDomain, compareSlices } from '../lib/compare.mjs';
import { loadFromSqlite } from '../lib/sqlite-reader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..');
const CLI_PATH = path.join(AUDIT_ROOT, 'run-audit.mjs');
const fixture = JSON.parse(fs.readFileSync(path.join(AUDIT_ROOT, 'data/abstract-fixture.json'), 'utf8'));

test('calendarDayCst respects UTC+8 midnight and anonymizeScope strips all raw numeric IDs', () => {
  assert.equal(calendarDayCst('2026-12-27T15:59:59Z'), '2026-12-27');
  assert.equal(calendarDayCst('2026-12-27T16:00:00Z'), '2026-12-28');

  const g1 = anonymizeScope('group:123456789');
  assert.ok(g1.startsWith('group_'));
  assert.equal(g1.includes('123456789'), false);

  const owner = anonymizeScope('chat:onebot-private-987654321-abc', { trustedQQs: ['987654321'] });
  assert.equal(owner, 'private_owner');

  const stranger = anonymizeScope('private:112233445', { trustedQQs: ['987654321'] });
  assert.ok(stranger.startsWith('private_'));
  assert.equal(stranger.includes('112233445'), false);

  assert.equal(anonymizeScope('bili:owner'), 'bili_owner');
});

test('multi-dimensional slicing and compareSlices compute accurate deltas across date/kind/domain', () => {
  const findings = runAllDetectors(fixture);
  const byDate = sliceByDate(fixture, findings);
  assert.deepEqual(Object.keys(byDate), ['2026-12-10', '2026-12-18', '2026-12-20', '2026-12-26', '2026-12-27', '2026-12-28']);

  const dayCmp = compareSlices(byDate, '2026-12-26', '2026-12-28');
  assert.equal(dayCmp.ok, true);
  assert.equal(dayCmp.deltas.autoHits, 1);

  const byKind = sliceByKind(fixture);
  assert.equal(byKind.fact.total, 5);
  assert.equal(byKind.event.activeRevisions, 2);

  const byDomain = sliceByDomain(fixture, findings);
  assert.ok(byDomain.group_b.maxZeroHitStreak >= 5);
  assert.ok(byDomain.group_b.leakageCount >= 1);

  const missing = compareSlices(byDomain, 'group_a', 'nonexistent');
  assert.equal(missing.ok, false);
});

test('loadFromSqlite and CLI work read-only with zero raw text or numeric ID leakage', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mem-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const memDb = path.join(dir, 'memory.db');
  const gwDb = path.join(dir, 'gateway.db');
  const fmDb = path.join(dir, 'p1-formation.db');

  const rawGroup = '555666777';
  const rawOwner = '888999000';
  const rawTextToken = 'MEM_STUB_SECRET_ALPHA';
  const rawRecallToken = 'RECALL_STUB_SECRET_BETA';
  const rawTokenHex = 'TOK_STUB_SECRET_GAMMA_1234567890';

  const m = new DatabaseSync(memDb);
  try {
    m.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY, content TEXT, context TEXT, kind TEXT, importance TEXT,
        created_at TEXT, source TEXT, origin_chat TEXT, origin_seq INTEGER,
        privacy INTEGER, retired INTEGER, is_active INTEGER, superseded_by INTEGER,
        hits_retrieved INTEGER, hits_injected INTEGER, hits_used INTEGER, weight REAL
      );
      CREATE TABLE edges (id INTEGER PRIMARY KEY, src_kind TEXT, src_id INTEGER, relation TEXT, dst_kind TEXT, dst_id INTEGER, confidence REAL);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER);
      CREATE TABLE whale_quote (scope TEXT, mid TEXT, author TEXT, seq INTEGER, stamp INTEGER, legacy INTEGER, fingerprint TEXT);
      CREATE TABLE whale_revision (scope TEXT, key TEXT, version INTEGER, kind TEXT, payload TEXT, active INTEGER, recorded_at TEXT);
      CREATE TABLE whale_history (revision INTEGER PRIMARY KEY, mid INTEGER, action TEXT, recorded_at TEXT);
      CREATE TABLE whale_read_stats (ref TEXT PRIMARY KEY, returned INTEGER, used INTEGER, last_read INTEGER, last_used INTEGER);
      CREATE TABLE whale_read_receipt (token TEXT PRIMARY KEY, ref TEXT, session_hash TEXT, turn_hash TEXT, expires INTEGER);
    `);
    m.prepare('INSERT INTO memories VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, NULL, 3, 2, 1, 1.0)')
      .run(rawTextToken, 'CTX_STUB_HIDDEN', 'fact', 'normal', '2026-12-27 04:00:00', `chat:group:${rawGroup}`, `group:${rawGroup}`, 10);
    m.prepare('INSERT INTO memories VALUES (2, ?, NULL, ?, ?, ?, ?, ?, NULL, 1, 0, 1, NULL, 1, 1, 0, 1.0)')
      .run(`${rawTextToken}_PRIV`, 'fact', 'normal', '2026-12-27 05:00:00', `chat:private:${rawOwner}`, `private:${rawOwner}`);
    m.exec(`INSERT INTO edges VALUES (1, 'memory', 1, 'about', 'entity', 10, 0.9)`);
    m.exec(`INSERT INTO whale_scoped VALUES (1, 'group:${rawGroup}', 10)`);
    m.exec(`INSERT INTO whale_quote VALUES ('group:${rawGroup}', 'msg1', '1234', 10, 1796500000, 1, 'fp_same')`);
    m.prepare(`INSERT INTO whale_revision VALUES (?, 'k1', 1, 'event', ?, 1, '2026-12-27 05:00:00')`)
      .run(`group:${rawGroup}`, JSON.stringify({ prose: 'REV_STUB_HIDDEN', evidence: [{ scope: `group:${rawGroup}`, mid: 'msg1', seq: 10, ts: 1796500000 }] }));
    m.exec(`INSERT INTO whale_history VALUES (1, 2, 'UPDATE', '2026-12-27 06:00:00')`);
    m.exec(`INSERT INTO whale_read_stats VALUES ('v:1122334455', 5, 0, 1796500000, NULL)`);
    m.prepare('INSERT INTO whale_read_receipt VALUES (?, ?, ?, ?, ?)').run(rawTokenHex, 'v:1122334455', 'sh', 'th', 1000);
  } finally {
    m.close();
  }

  const g = new DatabaseSync(gwDb);
  try {
    g.exec(`
      CREATE TABLE whale_evidence (seq INTEGER PRIMARY KEY, scope TEXT, mid TEXT, author TEXT, stamp INTEGER, admin INTEGER, fingerprint TEXT);
      CREATE TABLE whale_revoked (scope TEXT, mid TEXT);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY, chat_id TEXT, message_id TEXT, raw_text TEXT);
      CREATE TABLE memory_recalls (id INTEGER PRIMARY KEY, ts INTEGER, chat_id TEXT, session_id TEXT, text TEXT);
      CREATE TABLE open_loops (chat_id TEXT, status TEXT, expires_at INTEGER);
    `);
    g.exec(`INSERT INTO whale_evidence VALUES (10, 'group:${rawGroup}', 'msg1', '1234', 1796500000, 0, 'fp_same')`);
    g.prepare('INSERT INTO messages VALUES (10, ?, ?, ?)').run(`group:${rawGroup}`, 'msg1', rawTextToken);
    g.prepare('INSERT INTO memory_recalls VALUES (1, 1796500000000, ?, ?, ?)').run(`group:${rawGroup}`, 'sid', rawRecallToken);
    g.exec(`INSERT INTO open_loops VALUES ('group:${rawGroup}', 'open', 1000)`);
  } finally {
    g.close();
  }

  const f = new DatabaseSync(fmDb);
  try {
    f.exec(`CREATE TABLE formation_queue (scope TEXT, seq INTEGER, mid TEXT, stamp INTEGER, legacy INTEGER, state TEXT, batch TEXT)`);
    f.exec(`INSERT INTO formation_queue VALUES ('group:${rawGroup}', 10, 'msg1', 1796500000, 1, 'committed', 'b1')`);
  } finally {
    f.close();
  }

  const loaded = loadFromSqlite({
    memoryDb: memDb,
    gatewayDb: gwDb,
    formationDb: fmDb,
    nowMs: Date.parse('2026-12-28T16:00:00Z'),
    trustedQQs: [rawOwner],
  });

  const serializedLoaded = JSON.stringify(loaded);
  assertNoRawLeak(serializedLoaded, [rawGroup, rawOwner, rawTextToken, rawRecallToken, rawTokenHex, 'CTX_STUB_HIDDEN', 'REV_STUB_HIDDEN']);
  assert.equal(loaded.memories.length, 2);
  assert.equal(loaded.autoRecallEvents.length, 1);
  assert.equal(loaded.autoRecallEvents[0].injected, true);
  assert.equal(loaded.formationQueue.length, 1);

  const det = runAllDetectors(loaded);
  assert.equal(det.detectors.cross_domain_leakage.items.some((x) => x.subtype === 'private_in_history_journal'), true);
  assert.equal(det.detectors.abnormal_repeat_recall.items.some((x) => x.subtype === 'tool_repeat_unused'), true);

  // CLI sqlite mode + json output + zero leak assertion
  const cliOut = execFileSync(process.execPath, [
    CLI_PATH,
    '--memory-db', memDb,
    '--gateway-db', gwDb,
    '--formation-db', fmDb,
    '--trusted-qqs', rawOwner,
    '--format', 'json',
  ], { encoding: 'utf8' });
  assertNoRawLeak(cliOut, [rawGroup, rawOwner, rawTextToken, rawRecallToken, rawTokenHex, 'CTX_STUB_HIDDEN', 'REV_STUB_HIDDEN']);
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.mode, 'sqlite');
  assert.equal(parsed.funnel.stages.intake.memoriesTotal, 2);

  // CLI BOM-prefixed JSON mode
  const bomPath = path.join(dir, 'bom-input.json');
  fs.writeFileSync(bomPath, '\uFEFF' + JSON.stringify(fixture), 'utf8');
  const bomOut = execFileSync(process.execPath, [CLI_PATH, '--input', bomPath, '--format', 'md'], { encoding: 'utf8' });
  assert.ok(bomOut.includes('记忆全链路离线审计报告'));
});
