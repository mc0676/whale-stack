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

test('4. another member spoke 2 min ago, then owner speaks -> triggers immediately', () => {
  const att = new Attention();
  const r1 = att.observe({
    chatId: 'group:100', userId: '999999', mid: 'm1', text: '群里好热闹',
    now: 1_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r1.triggered, false);

  const r2 = att.observe({
    chatId: 'group:100', userId: '100000001', mid: 'm2', text: '确实',
    now: 1_120_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r2.triggered, true);
  assert.equal(r2.reason, 'attention');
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

test('7. unjoined anchor expires after 3 min unmuted, SQLite bootstraps lastOtherTs, direct owner passes', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, user_id TEXT,
    is_bot INTEGER, message_id TEXT, ts INTEGER
  )`);
  // Non-anchor spoke 2 minutes before now=2_000_000ms (2000s -> 1880s)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '888888', 0, 'old1', 1880);
  // Owner just sent current message (already recorded in storage before observe)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:200', '100000001', 0, 'm_owner', 2000);
  // Sibling bot spoke 10s ago on group:300 (must be ignored by skipUserIds)
  db.prepare('INSERT INTO messages (chat_id, user_id, is_bot, message_id, ts) VALUES (?,?,?,?,?)')
    .run('group:300', '100000099', 0, 'm_bot', 1990);

  const att = new Attention(db);
  // group:200 restarts -> restores lastOtherAt from DB -> triggers immediately!
  const r200 = att.observe({
    chatId: 'group:200', userId: '100000001', mid: 'm_owner', text: 'hello',
    now: 2_000_000, trigger: noTrig, canJoin: true, cfg: baseCfg,
  });
  assert.equal(r200.triggered, true);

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
