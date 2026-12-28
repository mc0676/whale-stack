import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeNick,
  summarizeSegments,
  parseCommand,
  evaluateTrigger,
  checkProbeBait,
  deriveSceneTag,
  RepeatDetector,
  stripBoundaryLeakage,
  cardTitle,
} from '../src/filters.mjs';
import { resolveQuote } from '../src/quoted-media.mjs';

test('sanitizeNick strips control chars, XML markup, and caps length', () => {
  assert.equal(sanitizeNick('张三\n<script>'), '张三script');
  assert.equal(sanitizeNick('a'.repeat(40)).length, 32);
});

test('summarizeSegments formats media and caps long text', () => {
  const res = summarizeSegments({
    message: [
      { type: 'at', data: { qq: '123' } },
      { type: 'text', data: { text: ' 看看这个 ' } },
      { type: 'image', data: { file: 'a.png' } },
      { type: 'image', data: { file: 'b.png', sub_type: 1 } },
    ],
  }, { maxLen: 40 });
  assert.equal(res.summary, '@123 看看这个 [图片][表情包]');
});

test('parseCommand maps verbs/aliases to semantic actions, with trailing words and slash cmds', () => {
  const cmdCfg = {
    prefix: '!',
    verbs: ['dive', 'cruise', 'drift', 'toggle', 'reset', 'sonar', 'help'],
    aliases: { 潜水: 'dive', 下潜: 'dive', 状态: 'sonar' },
  };
  assert.deepEqual(parseCommand('! 潜水卧槽', cmdCfg), {
    kind: 'whale',
    verb: 'dive',
    rawVerb: '潜水',
    arg: '卧槽',
  });
  assert.deepEqual(parseCommand('@10001 ! 状态', cmdCfg, '10001'), {
    kind: 'whale',
    verb: 'sonar',
    rawVerb: '状态',
    arg: '',
  });
  assert.equal(parseCommand('!', cmdCfg), undefined);
  assert.equal(parseCommand('!鱼真可爱', cmdCfg), undefined);
  assert.equal(parseCommand('! 早上好呀', cmdCfg), undefined);
  assert.deepEqual(parseCommand('! 未知', cmdCfg), {
    kind: 'whale',
    verb: '__unknown__',
    rawVerb: '未知',
    arg: '未知',
  });
  assert.deepEqual(parseCommand('/compact', cmdCfg), {
    kind: 'slash',
    name: 'compact',
    rawCmd: '/compact',
    arg: '',
  });
});

