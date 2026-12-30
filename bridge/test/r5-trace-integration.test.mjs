import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge, cleanOutboundMessage, stripIntrospect, sanitizeOutboundLeak } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { sanitizeMediaAnswer } from '../src/whale-media.mjs';
import { shareVideo } from '../src/qq-actions.mjs';
import { observeTools } from '../adapters/dsh-bridge-context/tool-observer.mjs';

const OWNER_QQ = '111222333';
const BOT_QQ = '999888777';

async function startBridge(dbFile, nowRef, { httpToken = '' } = {}) {
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    http: { accessToken: httpToken },
    storage: { dbPath: dbFile, participationContext: true, todayMaxBytes: 2000, contextMaxBytes: 4800 },
    logging: { dir: path.dirname(dbFile), console: false, audit: true },
    behavior: {
      dryRun: true,
      botQQ: BOT_QQ,
      botNick: 'Bot',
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
  const headers = httpToken ? { Authorization: `Bearer ${httpToken}` } : {};
  return {
    bridge,
    base,
    get: (p) => fetch(base + p, { headers }).then(async (r) => ({ status: r.status, json: await r.json() })),
    post: (p, body) => fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() })),
    close: () => bridge.stop(),
  };
}

test('trace §6: GET /audit/delivery returns read-only sanitized stats with turnWindowCoverage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-t6-audit-'));
  const nowRef = { ms: Date.parse('2026-12-30T18:00:00+08:00') };
  const h = await startBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    h.bridge.storage.recordMessage({
      chatType: 'group', chatId: 'group:200000001', userId: BOT_QQ, nick: 'Bot',
      isBot: true, triggered: false, messageId: 'm-old', ts: Math.floor((nowRef.ms - 48 * 3600_000) / 1000),
      textSummary: 'OLD_SECRET_LINE', rawText: 'OLD_SECRET_LINE',
    });
    const res = await h.get('/audit/delivery?sinceDays=7');
    assert.equal(res.status, 200);
    assert.equal(res.json.inputs.readOnly, true);
    assert.ok(res.json.turnWindowCoverage && typeof res.json.turnWindowCoverage.turnsCount === 'number');
    assert.equal(JSON.stringify(res.json).includes('OLD_SECRET_LINE'), false);
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trace §6: /channel/outbound sanitizes think/introspect tags, drops silent introspect, and audits attribution conflicts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-t6-out-'));
  const nowRef = { ms: Date.parse('2026-12-30T18:10:00+08:00') };
  const h = await startBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const audits = [];
    const origAudit = h.bridge.logger.audit.bind(h.bridge.logger);
    h.bridge.logger.audit = (ev) => { audits.push(ev); return origAudit(ev); };

    // 1. Strip <think> and <内省> before storing
    const okRes = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '<think>internal</think>Hello!<内省>calm</内省>',
      messageId: 'm-clean-1',
      confirmed: true,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.confirmed, true);
    const stored = h.bridge.storage.db.prepare('SELECT raw_text FROM messages WHERE message_id=?').get('m-clean-1');
    assert.equal(stored.raw_text, 'Hello!');

    // 2. Pure introspect is dropped silently and not saved into messages
    const silentRes = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      text: '<内省>stay quiet</内省>',
      messageId: 'm-silent-1',
      confirmed: true,
    });
    assert.equal(silentRes.status, 200);
    assert.equal(silentRes.json.dropped, true);
    assert.equal(silentRes.json.dropReason, 'silent_introspect');
    assert.equal(h.bridge.storage.db.prepare('SELECT * FROM messages WHERE message_id=?').get('m-silent-1'), undefined);

    // 3. Invalid sessionId emits attribution_rejected audit event
    const rejRes = await h.post('/channel/outbound', {
      chatId: 'bili:owner',
      sessionId: 'onebot-group-999999-bad',
      text: 'SAFE_TEXT',
      messageId: 'm-rej-1',
      confirmed: true,
    });
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.json.attributionRejected, true);
    assert.ok(audits.some((a) => a.action === 'attribution_rejected' && a.reason === 'invalid_session_id'));
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trace §6: handleDownstreamAction records silent_introspect, no-echo send, and upstream-offline failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-r5-t6-down-'));
  const nowRef = { ms: Date.parse('2026-12-30T18:20:00+08:00') };
  const h = await startBridge(path.join(tmpDir, 'gw.db'), nowRef);
  try {
    const chatId = 'group:200000001';
    const trace = 'group:200000001/in-1';
    h.bridge.control.start(chatId, 'in-1', trace, {}, 'onebot-group-200000001-s1', 'at', OWNER_QQ);
    h.bridge.control.adopt({ chatId, mid: 'in-1', traceId: trace });

    // Silent introspect sets introspect on active trace
    await h.bridge.handleDownstreamAction(JSON.stringify({
      action: 'send_group_msg',
      params: {
        group_id: 200000001,
        message: [
          { type: 'reply', data: { id: 'in-1' } },
          { type: 'text', data: { text: '<内省>skipping politely</内省>' } },
        ],
      },
      echo: 'e-silent',
    }));
    assert.equal(h.bridge.control.recent.get(trace).introspect, 'skipping politely');

    // Upstream offline marks result(false) and cleans trackedOutbound
    h.bridge.upstream = null;
    await h.bridge.handleDownstreamAction(JSON.stringify({
      action: 'send_group_msg',
      params: {
        group_id: 200000001,
        message: [
          { type: 'reply', data: { id: 'in-1' } },
          { type: 'text', data: { text: 'will drop offline' } },
        ],
      },
      echo: 'e-offline',
    }));
    assert.equal(h.bridge.trackedOutbound.has('e-offline'), false);
    assert.equal(h.bridge.control.recent.get(trace).status, '发送失败');

    // Upstream open without echo marks result(true) with no-echo-* id
    const trace2 = 'group:200000001/in-2';
    h.bridge.control.start(chatId, 'in-2', trace2, {}, 'onebot-group-200000001-s1', 'at', OWNER_QQ);
    h.bridge.control.adopt({ chatId, mid: 'in-2', traceId: trace2 });
    h.bridge.upstream = { readyState: 1, send: () => {} };
    await h.bridge.handleDownstreamAction(JSON.stringify({
      action: 'send_group_msg',
      params: {
        group_id: 200000001,
        message: [
          { type: 'reply', data: { id: 'in-2' } },
          { type: 'text', data: { text: 'hello no echo' } },
        ],
      },
    }));
    const tracked2 = h.bridge.control.recent.get(trace2);
    assert.ok(tracked2.replies.some((r) => String(r).startsWith('no-echo-')));
  } finally {
    await h.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trace §6: observeTools maps explicit retryOf to anonymized UUID only', async () => {
  const sent = [];
  const obs = observeTools('http://127.0.0.1:0/bridge', '', async (b) => { sent.push(b); });
  try {
    const info = { sid: 's1', turn: 1, traceId: 't1' };
    obs.event(info, { type: 'tool/call', data: { turn: 1, callId: 'raw-1', name: 'whale_memory' } });
    obs.event(info, { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'raw-1', isError: true } } });
    obs.event(info, { type: 'tool/call', data: { turn: 1, callId: 'raw-2', name: 'whale_memory', retryOf: 'raw-1' } });
    obs.event(info, { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'raw-2', isError: false } } });
    assert.equal(sent.length, 2);
    assert.equal(sent[0].retryOf, undefined);
    assert.equal(sent[1].retryOf, sent[0].call);
    assert.notEqual(sent[1].retryOf, 'raw-1');
  } finally {
    obs.close();
  }
});

