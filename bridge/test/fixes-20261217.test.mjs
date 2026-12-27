import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { WhaleBridge, sanitizeOutboundLeak, applyOutboundAtPolicy } from '../src/bridge.mjs';
import { Control } from '../src/control.mjs';
import { fetchRecentMessages } from '../src/fetch-recent.mjs';
import { DayMemory } from '../src/day-memory.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { SceneFacts, sceneOf, sceneProfileOf, sceneDynamicOf, composeTurn } from '../src/turn-context.mjs';
import { cacheInboundImages, pruneMediaCache, mediaCacheStats } from '../src/media-cache.mjs';
import { parseChatIdFromSessionId } from '../adapters/dsh-bridge-context/index.js';

test('handleDownstreamAction suppresses empty outbound after introspect strip and sends synthetic ack', async () => {
  const upstreamSent = [];
  const primarySent = [];
  const audits = [];
  const introspects = [];
  const fakeBridge = {
    cfg: { behavior: { outbound: {}, mood: { enabled: false } } },
    counters: { outboundCleaned: 0 },
    upstream: { readyState: 1, send: (s) => upstreamSent.push(s) },
    primary: { readyState: 1, send: (s) => primarySent.push(JSON.parse(s)) },
    logger: { info() {}, warn() {}, audit: (a) => audits.push(a) },
    storage: { recordIntrospect: (r) => introspects.push(r) },
    now: () => Date.now(),
  };

  await WhaleBridge.prototype.handleDownstreamAction.call(fakeBridge, JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: 200000001, message: '<内省>先潜水观察一下</内省>' },
    echo: 'echo-silent-1',
  }));

  assert.equal(upstreamSent.length, 0);
  assert.equal(primarySent.length, 1);
  assert.deepEqual(primarySent[0], { status: 'ok', retcode: 0, data: { message_id: 0 }, echo: 'echo-silent-1' });
  assert.equal(introspects.length, 1);
  assert.equal(introspects[0].text, '先潜水观察一下');
  assert.equal(audits[0].dropReason, 'silent_introspect');
});

test('ConsoleControl.hasActiveTurn detects active turns and ignores ended or stale turns', () => {
  const now = 1_700_000_000_000;
  const ctrl = {
    running: new Map([['group:100', 'trace-1']]),
    recent: new Map([
      ['trace-1', { chat: 'group:100', at: now - 10_000, ended: false }],
      ['trace-2', { chat: 'group:200', at: now - 10_000, ended: true, endedAt: now - 1000 }],
      ['trace-3', { chat: 'group:300', at: now - 200_000, ended: false }],
    ]),
  };
  assert.equal(Control.prototype.hasActiveTurn.call(ctrl, 'group:100', now), true);
  assert.equal(Control.prototype.hasActiveTurn.call(ctrl, 'group:200', now), false);
  assert.equal(Control.prototype.hasActiveTurn.call(ctrl, 'group:300', now), false);
});

