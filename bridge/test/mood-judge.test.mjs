import test from 'node:test';
import assert from 'node:assert/strict';
import { WhaleBridge } from '../src/bridge.mjs';
import { MoodStore } from '../src/mood.mjs';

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
    cfg: { behavior: { mood: { groupThrottle: false } } },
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

test('judge applies at most two distinct valid changes and prioritizes core emotions over tsundere', async () => {
  const change = dim => ({ dim, direction: 1, level: 'light' });
  const result = await judge([
    null, change('unknown'), { ...change('angry'), direction: 0 },
    { ...change('gloomy'), level: 'unknown' },
    change('tsundere'), change('happy'), change('happy'),
    change('curiosity'), change('excited'),
  ]);
  assert.deepEqual(result.updates, [['global', 'happy', 8], ['global', 'curiosity', 8]]);
  assert.deepEqual(JSON.parse(result.log.applied), ['happy', 'curiosity']);

  // happy + tsundere 共存（仅这两项时都能保留，解除顺序互斥）
  const co = await judge([change('tsundere'), change('happy')]);
  assert.deepEqual(co.updates, [['global', 'happy', 8], ['global', 'tsundere', 8]]);
  assert.deepEqual(JSON.parse(co.log.applied), ['happy', 'tsundere']);
});

test('group judge throttle skips low-signal turns but preserves private, owner, media, and quote turns', async () => {
  const store = new MoodStore(':memory:');
  const dims = [
    { id: 'calm', name: '平静', description: '', template: 'A1', baseline: 50, speed: 1, threshold: 90 },
    { id: 'happy', name: '开心', description: '', template: 'A1', baseline: 30, speed: 1, threshold: 90 },
    { id: 'tsundere', name: '傲娇', description: '', template: 'A1', baseline: 15, speed: 1, threshold: 90 },
    { id: 'angry', name: '生气', description: '', template: 'A1', baseline: 5, speed: 1, threshold: 90 },
    { id: 'fatigue', name: '疲惫', description: '', template: 'B2', baseline: 20, speed: 1, threshold: 90 },
    { id: 'burnout', name: '低电量', description: '', template: 'D1', baseline: 0, speed: 1, threshold: 90 },
    { id: 'afterglow', name: '余温', description: '', template: 'D1', baseline: 0, speed: 1, threshold: 90 },
    { id: 'knot', name: '心结', description: '', template: 'D1', baseline: 0, speed: 1, threshold: 90 },
    { id: 'companionship', name: '陪伴满足度', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
    { id: 'attachment', name: '依恋', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
  ];
  store.defs = Object.fromEntries(dims.map((d) => [d.id, d]));
  let llmCalls = 0;
  const logs = [];
  const now = 1_700_000_000_000;
  const bridge = {
    now: () => now,
    cfg: { behavior: { adminUsers: ['100000001'], mood: { groupThrottle: true } } },
    lastInboundByChat: new Map([
      ['group:200000001', { userId: '100000009', nick: '甲', isAdmin: false, text: '嗯嗯', ts: now }],
      ['group:200000002', { userId: '100000009', nick: '甲', isAdmin: false, text: '[图片] 看看', ts: now }],
      ['private:100000009', { userId: '100000009', nick: '甲', isAdmin: false, text: '嗯', ts: now }],
    ]),
    lastBotReplyAt: new Map(),
    control: { recent: new Map([['t-skip', { trace: 't-skip', changes: {} }]]), saved: [], saveTurn() {}, version: 0, dims, ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id) },
    mood: store,
    storage: { getHistory: () => [], recordJudgeLog(l) { logs.push(l); } },
    resolveMoodActor: WhaleBridge.prototype.resolveMoodActor,
    async runLlm() {
      llmCalls++;
      return { ok: true, json: { changes: [{ dim: 'happy', direction: 1, level: 'medium' }], event: '聊得顺心' } };
    },
    logger: { debug() {}, warn(m) { assert.fail(m); } },
    checkEmotionOverflow() {},
  };

  // 低信号群聊 -> skip
  await WhaleBridge.prototype.judgeMood.call(bridge, { chatId: 'group:200000001', replyText: '好', introspect: '普通回应。', trace: 't-skip' });
  assert.equal(llmCalls, 0);
  assert.equal(bridge.control.recent.get('t-skip').judge.skipped, true);
  assert.equal(logs.at(-1).error, 'skip:group_low_signal');

  // 带图群聊 -> 不跳过
  await WhaleBridge.prototype.judgeMood.call(bridge, { chatId: 'group:200000002', replyText: '收到了', introspect: '看一下图。' });
  assert.equal(llmCalls, 1);

  // 私聊低字数 -> 不跳过，且触发 afterglow + source_chat
  await WhaleBridge.prototype.judgeMood.call(bridge, { chatId: 'private:100000009', replyText: '嗯', introspect: '' });
  assert.equal(llmCalls, 2);
  assert.equal(Number(store.get('global', 'afterglow').value), 8);
  const reasonsPriv = store.getLastJudgeReasons('global', ['happy'], 3600_000, { sourceChat: 'private:100000009', now });
  const reasonsGrp = store.getLastJudgeReasons('global', ['happy'], 3600_000, { sourceChat: 'group:200000003', now });
  assert.match(reasonsPriv.happy.reason, /聊得顺心/);
  assert.doesNotMatch(reasonsGrp.happy?.reason || '', /聊得顺心/);

  // 持续高负荷触发 burnout & 主人正向互动慢涨 attachment
  store.setValue('global', 'fatigue', 66);
  bridge.lastBotReplyAt.set('private:100000001', now - 60_000);
  bridge.lastInboundByChat.set('private:100000001', { userId: '100000001', nick: '幻', isAdmin: true, text: '生日快乐', ts: now });
  await WhaleBridge.prototype.judgeMood.call(bridge, { chatId: 'private:100000001', replyText: '谢谢', introspect: '心里暖了一下' });
  assert.equal(Number(store.get('global', 'burnout').value), 3);
  assert.equal(Number(store.get('bond:100000001', 'attachment').value), 0.8);

  store.close();
});

test('dual-layer judge updates peer/bond/global with damping, coupling, and gates checkDesire to owner', async () => {
  const store = new MoodStore(':memory:');
  const dims = [
    { id: 'calm', name: '平静', description: '', template: 'A1', baseline: 50, speed: 1, threshold: 90 },
    { id: 'happy', name: '开心', description: '', template: 'A1', baseline: 30, speed: 1, threshold: 90 },
    { id: 'tsundere', name: '傲娇', description: '', template: 'A1', baseline: 15, speed: 1, threshold: 90 },
    { id: 'angry', name: '生气', description: '', template: 'A1', baseline: 5, speed: 1, threshold: 90 },
    { id: 'companionship', name: '陪伴满足度', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
    { id: 'intimacy', name: '亲密', description: '', template: 'C1', baseline: 0, speed: 0, threshold: 90 },
    { id: 'desire', name: '爱欲', description: '', template: 'B2', baseline: 0, speed: 1, threshold: 90 },
    { id: 'afterglow', name: '余温', description: '', template: 'D1', baseline: 0, speed: 1, threshold: 90 },
  ];
  store.defs = Object.fromEntries(dims.map((d) => [d.id, d]));

  let now = 1_700_000_000_000;
  const bridge = {
    now: () => now,
    cfg: { behavior: { adminUsers: ['100000001'] } },
    lastInboundByChat: new Map([
      ['group:200000001', { userId: '100000009', nick: '群友甲', isAdmin: false, text: '嘴硬了哈', ts: now }],
    ]),
    lastBotReplyAt: new Map(),
    control: {
      recent: new Map(),
      saved: [],
      saveTurn(t) { this.saved.push(t); },
      version: 0,
      dims,
      ids: (g) => dims.filter((d) => d.template[0] === g).map((d) => d.id),
    },
    mood: store,
    storage: {
      getHistory: () => [],
      recordJudgeLog() {},
    },
    resolveMoodActor: WhaleBridge.prototype.resolveMoodActor,
    checkDesire: WhaleBridge.prototype.checkDesire,
    async runLlm(req) {
      callsRetry.push(req.retry);
      return { ok: true, json: { changes: [{ dim: 'tsundere', direction: 1, level: 'medium' }], event: '被拆穿别扭' } };
    },
    logger: { debug() {}, warn(m) { assert.fail(m); } },
    checkEmotionOverflow() {},
  };
  const callsRetry = [];
  bridge.control.recent.set('trace-1', { trace: 'trace-1', changes: {} });

  // 第 1 次群友触发：peer:100000009 全额 +18 (15->33)，global 0.6x +10.8 (15->25.8)
  await WhaleBridge.prototype.judgeMood.call(bridge, {
    chatId: 'group:200000001', replyText: '才没有！', introspect: '被看穿有点别扭', trace: 'trace-1',
  });
  assert.deepEqual(callsRetry, [2]);
  const savedTurn = bridge.control.recent.get('trace-1');
  assert.equal(savedTurn.judge.event, '被拆穿别扭');
  assert.deepEqual(savedTurn.judge.applied, ['tsundere']);
  assert.ok(bridge.control.saved.length >= 1);
  const peer1 = Number(store.get('peer:100000009', 'tsundere').value);
  const glob1 = Number(store.get('global', 'tsundere').value);
  assert.equal(peer1, 33);
  assert.equal(glob1, 25.8);

  // 第 2 次 10 秒内连续同一人傲娇：触发 repetitionDamping(1)=0.65，增量缩小
  now += 10_000;
  await WhaleBridge.prototype.judgeMood.call(bridge, {
    chatId: 'group:200000001', replyText: '别说了', introspect: '又被逗了，心里有点别扭',
  });
  const peer2 = Number(store.get('peer:100000009', 'tsundere').value);
  assert.ok(peer2 - peer1 < 13 && peer2 > peer1);

  // checkDesire：非主人群聊说「无所谓 / 好好」不触发；主人私聊「摸头」才会触发
  await bridge.checkDesire({ chatId: 'group:200000001', replyText: '无所谓啦好好好', introspect: '无所谓' });
  assert.equal(Number(store.get('global', 'desire').value), 0);

  await bridge.checkDesire({ chatId: 'private:100000001', replyText: '乖乖蹭过来', introspect: '被摸头好舒服' });
  assert.equal(Number(store.get('global', 'desire').value), 18);

  store.close();
});
