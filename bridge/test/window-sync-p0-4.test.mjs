import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';

const OWNER_QQ = '111222333';
const OTHER_QQ = '444555666';
const BOT_QQ = '999888777';

const PROFILES = {
  PROD_DEFAULT: {
    name: 'PROD_DEFAULT',
    // Real normalizeConfig defaults: windowSync.enabled === false, 2000/4800 bridge context ceiling
    storage: {},
  },
  EXPERIMENT_4K: {
    name: 'EXPERIMENT_4K',
    storage: {
      todayMaxBytes: 2000,
      contextMaxBytes: 4800,
      windowSync: { enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 4096, maxContextBytes: 8192, digestReserveBytes: 900, clockSkewGraceSec: 5 },
    },
  },
  EXPERIMENT_8K: {
    name: 'EXPERIMENT_8K',
    storage: {
      todayMaxBytes: 2000,
      contextMaxBytes: 4800,
      windowSync: { enabled: true, baseBudgetBytes: 2000, maxBudgetBytes: 8192, maxContextBytes: 12288, digestReserveBytes: 1200, clockSkewGraceSec: 5 },
    },
  },
};

test('P0-4: normalizeConfig defaults keep legacy 2000/4800 bridge ceiling and windowSync opt-in disabled', () => {
  const cfg = normalizeConfig();
  assert.equal(cfg.storage.todayMaxBytes, 2000);
  assert.equal(cfg.storage.contextMaxBytes, 4800);
  assert.equal(cfg.storage.windowSync.enabled, false);
});

