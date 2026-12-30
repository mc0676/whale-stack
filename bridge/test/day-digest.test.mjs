import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ConversationDay, isCommandText, extractTerms } from '../src/conversation-day.mjs';
import { DayMemory } from '../src/day-memory.mjs';
import { DayDigest, dayKeyOf, parseDigestJson } from '../src/day-digest.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { composeTurn } from '../src/turn-context.mjs';

test('ConversationDay Fix #2: filters slash/whale commands, caps long single rows, and matches 2-gram + single-char nick', () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = '100000001';

  assert.equal(isCommandText('/new'), true);
  assert.equal(isCommandText('  /compact  '), true);
  assert.equal(isCommandText('鲸换气'), true);
  assert.equal(isCommandText('今天吃什么'), false);

  const qTerms = extractTerms('你还记得今天聊天的铭吗');
  assert.ok(qTerms.has('今天'));
  assert.ok(qTerms.has('聊天'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-day-fix2-'));
  const memFile = path.join(dir, 'memory.db');
  const storage = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);

  try {
    memDb.exec(`
      CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL, kind TEXT DEFAULT 'ephemeral', importance TEXT DEFAULT 'normal', created_at TEXT, source TEXT, privacy INTEGER DEFAULT 0, retired INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER, UNIQUE(scope, seq));
    `);
    memDb.close();

    const nowSec = Math.floor(Date.now() / 1000);
    const insMsg = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // seq 1: normal conversation (200s ago) mentioning lunch
    insMsg.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'm1', nowSec - 200, '中午去吃砂锅面条', '中午去吃砂锅面条');
    // seq 2: very long bot reply (>450B)
    const veryLong = '这是一段特别长的复盘回复，'.repeat(22);
    insMsg.run('private', 'private:100000001', '100000002', 'Bot', 0, 1, 0, 'm2', nowSec - 100, veryLong.slice(0, 100), veryLong);
    // seq 3: pure /new command (must be filtered out)
    insMsg.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'm3', nowSec - 50, '/new', '/new');
    // seq 4: peer '铭' mentioned in group earlier
    insMsg.run('group', 'group:200000001', '100000009', '铭', 0, 0, 1, 'g1', nowSec - 300, '我把常温胡椒博士放桌上了', '我把常温胡椒博士放桌上了');
    // seq 5: current question in continuing owner private asking about '铭' without splitting spaces
    insMsg.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'm4', nowSec, '今天群里那个铭刚才桌面说了什么', '今天群里那个铭刚才桌面说了什么');
    // seq 6: fresh window turn in owner private
    insMsg.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'm5', nowSec + 1, '新窗口测试', '新窗口测试');

    const dayMem = new DayMemory(memFile);
    const conv = new ConversationDay(storage, { memory: dayMem });
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=1').get(), {});
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=2').get(), {}, true);
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=3').get(), {});
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=4').get(), { targets: ['100000002'] });

    // Fresh window: fit the owner's words before the bot's long reply.
    const freshPrep = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=6').get(),
      bot: '100000002',
      sid: 'sid-fresh-1',
      fresh: true,
      reply: '',
      approved: [],
      now: (nowSec + 1) * 1000,
      maxBytes: 700,
      delta: [],
      ownerQQs: ['100000001'],
    });
    const freshText = freshPrep.today.map((x) => x.text).join('\n');
    assert.doesNotMatch(freshText, /\/new/);
    assert.match(freshText, /中午去吃砂锅面条/);
    assert.ok(freshPrep.today.length >= 2);
    assert.equal(freshPrep.today.find(r=>r.seq===1)?.detail,true);
    assert.equal(freshPrep.today.find(r=>r.seq===1)?.excerpt,false);
    assert.ok(freshPrep.stats.used<=700);

    // Non-fresh follow-up mentioning single-char nick '铭' + bigram matches group seq 4
    const followPrep = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=5').get(),
      bot: '100000002',
      sid: 'sid-cont-1',
      fresh: false,
      reply: '',
      approved: [],
      now: nowSec * 1000,
      maxBytes: 1200,
      delta: [],
      ownerQQs: ['100000001'],
    });
    assert.ok(followPrep.today.some((x) => x.text.includes('胡椒博士')));

    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.WHALE_ALL_QQ = prevAll;
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
});