test('trace §6: sanitizeMediaAnswer strips leaks and shareVideo attributes confirmed send', async () => {
  const sanitizers = { cleanOutboundMessage, stripIntrospect, sanitizeOutboundLeak };
  assert.equal(
    sanitizeMediaAnswer('<think>secret</think>晴天<内省>ok</内省>', 'fallback', sanitizers),
    '晴天',
  );
  assert.equal(
    sanitizeMediaAnswer('<内省>only</内省>', 'fallback', sanitizers),
    'fallback',
  );

  // shareVideo attribution
  const calls = [];
  const fakeBridge = {
    cfg: { behavior: { dryRun: false } },
    now: () => 123456,
    turnTrace: {
      find: (chat, mid) => (chat === 'group:200000001' && mid === 'm1'
        ? { traceId: 't-vid', prepared: Date.now() }
        : null),
    },
    storage: {
      db: {
        prepare: () => ({ all: () => [{ user_id: OWNER_QQ }] }),
      },
    },
    control: {
      recent: new Map([['t-vid', { chat: 'group:200000001', sid: 'onebot-group-200000001-s1', mid: 'm1', ended: false, replies: [] }]]),
      result: (meta, id, ok) => calls.push({ meta, id, ok }),
    },
    callUpstream: async () => ({ message_id: 9876 }),
  };
  const r = await shareVideo(
    fakeBridge,
    { traceId: 't-vid', mid: 'm1', chatId: 'group:200000001', sessionId: 'onebot-group-200000001-s1', video: 'BV1xx411c7mD' },
    () => false,
    async () => [{ type: 'text', data: { text: 'card' } }],
  );
  assert.equal(r.status, 'sent');
  assert.deepEqual(calls, [{ meta: { trace: 't-vid', chatId: 'group:200000001', ts: 123456 }, id: '9876', ok: true }]);
});