test('evaluateTrigger respects @, reply verification, wakeSkip, adminMentionIds, groupMode, and randomPoke', () => {
  const triggerCfg = {
    at: true,
    reply: true,
    replyVerifyBotAuthor: true,
    keywords: ['bot'],
    keywordMatch: 'includes',
    wakeSkipUserIds: ['999'],
    wakeSkipNickPatterns: ['bot'],
    adminMentionIds: ['10002'],
  };

  // Explicit @
  const atRes = evaluateTrigger(
    { user_id: 111, message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' hi' } }] },
    { botQQ: '10001', triggerCfg }
  );
  assert.equal(atRes.triggered, true);
  assert.equal(atRes.reason, 'at');

  // Reply to non-bot rejected when replyVerifyBotAuthor=true
  const badReply = evaluateTrigger(
    { user_id: 111, message: [{ type: 'reply', data: { id: '55' } }, { type: 'text', data: { text: '对' } }] },
    { botQQ: '10001', triggerCfg, replyAuthorId: '777' }
  );
  assert.equal(badReply.triggered, false);

  // Reply to bot accepted
  const botReply = evaluateTrigger(
    { user_id: 111, message: [{ type: 'reply', data: { id: '55' } }, { type: 'text', data: { text: '对' } }] },
    { botQQ: '10001', triggerCfg, replyAuthorId: '10001' }
  );
  assert.equal(botReply.triggered, true);

  // Reuse the original fixture. A nickname alone never identifies a bot.
  const named = { user_id: 222, sender: { card: 'bot管理员' }, message: [{ type: 'text', data: { text: 'bot真好玩' } }] };
  const opts = {botQQ:'10001',triggerCfg};
  assert.equal(evaluateTrigger(named,opts).reason,'keyword:bot');
  const secondary={...opts,groupMode:{keyword:false,random:true},canRandomPoke:true};
  assert.equal(evaluateTrigger(named,{...secondary,random:()=>0.49}).reason,'random_poke');
  assert.equal(evaluateTrigger(named,{...secondary,random:()=>0.5}).triggered,false);
  const blocked=evaluateTrigger(named,{...opts,canRandomPoke:true,triggerCfg:{...triggerCfg,wakeSkipUserIds:[222]}});
  assert.equal(blocked.triggered,false);
  assert.equal(blocked.wakeSkipped,true);

  // Normal member triggers on keyword includes, disabled in drift mode
  const kwHit = evaluateTrigger(
    { user_id: 222, sender: { card: '路人' }, message: [{ type: 'text', data: { text: '今天去看bot吧' } }] },
    { botQQ: '10001', triggerCfg }
  );
  assert.equal(kwHit.triggered, true);
  assert.equal(kwHit.reason, 'keyword:bot');

  const kwDrift = evaluateTrigger(
    { user_id: 222, sender: { card: '路人' }, message: [{ type: 'text', data: { text: '今天去看bot吧' } }] },
    { botQQ: '10001', triggerCfg, groupMode: { at: true, keyword: false, random: true } }
  );
  assert.equal(kwDrift.triggered, false);

  // Admin ID mention wake (matches exact ID, avoids substring false positive)
  const adminWake = evaluateTrigger(
    { user_id: 10002, sender: { card: '管理员' }, message: [{ type: 'text', data: { text: '查一下 10002' } }] },
    { botQQ: '10001', triggerCfg, isAdmin: true }
  );
  assert.equal(adminWake.triggered, true);
  assert.equal(adminWake.reason, 'admin_id_wake');

  const adminSubstrFalse = evaluateTrigger(
    { user_id: 10002, sender: { card: '管理员' }, message: [{ type: 'text', data: { text: '订单号 9100021' } }] },
    { botQQ: '10001', triggerCfg, isAdmin: true }
  );
  assert.equal(adminSubstrFalse.triggered, false);

  // CQ:json share card containing admin QQ must not false-trigger admin_id_wake
  const adminJsonCard = evaluateTrigger(
    {
      user_id: 10002,
      sender: { card: '管理员' },
      raw_message: '[CQ:json,data={"uin":10002,"meta":{"detail":"share"}}]',
      message: [{ type: 'json', data: { data: '{"uin":10002}' } }],
    },
    { botQQ: '10001', triggerCfg, isAdmin: true }
  );
  assert.equal(adminJsonCard.triggered, false);

  // Random poke disabled in dive mode
  const pokeDive = evaluateTrigger(
    { user_id: 222, sender: { card: '路人' }, message: [{ type: 'text', data: { text: '吃什么' } }] },
    { botQQ: '10001', triggerCfg, groupMode: { at: false, keyword: false, random: false }, canRandomPoke: true }
  );
  assert.equal(pokeDive.triggered, false);
});

test('deriveSceneTag maps chat type and trigger reason to scene', () => {
  assert.equal(deriveSceneTag('private', true), 'private-owner');
  assert.equal(deriveSceneTag('private', false), 'private-stranger');
  assert.equal(deriveSceneTag('group', false, 'at'), 'group-at');
  assert.equal(deriveSceneTag('group', false, 'reply_bot'), 'group-at');
  assert.equal(deriveSceneTag('group', false, 'keyword:鱼'), 'group-keyword');
  assert.equal(deriveSceneTag('group', false, 'random_poke'), 'group-random');
  assert.equal(deriveSceneTag('group', true, 'admin_slash_cmd'), 'admin-command');
});

test('checkProbeBait only catches non-admin unmentioned slash/hash commands excluding help', () => {
  assert.equal(checkProbeBait('/new', { isAdmin: false, triggered: false }), true);
  assert.equal(checkProbeBait('#status', { isAdmin: false, triggered: false }), true);
  assert.equal(checkProbeBait('/help', { isAdmin: false, triggered: false }), false);
  assert.equal(checkProbeBait('/new', { isAdmin: true, triggered: false }), false);
  assert.equal(checkProbeBait('/new', { isAdmin: false, triggered: true }), false);
});

test('RepeatDetector triggers on 3 distinct senders by default, mutes repeats, and skips diving', () => {
  const rep = new RepeatDetector({ maxLen: 40, windowMs: 30_000, cooldownMs: 15_000, muteTtlMs: 600_000 });
  const msg = { message: [{ type: 'text', data: { text: '确实' } }] };
  assert.equal(rep.check('g1', 'u1', msg, false, 1000).hit, false);
  assert.equal(rep.check('g1', 'u1', msg, false, 2000).hit, false); // same user
  assert.equal(rep.check('g1', 'u2', msg, false, 3000).hit, false); // second distinct user not enough
  assert.equal(rep.check('g1', 'u3', msg, false, 4000).hit, true);  // third distinct user triggers
  assert.equal(rep.check('g1', 'u4', msg, false, 5000).mutedDrop, true); // muted drop
  assert.equal(rep.check('g1', 'u4', { message: [{ type: 'text', data: { text: '换一句' } }] }, false, 6000).hit, false); // unmuted
  assert.equal(rep.check('g1', 'u5', msg, true, 50_000).hit, false); // diving blocked

  const rep2 = new RepeatDetector({ minSenders: 2, windowMs: 30_000, cooldownMs: 15_000, muteTtlMs: 600_000 });
  assert.equal(rep2.check('g1', 'u1', msg, false, 1000).hit, false);
  assert.equal(rep2.check('g1', 'u2', msg, false, 2000).hit, true);
});

