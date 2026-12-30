import test from 'node:test';
import assert from 'node:assert/strict';

import { GatewayStorage } from '../src/storage.mjs';
import { DayDigest, dayKeyOf } from '../src/day-digest.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';

const OWNER_QQ = '111222333';
const ADMIN2_QQ = '222333444';
const ADMIN3_QQ = '333444555';
const BOT_QQ = '999888777';
const OWNER_CHAT = `private:${OWNER_QQ}`;
const ADMIN2_CHAT = `private:${ADMIN2_QQ}`;
const ADMIN3_CHAT = `private:${ADMIN3_QQ}`;
const GROUP_CHAT = 'group:200000001';
const WIN_A = `onebot-private-${OWNER_QQ}-A`;
const WIN_B = `onebot-private-${OWNER_QQ}-B`;

function withOwnerEnv(owners, fn) {
  const keys = ['WHALE_OWNER_QQ', 'WHALE_OWNER_QQS', 'WHALE_TRUSTED_QQS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.WHALE_OWNER_QQ = owners[0];
  process.env.WHALE_OWNER_QQS = owners.join(',');
  process.env.WHALE_TRUSTED_QQS = owners.join(',');
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('D9: secondary admins are isolated from primary owner domain and each other in DayDigest', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const digest = new DayDigest(storage);
    const now = Date.parse('2026-12-29T18:00:00+08:00');
    const dk = dayKeyOf(Math.floor(now / 1000));
    const owners = [OWNER_QQ, ADMIN2_QQ, ADMIN3_QQ];

    digest.upsertDigest({
      dayKey: dk, chatId: 'bili:owner', chatType: 'bili', label: 'PrimaryBili',
      summary: 'PRIMARY_BILI_SECRET', publicSummary: 'PRIMARY_BILI_PUB',
      lastSeq: 1, msgCount: 1, updatedAt: now,
    });
    digest.upsertDigest({
      dayKey: dk, chatId: OWNER_CHAT, chatType: 'private', label: 'PrimaryQQ',
      summary: 'PRIMARY_QQ_SECRET', publicSummary: 'PRIMARY_QQ_PUB',
      lastSeq: 2, msgCount: 1, updatedAt: now,
    });
    digest.upsertDigest({
      dayKey: dk, chatId: ADMIN2_CHAT, chatType: 'private', label: 'Admin2',
      summary: 'ADMIN2_PRIVATE_SECRET', publicSummary: 'ADMIN2_PRIVATE_PUB',
      lastSeq: 3, msgCount: 1, updatedAt: now,
    });
    digest.upsertDigest({
      dayKey: dk, chatId: ADMIN3_CHAT, chatType: 'private', label: 'Admin3',
      summary: 'ADMIN3_PRIVATE_SECRET', publicSummary: 'ADMIN3_PRIVATE_PUB',
      lastSeq: 4, msgCount: 1, updatedAt: now,
    });
    digest.upsertDigest({
      dayKey: dk - 1, chatId: 'bili:owner', chatType: 'bili', label: 'PrimaryBiliYday',
      summary: 'PRIMARY_BILI_YESTERDAY', publicSummary: '',
      lastSeq: 1, msgCount: 1, updatedAt: now - 86400_000,
    });

    digest.applyLoops('bili:owner', { newLoops: ['PRIMARY_BILI_LOOP'] }, now);
    digest.applyLoops(OWNER_CHAT, { newLoops: ['PRIMARY_QQ_LOOP'] }, now);
    digest.applyLoops(ADMIN2_CHAT, { newLoops: ['ADMIN2_LOOP'] }, now);

    // Secondary admin2 must not see owner domain or admin3 (not even publicSummary or yesterday)
    const admin2Res = digest.selectForTurn({
      chatId: ADMIN2_CHAT,
      sid: `onebot-private-${ADMIN2_QQ}-s1`,
      fresh: true,
      now,
      ownerQQs: owners,
      maxBytes: 2400,
    });
    for (const forbidden of [
      'PRIMARY_BILI_SECRET', 'PRIMARY_BILI_PUB', 'PRIMARY_BILI_YESTERDAY', 'PRIMARY_BILI_LOOP',
      'PRIMARY_QQ_SECRET', 'PRIMARY_QQ_PUB', 'PRIMARY_QQ_LOOP',
      'ADMIN3_PRIVATE_SECRET', 'ADMIN3_PRIVATE_PUB',
    ]) {
      assert.equal(admin2Res.text.includes(forbidden), false, `admin2 leaked ${forbidden}`);
    }
    assert.ok(admin2Res.text.includes('ADMIN2_PRIVATE_SECRET'), 'admin2 should still see own digest');
    assert.ok(admin2Res.text.includes('ADMIN2_LOOP'), 'admin2 should still see own open_loop');

    // Positive control: primary owner from bili:owner sees own domain digest & loops, not admin2 loop
    const biliRes = digest.selectForTurn({
      chatId: 'bili:owner',
      sid: 'bili-whale-chat-w1',
      fresh: true,
      now,
      ownerQQs: owners,
      maxBytes: 2400,
    });
    assert.ok(biliRes.text.includes('PRIMARY_BILI_SECRET'));
    assert.ok(biliRes.text.includes('PRIMARY_QQ_SECRET'));
    assert.ok(biliRes.text.includes('PRIMARY_BILI_YESTERDAY'));
    assert.ok(biliRes.text.includes('PRIMARY_BILI_LOOP') || biliRes.text.includes('PRIMARY_QQ_LOOP'));
    assert.equal(biliRes.text.includes('ADMIN2_LOOP'), false, 'primary bili:owner leaked secondary admin loop');

    // Positive control: primary owner from private:<primary> sees bili:owner & own loops, not admin2 loop
    const ownerRes = digest.selectForTurn({
      chatId: OWNER_CHAT,
      sid: WIN_A,
      fresh: true,
      now,
      ownerQQs: owners,
      maxBytes: 2400,
    });
    assert.ok(ownerRes.text.includes('PRIMARY_QQ_SECRET'));
    assert.ok(ownerRes.text.includes('PRIMARY_BILI_SECRET'));
    assert.ok(ownerRes.text.includes('PRIMARY_BILI_LOOP') || ownerRes.text.includes('PRIMARY_QQ_LOOP'));
    assert.equal(ownerRes.text.includes('ADMIN2_LOOP'), false, 'primary private leaked secondary admin loop');
  } finally {
    storage.close();
  }
});