test('DayDigest rolls over at 04:00 CST, merges incrementally, and enforces group-isolation + privacy-scrubbed cross-channel visibility', async () => {
  const storage = new GatewayStorage(':memory:');
  try {
    // 2026-12-18 17:00 CST (after 04:00 CST) -> stable dayKey
    const baseMs = Date.UTC(2026, 11, 18, 9, 0, 0); // 17:00 CST
    const baseSec = Math.floor(baseMs / 1000);
    const dk = dayKeyOf(baseSec);

    const ins = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'd1', baseSec - 600, '/new', '/new');
    ins.run('private', 'private:100000001', '100000001', '开发者', 1, 0, 1, 'd2', baseSec - 500, '帮我修一下记忆，手机号是13800001111', '帮我修一下记忆，手机号是13800001111');
    ins.run('private', 'private:100000001', '100000002', 'Bot', 0, 1, 0, 'd3', baseSec - 490, '好的，今天会把当天记忆修完', '好的，今天会把当天记忆修完');

    let llmCalls = [];
    const digest = new DayDigest(storage, {
      labelOf: (id) => (id === 'group:200000001' ? '测试一群' : id === 'group:200000002' ? '测试二群' : ''),
      runLlm: async ({ prompt }) => {
        llmCalls.push(prompt);
        return {
          ok: true,
          json: {
            summary: '开发者(100000001)让修当天记忆，留了手机号13800001111，约定今天修完。',
            publicSummary: '今天一直在帮忙排查和修当天记忆的问题。',
          },
        };
      },
    });

    // 1. refreshChat skips /new and merges real messages incrementally
    const res1 = await digest.refreshChat('private:100000001', { now: baseMs });
    assert.equal(res1.ok, true);
    assert.equal(res1.updated, true);
    assert.equal(res1.msgCount, 2);
    assert.equal(llmCalls.length, 1);
    assert.doesNotMatch(llmCalls[0], /"\/new"/);

    // Seed digests for another private user ('铭'), Group A, and Group B
    digest.upsertDigest({
      dayKey: dk,
      chatId: 'private:100000009',
      chatType: 'private',
      label: '铭',
      summary: '铭聊了胡椒博士和真由理买的布丁，提醒注意胃疼喝常温饮料。',
      publicSummary: '铭嘱咐天冷注意胃，别喝冰饮。',
      lastSeq: 10,
      msgCount: 12,
      updatedAt: baseMs - 60_000,
    });
    digest.upsertDigest({
      dayKey: dk,
      chatId: 'group:200000001',
      chatType: 'group',
      label: '测试一群',
      summary: '群里大家在测熔断冷却时长和红石电路。',
      publicSummary: '一群在测熔断和红石。',
      lastSeq: 20,
      msgCount: 15,
      updatedAt: baseMs - 30_000,
    });
    digest.upsertDigest({
      dayKey: dk,
      chatId: 'group:200000002',
      chatType: 'group',
      label: '测试二群',
      summary: '二群在聊原神抽卡，严禁串到一群。',
      publicSummary: '二群在聊游戏。',
      lastSeq: 30,
      msgCount: 8,
      updatedAt: baseMs - 10_000,
    });

    // 2. Owner private (fresh): sees own + other private ('铭') + BOTH groups with full details
    const ownerView = digest.selectForTurn({
      chatId: 'private:100000001',
      sid: 'sid-owner-1',
      fresh: true,
      now: baseMs,
      ownerQQs: ['100000001'],
      maxBytes: 1500,
    });
    assert.match(ownerView.text, /\[今日便签\]/);
    assert.match(ownerView.text, /\[本私聊\].*13800001111/);
    assert.match(ownerView.text, /\[私聊·铭\].*胡椒博士/);
    assert.match(ownerView.text, /\[群·测试一群\].*熔断/);
    assert.match(ownerView.text, /\[群·测试二群\].*原神抽卡/);

    // Continuing owner window after ack: nothing unseen -> empty; after铭 updates -> injects only铭!
    digest.stage('t1', 'sid-owner-1', dk, ownerView.items);
    digest.ack('t1');
    const ownerContEmpty = digest.selectForTurn({
      chatId: 'private:100000001',
      sid: 'sid-owner-1',
      fresh: false,
      now: baseMs + 5_000,
      ownerQQs: ['100000001'],
      maxBytes: 1500,
    });
    assert.equal(ownerContEmpty.text, '');

    digest.upsertDigest({
      dayKey: dk,
      chatId: 'private:100000009',
      chatType: 'private',
      label: '铭',
      summary: '铭刚才又留了半盒乌贼干当谢礼。',
      publicSummary: '铭留了点小零食。',
      lastSeq: 12,
      msgCount: 14,
      updatedAt: baseMs + 10_000,
    });
    const ownerContDelta = digest.selectForTurn({
      chatId: 'private:100000001',
      sid: 'sid-owner-1',
      fresh: false,
      now: baseMs + 15_000,
      ownerQQs: ['100000001'],
      maxBytes: 1500,
    });
    assert.match(ownerContDelta.text, /乌贼干/);
    assert.doesNotMatch(ownerContDelta.text, /熔断/);

    // 3. Group A (fresh): sees Group A + ONLY scrubbed publicSummary of private chats; NEVER Group B, NEVER phone number!
    const grpAView = digest.selectForTurn({
      chatId: 'group:200000001',
      sid: 'sid-grp-a',
      fresh: true,
      now: baseMs,
      ownerQQs: ['100000001'],
      maxBytes: 1500,
    });
    assert.match(grpAView.text, /严禁泄露他人私人信息/);
    assert.match(grpAView.text, /\[本群\].*熔断/);
    assert.match(grpAView.text, /\[私聊概览·群内勿提隐私\].*修当天记忆/);
    assert.doesNotMatch(grpAView.text, /13800001111/);
    assert.doesNotMatch(grpAView.text, /测试二群|原神抽卡/);

    // 4. Non-owner private ('铭', fresh): sees own full + groups + owner publicSummary (never 13800001111)
    const peerView = digest.selectForTurn({
      chatId: 'private:100000009',
      sid: 'sid-peer-9',
      fresh: true,
      now: baseMs,
      ownerQQs: ['100000001'],
      maxBytes: 1500,
    });
    assert.match(peerView.text, /\[本私聊\].*乌贼干/);
    assert.match(peerView.text, /\[群·测试一群\]/);
    assert.doesNotMatch(peerView.text, /13800001111/);

    // 5. composeTurn packs digestText + today cleanly within maxBytes
    const sections = composeTurn(
      { chatId: 'private:100000001', mid: 'x1', deltaMessages: [], annotations: {} },
      {
        current: { user_id: '100000001', raw_text: '测试' },
        today: [{ seq: 99, text: '[17:00 开发者(100000001)] 最后一句原话' }],
        digestText: ownerView.text,
        botQQ: '100000002',
        maxBytes: 4800,
      }
    );
    assert.match(sections.dayText, /\[今日便签\]/);
    assert.match(sections.dayText, /\[今日回顾\]/);
    assert.match(sections.dayText, /最后一句原话/);

    // 6. 04:00 CST next-day rollover prunes old day_digests
    const nextDay0359Cst = baseMs + 11 * 3600_000 - 60_000; // 03:59 CST -> still same dayKey
    assert.equal(dayKeyOf(Math.floor(nextDay0359Cst / 1000)), dk);
    const nextDay0401Cst = baseMs + 11 * 3600_000 + 60_000; // 04:01 CST -> new dayKey
    assert.equal(dayKeyOf(Math.floor(nextDay0401Cst / 1000)), dk + 1);
    assert.equal(digest.listToday(nextDay0401Cst).length, 0);

    // 7. parseDigestJson salvages truncated JSON strings cleanly
    const salvaged = parseDigestJson({
      ok: true,
      json: null,
      content: '{"summary":"群友在聊红石和\\"熔断\\"机制","publicSummary":"聊了红石相关话',
    });
    assert.equal(salvaged.summary, '群友在聊红石和"熔断"机制');
    assert.equal(salvaged.publicSummary, '聊了红石相关话');
  } finally {
    storage.close();
  }
});

