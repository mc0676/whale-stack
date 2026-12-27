import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveQuote, segmentCounts } from '../../../bridge/src/quoted-media.mjs';
import { sampleQQVideo } from '../../../bridge/src/qq-video.mjs';

test('quoted-media empty/invalid scalar guards make zero upstream calls', async () => {
  assert.deepEqual(segmentCounts(null), {});
  assert.deepEqual(segmentCounts({}), {});

  let calls = 0;
  const call = async () => { calls += 1; return null; };
  assert.equal(await resolveQuote({ reply: '', chatId: 'group:10001', call }), null);
  assert.equal(await resolveQuote({ reply: 'invalid', chatId: 'group:10001', call }), null);
  assert.equal(calls, 0);
});

test('sampleQQVideo rejects missing, ended, or mismatched turns without calling upstream', async () => {
  let calls = 0;
  const makeBridge = (turn, active) => ({
    turnTrace: { find: () => turn },
    control: { recent: new Map(active ? [[active.traceId, active]] : []) },
    callUpstream: async () => { calls += 1; return null; },
  });

  const now = Date.now();
  const baseTurn = { traceId: 't1', prepared: now };
  const baseActive = { traceId: 't1', sid: 's1', chat: 'group:10001', mid: '1', ended: false };

  // Missing turn
  assert.deepEqual(await sampleQQVideo(makeBridge(null, baseActive), { chatId: 'group:10001', mid: '1', traceId: 't1', sessionId: 's1' }), { error: 'current_turn_required' });
  // Ended turn
  assert.deepEqual(await sampleQQVideo(makeBridge(baseTurn, { ...baseActive, ended: true }), { chatId: 'group:10001', mid: '1', traceId: 't1', sessionId: 's1' }), { error: 'current_turn_required' });
  // Mismatched sessionId
  assert.deepEqual(await sampleQQVideo(makeBridge(baseTurn, baseActive), { chatId: 'group:10001', mid: '1', traceId: 't1', sessionId: 'wrong' }), { error: 'current_turn_required' });
  // Mismatched chatId
  assert.deepEqual(await sampleQQVideo(makeBridge(baseTurn, baseActive), { chatId: 'group:10002', mid: '1', traceId: 't1', sessionId: 's1' }), { error: 'current_turn_required' });
  // Expired (> 900000ms)
  assert.deepEqual(await sampleQQVideo(makeBridge({ traceId: 't1', prepared: now - 900_001 }, baseActive), { chatId: 'group:10001', mid: '1', traceId: 't1', sessionId: 's1' }), { error: 'current_turn_required' });

  assert.equal(calls, 0);
});

test('[server-sample-required] QQ 原生引用：get_msg 回查、跨群/作者伪造校验与直引紧邻兜底', {
  skip: '缺少正式服务器脱敏 QQ 原生引用事件样本，禁止构造消息；服务器侧待验矩阵见 qa/regression/HANDOFF.md',
}, () => {});

test('[server-sample-required] QQ 原生合并转发：forward/node 展开、深度/节点/调用上限与循环 ID 截断', {
  skip: '缺少正式服务器脱敏 QQ 原生合并转发样本，禁止构造消息；服务器侧待验矩阵见 qa/regression/HANDOFF.md',
}, () => {});

test('[server-sample-required] QQ 原生图片与表情包：真实链接下载、魔数扩展名、media_refs 入库与过期留摘要', {
  skip: '缺少正式服务器脱敏 QQ 原生图片/表情包样本，禁止构造消息；服务器侧待验矩阵见 qa/regression/HANDOFF.md',
}, () => {});

test('[server-sample-required] QQ 原生视频与视频文件：video/file 取链、64MB 上限、并发锁与 6 帧拼图', {
  skip: '缺少正式服务器脱敏 QQ 原生视频/文件样本，禁止构造消息；服务器侧待验矩阵见 qa/regression/HANDOFF.md',
}, () => {});