test('DayMemory uses 04:00 CST rollover so 02:30 CST stays in previous day', () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_ALL_QQ = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-rollover-'));
  const memFile = path.join(dir, 'memory.db');
  const storage = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);
  try {
    memDb.exec(`
      CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL, source TEXT, privacy INTEGER DEFAULT 0, retired INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER, UNIQUE(scope, seq));
    `);
    // 2026-12-17 22:00 CST (before midnight) & 2026-12-18 02:30 CST (still before 04:00 rollover) & 04:05 CST (next day)
    const t2200 = Math.floor(Date.parse('2026-12-17T22:00:00+08:00') / 1000);
    const t0230 = Math.floor(Date.parse('2026-12-18T02:30:00+08:00') / 1000);
    const t0405 = Math.floor(Date.parse('2026-12-18T04:05:00+08:00') / 1000);
    const ins = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES ('group', 'group:200000001', '111111', 'A', 0, 0, 1, ?, ?, ?, ?)`
    );
    ins.run('m1', t2200, '十点聊的', '十点聊的');
    ins.run('m2', t0230, '两点半问', '两点半问');
    ins.run('m3', t0405, '四点后问', '四点后问');
    memDb.prepare("INSERT INTO memories(id, content, source, privacy) VALUES (1, '十点聊的', 'chat:group:200000001', 0)").run();
    memDb.prepare("INSERT INTO whale_scoped VALUES (1, 'group:200000001', 1)").run();
    memDb.close();

    const dayMem = new DayMemory(memFile);
    const hits0230 = dayMem.select(storage, { chat_id: 'group:200000001', seq: 2, ts: t0230, user_id: '111111', message_id: 'm2' }, { now: t0230 * 1000 });
    assert.equal(hits0230.length, 1);
    const hits0405 = dayMem.select(storage, { chat_id: 'group:200000001', seq: 3, ts: t0405, user_id: '111111', message_id: 'm3' }, { now: t0405 * 1000 });
    assert.equal(hits0405.length, 0);
    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.WHALE_ALL_QQ = prevAll;
  }
});

test('sanitizeOutboundLeak strips think tags and drops group monologue leaks', () => {
  const leak = sanitizeOutboundLeak('我不确定2311248353是谁，需要查一下', { chatType: 'group' });
  assert.equal(leak.drop, true);
  assert.equal(leak.reason, 'monologue_leak');

  const privLeak = sanitizeOutboundLeak('我不确定2311248353是谁，需要查一下', { chatType: 'private' });
  assert.equal(privLeak.drop, false);

  const onlyThink = sanitizeOutboundLeak('<think>internal planning</think>', { chatType: 'group' });
  assert.equal(onlyThink.drop, true);
  assert.equal(onlyThink.reason, 'empty_after_think_strip');

  const mixed = sanitizeOutboundLeak('<think>plan</think>你好呀', { chatType: 'group' });
  assert.equal(mixed.drop, false);
  assert.equal(mixed.changed, true);
  assert.equal(mixed.message, '你好呀');

  const imgSeg = sanitizeOutboundLeak([
    { type: 'text', data: { text: '<think>secret</think>' } },
    { type: 'image', data: { file: 'a.png' } },
  ], { chatType: 'group' });
  assert.equal(imgSeg.drop, false);
  assert.equal(imgSeg.changed, true);
  assert.equal(imgSeg.message[0].data.text, '');
});

test('fetchRecentMessages supports custom limit, pagination, qq filter, and scope check', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const ins = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    );
    const baseTs = 1797500000;
    for (let i = 1; i <= 5; i++) {
      const uid = i % 2 === 0 ? '100000002' : '111111';
      const bot = i % 2 === 0 ? 1 : 0;
      ins.run('group', 'group:200000001', uid, 'U' + uid, 0, bot, String(100 + i), baseTs + i * 10, `msg-${i}`, `msg-${i}`);
    }
    ins.run('private', 'private:100000001', '100000001', 'Owner', 1, 0, '901', baseTs + 99, 'secret-dm', 'secret-dm');

    const res3 = fetchRecentMessages(storage.db, { chatId: 'group:200000001', limit: 3, botQQ: '100000002' });
    assert.equal(res3.count, 3);
    assert.equal(res3.firstSeq, 3);
    assert.equal(res3.lastSeq, 5);
    assert.match(res3.text, /U111111\(111111\)：msg-3\n100000002\(我\)：msg-4\nU111111\(111111\)：msg-5/);
    assert.doesNotMatch(res3.text, /secret-dm/);

    const page2 = fetchRecentMessages(storage.db, { chatId: 'group:200000001', limit: 2, beforeSeq: res3.firstSeq });
    assert.equal(page2.count, 2);
    assert.equal(page2.firstSeq, 1);
    assert.equal(page2.lastSeq, 2);

    const byQQ = fetchRecentMessages(storage.db, { chatId: 'group:200000001', limit: 10, qq: '111111' });
    assert.equal(byQQ.count, 3);

    assert.throws(() => fetchRecentMessages(storage.db, { chatId: 'invalid-scope' }), /invalid chatId/);
  } finally {
    storage.close();
  }
});

test('DayMemory and ConversationDay support private scope while isolating privacy=1 from groups', () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = '100000001';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-day-'));
  const memFile = path.join(dir, 'memory.db');
  const storage = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);

  try {
    memDb.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY,
        content TEXT NOT NULL,
        kind TEXT DEFAULT 'ephemeral',
        importance TEXT DEFAULT 'normal',
        created_at TEXT,
        source TEXT,
        privacy INTEGER DEFAULT 0,
        retired INTEGER DEFAULT 0,
        is_active INTEGER DEFAULT 1
      );
      CREATE TABLE whale_scoped (
        legacy INTEGER PRIMARY KEY,
        scope TEXT,
        seq INTEGER,
        UNIQUE(scope, seq)
      );
    `);

    const nowSec = Math.floor(Date.now() / 1000);
    const insMsg = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`
    );
    // Group messages: seq 1 public, seq 2 private-flagged
    insMsg.run('group', 'group:200000001', '111111', 'A', 0, 'g1', nowSec - 60, '群公开消息', '群公开消息');
    insMsg.run('group', 'group:200000001', '111111', 'A', 0, 'g2', nowSec - 30, '群涉密消息', '群涉密消息');
    insMsg.run('group', 'group:200000001', '111111', 'A', 0, 'g3', nowSec, '当前群提问', '当前群提问');

    // Private messages: seq 4 private owner, seq 5 current private turn
    insMsg.run('private', 'private:100000001', '100000001', 'Owner', 1, 'p1', nowSec - 60, '私聊今天说过的话', '私聊今天说过的话');
    insMsg.run('private', 'private:100000001', '100000001', 'Owner', 1, 'p2', nowSec, '刚刚私聊问你', '刚刚私聊问你');

    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (1, '群公开消息', 'chat:group:200000001', 0)`).run();
    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (2, '群涉密消息', 'chat:group:200000001', 1)`).run();
    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (3, '私聊今天说过的话', 'chat:private:100000001', 1)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (1, 'group:200000001', 1)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (2, 'group:200000001', 2)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (3, 'private:100000001', 4)`).run();
    memDb.close();

    const dayMem = new DayMemory(memFile);
    const groupHits = dayMem.select(storage, {
      chat_id: 'group:200000001', seq: 3, ts: nowSec, user_id: '111111', message_id: 'g3',
    });
    assert.equal(groupHits.length, 1);
    assert.match(groupHits[0].text, /群公开消息/);

    const privHits = dayMem.select(storage, {
      chat_id: 'private:100000001', seq: 5, ts: nowSec, user_id: '100000001', message_id: 'p2',
    });
    assert.equal(privHits.length, 1);
    assert.match(privHits[0].text, /私聊今天说过的话/);

    const conv = new ConversationDay(storage, { memory: dayMem });
    conv.note('100000002', { chat_type: 'private', chat_id: 'private:100000001', seq: 4, ts: nowSec - 60, message_id: 'p1', user_id: '100000001' }, {});
    const prep = conv.prepare({
      current: { chat_type: 'private', chat_id: 'private:100000001', seq: 5, ts: nowSec, message_id: 'p2', user_id: '100000001', raw_text: '刚刚私聊问你' },
      bot: '100000002',
      sid: 'onebot-private-100000001-test',
      fresh: false,
      reply: '',
      approved: privHits,
      now: nowSec * 1000,
      maxBytes: 640,
      delta: [],
    });
    assert.equal(prep.today.length, 1);
    assert.match(prep.today[0].text, /私聊今天说过的话/);
    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.WHALE_ALL_QQ = prevAll;
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
});