test('DayDigest Batch 2: 3-day retention, yesterday continuity, openLoops lifecycle, and strict privacy isolation', async () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const baseMs = Date.UTC(2026, 11, 25, 4, 0, 0); // 12:00 CST
    const baseSec = Math.floor(baseMs / 1000);
    const dk = dayKeyOf(baseSec);

    let llmRes = { summary: '今天继续聊打印机', publicSummary: '聊了打印机', newLoops: ['跟进打印机外壳打印进度', '确认支架螺丝尺寸'], closeIds: [] };
    const digest = new DayDigest(storage, {
      runLlm: async () => ({ ok: true, json: llmRes }),
    });

    // Seed dk-3 (must prune), dk-2 (keep), dk-1 (yesterday private + group A + group B)
    digest.upsertDigest({ dayKey: dk - 3, chatId: 'private:100000001', chatType: 'private', label: '幻', summary: '三天前旧事', publicSummary: '', lastSeq: 1, msgCount: 1, updatedAt: baseMs - 3 * 86400_000 });
    digest.upsertDigest({ dayKey: dk - 2, chatId: 'private:100000001', chatType: 'private', label: '幻', summary: '两天前记忆', publicSummary: '', lastSeq: 2, msgCount: 1, updatedAt: baseMs - 2 * 86400_000 });
    digest.upsertDigest({ dayKey: dk - 1, chatId: 'private:100000001', chatType: 'private', label: '幻', summary: '昨晚零点刚祝了生日快乐，密码是SECRET99', publicSummary: '聊了过节', lastSeq: 3, msgCount: 5, updatedAt: baseMs - 86400_000 });
    digest.upsertDigest({ dayKey: dk - 1, chatId: 'group:200000001', chatType: 'group', label: '一群', summary: '一群昨天在聊MC圣诞建筑', publicSummary: '聊MC', lastSeq: 4, msgCount: 6, updatedAt: baseMs - 86400_000 });
    digest.upsertDigest({ dayKey: dk - 1, chatId: 'group:200000002', chatType: 'group', label: '二群', summary: '二群昨天在聊别的游戏', publicSummary: '', lastSeq: 5, msgCount: 4, updatedAt: baseMs - 86400_000 });

    digest.prune(baseSec);
    assert.equal(digest.listRecent(baseMs, 3).some((r) => r.day_key === dk - 3), false);
    assert.equal(digest.listRecent(baseMs, 3).some((r) => r.day_key === dk - 2), true);

    // Apply openLoops (dedup + cap at 3 + closeIds)
    digest.applyLoops('private:100000001', { newLoops: ['跟进打印机外壳打印进度', '确认支架螺丝尺寸'] }, baseMs);
    digest.applyLoops('private:100000001', { newLoops: ['跟进打印机外壳打印进度', '准备生日蛋糕', '第四个多余事项'] }, baseMs + 1000);
    const loopsOwner = digest.listOpenLoops('private:100000001', baseMs + 2000);
    assert.equal(loopsOwner.length, 3);
    digest.applyLoops('group:200000001', { newLoops: ['一群约好周五联机'] }, baseMs + 1000);

    // Owner fresh window: sees yesterday private + own openLoops (<=2), acks & bumps mentioned_count
    const owner1 = digest.selectForTurn({ chatId: 'private:100000001', sid: 's-own-1', fresh: true, now: baseMs + 3000, ownerQQs: ['100000001'], maxBytes: 1200 });
    assert.ok(owner1.bytes <= 1200);
    assert.equal(owner1.yesterdayCount, 1);
    assert.equal(owner1.openLoopCount, 2);
    assert.match(owner1.text, /\[本私聊·昨日\].*祝了生日快乐/);
    assert.match(owner1.text, /\[未完事项\]/);

    digest.stage('tr-1', 's-own-1', dk, owner1.items);
    digest.ack('tr-1');
    // Same window again: yesterday doesn't repeat; only the 3rd unseen loop shows once
    const ownerAgain = digest.selectForTurn({ chatId: 'private:100000001', sid: 's-own-1', fresh: true, now: baseMs + 4000, ownerQQs: ['100000001'], maxBytes: 1200 });
    assert.equal(ownerAgain.yesterdayCount, 0);
    assert.equal(ownerAgain.openLoopCount, 1);
    digest.stage('tr-2', 's-own-1', dk, ownerAgain.items);
    digest.ack('tr-2');
    const ownerThird = digest.selectForTurn({ chatId: 'private:100000001', sid: 's-own-1', fresh: true, now: baseMs + 4500, ownerQQs: ['100000001'], maxBytes: 1200 });
    assert.equal(ownerThird.yesterdayCount, 0);
    assert.equal(ownerThird.openLoopCount, 0);

    // Close one loop via closeIds
    const closeId = loopsOwner[0].id;
    digest.applyLoops('private:100000001', { closeIds: [closeId] }, baseMs + 5000);
    assert.equal(digest.listOpenLoops('private:100000001', baseMs + 6000).some((x) => x.id === closeId), false);

    // Strict privacy isolation: Group A sees ONLY Group A yesterday + Group A loop, NEVER private SECRET99, NEVER Group B!
    const grpA = digest.selectForTurn({ chatId: 'group:200000001', sid: 's-grp-a', fresh: true, now: baseMs + 3000, ownerQQs: ['100000001'], maxBytes: 1200 });
    assert.match(grpA.text, /\[本群·昨日\].*MC圣诞建筑/);
    assert.match(grpA.text, /\[未完事项\].*周五联机/);
    assert.doesNotMatch(grpA.text, /SECRET99|生日|打印机|二群|别的游戏/);
    assert.ok(grpA.bytes <= 1200);
  } finally {
    storage.close();
  }
});

