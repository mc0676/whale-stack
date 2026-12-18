import test from 'node:test';
import assert from 'node:assert/strict';
import { WhaleBridge } from '../src/bridge.mjs';

async function judge(changes, introspect = '') {
  const calls = { history: [], updates: [] };
  const dims = [
    { id: 'happy', name: '开心', description: '', template: 'A1' },
    { id: 'angry', name: '生气', description: '', template: 'A1' },
    { id: 'gloomy', name: '低落', description: '', template: 'A1' },
    { id: 'tsundere', name: '傲娇', description: '', template: 'A1' },
    { id: 'curiosity', name: '好奇', description: '', template: 'B1' },
    { id: 'excited', name: '兴奋', description: '', template: 'B1' },
  ];
  const bridge = {
    cfg: { behavior: {} },
    control: {
      recent: new Map(),
      version: 0,
      dims,
      ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id),
    },
    mood: {
      defs: Object.fromEntries(dims.map((d) => [d.id, d])),
      get: () => ({ value: 0 }),
      applyDelta: (scope, dim, delta) => calls.updates.push([scope, dim, delta]),
      decayExcess() {},
    },
    storage: {
      getHistory(query) {
        calls.history.push(query);
        return [{ nick: '甲', text: '历史样本' }];
      },
      recordJudgeLog(log) { calls.log = log; },
    },
    async runLlm({ prompt }) {
      calls.prompt = prompt;
      return { ok: true, json: { changes, event: '测试变化' } };
    },
    logger: { debug() {}, warn(message) { assert.fail(message); } },
    checkEmotionOverflow() {},
  };
  await WhaleBridge.prototype.judgeMood.call(bridge, {
    chatId: 'group:test', replyText: '收到', introspect,
  });
  return calls;
}

test('judge uses introspection instead of history, falling back to 15 rows when absent', async () => {
  const withNote = await judge([], '内省样本');
  assert.deepEqual(withNote.history, []);
  assert.match(withNote.prompt, /内省样本/);
  assert.doesNotMatch(withNote.prompt, /历史样本/);
  const withoutNote = await judge([]);
  assert.deepEqual(withoutNote.history, [{ chatId: 'group:test', limit: 15 }]);
  assert.match(withoutNote.prompt, /历史样本/);
});

test('judge applies at most two distinct valid changes across emotions and drives', async () => {
  const change = dim => ({ dim, direction: 1, level: 'light' });
  const result = await judge([
    null, change('unknown'), { ...change('angry'), direction: 0 },
    { ...change('gloomy'), level: 'unknown' },
    change('happy'), change('happy'), change('tsundere'),
    change('curiosity'), change('excited'),
  ]);
  assert.deepEqual(result.updates, [['global', 'happy', 8], ['global', 'curiosity', 8]]);
  assert.deepEqual(JSON.parse(result.log.applied), ['happy', 'curiosity']);
});
