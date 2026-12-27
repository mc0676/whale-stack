import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MoodStore, BOND_CEILING } from '../../../bridge/src/mood.mjs';
import { GatewayStorage } from '../../../bridge/src/storage.mjs';
import { DayMemory } from '../../../bridge/src/day-memory.mjs';
import { DayDigest, dayKeyOf } from '../../../bridge/src/day-digest.mjs';
import { Control } from '../../../bridge/src/control.mjs';
import { observeRequests } from '../../../bridge/adapters/dsh-bridge-context/request-meter.mjs';
import { createFakeBridge, withEnv, withTempDir } from '../helpers/env.mjs';

test('MoodStore isolates peer, bond (with ceiling), global scopes, and getLastJudgeReasons by sourceChat', () => {
  const mood = new MoodStore(':memory:');
  try {
    const now = 1_700_000_000_000;
    mood.applyDelta('peer:20001', 'happy', 30, { reason: 'evt-a', sourceChat: 'group:10001', now });
    mood.applyDelta('peer:20002', 'angry', 25, { reason: 'evt-b', sourceChat: 'group:10002', now });
    mood.applyDelta('bond:20001', 'intimacy', 80, { reason: 'evt-c', ceiling: BOND_CEILING, sourceChat: 'private:20001', now });

    assert.ok(mood.get('peer:20001', 'happy').value > 30);
    assert.equal(mood.get('peer:20002', 'happy').value, 30);
    assert.equal(mood.get('global', 'happy').value, 30);
    assert.equal(mood.get('bond:20001', 'intimacy').value, BOND_CEILING);
    assert.equal(mood.get('bond:20002', 'intimacy').value, 0);

    const inG1 = mood.getLastJudgeReasons('peer:20001', ['happy'], 60_000, { sourceChat: 'group:10001', now });
    const inG2 = mood.getLastJudgeReasons('peer:20001', ['happy'], 60_000, { sourceChat: 'group:10002', now });
    assert.equal(inG1.happy?.reason, 'evt-a');
    assert.equal(inG2.happy, undefined);
  } finally {
    mood.close();
  }
});

test('GatewayStorage isolates cursors, resetCursor, annotations, model_routes, and interleaved deltas per chat', () => {
  const st = new GatewayStorage(':memory:');
  try {
    st.recordMessage({ chatType: 'group', chatId: 'group:10001', userId: '20001', nick: 'n1', messageId: '1', ts: 1000, textSummary: 'g1-a', rawText: 'g1-a' });
    st.recordMessage({ chatType: 'group', chatId: 'group:10002', userId: '20002', nick: 'n2', messageId: '1', ts: 1001, textSummary: 'g2-a', rawText: 'g2-a' });
    st.recordMessage({ chatType: 'private', chatId: 'private:20001', userId: '20001', nick: 'n1', messageId: '1', ts: 1002, textSummary: 'p1-a', rawText: 'p1-a' });
    st.recordMessage({ chatType: 'group', chatId: 'group:10001', userId: '20001', nick: 'n1', messageId: '2', ts: 1003, textSummary: 'g1-b', rawText: 'g1-b' });

    st.saveAnnotation({ chatId: 'group:10002', messageId: '1', flags: ['random_poke'], triggerReason: 'random_poke' }, 2000);
    st.setModelRoute('group:10001', 'p1', 'm1', 2000);

    const g1 = st.getTurnContext({ chatId: 'group:10001', mid: '2', consume: true, now: 2000 });
    assert.deepEqual(g1.deltaMessages.map((m) => m.text), ['g1-a']);
    assert.deepEqual(g1.annotations.flags, []);

    st.resetCursor('group:10001', 3000);
    assert.equal(st.getTurnContext({ chatId: 'group:10002', mid: '1', consume: false, now: 3000 }).lastSeq, 0);
    assert.equal(st.getModelRoute('group:10002'), null);
    assert.equal(st.getModelRoute('group:10001')?.model, 'm1');
  } finally {
    st.close();
  }
});