test('D9: legacy ConversationDay.prepare path isolates secondary admin from bili:owner', () => {
  const owners = [OWNER_QQ, ADMIN2_QQ];
  withOwnerEnv(owners, () => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      let ts = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);
      const add = ({ chatType, chatId, userId, mid, text, isBot = false, sid }) => {
        const rec = storage.recordMessage({
          chatType, chatId, userId, nick: 'U', isAdmin: !isBot, isBot, triggered: !isBot,
          messageId: mid, ts: ts++, textSummary: text, rawText: text,
        });
        const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
        conv.note(BOT_QQ, row, {}, isBot, { ownerQQs: owners, sid });
        return row;
      };

      add({ chatType: 'bili', chatId: 'bili:owner', userId: OWNER_QQ, mid: 'bili-secret-1', text: 'BILI_LEGACY_SECRET', sid: 'bili-whale-chat-1' });
      add({ chatType: 'private', chatId: OWNER_CHAT, userId: OWNER_QQ, mid: 'owner-secret-1', text: 'OWNER_LEGACY_SECRET', sid: WIN_A });
      add({ chatType: 'private', chatId: ADMIN2_CHAT, userId: ADMIN2_QQ, mid: 'admin2-own-1', text: 'ADMIN2_OWN_MSG', sid: `onebot-private-${ADMIN2_QQ}-s1` });

      // Foreign/subagent sid forces windowSync.prepare() to return null -> legacy fallback path
      const ask = add({ chatType: 'private', chatId: ADMIN2_CHAT, userId: ADMIN2_QQ, mid: 'admin2-ask-1', text: 'ADMIN2_ASK', sid: `onebot-private-${ADMIN2_QQ}-subagent-1` });
      const prep = conv.prepare({
        current: ask,
        bot: BOT_QQ,
        sid: `onebot-private-${ADMIN2_QQ}-subagent-1`,
        fresh: true,
        ownerQQs: owners,
        now: ts * 1000,
        maxBytes: 4096,
      });
      const joined = prep.today.map((x) => x.text).join('\n');
      assert.equal(joined.includes('BILI_LEGACY_SECRET'), false, 'secondary admin legacy path leaked bili:owner');
      assert.equal(joined.includes('OWNER_LEGACY_SECRET'), false, 'secondary admin legacy path leaked primary owner private');
      assert.ok(joined.includes('ADMIN2_OWN_MSG'), 'secondary admin legacy path should keep own private row');
    } finally {
      storage.close();
    }
  });
});