test('DayDigest prompt explicitly preserves first-person 我 instead of rewriting to 对方', async () => {
  const storage = new GatewayStorage(':memory:');
  const baseMs = Date.parse('2026-12-30T15:00:00+08:00');
  const baseSec = Math.floor(baseMs / 1000);
  let capturedPrompt = '';
  const digest = new DayDigest(storage, {
    runLlm: async (req) => {
      capturedPrompt = String(req.prompt || '');
      return {
        ok: true,
        text: JSON.stringify({ summary: '我刚记了待办。', publicSummary: '', newLoops: [], closeIds: [] }),
      };
    },
  });
  try {
    storage.recordMessage({ chatType: 'private', chatId: 'private:100000001', userId: '100000001', nick: '幻', isBot: false, triggered: true, messageId: 'm1', ts: baseSec, textSummary: '记一下', rawText: '记一下' });
    storage.recordMessage({ chatType: 'private', chatId: 'private:100000001', userId: '999888777', nick: 'Bot', isBot: true, triggered: false, messageId: 'm2', ts: baseSec + 5, textSummary: '好，我记下了', rawText: '好，我记下了' });
    await digest.refreshChat('private:100000001', { now: baseMs + 10_000, force: true });
    assert.match(capturedPrompt, /保持第一人称“我”/);
    assert.match(capturedPrompt, /绝不可把“我”改写成“对方”/);
  } finally {
    storage.close();
  }
});
