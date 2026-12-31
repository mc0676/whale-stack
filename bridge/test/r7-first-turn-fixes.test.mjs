import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { GatewayStorage } from '../src/storage.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';
import { apply } from '../adapters/dsh-bridge-context/index.js';
import { WindowSync } from '../src/window-sync.mjs';

test('first-turn model selection applies synchronously in agent/inbox/claimed BEFORE DSH snapshots model.current()', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/bridge/model-routes' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        routes: [
          { chat_id: 'private:200000001', provider: 'test-prov', model: 'gemini-4-hydrogen' },
        ],
      }));
      return;
    }
    if (req.url?.startsWith('/bridge/model-route?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chatId: 'private:200000001', provider: 'test-prov', model: 'gemini-4-hydrogen' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const listeners = new Map();
  const mockCtx = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return () => {};
    },
    systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
    tools: { register() { return () => {}; } },
  };

  try {
    apply(mockCtx, { bridgeUrl: `http://127.0.0.1:${port}/bridge`, preloadModelRoutes: true });
    // Wait briefly for initial /model-routes preload
    await new Promise((r) => setTimeout(r, 80));

    // Simulate DSH's exact preStep() order for a brand-new /new session:
    // 1. Default model starts as gemini-3.8-flash
    let currentModel = { provider: 'default-prov', model: 'gemini-3.8-flash' };
    const selectCalls = [];
    const agent = {
      session: { id: 'onebot-private-200000001-new1' },
      model: {
        current: () => currentModel,
        select: (sel) => {
          selectCalls.push(sel);
          currentModel = sel;
        },
      },
      ctx: {
        tools: {
          definitions: () => [],
          executable: () => false,
          restrict: () => () => {},
          register: () => () => {},
        },
      },
    };

    // 2. DSH fires agent/inbox/claimed synchronously
    for (const fn of listeners.get('agent/inbox/claimed') || []) {
      fn({ agent, turn: 1 });
    }
    // 3. DSH IMMEDIATELY captures selection = agent.model.current() for Step 0!
    const step0Selection = agent.model.current();

    assert.equal(step0Selection.model, 'gemini-4-hydrogen', 'Turn 1 Step 0 must already capture gemini-4-hydrogen');
    assert.equal(step0Selection.provider, 'test-prov');
    assert.equal(selectCalls.length, 1);
  } finally {
    for (const fn of listeners.get('dispose') || []) fn();
    await new Promise((r) => srv.close(r));
  }
});

test('window-sync new_window excerpts newest oversized exchange instead of skipping it for much older tiny exchanges', () => {
  const storage = new GatewayStorage(':memory:');
  const db = storage.db;
  new ConversationDay(storage);
  const ws = new WindowSync(db);
  const bot = '10000';
  const owner = '20001';
  const chatId = `private:${owner}`;
  const oldSid = `onebot-private-${owner}-old1`;
  const newSid = `onebot-private-${owner}-new2`;
  const baseTs = Math.floor(Date.UTC(2026, 11, 31, 0, 30, 0) / 1000); // 08:30 CST

  const insertMsg = ({ isBot, mid, ts, text, turnId }) => {
    const res = db.prepare(`
      INSERT INTO messages (chat_type, chat_id, user_id, nick, is_admin, is_bot, triggered, message_id, ts, text_summary, raw_text)
      VALUES ('private', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `).run(chatId, isBot ? bot : owner, isBot ? 'Bot' : 'Owner', isBot ? 0 : 1, isBot ? 1 : 0, mid, ts, text.slice(0, 100), text);
    const seq = Number(res.lastInsertRowid);
    const row = db.prepare('SELECT * FROM messages WHERE seq = ?').get(seq);
    ws.noteMessage({ bot, row, ownerQQs: [owner], confirmed: true, sourceSid: oldSid, turnId });
    return seq;
  };

  // Old tiny exchanges from 08:30 CST (7.5 hours earlier)
  insertMsg({ isBot: false, mid: 'm1', ts: baseTs, text: 'old-morning-question-1', turnId: 't1' });
  insertMsg({ isBot: true, mid: 'm2', ts: baseTs + 10, text: 'old-morning-answer-1', turnId: 't1' });
  insertMsg({ isBot: false, mid: 'm3', ts: baseTs + 60, text: 'old-morning-question-2', turnId: 't2' });
  insertMsg({ isBot: true, mid: 'm4', ts: baseTs + 70, text: 'old-morning-answer-2', turnId: 't2' });

  // Newest exchange from 16:10 CST (4 minutes ago), oversized (> 1946B!)
  const recentTs = baseTs + 7.5 * 3600;
  const longReply = 'RECENT_1610_REPLY_PREFIX ' + 'x'.repeat(2400);
  insertMsg({ isBot: false, mid: 'm5', ts: recentTs, text: 'RECENT_1610_USER_PROMPT about style', turnId: 't3' });
  insertMsg({ isBot: true, mid: 'm6', ts: recentTs + 20, text: longReply, turnId: 't3' });

  // Current message on brand-new window at 16:14 CST
  const curSeq = insertMsg({ isBot: false, mid: 'm7', ts: recentTs + 240, text: 'continue please', turnId: 't4' });
  const current = db.prepare('SELECT * FROM messages WHERE seq = ?').get(curSeq);

  const prep = ws.prepare({
    current,
    bot,
    sid: newSid,
    ownerQQs: [owner],
    now: (recentTs + 240) * 1000,
    maxBytes: 1946,
  });

  const joined = prep.items.map((i) => i.text).join('\n');
  assert.ok(joined.includes('RECENT_1610_USER_PROMPT'), 'New window Turn 1 must include newest oversized user prompt');
  assert.ok(joined.includes('RECENT_1610_REPLY_PREFIX'), 'New window Turn 1 must include newest oversized reply excerpt');
  assert.ok(prep.stats.usedBytes <= 1946, `usedBytes (${prep.stats.usedBytes}) must stay within 1946B cap`);
  const excerptItems = prep.items.filter((i) => i.text.includes('RECENT_1610'));
  assert.ok(excerptItems.every((i) => i.ackable === false), 'Excerpted oversized items must remain non-ackable');
  storage.close();
});