test('D12: revokeEvidence-only blocks group participation leak while control passes, and revokeMessage deletes participation', () => {
  withOwnerEnv([OWNER_QQ], () => {
    const storage = new GatewayStorage(':memory:');
    try {
      const conv = new ConversationDay(storage);
      let ts = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000);
      const add = ({ chatType = 'private', chatId = OWNER_CHAT, userId = OWNER_QQ, mid, text, targets = [] }) => {
        const rec = storage.recordMessage({
          chatType, chatId, userId, nick: 'U', isAdmin: userId === OWNER_QQ, isBot: false, triggered: true,
          messageId: mid, ts: ts++, textSummary: text, rawText: text,
        });
        const row = storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
        conv.note(BOT_QQ, row, { targets }, false, { ownerQQs: [OWNER_QQ], sid: WIN_A });
        return row;
      };

      const revokedGrp = add({
        chatType: 'group', chatId: GROUP_CHAT, userId: OWNER_QQ,
        mid: '9001001', text: '群里聊到 ALPHA_KEYWORD REVOKED_ONLY_PAYLOAD', targets: [BOT_QQ],
      });
      const keptGrp = add({
        chatType: 'group', chatId: GROUP_CHAT, userId: OWNER_QQ,
        mid: '9001002', text: '群里聊到 ALPHA_KEYWORD KEPT_CONTROL_PAYLOAD', targets: [BOT_QQ],
      });
      const explicitRev = add({
        chatType: 'group', chatId: GROUP_CHAT, userId: OWNER_QQ,
        mid: '9001003', text: '群里聊到 ALPHA_KEYWORD EXPLICIT_REVOKED_PAYLOAD', targets: [BOT_QQ],
      });
      const revPriv = add({
        chatType: 'private', chatId: OWNER_CHAT, userId: OWNER_QQ,
        mid: '9001004', text: 'PRIVATE_REVOKED_PAYLOAD',
      });

      // Only revokeEvidence (mirrors bridge.mjs notice handler; requires numeric QQ mid)
      storage.revokeEvidence(GROUP_CHAT, '9001001');
      // Full revokeMessage
      const removedGrp = conv.revokeMessage(GROUP_CHAT, '9001003');
      const removedPriv = conv.revokeMessage(OWNER_CHAT, '9001004');
      assert.ok(removedGrp >= 1, 'revokeMessage should remove group rows');
      assert.ok(removedPriv >= 1, 'revokeMessage should remove private rows');

      const partExplicit = storage.db.prepare('SELECT 1 FROM whale_participation WHERE chat=? AND seq=?').get(GROUP_CHAT, explicitRev.seq);
      const tgtExplicit = storage.db.prepare('SELECT 1 FROM whale_day_targets WHERE chat=? AND seq=?').get(GROUP_CHAT, explicitRev.seq);
      const partPriv = storage.db.prepare('SELECT 1 FROM whale_participation WHERE chat=? AND seq=?').get(OWNER_CHAT, revPriv.seq);
      const revRow = storage.db.prepare('SELECT 1 FROM whale_revoked WHERE scope=? AND mid=?').get(OWNER_CHAT, '9001004');
      assert.equal(partExplicit, undefined, 'whale_participation row must be deleted for revoked group message');
      assert.equal(tgtExplicit, undefined, 'whale_day_targets row must be deleted for revoked group message');
      assert.equal(partPriv, undefined, 'whale_participation row must be deleted for revoked private message');
      assert.ok(revRow, 'whale_revoked row must be inserted by revokeMessage');

      // Non-revoked control still present in participation
      const partKept = storage.db.prepare('SELECT 1 FROM whale_participation WHERE chat=? AND seq=?').get(GROUP_CHAT, keptGrp.seq);
      assert.ok(partKept, 'control group message participation should remain');
      const partRevOnly = storage.db.prepare('SELECT 1 FROM whale_participation WHERE chat=? AND seq=?').get(GROUP_CHAT, revokedGrp.seq);
      assert.ok(partRevOnly, 'revokeEvidence alone leaves participation row; query must filter via whale_revoked');

      const ask = add({ mid: 'ask-ctrl', text: '群里刚才 ALPHA_KEYWORD 说了啥' });
      const prep = conv.prepare({ current: ask, bot: BOT_QQ, sid: WIN_B, ownerQQs: [OWNER_QQ], now: ts * 1000, maxBytes: 4096 });
      const joined = prep.today.map((x) => x.text).join('\n');
      assert.equal(joined.includes('REVOKED_ONLY_PAYLOAD'), false, 'revokeEvidence-only group message leaked via whale_participation');
      assert.equal(joined.includes('EXPLICIT_REVOKED_PAYLOAD'), false, 'revokeMessage group message leaked');
      assert.equal(joined.includes('PRIVATE_REVOKED_PAYLOAD'), false, 'revokeMessage private message leaked');
      assert.ok(joined.includes('KEPT_CONTROL_PAYLOAD'), 'non-revoked control message must still appear');
    } finally {
      storage.close();
    }
  });
});