test('SceneFacts and sceneOf expose group roster, owner role, and private peer type', () => {
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_TRUSTED_QQS = '100000001';
  try {
    const facts = new SceneFacts();
    const now = 1_700_000_000_000;
    facts.setGroupMeta('group:200000001', {
      name: '鲸鱼测试群',
      ownerQQ: '100001',
      adminQQs: ['100000001', '100002', '100001'],
      ownerRole: '管理员',
    }, now);
    const profiles = facts.profiles('group:200000001', {}, now + 1000);
    const grp = sceneOf({
      chatId: 'group:200000001',
      actor: '100000001',
      botQQ: '100000002',
      relation: { targets: ['100000002'], reply: '' },
      profile: profiles['group:200000001'],
    });
    assert.match(grp, /鲸鱼测试群/);
    assert.match(grp, /群主 100001/);
    assert.match(grp, /管理 100000001\/100002/);
    assert.match(grp, /开发者身份 管理员/);
    assert.match(grp, /发言 100000001\(开发者\)/);

    const privOwner = sceneOf({
      chatId: 'private:100000001',
      actor: '100000001',
      botQQ: '100000002',
      relation: { targets: [], reply: '' },
    });
    assert.match(privOwner, /^私聊·开发者/);

    const privFriend = sceneOf({
      chatId: 'private:999888777',
      actor: '999888777',
      botQQ: '100000002',
      relation: { targets: [], reply: '' },
    });
    assert.match(privFriend, /^私聊·好友/);
  } finally {
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
});

test('applyOutboundAtPolicy converts group @ mentions and enforces 3-minute per-group cooldown', () => {
  const lastAtMap = new Map();
  const base = { chatType: 'group', chatId: 'group:200000001', botQQ: '100000002', lastAtMap, cooldownMs: 180_000 };

  // First [[at:QQ]] converts to real OneBot at segment
  const r1 = applyOutboundAtPolicy('[[at:123456]] 你好呀', { ...base, now: 1_000_000 });
  assert.equal(r1.throttled, false);
  assert.equal(r1.atCount, 1);
  assert.deepEqual(r1.message, [
    { type: 'at', data: { qq: '123456' } },
    { type: 'text', data: { text: ' 你好呀' } },
  ]);

  // Second @ in the same group within 180s strips at segment while keeping clean text
  const r2 = applyOutboundAtPolicy([{ type: 'text', data: { text: '@654321 别急' } }], { ...base, now: 1_060_000 });
  assert.equal(r2.changed, true);
  assert.equal(r2.throttled, true);
  assert.equal(r2.atCount, 0);
  assert.deepEqual(r2.message, [{ type: 'text', data: { text: '别急' } }]);

  // Different group is not throttled
  const r3 = applyOutboundAtPolicy('[[at:654321]] 收到', { ...base, chatId: 'group:200000002', now: 1_060_000 });
  assert.equal(r3.throttled, false);
  assert.equal(r3.atCount, 1);

  // Same group after 180s is allowed again
  const r4 = applyOutboundAtPolicy('@123456 我回来啦', { ...base, now: 1_181_000 });
  assert.equal(r4.throttled, false);
  assert.equal(r4.atCount, 1);
  assert.deepEqual(r4.message, [
    { type: 'at', data: { qq: '123456' } },
    { type: 'text', data: { text: ' 我回来啦' } },
  ]);

  // Email-like text and private chats are ignored
  const email = applyOutboundAtPolicy('联系 test@123456 看看', { ...base, now: 1_400_000 });
  assert.equal(email.changed, false);
  assert.equal(email.atCount, 0);

  const priv = applyOutboundAtPolicy('[[at:123456]] 私聊测试', { ...base, chatType: 'private', chatId: 'private:123456', now: 1_400_000 });
  assert.equal(priv.changed, false);
  assert.equal(priv.atCount, 0);
});

test('ConversationDay retains recent group delta and formats nick(QQ) dayText while composeTurn splits sceneProfile', () => {
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_TRUSTED_QQS = '100000001';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ctx-opt-'));
  const memFile = path.join(dir, 'memory.db');
  const storage = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);
  try {
    memDb.exec(`
      CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL, kind TEXT DEFAULT 'ephemeral', importance TEXT DEFAULT 'normal', created_at TEXT, source TEXT, privacy INTEGER DEFAULT 0, retired INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER, UNIQUE(scope, seq));
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    const ins = storage.db.prepare(
      `INSERT INTO messages(chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
       VALUES ('group', 'group:200000001', ?, ?, 0, 0, ?, ?, ?, ?, ?)`
    );
    ins.run('100000001', '测试主人', 1, 'm1', nowSec - 120, '红石电路先测一遍', '红石电路先测一遍');
    ins.run('100000004', '群友乙', 0, 'm2', nowSec - 40, '这波我看行', '这波我看行');
    ins.run('100000003', '群友甲', 1, 'm3', nowSec, '红石电路刚才怎么了', '红石电路刚才怎么了');
    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (1, '红石电路先测一遍', 'chat:group:200000001', 0)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (1, 'group:200000001', 1)`).run();
    memDb.close();

    const dayMem = new DayMemory(memFile);
    const conv = new ConversationDay(storage, { memory: dayMem });
    conv.note('100000002', { chat_type: 'group', chat_id: 'group:200000001', seq: 1, ts: nowSec - 120, message_id: 'm1', user_id: '100000001' }, { targets: ['100000002'] });
    const current = { chat_type: 'group', chat_id: 'group:200000001', seq: 3, ts: nowSec, message_id: 'm3', user_id: '100000003', raw_text: '红石电路刚才怎么了' };
    const delta = [
      { seq: 1, ts: nowSec - 120, userId: '100000001', nick: '测试主人', isBot: false, messageId: 'm1', text: '红石电路先测一遍' },
      { seq: 2, ts: nowSec - 40, userId: '100000004', nick: '群友乙', isBot: false, messageId: 'm2', text: '这波我看行' },
    ];
    const approved = dayMem.select(storage, current, { now: nowSec * 1000, candidatesOnly: true, maxBytes: 1000 });
    const prep = conv.prepare({
      current, bot: '100000002', sid: 'onebot-group-200000001-s1',
      fresh: true, reply: '', approved, now: nowSec * 1000, maxBytes: 1000, delta,
    });
    assert.equal(prep.today.length, 1);
    assert.match(prep.today[0].text, /测试主人\(100000001\)/);
    assert.equal(prep.delta.length, 1);
    assert.equal(prep.delta[0].messageId, 'm2');

    const sections = composeTurn({ chatId: 'group:200000001', mid: 'm3', deltaMessages: prep.delta, annotations: { triggerReason: 'keyword:红石' } }, {
      current, today: prep.today, botQQ: '100000002',
      profiles: { 'group:200000001': { name: '测试大群', ownerQQ: '100001', adminQQs: ['100000001'], ownerRole: '管理员' } },
    });
    assert.match(sections.sceneProfile, /^本群档案：测试大群 · 群主 100001/);
    assert.doesNotMatch(sections.annotationText, /本群档案|测试大群|群主 100001/);
    assert.match(sections.annotationText, /发言 100000003/);
    assert.match(sections.background, /\[群聊背景\]\n群友乙\(100000004\)：这波我看行/);
    assert.match(sections.dayText, /^\[今日回顾\]/);
    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
});

test('group sender title persists through storage and formats [头衔]昵称(QQ) across recent, background, and dayText', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-title-'));
  const memFile = path.join(dir, 'memory.db');
  const storage = new GatewayStorage(':memory:');
  const memDb = new DatabaseSync(memFile);
  try {
    memDb.exec(`
      CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL, kind TEXT DEFAULT 'ephemeral', importance TEXT DEFAULT 'normal', created_at TEXT, source TEXT, privacy INTEGER DEFAULT 0, retired INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
      CREATE TABLE whale_scoped (legacy INTEGER PRIMARY KEY, scope TEXT, seq INTEGER, UNIQUE(scope, seq));
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: '100000004', nick: '群友乙', title: '摸鱼王',
      isAdmin: false, isBot: false, triggered: true, messageId: 't1', ts: nowSec - 90, textSummary: '头衔测试第一条', rawText: '头衔测试第一条',
    });
    storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: '100000005', nick: '群友丙', title: '',
      isAdmin: false, isBot: false, triggered: false, messageId: 't2', ts: nowSec - 30, textSummary: '无头衔第二条', rawText: '无头衔第二条',
    });
    storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: '100000001', nick: '测试主人', title: '船长',
      isAdmin: true, isBot: false, triggered: true, messageId: 't3', ts: nowSec, textSummary: '当前头衔问题', rawText: '当前头衔问题',
    });
    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (1, '头衔测试第一条', 'chat:group:200000001', 0)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (1, 'group:200000001', 1)`).run();
    memDb.close();

    const recent = fetchRecentMessages(storage.db, {
      chatId: 'group:200000001', limit: 5, botQQ: '100000002', groupName: '测试大群',
    });
    assert.match(recent.text, /^\[近期聊天记录\] 测试大群\(group:200000001\)/);
    assert.match(recent.text, /\[摸鱼王\]群友乙\(100000004\)：头衔测试第一条/);
    assert.match(recent.text, /群友丙\(100000005\)：无头衔第二条/);
    assert.match(recent.text, /\[船长\]测试主人\(100000001\)：当前头衔问题/);

    const dayMem = new DayMemory(memFile);
    const conv = new ConversationDay(storage, { memory: dayMem });
    conv.note('100000002', { chat_type: 'group', chat_id: 'group:200000001', seq: 1, ts: nowSec - 90, message_id: 't1', user_id: '100000004' }, { targets: ['100000002'] });
    const current = { chat_type: 'group', chat_id: 'group:200000001', seq: 3, ts: nowSec, message_id: 't3', user_id: '100000001', raw_text: '当前头衔问题' };
    const ctx = storage.getTurnContext({ chatId: 'group:200000001', mid: 't3', consume: false });
    const approved = dayMem.select(storage, current, { now: nowSec * 1000, candidatesOnly: true, maxBytes: 1000 });
    const prep = conv.prepare({
      current, bot: '100000002', sid: 'onebot-group-200000001-title', fresh: true, reply: '', approved, now: nowSec * 1000, maxBytes: 1000, delta: ctx.deltaMessages,
    });
    assert.match(prep.today[0].text, /\[摸鱼王\]群友乙\(100000004\)/);
    const sections = composeTurn({ chatId: 'group:200000001', mid: 't3', deltaMessages: prep.delta }, {
      current, today: prep.today, botQQ: '100000002',
      profiles: { 'group:200000001': { name: '测试大群' } },
    });
    assert.match(sections.background, /群友丙\(100000005\)：无头衔第二条/);
    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Control accepts permission aliases in drafts without applying them', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const control = new Control({
      storage, runtimePaths: {}, mood: {},
      cfg: { storage: { dbPath: ':memory:' }, behavior: { commands: { prefix: '鲸' } } },
    });
    control.readCard = () => '测试配置';
    const { version: base, original, config } = control.edit('config', {});
    const draft = (aliases) => control.edit('draft', {
      base, original, config: { ...config, aliases },
    });
    assert.ok(draft({ 全权: 'full', 收权: 'sandbox', 全权关: 'sandbox' }).id);
    assert.throws(() => draft({ 全权: 'unknown' }));
    assert.deepEqual(control.config.aliases, {});
  } finally {
    storage.close();
  }
});