test('DayMemory rejects mismatched source, privacy/retired/inactive rows, non-trusted private, and non-owner admin in group', (t) => {
  const dir = withTempDir(t, 'whale-daymem-iso-');
  const memFile = path.join(dir, 'memory.db');
  const st = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);
  withEnv(t, { WHALE_ALL_QQ: '1', WHALE_TRUSTED_QQS: '20001', WHALE_PILOT_CHAT: undefined });

  try {
    memDb.exec(`
      CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL, source TEXT, privacy INTEGER DEFAULT 0, retired INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER, UNIQUE(scope, seq));
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    const ins = st.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES (?, ?, ?, '', ?, 0, 1, ?, ?, ?, ?)`
    );
    ins.run('group', 'group:10001', '20002', 0, 'g1', nowSec - 50, 's1', 's1'); // mismatched source
    ins.run('group', 'group:10001', '20002', 0, 'g2', nowSec - 40, 's2', 's2'); // privacy=1
    ins.run('group', 'group:10001', '20002', 0, 'g3', nowSec - 30, 's3', 's3'); // retired=1
    ins.run('group', 'group:10001', '20002', 0, 'g4', nowSec - 20, 's4', 's4'); // is_active=0
    ins.run('group', 'group:10001', '20003', 1, 'g5', nowSec - 10, 's5', 's5'); // non-owner admin
    ins.run('group', 'group:10001', '20002', 0, 'g6', nowSec, 's6', 's6'); // current
    ins.run('private', 'private:20099', '20099', 0, 'p1', nowSec - 10, 'p-ok', 'p-ok');
    ins.run('private', 'private:20099', '20099', 0, 'p2', nowSec, 'p-cur', 'p-cur');

    memDb.prepare("INSERT INTO memories VALUES (1,'s1','chat:group:99999',0,0,1)").run();
    memDb.prepare("INSERT INTO memories VALUES (2,'s2','chat:group:10001',1,0,1)").run();
    memDb.prepare("INSERT INTO memories VALUES (3,'s3','chat:group:10001',0,1,1)").run();
    memDb.prepare("INSERT INTO memories VALUES (4,'s4','chat:group:10001',0,0,0)").run();
    memDb.prepare("INSERT INTO memories VALUES (5,'s5','chat:group:10001',0,0,1)").run();
    memDb.prepare("INSERT INTO memories VALUES (6,'p-ok','chat:private:20099',0,0,1)").run();
    memDb.exec(`
      INSERT INTO whale_scoped VALUES (1,'group:10001',1),(2,'group:10001',2),(3,'group:10001',3),
        (4,'group:10001',4),(5,'group:10001',5),(6,'private:20099',7);
    `);
    memDb.close();

    const dm = new DayMemory(memFile);
    try {
      assert.deepEqual(dm.select(st, { chat_id: 'group:10001', seq: 6, ts: nowSec, user_id: '20002', message_id: 'g6' }, { now: nowSec * 1000 }), []);
      assert.deepEqual(dm.select(st, { chat_id: 'private:20099', seq: 8, ts: nowSec, user_id: '20099', message_id: 'p-cur' }, { now: nowSec * 1000 }), []);
    } finally {
      dm.close();
    }
  } finally {
    st.close();
  }
});

