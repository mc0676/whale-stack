import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ConversationDay } from '../src/conversation-day.mjs';
import { DayMemory } from '../src/day-memory.mjs';
import { GatewayStorage } from '../src/storage.mjs';
import { Control } from '../src/control.mjs';
import { extractUserMessageInfo } from '../adapters/dsh-bridge-context/index.js';

test('ConversationDay shares today between owner QQ private and bili:owner while isolating groups and strangers', () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  const prevTrusted = process.env.WHALE_TRUSTED_QQS;
  process.env.WHALE_ALL_QQ = '1';
  process.env.WHALE_TRUSTED_QQS = '100000001';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cross-'));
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
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    );
    // seq 1: owner QQ private
    insMsg.run('private', 'private:100000001', '100000001', '测试主人', 1, 0, 'qqp1', nowSec - 120, '我QQ发的消息能看见吗', '我QQ发的消息能看见吗');
    // seq 2: bili owner DM
    insMsg.run('bili', 'bili:owner', '90000001', '测试主人', 1, 0, 'bili1', nowSec - 90, 'B站刚给你发了晚安', 'B站刚给你发了晚安');
    // seq 3: public group exchange
    insMsg.run('group', 'group:200000001', '111111', '群友甲', 0, 0, 'grp1', nowSec - 60, '今天群里在聊模型', '今天群里在聊模型');
    // seq 4: current group ask
    insMsg.run('group', 'group:200000001', '111111', '群友甲', 0, 0, 'grp2', nowSec - 10, '测试一下群聊隔离', '测试一下群聊隔离');
    // seq 5: stranger private chat
    insMsg.run('private', 'private:999888777', '999888777', '路人', 0, 0, 'str1', nowSec - 5, '你好呀', '你好呀');
    // seq 6: current owner QQ private ask
    insMsg.run('private', 'private:100000001', '100000001', '测试主人', 1, 0, 'qqp2', nowSec - 2, '看看B站和群里', '看看B站和群里');
    // seq 7: current bili owner ask
    insMsg.run('bili', 'bili:owner', '90000001', '测试主人', 1, 0, 'bili2', nowSec, 'QQ刚才说了啥', 'QQ刚才说了啥');

    memDb.prepare(`INSERT INTO memories(id, content, source, privacy) VALUES (1, '今天群里在聊模型', 'chat:group:200000001', 0)`).run();
    memDb.prepare(`INSERT INTO whale_scoped VALUES (1, 'group:200000001', 3)`).run();
    memDb.close();

    const dayMem = new DayMemory(memFile);
    const conv = new ConversationDay(storage, { memory: dayMem });
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=1').get(), {});
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=2').get(), {});
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=3').get(), { targets: ['100000002'], reply: '' });
    conv.note('100000002', storage.db.prepare('SELECT * FROM messages WHERE seq=5').get(), {});

    // 1. Owner QQ private sees B站私信 & group, never stranger
    const qqView = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=6').get(),
      bot: '100000002',
      sid: 'onebot-private-100000001-test',
      fresh: false,
      reply: '',
      approved: [],
      now: nowSec * 1000,
      maxBytes: 1200,
      delta: [],
      ownerQQs: ['100000001'],
    });
    const qqAllText = qqView.today.map((x) => x.text).join('\n');
    assert.match(qqAllText, /\[B站私信\].*B站刚给你发了晚安/);
    assert.doesNotMatch(qqAllText, /你好呀/);

    // 2. B站 owner DM sees QQ私聊
    const biliView = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=7').get(),
      bot: '100000002',
      sid: 'bili-whale-chat-test',
      fresh: false,
      reply: '',
      approved: [],
      now: nowSec * 1000,
      maxBytes: 1200,
      delta: [],
      ownerQQs: ['100000001'],
    });
    const biliAllText = biliView.today.map((x) => x.text).join('\n');
    assert.match(biliAllText, /\[QQ私聊\].*我QQ发的消息能看见吗/);

    // 3. Public group NEVER leaks owner QQ private or bili:owner
    const grpApproved = dayMem.select(storage, storage.db.prepare('SELECT * FROM messages WHERE seq=4').get(), { candidatesOnly: true, now: nowSec * 1000 });
    const grpView = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=4').get(),
      bot: '100000002',
      sid: 'onebot-group-200000001-test',
      fresh: true,
      reply: '',
      approved: grpApproved,
      now: nowSec * 1000,
      maxBytes: 1200,
      delta: [],
      ownerQQs: ['100000001'],
    });
    const grpAllText = grpView.today.map((x) => x.text).join('\n');
    assert.match(grpAllText, /今天群里在聊模型/);
    assert.doesNotMatch(grpAllText, /B站刚给你发了晚安/);
    assert.doesNotMatch(grpAllText, /我QQ发的消息能看见吗/);

    // 4. Stranger private chat NEVER leaks owner QQ private or bili:owner
    const strangerView = conv.prepare({
      current: storage.db.prepare('SELECT * FROM messages WHERE seq=5').get(),
      bot: '100000002',
      sid: 'onebot-private-999888777-test',
      fresh: true,
      reply: '',
      approved: [],
      now: nowSec * 1000,
      maxBytes: 1200,
      delta: [],
      ownerQQs: ['100000001'],
    });
    const strangerText = strangerView.today.map((x) => x.text).join('\n');
    assert.doesNotMatch(strangerText, /B站刚给你发了晚安/);
    assert.doesNotMatch(strangerText, /我QQ发的消息能看见吗/);

    dayMem.close();
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env.WHALE_ALL_QQ = prevAll;
    process.env.WHALE_TRUSTED_QQS = prevTrusted;
  }
});

