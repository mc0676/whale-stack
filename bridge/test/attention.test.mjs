import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Attention } from '../src/attention.mjs';

const baseCfg = {
  enabled: true,
  shadow: false,
  anchorQQs: ['100000001'],
  skipUserIds: ['100000099'],
  topics: ['红石', 'minecraft'],
  hourlyLimit: 4,
  cooldownMs: 1000,
  anchorWindowMs: 180_000,
};

const noTrig = { triggered: false, explicitMention: false, randomPoke: false, flags: [] };

test('1. quiet group + owner speaks once opens waiting anchor without triggering', () => {
  const att = new Attention();
  const res = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm1', text: '大家好',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(res.triggered, false);
  const st = att.groups.get('group:100');
  assert.equal(st.focus?.topic, 'anchor');
  assert.equal(st.focus?.joined, false);
});

test('2. quiet group + owner speaks twice (even with topic keyword) still does not self-trigger', () => {
  const att = new Attention();
  att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm1', text: '红石真好玩',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  const res2 = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm2', text: 'minecraft 也好玩',
    now: 1_030_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(res2.triggered, false);
});

test('3. owner speaks in quiet group, then another member replies within 3 min -> triggers attention', () => {
  const att = new Attention();
  const r1 = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm1', text: '今晚打游戏吗',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r1.triggered, false);

  const r2 = att.observe({
    chatId: 'group:100', userId: '999999', mid: 'm2', text: '可以啊来',
    now: 1_120_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r2.triggered, true);
  assert.equal(r2.reason, 'attention');
  assert.deepEqual(r2.flags, ['attention']);
});

test('4. 1-2 prior other msgs wait; 3 prior other msgs trigger immediately and consume count', () => {
  const att = new Attention();
  att.observe({
    chatId: 'group:100', userId: '999999', mid: 'm1', text: '群里好热闹',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  att.observe({
    chatId: 'group:100', userId: '999998', mid: 'm2', text: '确实',
    now: 1_030_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  // Only 2 prior non-owner messages -> owner opens waiting anchor, does NOT trigger immediately
  const rWait = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm3', text: '我也来看看',
    now: 1_060_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(rWait.triggered, false);
  assert.equal(att.groups.get('group:100').lastDecision.otherCount, 2);
  assert.equal(att.groups.get('group:100').focus?.topic, 'anchor');

  // Fresh group with 3 prior non-owner messages within 3 min -> triggers immediately
  att.observe({
    chatId: 'group:101', userId: '999999', mid: 'n1', text: '一',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  att.observe({
    chatId: 'group:101', userId: '999998', mid: 'n2', text: '二',
    now: 1_020_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  att.observe({
    chatId: 'group:101', userId: '999997', mid: 'n3', text: '三',
    now: 1_040_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  const rGo = att.observe({
    chatId: 'group:101', userId: '100000001', mid: 'n4', text: '确实',
    now: 1_120_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(rGo.triggered, true);
  assert.equal(rGo.reason, 'attention');
  assert.equal(att.groups.get('group:101').lastDecision.otherCount, 3);
  assert.equal(att.groups.get('group:101').otherRecent.length, 0);

  // Follow-up owner message without new non-owner chatter does not re-trigger (even after idle expiry)
  const rFollow = att.observe({
    chatId: 'group:101', userId: '100000001', mid: 'n5', text: '再说一句',
    now: 1_122_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(rFollow.triggered, false);
});

test('5. another member spoke 4 min ago (> 3 min), owner speaks -> waits instead of immediate trigger', () => {
  const att = new Attention();
  att.observe({
    chatId: 'group:100', userId: '999999', mid: 'm1', text: '早啊',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  const r2 = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm2', text: '早',
    now: 1_240_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r2.triggered, false);
  assert.equal(att.groups.get('group:100').focus?.topic, 'anchor');
});

test('6. sibling bot (wakeSkipped: true) does not count as real group member activity', () => {
  const att = new Attention();
  const botSkipTrig = { ...noTrig, wakeSkipped: true };
  att.observe({
    chatId: 'group:100', userId: '100000099', mid: 'b1', text: 'bot说话',
    now: 1_000_000, trigger: botSkipTrig, canJoin: true, cfg: baseCfg,
  });
  const rOwner = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm2', text: '测试',
    now: 1_010_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(rOwner.triggered, false);

  att.observe({
    chatId: 'group:100', userId: '100000099', mid: 'b2', text: 'bot又说话',
    now: 1_020_000, trigger: botSkipTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(att.groups.get('group:100').focus?.joined, false);
});

test('7. unjoined anchor expires after 3 min unmuted, SQLite bootstraps recentOtherTs (>=3), direct owner passes', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, user_id TEXT,
    is_bot INTEGER, message_id TEXT, ts INTEGER
  )`);
  // group:200 has 3 non-anchor messages within 3 min before now=2_000_000ms (2000s)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '888888', 0, 'old1', 1880);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '888889', 0, 'old2', 1920);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '888888', 0, 'old3', 1960);
  // Owner just sent current message (already recorded in storage before observe)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '100000001', 0, 'm_owner', 2000);
  // group:201 has only 2 non-anchor messages within 3 min -> must NOT trigger immediately
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:201', '888888', 0, 'few1', 1910);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:201', '888889', 0, 'few2', 1950);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:201', '100000001', 0, 'm_owner_few', 2000);
  // Sibling bot spoke 3 times on group:300 (must be ignored by skipUserIds)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:300', '100000099', 0, 'm_bot1', 1970);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:300', '100000099', 0, 'm_bot2', 1980);
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:300', '100000099', 0, 'm_bot3', 1990);

  const att = new Attention(db);
  // group:200 restarts -> restores 3 recent others from DB -> triggers immediately!
  const r200 = att.observe({
    chatId: 'group:200', userId: '100000001', mid: 'm_owner', text: 'hello',
    now: 2_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r200.triggered, true);

  // group:201 only has 2 recent others -> owner does NOT trigger immediately
  const r201 = att.observe({
    chatId: 'group:201', userId: '100000001', mid: 'm_owner_few', text: 'hello',
    now: 2_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r201.triggered, false);

  // group:300 only had sibling bot -> owner does NOT trigger
  const r300 = att.observe({
    chatId: 'group:300', userId: '100000001', mid: 'm_owner2', text: 'hello',
    now: 2_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r300.triggered, false);

  // After > 3 min expiry with no follow-up, anchor is NOT muted
  const r300Later = att.observe({
    chatId: 'group:300', userId: '100000001', mid: 'm_owner3', text: 'again',
    now: 2_200_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r300Later.triggered, false);
  assert.equal(att.groups.get('group:300').muted.has('anchor'), false);
  assert.equal(att.groups.get('group:300').focus?.topic, 'anchor');

  // Direct @ / keyword from owner still passes through immediately
  const directTrig = { triggered: true, explicitMention: true, randomPoke: false, reason: 'at', flags: [] };
  const rDirect = att.observe({
    chatId: 'group:300', userId: '100000001', mid: 'm_direct', text: '@Bot',
    now: 2_210_000, trigger: directTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(rDirect.triggered, true);
  assert.equal(rDirect.reason, 'at');
  db.close();
});

test('8. mood input records observation hints without altering attention triggering', () => {
  const att = new Attention();
  const r1 = att.observe({
    chatId: 'group:300', userId: '999999', mid: 'a1', text: '红石电路',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
    mood: { fatigue: 70, burnout: 0, gloomy: 15, curiosity: 50, excited: 10 },
  });
  assert.equal(r1.triggered, false);
  assert.equal(att.groups.get('group:300').lastDecision.moodHint, 'tighten');
  assert.equal(att.groups.get('group:300').lastDecision.moodFactor, 'fatigue');

  const r2 = att.observe({
    chatId: 'group:300', userId: '888888', mid: 'a2', text: '红石真有趣',
    now: 1_010_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
    mood: { fatigue: 70, burnout: 0, gloomy: 15, curiosity: 50, excited: 10 },
  });
  assert.equal(r2.triggered, true);
  assert.equal(att.groups.get('group:300').lastDecision.moodHint, 'tighten');

  att.observe({
    chatId: 'group:301', userId: '999999', mid: 'b1', text: '普通消息',
    now: 1_020_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
    mood: { fatigue: 20, burnout: 0, gloomy: 15, curiosity: 72, excited: 10 },
  });
  assert.equal(att.groups.get('group:301').lastDecision.moodHint, 'relax');
  assert.equal(att.groups.get('group:301').lastDecision.moodFactor, 'curiosity');
});