test('DayDigest openLoops isolate domains, share owner/bili, enforce 48h TTL, mentioned_count<2, renewal, cap=3, and prune', () => {
  const st = new GatewayStorage(':memory:');
  try {
    const baseMs = Date.UTC(2026, 11, 20, 4, 0, 0);
    const dk = dayKeyOf(Math.floor(baseMs / 1000));
    const digest = new DayDigest(st);

    // Seed loops in owner private, bili:owner, group:10001, group:10002, stranger private:20099
    digest.applyLoops('private:20001', { newLoops: ['owner-loop-alpha'] }, baseMs);
    digest.applyLoops('bili:owner', { newLoops: ['bili-loop-beta'] }, baseMs + 1);
    digest.applyLoops('group:10001', { newLoops: ['g1-loop-gamma'] }, baseMs + 2);
    digest.applyLoops('group:10002', { newLoops: ['g2-loop-delta'] }, baseMs + 3);
    digest.applyLoops('private:20099', { newLoops: ['stranger-loop-eps'] }, baseMs + 4);

    // Cross-domain closeIds cannot close another chat's loop
    const g1Id = digest.listOpenLoops('group:10001', baseMs + 10)[0].id;
    digest.applyLoops('group:10002', { closeIds: [g1Id] }, baseMs + 10);
    assert.equal(digest.listOpenLoops('group:10001', baseMs + 20).length, 1);

    // Owner sees own + bili loops, not group or stranger
    const ownerSel = digest.selectForTurn({ chatId: 'private:20001', sid: 's-own', fresh: true, now: baseMs + 20, ownerQQs: ['20001'], maxBytes: 1200 });
    assert.match(ownerSel.text, /owner-loop-alpha/);
    assert.match(ownerSel.text, /bili-loop-beta/);
    assert.doesNotMatch(ownerSel.text, /g1-loop|g2-loop|stranger-loop/);

    // Group A sees only g1 loop; stranger sees only stranger loop
    const g1Sel = digest.selectForTurn({ chatId: 'group:10001', sid: 's-g1', fresh: true, now: baseMs + 20, ownerQQs: ['20001'], maxBytes: 1200 });
    assert.match(g1Sel.text, /g1-loop-gamma/);
    assert.doesNotMatch(g1Sel.text, /owner-loop|bili-loop|g2-loop|stranger-loop/);

    // mentioned_count < 2 enforcement across sessions
    digest.stage('tr-1', 's-g1', dk, g1Sel.items);
    digest.ack('tr-1');
    const g1Sel2 = digest.selectForTurn({ chatId: 'group:10001', sid: 's-g1-2', fresh: true, now: baseMs + 30, ownerQQs: ['20001'], maxBytes: 1200 });
    assert.equal(g1Sel2.openLoopCount, 1);
    digest.stage('tr-2', 's-g1-2', dk, g1Sel2.items);
    digest.ack('tr-2');
    const g1Sel3 = digest.selectForTurn({ chatId: 'group:10001', sid: 's-g1-3', fresh: true, now: baseMs + 40, ownerQQs: ['20001'], maxBytes: 1200 });
    assert.equal(g1Sel3.openLoopCount, 0);

    // Exact 48h expiry boundary
    const ttl = 48 * 3600_000;
    digest.applyLoops('group:10003', { newLoops: ['ttl-item-one'] }, baseMs);
    assert.equal(digest.listOpenLoops('group:10003', baseMs + ttl - 1).length, 1);
    assert.equal(digest.selectForTurn({ chatId: 'group:10003', sid: 's-t1', fresh: true, now: baseMs + ttl - 1, maxBytes: 1200 }).openLoopCount, 1);
    assert.equal(digest.listOpenLoops('group:10003', baseMs + ttl).length, 0);
    assert.equal(digest.selectForTurn({ chatId: 'group:10003', sid: 's-t2', fresh: true, now: baseMs + ttl, maxBytes: 1200 }).openLoopCount, 0);

    // Similar-topic renewal extends expires_at while active; creates new ID after expiry
    const firstId = digest.listOpenLoops('group:10003', baseMs + 100)[0].id;
    digest.applyLoops('group:10003', { newLoops: ['ttl-item-one'] }, baseMs + 1000);
    const renewed = digest.listOpenLoops('group:10003', baseMs + 1000)[0];
    assert.equal(renewed.id, firstId);
    assert.equal(renewed.expires_at, baseMs + 1000 + ttl);
    digest.applyLoops('group:10003', { newLoops: ['ttl-item-one'] }, baseMs + ttl + 2000);
    const recreated = digest.listOpenLoops('group:10003', baseMs + ttl + 2000)[0];
    assert.notEqual(recreated.id, firstId);

    // Cap of 3 active loops per chat marks oldest 'dropped'
    digest.applyLoops('group:10004', { newLoops: ['aa-1', 'bb-2'] }, baseMs);
    digest.applyLoops('group:10004', { newLoops: ['cc-3', 'dd-4'] }, baseMs + 100);
    const dropped = st.db.prepare("SELECT status FROM open_loops WHERE chat_id='group:10004' AND status='dropped'").all();
    assert.equal(dropped.length, 1);

    // prune removes loops expired > 7 days ago when dayKey advances
    const futureSec = Math.floor((baseMs + ttl + 8 * 86400_000) / 1000);
    digest.prune(futureSec);
    assert.equal(st.db.prepare("SELECT count(*) AS n FROM open_loops WHERE chat_id='group:10003' AND id=?").get(firstId).n, 0);
  } finally {
    st.close();
  }
});

