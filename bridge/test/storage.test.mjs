import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayStorage } from '../src/storage.mjs';

test('GatewayStorage records messages, deduplicates, tracks delta cursor, and exports cleanly', () => {
  const st = new GatewayStorage(':memory:');

  // 1. Deduplication by (chat_id, message_id)
  const r1 = st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '1', nick: '甲',
    messageId: 'm1', ts: 1000, textSummary: '早安', rawText: '早安',
  });
  const dup = st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '1', nick: '甲',
    messageId: 'm1', ts: 1000, textSummary: '早安', rawText: '早安',
  });
  assert.equal(r1.inserted, true);
  assert.equal(dup.inserted, false);

  st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '2', nick: '乙',
    messageId: 'm2', ts: 1005, textSummary: '接口挂了', rawText: '接口挂了',
  });
  st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '3', nick: '丙',
    messageId: 'm3', ts: 1010, textSummary: '@bot 看看', rawText: '@bot 看看', triggered: true,
  });
  st.saveAnnotation({
    chatId: 'group:100',
    messageId: 'm3',
    traceId: 't1',
    flags: ['random_poke'],
    triggerReason: 'random_poke',
    meta: { mergedCount: 2 },
  }, 2000);

  // 2. First turn bootstraps prior context and advances cursor on consume=true
  const ctx1 = st.getTurnContext({ chatId: 'group:100', mid: 'm3', consume: true, now: 2000 });
  assert.equal(ctx1.deltaMessages.length, 2);
  assert.deepEqual(ctx1.annotations.flags, ['random_poke']);
  assert.match(ctx1.renderedText, /\[随机插话·未@我\]/);
  assert.match(ctx1.renderedText, /甲\(1\): 早安/);
  assert.match(ctx1.renderedText, /乙\(2\): 接口挂了/);

  // 3. Immediate follow-up turn with zero chatter between -> 0 delta tokens
  st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '3', nick: '丙',
    messageId: 'm4', ts: 1015, textSummary: '还有这个', rawText: '还有这个', triggered: true,
  });
  const ctx2 = st.getTurnContext({ chatId: 'group:100', mid: 'm4', consume: true, now: 3000 });
  assert.equal(ctx2.deltaMessages.length, 0);
  assert.equal(ctx2.renderedText, '');

  // 4. Cursor reset on 换气 skips pre-reset history
  st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '2', nick: '乙',
    messageId: 'm5', ts: 1020, textSummary: '废话', rawText: '废话',
  });
  st.resetCursor('group:100', 4000);
  st.recordMessage({
    chatType: 'group', chatId: 'group:100', userId: '3', nick: '丙',
    messageId: 'm6', ts: 1025, textSummary: '新话题', rawText: '新话题', triggered: true,
  });
  const ctx3 = st.getTurnContext({ chatId: 'group:100', mid: 'm6', consume: true, now: 5000 });
  assert.equal(ctx3.deltaMessages.length, 0);

  // 5. Group mode persistence + global override clears group mode but preserves cursor
  st.setGroupMode('group:100', { at: false, keyword: false, random: false }, 5100);
  assert.deepEqual(st.getGroupMode('group:100'), { at: false, keyword: false, random: false });
  st.setGroupMode('global', { at: true, keyword: false, random: true }, 5200);
  assert.deepEqual(st.getGroupMode('group:100'), { at: true, keyword: false, random: true });

  // 6. Export sinceSeq for memory consolidation
  const exp = st.exportMessages({ sinceSeq: 0, limit: 10, excludeBot: true });
  assert.equal(exp.count, 6);
  assert.equal(exp.nextSeq, exp.items[5].seq);

  // 7. Explicit mid without annotation must NOT steal another turn's unconsumed annotation;
  //    delta truncation keeps the newest `limit` rows in chronological order.
  st.saveAnnotation({ chatId: 'group:100', messageId: 'm-other', flags: ['random_poke'], triggerReason: 'random_poke' }, 6000);
  st.recordMessage({ chatType: 'group', chatId: 'group:100', userId: '2', nick: '乙', messageId: 'm7', ts: 1030, textSummary: 'A1', rawText: 'A1' });
  st.recordMessage({ chatType: 'group', chatId: 'group:100', userId: '2', nick: '乙', messageId: 'm8', ts: 1031, textSummary: 'A2', rawText: 'A2' });
  st.recordMessage({ chatType: 'group', chatId: 'group:100', userId: '2', nick: '乙', messageId: 'm9', ts: 1032, textSummary: 'A3', rawText: 'A3' });
  st.recordMessage({ chatType: 'group', chatId: 'group:100', userId: '3', nick: '丙', messageId: 'm10', ts: 1033, textSummary: '问', rawText: '问', triggered: true });
  const ctx4 = st.getTurnContext({ chatId: 'group:100', mid: 'm10', limit: 2, consume: true, now: 6100 });
  assert.deepEqual(ctx4.annotations.flags, []);
  assert.deepEqual(ctx4.deltaMessages.map((x) => x.text), ['A2', 'A3']);

  // 8. recordJudgeLog persists skip entries even when prompt is empty or placeholder
  assert.equal(st.recordJudgeLog({ chatId: 'group:100', prompt: '', error: 'skip:group_low_signal', parsed: '[]', applied: '[]' }), true);
  assert.equal(st.recordJudgeLog({ chatId: 'group:100', prompt: '[skipped:group_low_signal]', error: 'skip:group_low_signal', parsed: '[]', applied: '[]' }), true);
  assert.equal(st.recordJudgeLog({ chatId: 'group:100', prompt: '', error: '' }), false);
  const logs = st.getJudgeLogs('group:100', 5);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].error, 'skip:group_low_signal');
  assert.equal(logs[1].error, 'skip:group_low_signal');

  st.close();
});
