import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { galaxySnapshot } from '../src/operator-panels.mjs';
import { computeLogicalDay, shouldTriggerQzone, runQzoneTick } from '../../tools/qzone/plugin/index.js';

test('QZone daily stream filters out prior logical day, commands, and secrets', async () => {
  const nowMs = Date.parse('2026-12-31T03:05:00+08:00');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-qzone-stream-'));
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: path.join(tmpDir, 'gw.db') },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: { dryRun: true, botQQ: '999888777', adminUsers: ['111222333'], groups: ['200000001'], mood: { enabled: false } },
  });
  const bridge = new WhaleBridge(cfg, { now: () => nowMs });
  await bridge.startServer();
  const base = `http://127.0.0.1:${bridge.httpServer.address().port}/bridge`;
  try {
    const prevDaySec = Math.floor(Date.parse('2026-12-30T03:50:00+08:00') / 1000);
    const curDaySec = Math.floor(Date.parse('2026-12-30T14:20:00+08:00') / 1000);
    bridge.storage.recordMessage({ chatType: 'group', chatId: 'group:200000001', userId: '111222333', nick: '幻', isBot: false, triggered: true, messageId: 'm-old', ts: prevDaySec, textSummary: 'OLD_DAY', rawText: 'OLD_DAY' });
    bridge.storage.recordMessage({ chatType: 'group', chatId: 'group:200000001', userId: '111222333', nick: '幻', isBot: false, triggered: true, messageId: 'm-good', ts: curDaySec, textSummary: '今天喝了拿铁', rawText: '今天喝了拿铁' });
    bridge.storage.recordMessage({ chatType: 'private', chatId: 'private:111222333', userId: '111222333', nick: '幻', isBot: false, triggered: true, messageId: 'm-sec', ts: curDaySec + 5, textSummary: '密码是 123456', rawText: '密码是 123456' });
    bridge.storage.recordMessage({ chatType: 'private', chatId: 'private:111222333', userId: '111222333', nick: '幻', isBot: false, triggered: true, messageId: 'm-cmd', ts: curDaySec + 6, textSummary: '鲸 状态', rawText: '鲸 状态' });

    const res = await fetch(base + '/qzone/daily-stream').then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.logicalDate, '20261230');
    assert.equal(res.mmdd, '1230');
    assert.equal(res.hasActivity, true);
    assert.equal(res.messageCount, 1);
    assert.match(res.streamText, /今天喝了拿铁/);
    assert.doesNotMatch(res.streamText, /OLD_DAY|密码|鲸 状态/);
  } finally {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QZone plugin triggers once at 03:00 CST with a fresh daily session and title', async () => {
  const nowMs = Date.parse('2026-12-31T03:02:00+08:00');
  const info = computeLogicalDay(nowMs);
  assert.equal(info.dateCompact, '20261230');
  assert.equal(info.mmdd, '1230');
  assert.equal(shouldTriggerQzone(info, { enabled: true, triggerHour: 3, triggerMinute: 0 }, {}), true);
  assert.equal(shouldTriggerQzone(info, { enabled: true, triggerHour: 3, triggerMinute: 0 }, { firedDayKey: info.dayKey }), false);

  const created = [];
  const renamed = [];
  const prompted = [];
  let saved = {};
  const fakeSess = { id: 'whale-qzone-20261230' };
  const ctx = {
    sessionController: {
      create: async (opts) => { created.push(opts); return { sessionId: opts.sessionId ?? 'generated' }; },
      prompt: async (req) => { prompted.push(req); return { accepted: true }; },
    },
    sessions: new Map([[fakeSess.id, fakeSess]]),
    get: (name) => name === 'sessionTitle' ? {
      get: () => undefined,
      rename: (s, t) => renamed.push({ sid: s.id, title: t }),
    } : undefined,
  };
  const r = await runQzoneTick(ctx, {
    nowMs,
    cfg: { enabled: true, triggerHour: 3, triggerMinute: 0, right: 1, bridgeUrl: 'http://127.0.0.1:3010/bridge', maxStreamBytes: 8000 },
    plan: {},
    savePlan: (p) => { saved = p; },
    readToken: () => '',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, logicalDate: '20261230', mmdd: '1230', messageCount: 3, digestCount: 1, hasActivity: true, streamText: '测试流' }),
    }),
    logger: { log: () => {}, warn: () => {} },
  });
  assert.equal(r.status, 'fired');
  assert.equal(created[0].sessionId, 'whale-qzone-20261230');
  assert.deepEqual(renamed, [{ sid: 'whale-qzone-20261230', title: '空间1230' }]);
  assert.equal(prompted[0].sessionId, 'whale-qzone-20261230');
  assert.equal(saved.status, 'fired');
  assert.equal(saved.firedDayKey, info.dayKey);
});

test('QZone never forwards the daily stream to a different or unverified session', async () => {
  for (const response of [{sessionId:'generated'}, {}, undefined]) {
    let saved, calls=0;
    const result=await runQzoneTick({sessionController:{
      create: async () => response, prompt: async () => { calls++; },
    }}, {
      nowMs:Date.parse('2026-12-31T03:05:00+08:00'), cfg:{enabled:true}, plan:{},
      logger:{}, readToken:()=>'', savePlan:p=>{saved=p;},
      fetchImpl: async()=>({ok:true,json:async()=>({hasActivity:true})}),
    });
    assert.equal(calls,0);
    assert.equal(result.status,'session-mismatch');
    assert.equal(saved.status,'session-mismatch');
  }
});

test('galaxySnapshot maps per-entry P1/P2 aliases to anonymous member labels without leaking QQ', () => {
  const snap = galaxySnapshot({
    total: 1,
    entries: [{
      kind: 'event', version: 1, active: true, topic: '测试事件',
      text: 'P1提醒P2早点睡', people: ['10001', '10002'],
      aliases: { P1: '10001', P2: '10002' },
      stamp: '2026-12-30 10:00:00',
    }],
  }, 1000);
  const ev = snap.nodes.find((n) => n.topic || n.label === '测试事件');
  assert.ok(ev);
  assert.equal(ev.summary, '成员 1提醒成员 2早点睡');
  assert.equal(JSON.stringify(snap).includes('10001'), false);
  assert.equal(JSON.stringify(snap).includes('10002'), false);
});
