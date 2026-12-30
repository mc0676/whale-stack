import test from 'node:test';
import assert from 'node:assert/strict';

import { formatSessionTitle, apply as applyAdapter } from '../adapters/dsh-bridge-context/index.js';

test('formatSessionTitle formats group, private, and bili titles as <=2 char prefix + MMDD', () => {
  const ms = Date.parse('2026-12-30T18:00:00+08:00');
  assert.equal(formatSessionTitle('group:123', '请输入群名', ms), '请输1230');
  assert.equal(formatSessionTitle('group:123', '【测试】星辰群', ms), '测试1230');
  assert.equal(formatSessionTitle('group:123', '群 · 1234', ms), '群聊1230');
  assert.equal(formatSessionTitle('group:123', '', ms), '群聊1230');
  assert.equal(formatSessionTitle('private:456', '星幻', ms), '星幻1230');
  assert.equal(formatSessionTitle('bili:owner', '', ms), 'B私1230');
  assert.equal(formatSessionTitle('bili:peer:7', '', ms), 'B客1230');
  assert.equal(formatSessionTitle('bili:live', '', ms), 'B播1230');
});

test('dsh-bridge-context renames untitled sessions via sessionTitle and leaves existing titles untouched', async () => {
  const handlers = {};
  const renamed = [];
  let existingTitle = undefined;
  const ctx = {
    on: (ev, fn) => { (handlers[ev] ||= []).push(fn); return () => {}; },
    systemPrompt: { context: () => {}, section: () => {} },
    tools: { register: () => () => {} },
    get: (name) => name === 'sessionTitle' ? {
      get: () => existingTitle,
      rename: (sess, t) => renamed.push({ sid: sess.id, title: t }),
    } : undefined,
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/turn-context')) {
      return {
        ok: true,
        json: async () => ({ chatId: 'group:200000001', chatName: '请输入群名', mid: 'm1', nextSeq: 1, traceId: 't1', sections: { version: 2 } }),
      };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  try {
    applyAdapter(ctx, { bridgeUrl: 'http://127.0.0.1:3999/bridge', budgetMode: 'off', timeoutMs: 500, contextTimeoutMs: 500 });
    const runPre = async (sid) => {
      const agent = { session: { id: sid } };
      const msg = { role: 'user', content: [{ type: 'text', text: '<user_message mid="m1">hi</user_message>' }] };
      for (const fn of handlers['agent/pre-step'] || []) {
        await fn({ agent, signal: { aborted: false }, turn: 1 }, async () => ({ kind: 'enter', messages: [msg] }));
      }
    };
    await runPre('onebot-group-200000001-s1');
    assert.equal(renamed.length, 1);
    assert.match(renamed[0].title, /^请输\d{4}$/);

    // Already titled / pinned session must NOT be overwritten
    existingTitle = { title: '手动标题', source: { kind: 'user' } };
    await runPre('onebot-group-200000001-s2');
    assert.equal(renamed.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