test('Control persists turn injection bodies across restarts and marks reloaded turns ended', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ctrl-persist-'));
  const dbPath = path.join(dir, 'gw.db');
  const fakeBridge = (storage) => ({
    storage,
    runtimePaths: { personaPath: path.join(dir, 'persona.md') },
    cfg: { storage: { dbPath }, behavior: { scenes: {}, trigger: {}, commands: {} } },
    mood: { defs: {}, get: () => ({ value: 50 }), getScope: () => ({}) },
  });
  const s1 = new GatewayStorage(dbPath);
  try {
    const c1 = new Control(fakeBridge(s1));
    c1.start('group:200000001', 'mid-1', 'trace-1', {
      sceneProfile: '本群档案：测试大群',
      annotationText: '群聊 · 发言 100000001',
      direct: '',
      background: '[群聊背景]\n测试主人(100000001)：嗨',
      dayText: '',
    }, 'sid-1', 'at', '100000001');
    c1.adopt({ traceId: 'trace-1', chatId: 'group:200000001', mid: 'mid-1', moodText: '[心情] 平静' });
    c1.result({ trace: 'trace-1', chatId: 'group:200000001', ts: Date.now() }, 'reply-1', true);
    assert.equal(c1.hasActiveTurn('group:200000001'), true);
    s1.close();

    const s2 = new GatewayStorage(dbPath);
    try {
      const c2 = new Control(fakeBridge(s2));
      const restored = c2.recent.get('trace-1');
      assert.ok(restored);
      assert.equal(restored.sections.sceneProfile, '本群档案：测试大群');
      assert.equal(restored.mood, '[心情] 平静');
      assert.equal(restored.status, '已回复');
      assert.equal(restored.ended, true);
      assert.equal(c2.hasActiveTurn('group:200000001'), false);
    } finally {
      s2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media-cache saves images to local folder, surfaces paths in fetchRecentMessages, and prunes cleanly keeping summaries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-media-'));
  const mediaDir = path.join(dir, 'media');
  const storage = new GatewayStorage(':memory:');
  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const fakeFetch = async (url) => ({
      ok: true,
      arrayBuffer: async () => (url.includes('img1') ? pngBytes : jpgBytes),
    });

    const nowSec = Math.floor(Date.now() / 1000);
    storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: '100000004', nick: '群友乙', title: '',
      isAdmin: false, isBot: false, triggered: true, messageId: 'm1', ts: nowSec - 10, textSummary: '[图片]', rawText: '[图片]',
    });
    storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: '100000001', nick: '测试主人', title: '',
      isAdmin: true, isBot: false, triggered: true, messageId: 'm2', ts: nowSec, textSummary: '[图片]', rawText: '[图片]',
    });

    const r1 = await cacheInboundImages({
      db: storage.db, mediaDir, chatId: 'group:200000001', messageId: 'm1', seq: 1, ts: nowSec - 10,
      segments: [{ type: 'image', data: { url: 'https://example.com/img1', summary: '[蓝色小鲸鱼截图]' } }],
      fetchFn: fakeFetch,
    });
    const r2 = await cacheInboundImages({
      db: storage.db, mediaDir, chatId: 'group:200000001', messageId: 'm2', seq: 2, ts: nowSec,
      segments: [{ type: 'image', data: { url: 'https://example.com/img2', summary: '[报错日志]' } }],
      fetchFn: fakeFetch,
    });
    assert.ok(r1[0].localPath.endsWith('.png'));
    assert.ok(r2[0].localPath.endsWith('.jpg'));
    assert.ok(fs.existsSync(r1[0].localPath));

    const recentLive = fetchRecentMessages(storage.db, { chatId: 'group:200000001', limit: 5 });
    assert.match(recentLive.text, /\[图:\[蓝色小鲸鱼截图\]\|.*m1_0\.png\]/);

    // Age m1 past 8 days so prune deletes m1_0.png while keeping m2_0.jpg and preserving m1 summary
    const oldTime = (Date.now() - 8 * 86_400_000) / 1000;
    fs.utimesSync(r1[0].localPath, oldTime, oldTime);
    const pruned = pruneMediaCache(storage.db, mediaDir, { maxAgeDays: 7, maxBytes: 100_000 });
    assert.equal(pruned.deletedFiles, 1);
    assert.equal(fs.existsSync(r1[0].localPath), false);
    assert.equal(fs.existsSync(r2[0].localPath), true);

    const stats = mediaCacheStats(storage.db, mediaDir);
    assert.equal(stats.fileCount, 1);
    assert.equal(stats.dbTotalRefs, 2);
    assert.equal(stats.dbLiveRefs, 1);

    const recentAfterPrune = fetchRecentMessages(storage.db, { chatId: 'group:200000001', limit: 5 });
    assert.match(recentAfterPrune.text, /\[图:\[蓝色小鲸鱼截图\]\]/);
    assert.match(recentAfterPrune.text, /\[图:\[报错日志\]\|.*m2_0\.jpg\]/);
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bilibili unified channel supports session mapping, scenes, and fetchRecentMessages', () => {
  assert.equal(parseChatIdFromSessionId('bili-whale-chat'), 'bili:owner');
  assert.equal(parseChatIdFromSessionId('bili-whale-peer-90000001'), 'bili:peer:90000001');
  assert.equal(parseChatIdFromSessionId('bili-whale-public-s1'), 'bili:public');
  assert.equal(parseChatIdFromSessionId('bili-whale-night'), 'bili:live');

  assert.equal(sceneProfileOf({ chatId: 'bili:owner' }), 'B站档案：开发者私信');
  assert.equal(sceneProfileOf({ chatId: 'bili:peer:12345' }), 'B站档案：访客私信 12345');
  assert.equal(sceneProfileOf({ chatId: 'bili:live' }), 'B站档案：直播间');
  assert.match(sceneDynamicOf({ chatId: 'bili:owner', actor: '90000001' }), /^B站私信·开发者 · UID 90000001/);

  const storage = new GatewayStorage(':memory:');
  try {
    storage.recordMessage({
      chatType: 'bili', chatId: 'bili:owner', userId: '90000001', nick: '测试主人', title: '',
      isAdmin: true, isBot: false, triggered: true, messageId: 'bm1', ts: 1797500000, textSummary: '在B站私信你啦', rawText: '在B站私信你啦',
    });
    const recent = fetchRecentMessages(storage.db, { chatId: 'bili:owner', limit: 5 });
    assert.equal(recent.count, 1);
    assert.match(recent.text, /测试主人\(90000001\)：在B站私信你啦/);
  } finally {
    storage.close();
  }
});