async function createHarness(profile, startMs) {
  const prevPilot = process.env.WHALE_PILOT_CHAT;
  const prevOwners = process.env.WHALE_OWNER_QQ;
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_PILOT_CHAT = `private:${OWNER_QQ}`;
  process.env.WHALE_OWNER_QQ = OWNER_QQ;
  process.env.WHALE_ALL_QQ = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wg-p04-${profile.name}-`));
  const dbFile = path.join(tmpDir, 'gateway.db');
  const nowRef = { ms: startMs };
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: dbFile, participationContext: true, ...profile.storage },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: {
      dryRun: true,
      botQQ: BOT_QQ,
      botNick: '洄',
      adminUsers: [OWNER_QQ],
      groups: ['200000001'],
      mood: { enabled: false },
      privateWindow: { enabled: false, mode: 'off' },
    },
  });
  const bridge = new WhaleBridge(cfg, { now: () => nowRef.ms });
  await bridge.startServer();
  const port = bridge.httpServer.address().port;
  const base = `http://127.0.0.1:${port}/bridge`;
  const get = (p) => fetch(base + p).then((r) => r.json());
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

  function addUser(mid, text, { chatId = `private:${OWNER_QQ}`, userId = OWNER_QQ, tsOffset = 0, sid = '', traceId = '', replyTo = '' } = {}) {
    const ts = Math.floor(nowRef.ms / 1000) + tsOffset;
    const rec = bridge.storage.recordMessage({
      chatType: chatId.startsWith('bili:') ? 'bili' : chatId.startsWith('group:') ? 'group' : 'private',
      chatId, userId, nick: '主人', isAdmin: userId === OWNER_QQ, isBot: false, triggered: true,
      messageId: mid, ts, textSummary: text.slice(0, 200), rawText: text,
    });
    const row = bridge.storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
    bridge.conversationDay.note(BOT_QQ, row, { targets: [], reply: replyTo }, false, { ownerQQs: [OWNER_QQ], sid, traceId });
    if (replyTo) {
      bridge.storage.saveAnnotation({
        chatId, messageId: mid, traceId: `${chatId}/${mid}`, flags: [], triggerReason: 'private',
        meta: { relation: { targets: [], reply: replyTo } },
      }, nowRef.ms);
    }
    return rec;
  }

  function addBot(mid, text, { chatId = `private:${OWNER_QQ}`, confirmed = true, tsOffset = 0, sid = '', traceId = '' } = {}) {
    const ts = Math.floor(nowRef.ms / 1000) + tsOffset;
    const rec = bridge.storage.recordMessage({
      chatType: chatId.startsWith('bili:') ? 'bili' : chatId.startsWith('group:') ? 'group' : 'private',
      chatId, userId: BOT_QQ, nick: '洄', isAdmin: false, isBot: true, triggered: false,
      messageId: mid, ts, textSummary: text.slice(0, 200), rawText: text,
    });
    const row = bridge.storage.db.prepare('SELECT * FROM messages WHERE seq=?').get(rec.seq);
    bridge.conversationDay.note(BOT_QQ, row, {}, confirmed, { ownerQQs: [OWNER_QQ], sid, traceId });
    if (confirmed && sid) {
      bridge.conversationDay.markSeen(BOT_QQ, chatId, sid, rec.seq, ts, { ownerQQs: [OWNER_QQ] });
    }
    return rec;
  }

  async function turn(mid, sid, { chatId = `private:${OWNER_QQ}`, windowGen = null, compacted = false } = {}) {
    const qs = new URLSearchParams({ chatId, mid, format: '2', sessionId: sid });
    if (windowGen !== null) qs.set('windowGen', String(windowGen));
    if (compacted) qs.set('compacted', '1');
    const tc = await get(`/turn-context?${qs.toString()}`);
    await post('/turn-ack', {
      chatId, sessionId: sid, mid, seq: tc.nextSeq, traceId: tc.traceId,
      ...(windowGen !== null ? { windowGen } : {}),
      ...(compacted ? { compacted: true } : {}),
    });
    return tc;
  }

  return {
    bridge, dbFile, nowRef, tmpDir, addUser, addBot, turn, get, post,
    async close() {
      await bridge.stop();
      if (prevPilot === undefined) delete process.env.WHALE_PILOT_CHAT; else process.env.WHALE_PILOT_CHAT = prevPilot;
      if (prevOwners === undefined) delete process.env.WHALE_OWNER_QQ; else process.env.WHALE_OWNER_QQ = prevOwners;
      if (prevAll === undefined) delete process.env.WHALE_ALL_QQ; else process.env.WHALE_ALL_QQ = prevAll;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function runSwitchingScenario(profile, switchEvery) {
  const h = await createHarness(profile, Date.parse('2026-12-29T18:00:00+08:00'));
  try {
    const sidA = `onebot-private-${OWNER_QQ}-A`;
    const sidB = `onebot-private-${OWNER_QQ}-B`;
    const totalTurns = switchEvery * 4;
    const records = [];
    let continueTurns = 0;
    let continueExtraBytes = 0;
    let syncTurns = 0;
    let syncExtraBytes = 0;
    let duplicateInjections = 0;
    let lastSwitchOmitted = 0;
    const seenInjectedInSid = { [sidA]: new Set(), [sidB]: new Set() };

    for (let i = 1; i <= totalTurns; i++) {
      h.nowRef.ms += 60_000;
      const block = Math.floor((i - 1) / switchEvery);
      const sid = block % 2 === 0 ? sidA : sidB;
      const uMid = `sw-${switchEvery}-u-${i}`;
      const uText = `第${i}轮问题：关于备用机显卡方案${i}和功耗温度对比，详细说说【细节_${i}】`;
      h.addUser(uMid, uText, { sid });
      const tc = await h.turn(uMid, sid);
      const ws = tc.sections.diagnostics?.windowSync || {};
      const dt = tc.sections.dayText || '';
      const bytesUsed = Buffer.byteLength(dt, 'utf8');

      if (ws.mode === 'continue_window') {
        continueTurns += 1;
        continueExtraBytes += bytesUsed;
      } else if (ws.candidateExchanges > 0) {
        syncTurns += 1;
        syncExtraBytes += bytesUsed;
        lastSwitchOmitted = ws.omittedExchanges || 0;
      }

      for (const prev of records) {
        if (dt.includes(prev.marker)) {
          if (seenInjectedInSid[sid].has(prev.marker)) duplicateInjections += 1;
          seenInjectedInSid[sid].add(prev.marker);
        }
      }

      const bMid = `sw-${switchEvery}-b-${i}`;
      const bText = `第${i}轮回复：建议优先看成色好的非矿卡，注意供电接口与散热空间，【结论_${i}】`;
      h.addBot(bMid, bText, { sid, traceId: tc.traceId, tsOffset: 2 });
      records.push({ i, sid, marker: `【细节_${i}】`, replyMarker: `【结论_${i}】` });
    }

    h.nowRef.ms += 60_000;
    const finalMid = `sw-${switchEvery}-final`;
    h.addUser(finalMid, '回到A窗口继续核对', { sid: sidA });
    const finalTc = await h.turn(finalMid, sidA);
    const finalDt = finalTc.sections.dayText || '';
    const finalWs = finalTc.sections.diagnostics?.windowSync || {};
    const expectedFromB = records.filter((r) => r.sid === sidB).slice(-switchEvery);
    const covered = expectedFromB.filter((r) => finalDt.includes(r.marker) && finalDt.includes(r.replyMarker)).length;

    return {
      profile: profile.name,
      switchEvery,
      coverageRate: expectedFromB.length ? covered / expectedFromB.length : 1,
      covered,
      expected: expectedFromB.length,
      omitted: finalWs.omittedExchanges || lastSwitchOmitted,
      duplicateInjections,
      continueTurns,
      continueExtraBytes,
      syncTurns,
      avgSyncTokens: syncTurns ? Math.round((syncExtraBytes / syncTurns) / 2.2) : 0,
      finalMode: finalWs.budgetMode || 'none',
    };
  } finally {
    await h.close();
  }
}

async function runHeavySwitchComparison(profile) {
  const h = await createHarness(profile, Date.parse('2026-12-29T18:00:00+08:00'));
  try {
    const sidA = `onebot-private-${OWNER_QQ}-A`;
    const sidB = `onebot-private-${OWNER_QQ}-B`;
    h.addUser('h-init', '开场确认', { sid: sidA });
    await h.turn('h-init', sidA);
    h.addBot('h-init-b', '收到，开始记录', { sid: sidA, traceId: 'tr-init', tsOffset: 2 });
    const items = [];
    for (let i = 1; i <= 10; i++) {
      h.nowRef.ms += 30_000;
      const u = `重负载问题【U_${i}】：请核对电源功率、机箱风道、显存颗粒温度与散热片接触面积，编号_${i}，` + '参数比对'.repeat(18);
      const b = `重负载回复【B_${i}】：建议核实双烤温度、风扇曲线与供电线材，保留安全余量，编号_${i}，` + '实测建议'.repeat(20);
      h.addUser(`h-u-${i}`, u, { sid: sidB });
      h.addBot(`h-b-${i}`, b, { sid: sidB, traceId: `tr-h-${i}`, tsOffset: 2 });
      items.push({ uMark: `【U_${i}】`, bMark: `【B_${i}】` });
    }
    h.nowRef.ms += 30_000;
    h.addUser('h-back', '回到A总结前面十组', { sid: sidA });
    const tc = await h.turn('h-back', sidA);
    const dt = tc.sections.dayText || '';
    const ws = tc.sections.diagnostics?.windowSync || {};
    const covered = items.filter((x) => dt.includes(x.uMark) && dt.includes(x.bMark)).length;
    return {
      profile: profile.name,
      covered,
      total: items.length,
      coverageRate: Number((covered / items.length).toFixed(2)),
      omitted: ws.omittedExchanges || 0,
      usedBytes: ws.usedBytes || 0,
      capBytes: ws.capBytes || 0,
      budgetMode: ws.budgetMode || 'none',
    };
  } finally {
    await h.close();
  }
}

test('P0-4: A->B->A switching metrics separated strictly across PROD_DEFAULT (default_base), EXPERIMENT_4K, and EXPERIMENT_8K', async () => {
  const results = [];
  for (const profile of [PROFILES.PROD_DEFAULT, PROFILES.EXPERIMENT_4K, PROFILES.EXPERIMENT_8K]) {
    for (const k of [1, 3, 5]) {
      results.push(await runSwitchingScenario(profile, k));
    }
  }
  const heavy = [];
  for (const profile of [PROFILES.PROD_DEFAULT, PROFILES.EXPERIMENT_4K, PROFILES.EXPERIMENT_8K]) {
    heavy.push(await runHeavySwitchComparison(profile));
  }
  console.log('[P0-4 METRICS]', JSON.stringify(results));
  console.log('[P0-4 HEAVY]', JSON.stringify(heavy));

  for (const r of results) {
    assert.equal(r.duplicateInjections, 0);
    assert.equal(r.continueExtraBytes, 0);
  }
  const hDefault = heavy.find((x) => x.profile === 'PROD_DEFAULT');
  const hExp4 = heavy.find((x) => x.profile === 'EXPERIMENT_4K');
  const hExp8 = heavy.find((x) => x.profile === 'EXPERIMENT_8K');
  assert.equal(hDefault.budgetMode, 'default_base');
  assert.equal(hExp4.budgetMode, 'expanded');
  assert.equal(hExp8.budgetMode, 'expanded');
  assert.ok(hExp8.covered > hExp4.covered && hExp4.covered > hDefault.covered,
    `expected EXP8K (${hExp8.covered}) > EXP4K (${hExp4.covered}) > DEFAULT (${hDefault.covered})`);
});

test('P0-4: custom low ceiling preserves direct quote, open_loops digest reserve, exact omitted count, and bridge byte cap', async () => {
  const lowProfile = {
    name: 'LOW_OPT_IN',
    storage: {
      todayMaxBytes: 1200,
      contextMaxBytes: 1400,
      windowSync: { enabled: true, baseBudgetBytes: 1200, maxBudgetBytes: 2200, maxContextBytes: 2600, digestReserveBytes: 400, clockSkewGraceSec: 5 },
    },
  };
  const h = await createHarness(lowProfile, Date.parse('2026-12-29T19:00:00+08:00'));
  try {
    const sidA = `onebot-private-${OWNER_QQ}-A`;
    const sidB = `onebot-private-${OWNER_QQ}-B`;

    // Seed quoted message first, then create a new open loop while on B so returning to A sees it for the first time
    h.addUser('q-target', '被引用原话【QUOTE_ANCHOR_999】很重要', { sid: sidA });
    await h.turn('q-target', sidA);
    h.bridge.dayDigest.db.prepare(
      "INSERT INTO open_loops (id, chat_id, topic, status, created_at, expires_at, updated_at, mentioned_count) VALUES (?, ?, ?, 'open', ?, ?, ?, 0)"
    ).run('loop-low', `private:${OWNER_QQ}`, '核对固态硬盘型号', h.nowRef.ms, h.nowRef.ms + 86400_000, h.nowRef.ms);
    for (let i = 1; i <= 8; i++) {
      h.nowRef.ms += 10_000;
      h.addUser(`low-u-${i}`, `低上限问题_${i}：` + '显卡功耗'.repeat(35), { sid: sidB });
      h.addBot(`low-b-${i}`, `低上限回复_${i}：` + '电源余量'.repeat(35), { sid: sidB, traceId: `tr-low-${i}`, tsOffset: 1 });
    }
    h.nowRef.ms += 10_000;
    h.addUser('u-with-quote', '帮我看下这句', { sid: sidA, replyTo: 'q-target' });
    const tc = await h.turn('u-with-quote', sidA);
    const ws = tc.sections.diagnostics.windowSync;
    const totalBridgeBytes = Buffer.byteLength(tc.sections.annotationText || '', 'utf8')
      + Buffer.byteLength(tc.sections.deltaText || '', 'utf8');

    // Direct quote prioritized
    assert.ok((tc.sections.direct || '').includes('QUOTE_ANCHOR_999'), 'direct quote must survive low ceiling');
    // Digest open_loop reserve survives overflow
    assert.ok((tc.sections.dayText || '').includes('核对固态硬盘型号'), 'open_loop reserve must survive low ceiling');
    // Exact bridge byte cap respected
    assert.ok(totalBridgeBytes <= ws.contextCeilingBytes, `expected ${totalBridgeBytes} <= ${ws.contextCeilingBytes}`);
    assert.equal(tc.sections.diagnostics.overBudget, false);
    // Exact omitted count matches notice
    assert.equal(ws.omittedExchanges, ws.candidateExchanges - ws.selectedExchanges);
    assert.ok(ws.omittedExchanges > 0);
    assert.ok((tc.sections.dayText || '').includes(`另有 ${ws.omittedExchanges} 组较早未同步问答`));
  } finally {
    await h.close();
  }
});

test('P0-4: covers long/burst/segmented, 04:00 rollover, recall, compaction, retry, budget exhaustion + open_loops, cross-channel, and privacy isolation', async () => {
  const h = await createHarness(PROFILES.EXPERIMENT_8K, Date.parse('2026-12-29T02:30:00+08:00'));
  try {
    const sidA = `onebot-private-${OWNER_QQ}-A`;
    const sidB = `onebot-private-${OWNER_QQ}-B`;

    h.bridge.dayDigest.db.prepare(
      "INSERT INTO open_loops (id, chat_id, topic, status, created_at, expires_at, updated_at, mentioned_count) VALUES (?, ?, ?, 'open', ?, ?, ?, 0)"
    ).run('loop-gpu', `private:${OWNER_QQ}`, '给备用机选一张显卡', h.nowRef.ms, h.nowRef.ms + 86400_000, h.nowRef.ms);

    const u1 = h.addUser('u-pre4', '凌晨两点半问：明天记得帮我查PM991', { sid: sidA });
    h.addBot('b-pre4-fail', '这条发送失败不应同步', { sid: sidA, confirmed: false, traceId: 'tr-pre4', tsOffset: 1 });
    h.addBot('b-pre4-seg1', '记下啦，先看PM991成色', { sid: sidA, confirmed: true, traceId: 'tr-pre4', tsOffset: 2 });
    h.addBot('b-pre4-seg2', '还有通电时间也得问清楚', { sid: sidA, confirmed: true, traceId: 'tr-pre4', tsOffset: 3 });

    const uRec = h.addUser('u-recalled', '这条马上要撤回的秘密词', { sid: sidA, tsOffset: 5 });
    h.bridge.conversationDay.revokeMessage(`private:${OWNER_QQ}`, 'u-recalled');
    assert.ok(u1.seq > 0 && uRec.seq > 0);

    h.nowRef.ms = Date.parse('2026-12-29T04:05:00+08:00');
    h.addUser('u-b-ask', '四点过了，刚才说的还算吗', { sid: sidB });
    const tcB = await h.turn('u-b-ask', sidB);
    const dtB = tcB.sections.dayText;
    assert.ok(dtB.includes('PM991'));
    assert.ok(dtB.includes('记下啦，先看PM991成色'));
    assert.ok(dtB.includes('还有通电时间也得问清楚'));
    assert.ok(dtB.includes('给备用机选一张显卡'));
    assert.equal(dtB.includes('这条发送失败不应同步'), false);
    assert.equal(dtB.includes('这条马上要撤回的秘密词'), false);

    for (let i = 0; i < 16; i++) {
      h.nowRef.ms += 10_000;
      const bigU = `长消息问题_${i}：` + '显卡测试'.repeat(65);
      const bigB = `长消息回复_${i}：` + '电源功耗'.repeat(65);
      h.addUser(`flood-u-${i}`, bigU, { sid: sidB });
      h.addBot(`flood-b-${i}`, bigB, { sid: sidB, traceId: `tr-flood-${i}`, tsOffset: 1 });
    }
    h.nowRef.ms += 20_000;
    h.addUser('u-after-flood', '回来问一句预算耗尽', { sid: sidA });
    const tcFlood = await h.turn('u-after-flood', sidA);
    const wsFlood = tcFlood.sections.diagnostics.windowSync;
    const totalSectionBytes = Buffer.byteLength(tcFlood.sections.annotationText || '', 'utf8')
      + Buffer.byteLength(tcFlood.sections.deltaText || '', 'utf8');
    assert.ok(wsFlood.omittedExchanges > 0);
    assert.ok(tcFlood.sections.dayText.includes('[跨窗口提示]'));
    assert.ok(tcFlood.sections.dayText.includes('长消息问题_15'));
    assert.ok(totalSectionBytes <= wsFlood.contextCeilingBytes, `expected ${totalSectionBytes} <= ${wsFlood.contextCeilingBytes}`);

    h.nowRef.ms += 10_000;
    h.addUser('u-compact', '压缩后继续聊', { sid: sidA });
    const tcCmp = await h.turn('u-compact', sidA, { windowGen: 1, compacted: true });
    assert.equal(tcCmp.sections.diagnostics.windowSync.mode, 'compacted_window');

    h.nowRef.ms += 10_000;
    h.addUser('bili-ask', '在B站也问一下', { chatId: 'bili:owner', userId: '500100', sid: 'bili-whale-chat-w-x1' });
    const tcBili = await h.turn('bili-ask', 'bili-whale-chat-w-x1', { chatId: 'bili:owner' });
    assert.ok(tcBili.sections.dayText.includes('长消息问题_15'));

    h.addUser('other-ask', '陌生人询问', { chatId: `private:${OTHER_QQ}`, userId: OTHER_QQ, sid: `onebot-private-${OTHER_QQ}-s1` });
    const tcOther = await h.turn('other-ask', `onebot-private-${OTHER_QQ}-s1`, { chatId: `private:${OTHER_QQ}` });
    assert.equal((tcOther.sections.dayText || '').includes('PM991'), false);
    assert.equal((tcOther.sections.dayText || '').includes('长消息问题_15'), false);

    h.addUser('sub-ask', 'subagent probe', { sid: `onebot-private-${OWNER_QQ}-subagent-1` });
    const tcSub = await h.turn('sub-ask', `onebot-private-${OWNER_QQ}-subagent-1`);
    assert.equal(tcSub.sections.diagnostics.windowSync, undefined);
  } finally {
    await h.close();
  }
});

test('P0-4: clock-skew tolerance keeps bot reply 2s ahead of current turn timestamp', async () => {
  const h = await createHarness(PROFILES.EXPERIMENT_8K, Date.parse('2026-12-29T19:00:00+08:00'));
  try {
    const sidA = `onebot-private-${OWNER_QQ}-A`;
    const sidB = `onebot-private-${OWNER_QQ}-B`;
    h.addUser('u-skew', '时钟偏移提问', { sid: sidA, tsOffset: 0 });
    h.addBot('b-skew', '时钟快两秒的回复', { sid: sidA, traceId: 'tr-skew', tsOffset: 2 });
    h.addUser('u-next', '立刻切换窗口提问', { sid: sidB, tsOffset: 0 });
    const tc = await h.turn('u-next', sidB);
    assert.ok(tc.sections.dayText.includes('时钟快两秒的回复'));
  } finally {
    await h.close();
  }
});