test('strict contract: DayDigest.selectForTurn must not starve a chat open loop behind 21 newer loops in other chats', () => {
  const st = new GatewayStorage(':memory:');
  try {
    const baseMs = Date.UTC(2026, 11, 20, 4, 0, 0);
    const digest = new DayDigest(st);
    digest.applyLoops('group:10001', { newLoops: ['target-open-loop'] }, baseMs);
    for (let i = 0; i < 21; i++) {
      digest.applyLoops(`group:${10100 + i}`, { newLoops: [`other-loop-${i}`] }, baseMs + 1000 + i);
    }

    const sel = digest.selectForTurn({
      chatId: 'group:10001',
      sid: 'sid-starve-check',
      fresh: true,
      now: baseMs + 2000,
      ownerQQs: ['20001'],
      maxBytes: 1200,
    });
    // Contract: group:10001 has 1 valid, unexpired, unmentioned open loop and must receive it.
    assert.equal(sel.openLoopCount, 1);
    assert.match(sel.text, /target-open-loop/);
  } finally {
    st.close();
  }
});

test('GatewayStorage turn_annotations expiry boundary and pendingEvidence pin protection on prune', (t) => {
  const dir = withTempDir(t, 'whale-prune-pin-');
  const ledgerPath = path.join(dir, 'formation.db');
  const ledger = new DatabaseSync(ledgerPath);
  ledger.exec(`
    CREATE TABLE formation_start(scope TEXT PRIMARY KEY, first_seq INTEGER);
    CREATE TABLE formation_intake(scope TEXT PRIMARY KEY, next_seq INTEGER);
    CREATE TABLE formation_queue(scope TEXT, seq INTEGER, state TEXT);
    INSERT INTO formation_start VALUES ('group:10001', 1);
    INSERT INTO formation_intake VALUES ('group:10001', 5);
    INSERT INTO formation_queue VALUES ('group:10001', 2, 'waiting');
    INSERT INTO formation_queue VALUES ('group:10001', 3, 'held');
    INSERT INTO formation_queue VALUES ('group:10001', 4, 'review');
  `);
  ledger.close();

  const st = new GatewayStorage(':memory:', {
    formationLedger: ledgerPath,
    maxMessagesPerChat: 2,
    maxMessageAgeDays: 14,
    annotationTtlMs: 1000,
  });
  try {
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);

    // turn_annotations exact TTL boundary
    st.saveAnnotation({ chatId: 'group:10001', messageId: 'm-exp', flags: ['random_poke'] }, nowMs);
    assert.equal(st.getTurnContext({ chatId: 'group:10001', now: nowMs + 1000 }).annotations.flags.length, 1);
    assert.equal(st.getTurnContext({ chatId: 'group:10001', now: nowMs + 1001 }).annotations.flags.length, 0);

    // Messages seq 1..7 inside age window; seq 2,3,4 pinned by formation_queue, seq 5..7 >= cursor(5)
    for (let i = 1; i <= 7; i++) {
      st.recordMessage({
        chatType: 'group', chatId: 'group:10001', userId: '20001', nick: '',
        messageId: String(i), ts: nowSec - 10 + i, textSummary: `m${i}`, rawText: `m${i}`,
      });
    }
    // seq 8 is older than maxMessageAgeDays -> deleted regardless of pin
    st.recordMessage({
      chatType: 'group', chatId: 'group:10001', userId: '20001', nick: '',
      messageId: 'old', ts: nowSec - 15 * 86_400, textSummary: 'old', rawText: 'old',
    });

    st.prune(nowMs + 1001);
    const leftSeqs = st.db.prepare('SELECT seq FROM messages ORDER BY seq').all().map((r) => r.seq);
    assert.deepEqual(leftSeqs, [2, 3, 4, 5, 6, 7]);
    assert.equal(st.db.prepare('SELECT count(*) AS n FROM turn_annotations').get().n, 0);
  } finally {
    st.close();
  }
});