test('Control persists request telemetry and recallSkip across reload, and adapter extracts bili user messages', () => {
  const storage = new GatewayStorage(':memory:');
  try {
    const fakeBridge = {
      storage,
      runtimePaths: { personaPath: path.join(os.tmpdir(), 'nonexistent-persona-card.md') },
      cfg: { storage: { dbPath: ':memory:' }, behavior: { scenes: {}, commands: {}, poke: {}, trigger: {} } },
      mood: { defs: {}, get: () => ({ value: 50 }), getLedger: () => [], getScope: () => ({}) },
      sceneFacts: { groups: new Map() },
      turnTrace: { find: () => null, list: () => [] },
      lastRandomPokeAt: new Map(),
    };
    const c1 = new Control(fakeBridge);
    c1.start('bili:owner', 'dm-1', 'bili:owner/dm-1', {
      sceneProfile: 'B站档案：主人私信',
      annotationText: 'B站私信·主人',
      direct: '',
      background: '',
      dayText: '',
    }, 'bili-whale-chat', 'bili_owner_dm', '90000001');
    c1.recordRequest('bili:owner/dm-1', {
      requests: [{ requestId: 'r1', model: 'deepseek-chat', provider: 'deepseek', state: 'finished', input: 1200, output: 80 }],
      layers: { annotationText: { bytes: 18, changed: null } },
      diagnostics: { omitted: 0 },
    });
    c1.recallSkip('bili:owner', 'bili-whale-chat', 'dm-1', '查询过短(<4字)');

    // Reload from same sqlite db to simulate gateway restart
    const c2 = new Control(fakeBridge);
    const snap = c2.snapshot('bili:owner');
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0].requests.length, 1);
    assert.equal(snap.items[0].requests[0].model, 'deepseek-chat');
    assert.equal(c2.recent.get('bili:owner/dm-1').recallSkip, '查询过短(<4字)');

    const extracted = extractUserMessageInfo([
      { role: 'user', source: { kind: 'plugin:dsh-bridge-context' }, content: [{ type: 'text', text: 'ctx' }] },
      { role: 'user', content: [{ type: 'text', text: '你看见了呀，为什么不回' }] },
    ], 'bili:owner');
    assert.ok(extracted);
    assert.equal(extracted.index, 1);
    assert.equal(extracted.mid, '');
    assert.match(extracted.text, /你看见了呀/);
  } finally {
    storage.close();
  }
});
