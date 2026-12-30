import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { anonymizeId, anonymizeRef, anonymizeScope } from '../lib/anonymize.mjs';
import { assertStrictSanitized, classifySkipReason, sanitizeOutput } from '../lib/sanitize.mjs';
import { FIELD_CAPABILITY_MATRIX } from '../lib/capabilities.mjs';
import { analyzeFunnel, diffSnapshots } from '../lib/funnel.mjs';
import {
  detectAbnormalRepeatRecall,
  detectCrossDomainLeakage,
  detectExpiredEvidence,
  detectIsolatedMemories,
  detectPostCutoffOmissions,
  runAllDetectors,
} from '../lib/detectors.mjs';
import { sliceByDomain, compareSlices } from '../lib/compare.mjs';
import { loadFromSqlite } from '../lib/sqlite-reader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(HERE, '../run-audit.mjs');

function fileSha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function buildFourTempDbs(dir, sentinels) {
  const memDb = path.join(dir, 'memory.db');
  const gwDb = path.join(dir, 'gateway.db');
  const fmDb = path.join(dir, 'p1-formation.db');
  const bgDb = path.join(dir, 'legacy_background.db');

  const m = new DatabaseSync(memDb);
  try {
    m.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY, content TEXT, context TEXT, kind TEXT, importance TEXT,
        created_at TEXT, source TEXT, origin_chat TEXT, origin_seq INTEGER,
        privacy INTEGER, retired INTEGER, is_active INTEGER, superseded_by INTEGER,
        hits_retrieved INTEGER, hits_injected INTEGER, hits_used INTEGER, weight REAL, last_recalled_at TEXT
      );
      CREATE TABLE entities (id INTEGER PRIMARY KEY, name TEXT, kind TEXT);
      CREATE TABLE aliases (alias TEXT PRIMARY KEY, entity_id INTEGER);
      CREATE TABLE edges (id INTEGER PRIMARY KEY, src_kind TEXT, src_id INTEGER, relation TEXT, dst_kind TEXT, dst_id INTEGER, confidence REAL);
      CREATE TABLE memory_mentions (id INTEGER PRIMARY KEY, memory_id INTEGER, chat_id TEXT, message_seq INTEGER, user_id TEXT, match_type TEXT, score REAL);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER);
      CREATE TABLE whale_quote (scope TEXT, mid TEXT, author TEXT, seq INTEGER, stamp INTEGER, legacy INTEGER, fingerprint TEXT);
      CREATE TABLE whale_quote_signal (scope TEXT, mid TEXT, reason TEXT, occurrence TEXT);
      CREATE TABLE whale_batch (scope TEXT, batch TEXT, digest TEXT, through_seq INTEGER);
      CREATE TABLE whale_revision (scope TEXT, key TEXT, version INTEGER, kind TEXT, payload TEXT, active INTEGER, recorded_at TEXT);
      CREATE TABLE whale_history (revision INTEGER PRIMARY KEY, mid INTEGER, action TEXT, prior TEXT, current TEXT, recorded_at TEXT);
      CREATE TABLE whale_life (legacy INTEGER PRIMARY KEY, stamp INTEGER, last_seen INTEGER, phase TEXT, strength INTEGER);
      CREATE TABLE whale_repeat (legacy INTEGER, seq INTEGER, stamp INTEGER);
      CREATE TABLE whale_privacy_terms (term TEXT PRIMARY KEY);
      CREATE TABLE whale_read_stats (ref TEXT PRIMARY KEY, returned INTEGER, used INTEGER, last_read INTEGER, last_used INTEGER);
      CREATE TABLE whale_read_receipt (token TEXT PRIMARY KEY, ref TEXT, session_hash TEXT, turn_hash TEXT, expires INTEGER);
      CREATE TABLE whale_read_confirmed (turn_hash TEXT, ref TEXT, expires INTEGER);
      CREATE TABLE whale_tool_usage (scope TEXT, mid TEXT, used INTEGER, calls INTEGER, ts INTEGER);
    `);
    m.prepare('INSERT INTO memories VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, NULL, 3, 2, 1, 1.0, ?)')
      .run(sentinels.memContent, sentinels.memContext, 'fact', 'normal', '2026-12-27 04:00:00', `chat:group:${sentinels.rawGroup}`, `group:${sentinels.rawGroup}`, 10, '2026-12-27T05:00:00Z');
    m.prepare('INSERT INTO memories VALUES (2, ?, NULL, ?, ?, ?, ?, ?, ?, 0, 0, 1, NULL, 1, 0, 0, 1.0, NULL)')
      .run(`${sentinels.memContent}_2`, 'note', 'normal', '2026-12-27 06:00:00', `chat:group:${sentinels.rawGroup}`, `group:${sentinels.rawGroup}`, 11);
    m.prepare('INSERT INTO entities VALUES (1, ?, ?)').run(sentinels.entityName, 'thing');
    m.prepare('INSERT INTO aliases VALUES (?, 1)').run(sentinels.entityName);
    m.exec("INSERT INTO edges VALUES (1, 'memory', 1, 'about', 'entity', 1, 0.9)");
    m.prepare('INSERT INTO memory_mentions VALUES (1, 1, ?, 10, ?, ?, 0.8)').run(`group:${sentinels.rawGroup}`, sentinels.rawOwner, 'exact');
    m.exec(`INSERT INTO whale_scoped VALUES (1, 'group:${sentinels.rawGroup}', 10)`);
    m.prepare('INSERT INTO whale_quote VALUES (?, ?, ?, 10, 1798336800, 1, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, sentinels.rawOwner, 'fp_ok');
    m.prepare('INSERT INTO whale_quote_signal VALUES (?, ?, ?, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, 'source', sentinels.rawMid);
    m.prepare('INSERT INTO whale_batch VALUES (?, ?, ?, 10)').run(`group:${sentinels.rawGroup}`, 'b1', 'd1');
    m.prepare('INSERT INTO whale_revision VALUES (?, ?, 1, ?, ?, 1, ?)')
      .run(`group:${sentinels.rawGroup}`, sentinels.revKey, 'event', JSON.stringify({
        text: sentinels.revProse,
        topic: sentinels.loopTopic,
        evidence: [{ scope: `group:${sentinels.rawGroup}`, mid: sentinels.rawMid, seq: 10, ts: 1798336800, qq: sentinels.rawOwner }],
      }), '2026-12-27 05:00:00');
    m.prepare('INSERT INTO whale_history VALUES (1, 1, ?, ?, ?, ?)').run('INSERT', sentinels.memContent, sentinels.memContext, '2026-12-27 05:00:00');
    m.exec("INSERT INTO whale_life VALUES (1, 1798336800, 1798336800, 'retained', 1)");
    m.exec('INSERT INTO whale_repeat VALUES (1, 11, 1798340400)');
    m.prepare('INSERT INTO whale_privacy_terms VALUES (?)').run(sentinels.privacyTerm);
    m.exec("INSERT INTO whale_read_stats VALUES ('v:abcdef1234567890abcdef1234567890', 4, 1, 1798336800, 1798337000)");
    m.exec("INSERT INTO whale_read_stats VALUES ('m:1', 2, 0, 1798336800, NULL)");
    m.prepare('INSERT INTO whale_read_receipt VALUES (?, ?, ?, ?, ?)').run(sentinels.receiptToken, 'v:abcdef1234567890abcdef1234567890', 'sh', 'th', 1000);
    m.prepare('INSERT INTO whale_read_confirmed VALUES (?, ?, ?)').run('th_secret', 'v:abcdef1234567890abcdef1234567890', 2000000000);
    m.prepare('INSERT INTO whale_tool_usage VALUES (?, ?, 2400, 6, 1798336800)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid);
  } finally {
    m.close();
  }

  const g = new DatabaseSync(gwDb);
  try {
    g.exec(`
      CREATE TABLE whale_evidence (seq INTEGER PRIMARY KEY, scope TEXT, mid TEXT, author TEXT, stamp INTEGER, admin INTEGER, fingerprint TEXT);
      CREATE TABLE whale_revoked (scope TEXT, mid TEXT);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY, chat_id TEXT, message_id TEXT, nick TEXT, user_id TEXT, ts INTEGER, raw_text TEXT, text_summary TEXT);
      CREATE TABLE memory_recalls (id INTEGER PRIMARY KEY, ts INTEGER, chat_id TEXT, session_id TEXT, text TEXT);
      CREATE TABLE console_turns (trace TEXT PRIMARY KEY, chat TEXT, at INTEGER, body TEXT);
      CREATE TABLE turn_injections (id INTEGER PRIMARY KEY, ts INTEGER, chat_id TEXT);
      CREATE TABLE turn_annotations (chat_id TEXT, message_id TEXT, flags_json TEXT, meta_json TEXT, created_at INTEGER, expires_at INTEGER, consumed_at INTEGER);
      CREATE TABLE day_digests (day_key INTEGER, chat_id TEXT, chat_type TEXT, label TEXT, summary TEXT, public_summary TEXT, last_seq INTEGER, msg_count INTEGER, updated_at INTEGER);
      CREATE TABLE day_digest_seen (sid TEXT, day_key INTEGER, chat_id TEXT, updated_at INTEGER);
      CREATE TABLE open_loops (id TEXT PRIMARY KEY, chat_id TEXT, topic TEXT, status TEXT, created_at INTEGER, expires_at INTEGER, updated_at INTEGER, mentioned_count INTEGER);
      CREATE TABLE whale_participation (bot TEXT, chat TEXT, seq INTEGER, stamp INTEGER, reply TEXT, direct INTEGER, sent INTEGER);
      CREATE TABLE whale_seen (bot TEXT, chat TEXT, session TEXT, seq INTEGER, stamp INTEGER);
      CREATE TABLE whale_window_turns (bot TEXT, identity TEXT, chat_id TEXT, seq INTEGER, role TEXT, source_sid TEXT, turn_id TEXT, stamp INTEGER, confirmed INTEGER);
      CREATE TABLE whale_window_state (bot TEXT, identity TEXT, sid TEXT, generation INTEGER, created_seq INTEGER, first_ack_at INTEGER, last_ack_at INTEGER, last_ack_seq INTEGER, compacted_at INTEGER, pending_compact INTEGER);
      CREATE TABLE whale_window_seen (bot TEXT, identity TEXT, sid TEXT, generation INTEGER, seq INTEGER, stamp INTEGER);
    `);
    g.prepare('INSERT INTO whale_evidence VALUES (10, ?, ?, ?, 1798336800, 0, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, sentinels.rawOwner, 'fp_ok');
    g.prepare('INSERT INTO whale_revoked VALUES (?, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawRevokedMid);
    g.prepare('INSERT INTO messages VALUES (10, ?, ?, ?, ?, 1798336800, ?, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, sentinels.nick, sentinels.rawOwner, sentinels.memContent, sentinels.memContext);
    g.prepare('INSERT INTO memory_recalls VALUES (1, 1798336800000, ?, ?, ?)').run(`group:${sentinels.rawGroup}`, sentinels.sessionId, sentinels.recallText);
    const turnBody1 = JSON.stringify({ recallSkip: '查询过短(<4字)', sections: { recall: '' } });
    const turnBody2 = JSON.stringify({ recallSkip: sentinels.unknownSkip, sections: { recall: '' } });
    const turnBody3 = JSON.stringify({ recallSkip: '', sections: { recall: sentinels.recallText } });
    g.prepare('INSERT INTO console_turns VALUES (?, ?, ?, ?)').run('t1', `group:${sentinels.rawGroup}`, 1798336800000, turnBody1);
    g.prepare('INSERT INTO console_turns VALUES (?, ?, ?, ?)').run('t2', `group:${sentinels.rawGroup}`, 1798336860000, turnBody2);
    g.prepare('INSERT INTO console_turns VALUES (?, ?, ?, ?)').run('t3', `group:${sentinels.rawGroup}`, 1798336920000, turnBody3);
    g.prepare('INSERT INTO turn_injections VALUES (1, 1798336800000, ?)').run(`group:${sentinels.rawGroup}`);
    g.prepare('INSERT INTO turn_annotations VALUES (?, ?, ?, ?, 1798336800000, 1798337100000, NULL)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, '{}', '{}');
    g.prepare('INSERT INTO day_digests VALUES (20261227, ?, ?, ?, ?, ?, 10, 5, 1798336800000)').run(`group:${sentinels.rawGroup}`, 'group', sentinels.nick, sentinels.digestSummary, sentinels.digestSummary);
    g.prepare('INSERT INTO day_digest_seen VALUES (?, 20261227, ?, 1798336800000)').run(sentinels.sessionId, `group:${sentinels.rawGroup}`);
    g.prepare('INSERT INTO open_loops VALUES (?, ?, ?, ?, 1798336800000, 1798336900000, 1798336800000, 1)').run('lp1', `group:${sentinels.rawGroup}`, sentinels.loopTopic, 'open');
    g.prepare('INSERT INTO whale_participation VALUES (?, ?, 10, 1798336800, ?, 1, 1)').run(sentinels.rawOwner, `group:${sentinels.rawGroup}`, '');
    g.prepare('INSERT INTO whale_seen VALUES (?, ?, ?, 10, 1798336800)').run(sentinels.rawOwner, `group:${sentinels.rawGroup}`, sentinels.sessionId);
    g.prepare('INSERT INTO whale_window_turns VALUES (?, ?, ?, 10, ?, ?, ?, 1798336800, 1)').run(sentinels.rawOwner, 'id1', `private:${sentinels.rawOwner}`, 'user', sentinels.sessionId, 'tr1');
    g.prepare('INSERT INTO whale_window_state VALUES (?, ?, ?, 1, 1, 1798336800, 1798336800, 10, 1798336900, 0)').run(sentinels.rawOwner, 'id1', sentinels.sessionId);
    g.prepare('INSERT INTO whale_window_seen VALUES (?, ?, ?, 1, 10, 1798336800)').run(sentinels.rawOwner, 'id1', sentinels.sessionId);
  } finally {
    g.close();
  }

  const f = new DatabaseSync(fmDb);
  try {
    f.exec(`
      CREATE TABLE formation_queue (scope TEXT, seq INTEGER, mid TEXT, stamp INTEGER, legacy INTEGER, state TEXT, batch TEXT);
      CREATE TABLE formation_start (scope TEXT PRIMARY KEY, first_seq INTEGER);
      CREATE TABLE formation_intake (scope TEXT PRIMARY KEY, next_seq INTEGER);
      CREATE TABLE formation_claim (batch TEXT PRIMARY KEY, started INTEGER);
      CREATE TABLE formation_review (batch TEXT PRIMARY KEY, decision TEXT, created INTEGER);
      CREATE TABLE local_job (name TEXT, scope TEXT, due INTEGER, lease_until INTEGER, lease TEXT, failures INTEGER, state TEXT, finished INTEGER);
    `);
    f.prepare('INSERT INTO formation_queue VALUES (?, 10, ?, 1798336800, 1, ?, ?)').run(`group:${sentinels.rawGroup}`, sentinels.rawMid, 'committed', 'b1');
    f.prepare('INSERT INTO formation_start VALUES (?, 1)').run(`group:${sentinels.rawGroup}`);
    f.prepare('INSERT INTO formation_intake VALUES (?, 12)').run(`group:${sentinels.rawGroup}`);
    f.prepare('INSERT INTO formation_review VALUES (?, ?, 1798336800)').run('b1', 'review');
    f.prepare('INSERT INTO local_job VALUES (?, ?, 0, 0, NULL, 1, ?, 1798336800)').run('sweep', `group:${sentinels.rawGroup}`, 'ok');
  } finally {
    f.close();
  }

  const b = new DatabaseSync(bgDb);
  try {
    b.exec('CREATE TABLE legacy_background (batch TEXT, scope TEXT, evidence TEXT, result TEXT, state TEXT, stamp INTEGER)');
    b.prepare('INSERT INTO legacy_background VALUES (?, ?, ?, ?, ?, 1798336800)')
      .run('bg1', `group:${sentinels.rawGroup}`, JSON.stringify([[1, 100], [2, 101]]), sentinels.bgResult, 'index_only');
  } finally {
    b.close();
  }

  return { memDb, gwDb, fmDb, bgDb };
}

test('read-only SQLite adapter leaves zero writes, zero sidecar files, and zero sensitive leaks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r3-mem-ro-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sentinels = {
    rawGroup: '777888999',
    rawOwner: '666555444',
    rawMid: '998877665544',
    rawRevokedMid: '112233445566',
    revKey: 'REV_KEY_SENTINEL_XYZ',
    sessionId: 'onebot-group-777888999-sess',
    memContent: 'SENTINEL_MEM_CONTENT_01',
    memContext: 'SENTINEL_MEM_CONTEXT_02',
    entityName: 'SENTINEL_ENTITY_03',
    revProse: 'SENTINEL_REV_PROSE_04',
    privacyTerm: 'SENTINEL_PRIVACY_TERM_05',
    receiptToken: 'deadbeefdeadbeefdeadbeefdeadbeef',
    nick: 'SENTINEL_NICK_06',
    recallText: 'SENTINEL_RECALL_TEXT_07',
    unknownSkip: 'SENTINEL_UNKNOWN_SKIP_08',
    digestSummary: 'SENTINEL_DIGEST_SUM_09',
    loopTopic: 'SENTINEL_LOOP_TOPIC_10',
    bgResult: 'SENTINEL_BG_RESULT_11',
  };
  const { memDb, gwDb, fmDb, bgDb } = buildFourTempDbs(dir, sentinels);
  const filesBefore = fs.readdirSync(dir).sort();
  const hashesBefore = Object.fromEntries(filesBefore.map((f) => [f, fileSha256(path.join(dir, f))]));

  const loaded = loadFromSqlite({
    memoryDb: memDb,
    gatewayDb: gwDb,
    formationDb: fmDb,
    backgroundDb: bgDb,
    nowMs: Date.parse('2026-12-28T16:00:00Z'),
    trustedQQs: [sentinels.rawOwner],
  });

  const cliJson = execFileSync(process.execPath, [
    CLI_PATH,
    '--memory-db', memDb,
    '--gateway-db', gwDb,
    '--formation-db', fmDb,
    '--background-db', bgDb,
    '--trusted-qqs', sentinels.rawOwner,
    '--since', '2026-12-25',
    '--format', 'json',
  ], { encoding: 'utf8' });

  const cliMd = execFileSync(process.execPath, [
    CLI_PATH,
    '--memory-db', memDb,
    '--gateway-db', gwDb,
    '--formation-db', fmDb,
    '--background-db', bgDb,
    '--trusted-qqs', sentinels.rawOwner,
    '--since', '2026-12-25',
    '--format', 'md',
  ], { encoding: 'utf8' });

  // Verify zero writes and zero sidecar files (-wal/-shm/-journal)
  const filesAfter = fs.readdirSync(dir).sort();
  assert.deepEqual(filesAfter, filesBefore);
  for (const f of filesAfter) {
    assert.equal(fileSha256(path.join(dir, f)), hashesBefore[f], `file modified: ${f}`);
  }

  // Verify zero sensitive leaks across loader output, CLI JSON, and CLI Markdown
  const forbidden = [...Object.values(sentinels), dir, memDb, gwDb, fmDb, bgDb];
  assertStrictSanitized(JSON.stringify(loaded), forbidden);
  assertStrictSanitized(cliJson, forbidden);
  assertStrictSanitized(cliMd, forbidden);

  // Verify structural assertions
  assert.equal(loaded.capabilities.databases.memory, 'open_ro');
  assert.equal(loaded.capabilities.databases.background, 'open_ro');
  assert.equal(loaded.memoryGraphMeta.privacyTermsCount, 1);
  assert.equal(loaded.legacyBackgroundRows.length, 1);
  assert.equal(loaded.legacyBackgroundRows[0].evidenceCount, 2);

  const parsed = JSON.parse(cliJson);
  assert.equal(parsed.funnel.channels.auto_recall.observability, 'partial_hits_only');
  assert.equal(parsed.funnel.channels.auto_recall.hitRate, null);
  assert.equal(parsed.funnel.channels.auto_recall.recent24hTelemetry.total, 3);
  assert.equal(parsed.funnel.channels.auto_recall.recent24hTelemetry.intentionalSkip, 1);
  assert.equal(parsed.funnel.channels.auto_recall.recent24hTelemetry.unknown, 1);
  assert.equal(parsed.funnel.channels.auto_recall.recent24hTelemetry.hit, 1);
  assert.equal(parsed.funnel.channels.day_review.dayDigestsTotal, 1);
  assert.equal(parsed.funnel.channels.day_review.windowSyncTurns, 1);
  assert.equal(parsed.funnel.channels.tool_query.byRefKind.version.count, 1);
  assert.equal(parsed.funnel.channels.tool_query.byRefKind.memory.count, 1);
  assert.equal(parsed.funnel.channels.tool_query.turnUsage.budgetExhaustedTurns, 1);
  assert.equal(parsed.findings.detectors.post_dec25_omission.items.some((i) => i.subtype === 'post_cutoff_unscoped_memory'), true);
  assert.equal(parsed.findings.detectors.cross_domain_leakage.observability.status, 'partial');
  assert.equal(parsed.findings.detectors.abnormal_repeat_recall.items.some((i) => i.subtype === 'tool_turn_budget_exhausted'), true);
});

test('missing tables/columns, missing path, and corrupted DB fail closed as unknown without leaking paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r3-mem-miss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const legacyMem = path.join(dir, 'legacy-memory.db');
  const m = new DatabaseSync(legacyMem);
  try {
    // Old schema missing hits_injected, hits_used, origin_chat, origin_seq, weight
    m.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT, kind TEXT, created_at TEXT)');
    m.exec("INSERT INTO memories VALUES (1, 'HIDDEN_TEXT', 'fact', '2026-12-26 00:00:00')");
  } finally {
    m.close();
  }
  const corruptDb = path.join(dir, 'corrupt.db');
  fs.writeFileSync(corruptDb, 'NOT_A_VALID_SQLITE_FILE', 'utf8');
  const missingDb = path.join(dir, 'does-not-exist.db');

  const loaded = loadFromSqlite({
    memoryDb: legacyMem,
    gatewayDb: missingDb,
    formationDb: corruptDb,
  });
  assertStrictSanitized(JSON.stringify(loaded), [dir, legacyMem, corruptDb, missingDb, 'HIDDEN_TEXT']);
  assert.equal(loaded.capabilities.databases.memory, 'open_ro');
  assert.equal(loaded.capabilities.databases.gateway, 'missing');
  assert.equal(loaded.capabilities.databases.formation, 'unreadable');
  assert.ok(loaded.capabilities.missingColumns.includes('memories.hits_injected'));
  assert.ok(loaded.capabilities.missingColumns.includes('memories.origin_chat'));
  assert.equal(loaded.memories[0].hitsInjected, null);
  assert.equal(loaded.memories[0].weight, null);

  const funnel = analyzeFunnel(loaded);
  assert.equal(funnel.stages.injection.autoInjectedTotal, null);
  assert.equal(funnel.stages.usage.autoUsedTotal, null);
  assert.equal(funnel.conversions.autoInjectedToUsed, null);
  assert.equal(funnel.stages.usage.weightImmutabilityCheck.ok, null);
  assert.ok(FIELD_CAPABILITY_MATRIX.some((r) => r.capability === 'pending_field'));
});

test('detectors enforce scoped auth, counter reset, dangling quote, post-Dec-25 omissions, and unlinked evidence rule', () => {
  const dataset = {
    nowMs: '2026-12-29T12:00:00Z',
    memories: [
      { id: '1', kind: 'fact', originDomain: 'group_a', originSeq: 10, createdAt: '2026-12-26T00:00:00Z', privacy: 0, isActive: 1, retired: 0, hitsRetrieved: 1, hitsInjected: 2, hitsUsed: 3 },
      { id: '2', kind: 'note', originDomain: 'group_a', originSeq: 20, createdAt: '2026-12-26T01:00:00Z', privacy: 0, isActive: 1, retired: 0, hitsRetrieved: 2, hitsInjected: 0, hitsUsed: 0 },
      { id: '3', kind: 'fact', originDomain: 'private_owner', originSeq: 30, createdAt: '2026-12-20T00:00:00Z', privacy: 1, isActive: 1, retired: 0, hitsRetrieved: 0, hitsInjected: 0, hitsUsed: 0 },
    ],
    edges: [],
    scoped: [
      { legacy: '3', domain: 'group_a', seq: 30 },
      { legacy: '99', domain: 'group_a', seq: 99 },
    ],
    quotes: [
      { domain: 'group_a', mid: 'mid_1111aaaa', seq: 10, stamp: Date.parse('2026-12-27T00:00:00Z'), legacy: '99', fingerprint: 'fp1' },
      { domain: 'private_owner', mid: 'mid_2222bbbb', seq: 30, stamp: Date.parse('2026-12-27T00:00:00Z'), legacy: '3', fingerprint: 'fp2' },
    ],
    evidence: [
      { domain: 'group_a', mid: 'mid_3333cccc', seq: 11, stamp: Date.parse('2026-12-27T00:00:00Z'), fingerprint: 'fp3' },
    ],
    revoked: [
      { domain: 'group_a', mid: 'mid_1111aaaa' },
      { domain: 'group_a', mid: 'mid_unrelated' },
    ],
    messageKeys: ['group_a|mid_1111aaaa'],
    revisions: [
      { domain: 'group_a', key: 'rev_1', version: 1, active: 1, isHead: false, evidence: [{ domain: 'group_a', mid: 'mid_missing_old', ts: '2026-12-26T00:00:00Z' }] },
      { domain: 'group_a', key: 'rev_1', version: 2, active: 1, isHead: true, evidence: [{ domain: 'group_a', mid: 'mid_missing_new', ts: '2026-12-27T00:00:00Z' }] },
    ],
    formationQueue: [
      { domain: 'group_a', seq: 50, stamp: '2026-12-27T00:00:00Z', state: 'oversize' },
    ],
    autoRecallEvents: [
      { ts: '2026-12-27T02:00:00Z', domain: 'group_a', injected: true, hitCount: 1, hitIds: [], usedIds: [], itemLinkage: false },
    ],
  };

  const iso = detectIsolatedMemories(dataset);
  assert.equal(iso.items.some((x) => x.subtype === 'scoped_auth_mismatch' && x.memoryId === '99'), true);
  assert.equal(iso.items.some((x) => x.subtype === 'scoped_auth_mismatch' && x.reason === 'domain_mismatch'), true);

  const rep = detectAbnormalRepeatRecall(dataset);
  assert.equal(rep.items.some((x) => x.subtype === 'counter_reset_or_inversion' && x.memoryId === '1'), true);
  assert.equal(rep.observability.cooldownCheck, 'unobservable_no_item_ids');

  const exp = detectExpiredEvidence(dataset);
  assert.equal(exp.items.some((x) => x.subtype === 'revoked_still_in_quote'), true);
  assert.equal(exp.items.some((x) => x.subtype === 'revoked_still_in_messages'), true);
  assert.equal(exp.items.some((x) => x.subtype === 'dangling_quote_target'), true);
  assert.equal(exp.items.some((x) => x.subtype === 'oversize_formation_queue'), true);

  const leak = detectCrossDomainLeakage(dataset);
  assert.equal(leak.items.some((x) => x.subtype === 'scoped_cross_domain_binding'), true);
  assert.equal(leak.items.some((x) => x.subtype === 'non_group_evidence_or_quote'), true);
  assert.equal(leak.observability.recallItemLinkage, 'unobservable');

  const post = detectPostCutoffOmissions(dataset, { cutoffTs: '2026-12-25T00:00:00+08:00' });
  const pTypes = new Set(post.items.map((x) => x.subtype));
  assert.equal(pTypes.has('post_cutoff_unscoped_memory'), true);
  assert.equal(pTypes.has('post_cutoff_no_edge'), true);
  assert.equal(pTypes.has('post_cutoff_evidence_missing'), true);
  assert.equal(pTypes.has('post_cutoff_revoked_not_cleaned'), true);
  assert.equal(pTypes.has('post_cutoff_queue_omission'), true);
  assert.equal(pTypes.has('post_cutoff_retrieved_never_injected'), true);

  // Verify unrelated revoked row does NOT reduce group_a's evidenceAliveRate (mid_3333cccc is alive)
  const dom = sliceByDomain(dataset, runAllDetectors(dataset));
  assert.equal(dom.group_a.evidenceAliveRate, 1);

  // compareSlices monotonic reset guard
  const cmp = compareSlices(
    { d1: { hitsUsed: 10 }, d2: { hitsUsed: 4 } },
    'd1',
    'd2',
    { monotonicKeys: ['hitsUsed'] }
  );
  assert.equal(cmp.deltas.hitsUsed, null);
  assert.deepEqual(cmp.counterResets, ['hitsUsed']);
});

test('diffSnapshots, anonymizeId/Ref, classifySkipReason, and sanitizeOutput preserve strict boundaries', () => {
  const prev = {
    funnel: {
      stages: {
        intake: { memoriesTotal: 10 },
        curation: { activeRevisions: 5 },
        retrieval: { autoRecall: { hitsRetrievedTotal: 100 } },
        injection: { autoInjectedTotal: 20, toolDeliveredTotal: 15 },
        usage: { autoUsedTotal: 5, toolUsedTotal: 3 },
      },
    },
  };
  const next = {
    funnel: {
      stages: {
        intake: { memoriesTotal: 12 },
        curation: { activeRevisions: 6 },
        retrieval: { autoRecall: { hitsRetrievedTotal: 80 } },
        injection: { autoInjectedTotal: 24, toolDeliveredTotal: 15 },
        usage: { autoUsedTotal: 7, toolUsedTotal: 1 },
      },
    },
  };
  const diff = diffSnapshots(prev, next);
  assert.equal(diff.hasCounterReset, true);
  assert.equal(diff.metrics.memoriesTotal.delta, 2);
  assert.equal(diff.metrics.hitsRetrievedTotal.counterReset, true);
  assert.equal(diff.metrics.hitsRetrievedTotal.delta, null);
  assert.equal(diff.metrics.toolUsedTotal.counterReset, true);
  assert.equal(diff.metrics.toolUsedTotal.delta, null);

  assert.equal(anonymizeId('12345', 'mid'), anonymizeId(anonymizeId('12345', 'mid'), 'mid'));
  assert.equal(anonymizeRef('v:abc').refKind, 'version');
  assert.equal(anonymizeRef('m:42').refKind, 'memory');
  assert.equal(classifySkipReason('查询过短(<4字)').category, 'intentional_skip');
  assert.equal(classifySkipReason('记忆检索降级').category, 'degraded');
  assert.equal(classifySkipReason('相关性过滤未命中').category, 'zero_hit');
  assert.equal(classifySkipReason('RAW_SECRET_REASON').code, 'other_unclassified_skip');

  const cleaned = sanitizeOutput({
    ok: true,
    content: 'MUST_DROP',
    dbPath: 'C:\\secret\\memory.db',
    note: 'see /root/.dsh/memory/memory.db and group:123456',
    safe: anonymizeScope('group:123456'),
  });
  assert.equal('content' in cleaned, false);
  assert.equal('dbPath' in cleaned, false);
  assert.equal(cleaned.note.includes('/root/'), false);
  assert.equal(cleaned.note.includes('123456'), false);
  assert.ok(cleaned.safe.startsWith('group_'));
});