test('Control enforces mismatched target guards, 180s active boundary, 30s recalls TTL, 300s outgoing TTL, and 24h recent cleanup', (t) => {
  const st = new GatewayStorage(':memory:');
  try {
    const baseNow = 1_700_000_000_000;
    let fakeNow = baseNow;
    t.mock.method(Date, 'now', () => fakeNow);

    const c = new Control(createFakeBridge(st, ':memory:'));
    // Recall buffered > 30s expires before turn starts
    c.recall('group:10001', 's1', 'm1', 'stale-recall');
    fakeNow = baseNow + 30_001;
    c.start('group:10001', 'm1', 'tr-1', { sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '' }, 's1', 'at', '20001');
    assert.equal(c.recent.get('tr-1').sections.recall, undefined);

    // Mismatched adopt/stop/result ignored
    c.adopt({ traceId: 'tr-1', chatId: 'group:10002', mid: 'm1' });
    assert.equal(c.recent.get('tr-1').adopted, undefined);
    c.adopt({ traceId: 'tr-1', chatId: 'group:10001', mid: 'm1' });
    c.stop({ traceId: 'tr-1', chatId: 'group:10001', mid: 'wrong', outcome: 'cancelled' });
    assert.equal(c.recent.get('tr-1').ended, undefined);
    c.result({ trace: 'tr-1', chatId: 'group:10002', ts: fakeNow }, 'r1', true);
    assert.equal(c.recent.get('tr-1').replies.length, 0);

    // hasActiveTurn exact 180s boundary
    const startAt = fakeNow;
    fakeNow = startAt + 179_999;
    assert.equal(c.hasActiveTurn('group:10001', fakeNow), true);
    fakeNow = startAt + 180_000;
    assert.equal(c.hasActiveTurn('group:10001', fakeNow), false);

    // outgoing unfinished turn expires at 300s
    fakeNow = startAt + 299_999;
    assert.equal(c.outgoing('group:10001', ''), 'tr-1');
    fakeNow = startAt + 300_000;
    assert.equal(c.outgoing('group:10001', ''), null);

    // 24h cleanup on start()
    fakeNow = startAt + 86_400_000;
    c.start('group:10001', 'm2', 'tr-2', { sceneProfile: '', annotationText: '', direct: '', background: '', dayText: '' }, 's1', 'at', '20001');
    assert.equal(c.recent.has('tr-1'), false);
    assert.equal(c.recent.has('tr-2'), true);
  } finally {
    st.close();
  }
});

test('observeRequests expires stale session bindings at 300000ms', async (t) => {
  const baseNow = 1_700_000_000_000;
  let fakeNow = baseNow;
  t.mock.method(Date, 'now', () => fakeNow);

  let stream;
  const meter = observeRequests({ on: (name, fn) => { if (name === 'llm/stream') stream = fn; return () => {}; } }, { budgetMode: 'enforce' }, 'http://127.0.0.1:1');
  meter.bind('onebot-group-10001', { chatId: 'group:10001', mid: '1', traceId: 't1', sections: {} }, () => {});

  fakeNow = baseNow + 300_000;
  await assert.rejects(async () => {
    for await (const _ of stream({ sessionId: 'onebot-group-10001' }, async function* () {})) {}
  }, /Unbound request/);
  meter.dispose();
});