test('stripBoundaryLeakage removes leaked user_message blocks', () => {
  const leaked = '你好呀 user[12:00] <user_message qq="1" nickname="a">原话</user_message>';
  assert.equal(stripBoundaryLeakage(leaked), '你好呀');
  const wrapped = '正常回复\n<user_message qq="1" nickname="a">测试</user_message>';
  assert.equal(stripBoundaryLeakage(wrapped), '正常回复');
});

test('cardTitle extracts detail_1 desc and resolveQuote expands private forward cleanly', async () => {
  const title = cardTitle({
    data: JSON.stringify({
      meta: { detail_1: { title: '哔哩哔哩', desc: '深海鲸鱼纪录片' } },
    }),
  });
  assert.equal(title, '哔哩哔哩 · 深海鲸鱼纪录片');

  const expanded = await resolveQuote({
    reply: '888',
    chatId: 'private:100000001',
    prior: { seq: 1, user_id: '100000001', raw_text: '[合并转发]' },
    current: { seq: 2 },
    allowForward: true,
    call: async (method, params) => {
      if (method === 'get_msg') {
        return { message_id: 888, user_id: 100000001, sender: { user_id: 100000001 }, message: [{ type: 'forward', data: { id: 'fwd-1' } }] };
      }
      if (method === 'get_forward_msg' && params.id === 'fwd-1') {
        return { messages: [{ content: [{ type: 'text', data: { text: '转发里的关键一句' } }] }] };
      }
      return null;
    },
  });
  assert.ok(expanded);
  assert.match(expanded.text, /\[合并转发\]/);
  assert.match(expanded.text, /转发里的关键一句/);

  const rejected = await resolveQuote({
    reply: '889',
    chatId: 'private:100000001',
    prior: { seq: 1, user_id: '100000001', raw_text: '[合并转发]' },
    current: { seq: 2 },
    allowForward: true,
    call: async () => ({ message_id: 889, group_id: 200000001, user_id: 100000001, sender: { user_id: 100000001 }, message: [{ type: 'text', data: { text: 'leak' } }] }),
  });
  assert.equal(rejected.text, '[合并转发]');
});

test('parseCommand supports spaced and unspaced full-permission toggle commands without matching normal speech', () => {
  const cmdCfg = {
    prefix: '鲸',
    verbs: ['dive', 'cruise', 'drift', 'toggle', 'reset', 'sonar', 'help', 'full', 'sandbox'],
    aliases: {
      全权: 'full',
      放权: 'full',
      收权: 'sandbox',
      关闭全权: 'sandbox',
      全权关: 'sandbox',
    },
  };
  assert.deepEqual(parseCommand('鲸 全权', cmdCfg), { kind: 'whale', verb: 'full', rawVerb: '全权', arg: '' });
  assert.deepEqual(parseCommand('鲸全权', cmdCfg), { kind: 'whale', verb: 'full', rawVerb: '全权', arg: '' });
  assert.deepEqual(parseCommand('鲸 全权 关', cmdCfg), { kind: 'whale', verb: 'full', rawVerb: '全权', arg: '关' });
  assert.deepEqual(parseCommand('鲸 收权', cmdCfg), { kind: 'whale', verb: 'sandbox', rawVerb: '收权', arg: '' });
  assert.deepEqual(parseCommand('鲸收权', cmdCfg), { kind: 'whale', verb: 'sandbox', rawVerb: '收权', arg: '' });
  assert.deepEqual(parseCommand('鲸 关闭全权', cmdCfg), { kind: 'whale', verb: 'sandbox', rawVerb: '关闭全权', arg: '' });
  assert.equal(parseCommand('鲸鱼真可爱', cmdCfg), undefined);
  assert.equal(parseCommand('鲸', cmdCfg), undefined);
});

import {groupReplyHint} from '../src/turn-context.mjs';
test('reply guidance differentiates direct address, keyword and ambient turns',()=>{
  assert.match(groupReplyHint('at','群聊·直接提及我'),/可见回复/);
  assert.equal(groupReplyHint('at','群聊·全体通知'),'');
  assert.match(groupReplyHint('reply_bot'),/合并答/);
  assert.match(groupReplyHint('keyword:bot'),/谈到你可沉默/);
  assert.equal(groupReplyHint('attention'),'可沉默');
  assert.equal(groupReplyHint('random_poke'),'可沉默');
});
