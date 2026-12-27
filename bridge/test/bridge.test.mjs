import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { normalizeConfig } from '../src/config.mjs';
import { WhaleBridge } from '../src/bridge.mjs';

function freePort(srv) {
  return srv.address().port;
}

test('WhaleBridge end-to-end: echo isolation, primary/tap roles, whale cmd, context HTTP, outbound cleanup', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-e2e-'));
  const upstreamCalls = [];

  // Mock SnowLuma upstream WS server
  const mockUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => mockUpstream.once('listening', r));
  const upPort = freePort(mockUpstream);

  let upConn;
  mockUpstream.on('connection', (ws) => {
    upConn = ws;
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString());
      upstreamCalls.push(req);
      ws.send(JSON.stringify({
        status: 'ok',
        retcode: 0,
        data: { message_id: 9001, app_version: '2.3.4-node', time: 120 },
        echo: req.echo,
      }));
    });
  });

  // Allocate a random free port for bridge by checking ephemeral port first
  const probeSrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probeSrv.once('listening', r));
  const downPort = freePort(probeSrv);
  await new Promise((r) => probeSrv.close(r));

  const cfg = normalizeConfig({
    upstream: { url: `ws://127.0.0.1:${upPort}` },
    downstream: { listen: `127.0.0.1:${downPort}`, path: '/onebot/v11/ws', accessToken: 'tok-test' },
    storage: { dbPath: 'data/gw.db' },
    logging: { dir: 'logs', console: false, audit: true },
    behavior: {
      botQQ: '10001',
      adminUsers: ['10002'],
      groups: ['100000001'],
      mood: { enabled: false },
      inboundQueue: { enabled: false },
      trigger: { randomPoke: { enabled: false } },
    },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg);
  await bridge.start();
  await new Promise((r) => setTimeout(r, 80));

  // Connect primary & tap downstream clients
  const primaryMsgs = [];
  const tapMsgs = [];
  const primary = new WebSocket(`ws://127.0.0.1:${downPort}/onebot/v11/ws`, {
    headers: { Authorization: 'Bearer tok-test' },
  });
  primary.on('message', (d) => primaryMsgs.push(JSON.parse(d.toString())));
  await new Promise((r) => primary.once('open', r));

  const tap = new WebSocket(`ws://127.0.0.1:${downPort}/onebot/v11/ws?role=tap&access_token=tok-test`);
  tap.on('message', (d) => tapMsgs.push(JSON.parse(d.toString())));
  await new Promise((r) => tap.once('open', r));
  t.after(async () => {
    primary.terminate();
    tap.terminate();
    await bridge.stop();
    await new Promise((r) => mockUpstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1. Background group chatter -> stored, NOT forwarded
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 111,
    message_id: 101,
    time: 1700000000,
    sender: { card: '群友A' },
    message: [{ type: 'text', data: { text: '今天吃啥' } }],
  }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(primaryMsgs.length, 0);

  // 2. Whale command handled by bridge directly; bridge echo MUST NOT reach primary
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 10002,
    message_id: 102,
    time: 1700000010,
    sender: { card: '管理员' },
    message: [{ type: 'text', data: { text: '! 免打扰' } }],
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(primaryMsgs.length, 0);
  assert.ok(upstreamCalls.some((c) => c.action === 'send_group_msg' && c.echo.startsWith('wg:')));
  assert.equal(bridge.storage.getGroupMode('group:100000001').keyword, false);

  // 3. Explicit @bot passes through to primary + tap, and HTTP turn-context returns delta
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 222,
    message_id: 103,
    time: 1700000020,
    sender: { card: '群友B' },
    message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' 看看' } }],
  }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(primaryMsgs.length, 1);
  assert.equal(tapMsgs.length, 1);

  const ctxRes = await fetch(`http://127.0.0.1:${downPort}/bridge/turn-context?chatId=group:100000001&mid=103&consume=1`).then((r) => r.json());
  assert.equal(ctxRes.deltaMessages.length, 1);
  assert.equal(ctxRes.deltaMessages[0].text, '今天吃啥');

  // 4. Primary outbound cleans leaked <user_message> and upstream echo routes back to primary
  const echoed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      primary.off('message', onEcho);
      reject(new Error('Timed out waiting for dsh-req-1 echo'));
    }, 3000);
    function onEcho(data) {
      if (JSON.parse(data.toString()).echo !== 'dsh-req-1') return;
      clearTimeout(timer);
      primary.off('message', onEcho);
      resolve();
    }
    primary.on('message', onEcho);
  });
  primary.send(JSON.stringify({
    action: 'send_group_msg',
    params: {
      group_id: 100000001,
      message: [{ type: 'text', data: { text: '吃面吧 <user_message qq="222" nickname="群友B">看看</user_message>' } }],
    },
    echo: 'dsh-req-1',
  }));
  await echoed;
  const sentToUp = upstreamCalls.find((c) => c.echo === 'dsh-req-1');
  assert.equal(sentToUp.params.message[0].data.text, '吃面吧');
  assert.ok(primaryMsgs.some((m) => m.echo === 'dsh-req-1'));

  // 5. Audit & status HTTP endpoints work
  const statusRes = await fetch(`http://127.0.0.1:${downPort}/bridge/status`).then((r) => r.json());
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.counters.outboundCleaned, 1);

  const logsRes = await fetch(`http://127.0.0.1:${downPort}/bridge/logs?type=audit&lines=20`).then((r) => r.json());
  assert.ok(logsRes.count >= 2);

  const waitClose = (ws) => (ws.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise((r) => ws.once('close', r)));
  primary.close();
  tap.close();
  await Promise.all([waitClose(primary), waitClose(tap)]);
});

test('poke notices targeting bot merge into a single pseudo-message', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-poke-'));
  const mockUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => mockUpstream.once('listening', r));
  const upPort = freePort(mockUpstream);

  let upConn;
  mockUpstream.on('connection', (ws) => {
    upConn = ws;
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString());
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9001 }, echo: req.echo }));
    });
  });

  const probeSrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probeSrv.once('listening', r));
  const downPort = freePort(probeSrv);
  await new Promise((r) => probeSrv.close(r));

  const cfg = normalizeConfig({
    upstream: { url: `ws://127.0.0.1:${upPort}` },
    downstream: { listen: `127.0.0.1:${downPort}`, path: '/onebot/v11/ws', accessToken: 'tok-test' },
    storage: { dbPath: 'data/gw.db' },
    logging: { dir: 'logs', console: false, audit: false },
    behavior: {
      botQQ: '10001',
      groups: ['100000001'],
      inboundQueue: { enabled: false },
      trigger: { randomPoke: { enabled: false } },
      pokeMerge: { enabled: true, windowMs: 60 },
    },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg);
  await bridge.start();
  await new Promise((r) => setTimeout(r, 80));

  const primaryMsgs = [];
  const primary = new WebSocket(`ws://127.0.0.1:${downPort}/onebot/v11/ws`, {
    headers: { Authorization: 'Bearer tok-test' },
  });
  primary.on('message', (d) => primaryMsgs.push(JSON.parse(d.toString())));
  await new Promise((r) => primary.once('open', r));

  // 3 pokes from different users within the merge window
  for (const uid of [111, 222, 333]) {
    upConn.send(JSON.stringify({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 100000001,
      user_id: uid,
      target_id: 10001,
      time: 1700000000,
    }));
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 140));

  assert.equal(primaryMsgs.length, 1);
  const merged = primaryMsgs[0];
  assert.equal(merged.post_type, 'message');
  assert.equal(merged.message_type, 'group');
  assert.equal(merged.raw_message, '[戳一戳×3]');
  assert.ok(merged.message.some((s) => s.type === 'at' && s.data.qq === '10001'));

  // A poke targeting someone else is relayed raw (not merged away)
  const before = primaryMsgs.length;
  upConn.send(JSON.stringify({
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: 100000001,
    user_id: 444,
    target_id: 999999,
    time: 1700000100,
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(primaryMsgs.length > before);

  const waitClose = (ws) => (ws.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise((r) => ws.once('close', r)));
  primary.close();
  await waitClose(primary);
  await bridge.stop();
  await new Promise((r) => mockUpstream.close(r));
  await new Promise((r) => setTimeout(r, 20));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('group uses sender.card while private and /debug/targets strictly use QQ nickname', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-names-'));
  const groupsMd = path.join(tmpDir, 'whale-groups.md');
  fs.writeFileSync(
    groupsMd,
    '# 群成员\n\n## 测试群（100000001）\n- 100000001 = 群名片甲（昵称 测试主人）\n- 3333333333 = 群昵称而已（昵称 真QQ名）\n',
    'utf8'
  );

  const mockUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => mockUpstream.once('listening', r));
  const upPort = freePort(mockUpstream);

  let upConn;
  mockUpstream.on('connection', (ws) => {
    upConn = ws;
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString());
      let data = {};
      if (req.action === 'get_group_list') {
        data = [{ group_id: 100000001, group_name: '测试群' }];
      } else if (req.action === 'get_friend_list') {
        data = [{ user_id: 100000001, nickname: '测试主人', remark: '备注名' }];
      } else if (req.action === 'get_stranger_info') {
        data = String(req.params?.user_id) === '4444444444'
          ? { user_id: 4444444444, nickname: '陌生人QQ昵称' }
          : null;
      }
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
    });
  });

  const probeSrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probeSrv.once('listening', r));
  const downPort = freePort(probeSrv);
  await new Promise((r) => probeSrv.close(r));

  const cfg = normalizeConfig({
    upstream: { url: `ws://127.0.0.1:${upPort}` },
    downstream: { listen: `127.0.0.1:${downPort}`, path: '/onebot/v11/ws', accessToken: 'tok-test' },
    storage: { dbPath: 'data/gw.db' },
    logging: { dir: 'logs', console: false, audit: false },
    behavior: {
      botQQ: '10001',
      groups: ['100000001'],
      privatePolicy: 'all',
      mood: { enabled: false },
      inboundQueue: { enabled: false },
      trigger: { randomPoke: { enabled: false } },
    },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg);
  bridge.runtimePaths.groupsPath = groupsMd;
  await bridge.start();
  await new Promise((r) => setTimeout(r, 80));

  t.after(async () => {
    await bridge.stop();
    await new Promise((r) => mockUpstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });

  // Same QQ sends a group msg (should store group card) and a private msg (must store QQ nickname)
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 100000001,
    message_id: 201,
    time: 1700000000,
    sender: { card: '群名片甲', nickname: '测试主人' },
    message: [{ type: 'text', data: { text: '群里说话' } }],
  }));
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    user_id: 100000001,
    message_id: 202,
    time: 1700000010,
    sender: { card: '群名片甲', nickname: '测试主人' },
    message: [{ type: 'text', data: { text: '私聊说话' } }],
  }));
  // Non-friend private message missing nickname in payload (should resolve via get_stranger_info, ignoring numeric nick)
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    user_id: 4444444444,
    message_id: 203,
    time: 1700000020,
    sender: {},
    message: [{ type: 'text', data: { text: '陌生人私聊' } }],
  }));
  // Private message where upstream offline & only whale-groups.md fallback exists
  bridge.storage.recordMessage({
    chatType: 'private',
    chatId: 'private:3333333333',
    userId: '3333333333',
    nick: '3333333333',
    title: '',
    isAdmin: false,
    isBot: false,
    triggered: true,
    messageId: '204',
    ts: 1700000030,
    textSummary: 'hi',
    rawText: 'hi',
  });
  await new Promise((r) => setTimeout(r, 80));

  const grpRow = bridge.storage.db.prepare("SELECT nick FROM messages WHERE chat_id='group:100000001'").get();
  const privRow = bridge.storage.db.prepare("SELECT nick FROM messages WHERE chat_id='private:100000001'").get();
  assert.equal(grpRow.nick, '群名片甲');
  assert.equal(privRow.nick, '测试主人');

  const res = await fetch(`http://127.0.0.1:${downPort}/bridge/debug/targets`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const byId = Object.fromEntries(body.privates.map((p) => [p.id, p.name]));
  assert.equal(byId['private:100000001'], '测试主人');
  assert.equal(byId['private:4444444444'], '陌生人QQ昵称');
  assert.equal(byId['private:3333333333'], '真QQ名');
});

test('session full-permission toggle is per-chat, admin-only, resets on new session / 收权 / 换气 / /new', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-perm-'));
  const mockUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => mockUpstream.once('listening', r));
  const upPort = freePort(mockUpstream);

  let upConn;
  const sentReplies = [];
  mockUpstream.on('connection', (ws) => {
    upConn = ws;
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.action === 'send_private_msg' || req.action === 'send_group_msg') {
        sentReplies.push({ action: req.action, params: req.params });
      }
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9002 }, echo: req.echo }));
    });
  });

  const probeSrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probeSrv.once('listening', r));
  const downPort = freePort(probeSrv);
  await new Promise((r) => probeSrv.close(r));

  const cfg = normalizeConfig({
    upstream: { url: `ws://127.0.0.1:${upPort}` },
    downstream: { listen: `127.0.0.1:${downPort}`, path: '/onebot/v11/ws', accessToken: 'tok-test' },
    storage: { dbPath: 'data/gw.db' },
    logging: { dir: 'logs', console: false, audit: false },
    behavior: {
      botQQ: '10001',
      adminUsers: ['10002'],
      groups: ['100000001'],
      privatePolicy: 'all',
      mood: { enabled: false },
      inboundQueue: { enabled: false },
      trigger: { randomPoke: { enabled: false } },
      commands: { prefix: '鲸', aliases: { 换气: 'reset' } },
    },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg);
  await bridge.start();
  await new Promise((r) => setTimeout(r, 80));

  t.after(async () => {
    await bridge.stop();
    await new Promise((r) => mockUpstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const getPerm = async (chatId, sessionId = '') => {
    const qs = new URLSearchParams({ chatId, sessionId });
    const r = await fetch(`http://127.0.0.1:${downPort}/bridge/session-permission?${qs.toString()}`, {
      headers: { Authorization: 'Bearer tok-test' },
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  let mid = 500;
  const sendPriv = async (uid, text) => {
    upConn.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      user_id: uid,
      message_id: ++mid,
      time: 1700000000 + mid,
      sender: { nickname: '测试' },
      message: [{ type: 'text', data: { text } }],
    }));
    await new Promise((r) => setTimeout(r, 60));
  };

  // Non-admin denied
  await sendPriv(99999, '鲸 全权');
  let p = await getPerm('private:99999', 'onebot-private-99999-s1');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);

  // Admin enables in private:10002; group:100000001 must stay isolated
  await sendPriv(10002, '鲸 全权');
  p = await getPerm('private:10002', 'onebot-private-10002-s1');
  assert.equal(p.mode, 'danger-full-access');
  assert.equal(p.active, true);
  const gPerm = await getPerm('group:100000001', 'onebot-group-100000001-g1');
  assert.equal(gPerm.mode, 'workspace-write');
  assert.equal(gPerm.active, false);

  // Subsequent turn in same session stays elevated
  p = await getPerm('private:10002', 'onebot-private-10002-s1');
  assert.equal(p.mode, 'danger-full-access');
  assert.equal(p.active, true);

  // New session id auto-reverts to workspace-write
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);

  // Re-enable and explicitly close with 鲸 收权
  await sendPriv(10002, '鲸全权');
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'danger-full-access');
  await sendPriv(10002, '鲸 收权');
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);
  assert.equal(p.explicit, true);

  // Re-enable and close with 鲸 全权 关
  await sendPriv(10002, '鲸 全权');
  assert.equal((await getPerm('private:10002', 'onebot-private-10002-s2')).active, true);
  await sendPriv(10002, '鲸 全权 关');
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);

  // Re-enable and clear with 鲸 换气 (reset)
  await sendPriv(10002, '鲸 全权');
  assert.equal((await getPerm('private:10002', 'onebot-private-10002-s2')).active, true);
  await sendPriv(10002, '鲸 换气');
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);

  // Re-enable and clear with /new
  await sendPriv(10002, '鲸 全权');
  assert.equal((await getPerm('private:10002', 'onebot-private-10002-s2')).active, true);
  await sendPriv(10002, '/new');
  p = await getPerm('private:10002', 'onebot-private-10002-s2');
  assert.equal(p.mode, 'workspace-write');
  assert.equal(p.active, false);
});

test('WhaleBridge owner-dm: non-admin rejected, owner group turn allowed, studio source allowed', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-ownerdm-'));
  const upstreamCalls = [];
  const execCalls = [];

  const mockUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => mockUpstream.once('listening', r));
  const upPort = freePort(mockUpstream);
  let upConn;
  mockUpstream.on('connection', (ws) => {
    upConn = ws;
    ws.on('message', (raw) => {
      const req = JSON.parse(raw.toString());
      upstreamCalls.push(req);
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9100 }, echo: req.echo }));
    });
  });

  const probeSrv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => probeSrv.once('listening', r));
  const downPort = freePort(probeSrv);
  await new Promise((r) => probeSrv.close(r));

  const cfg = normalizeConfig({
    upstream: { url: `ws://127.0.0.1:${upPort}` },
    downstream: { listen: `127.0.0.1:${downPort}`, path: '/onebot/v11/ws', accessToken: 'tok-test' },
    storage: { dbPath: 'data/gw.db' },
    logging: { dir: 'logs', console: false, audit: false },
    behavior: {
      botQQ: '10001',
      adminUsers: ['10002'],
      groups: ['100000001'],
      mood: { enabled: false },
      inboundQueue: { enabled: false },
      trigger: { randomPoke: { enabled: false } },
    },
  }, tmpDir);

  const bridge = new WhaleBridge(cfg, {
    execHelper: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      return { code: 0, stdout: 'owner_notified\n', stderr: '' };
    },
  });
  await bridge.start();
  await new Promise((r) => setTimeout(r, 80));

  t.after(async () => {
    await bridge.stop();
    await new Promise((r) => mockUpstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const postOwnerDm = async (body) => {
    const r = await fetch(`http://127.0.0.1:${downPort}/bridge/owner-dm`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-test', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };

  // Status endpoint works
  const stRes = await fetch(`http://127.0.0.1:${downPort}/bridge/owner-dm/status`, {
    headers: { Authorization: 'Bearer tok-test' },
  });
  assert.equal(stRes.status, 200);
  const stJson = await stRes.json();
  assert.equal(stJson.ownerConfigured, true);

  // Non-admin in group is rejected (403 owner_only)
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 99999,
    message_id: 701,
    time: Math.floor(Date.now() / 1000),
    sender: { nickname: '路人' },
    message: [{ type: 'text', data: { text: '发链接' } }],
  }));
  await new Promise((r) => setTimeout(r, 60));
  const denied = await postOwnerDm({ chatId: 'group:100000001', kind: 'link', url: 'https://example.com' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'owner_only');

  // Owner in group is allowed for link, gui, handoff
  upConn.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    group_id: 100000001,
    user_id: 10002,
    message_id: 702,
    time: Math.floor(Date.now() / 1000),
    sender: { nickname: '主人' },
    message: [{ type: 'text', data: { text: '私发给我' } }],
  }));
  await new Promise((r) => setTimeout(r, 60));

  const linkRes = await postOwnerDm({
    chatId: 'group:100000001',
    kind: 'link',
    url: 'https://haiguitang.net/?roomId=soup-1',
    note: '房间链接',
  });
  assert.equal(linkRes.status, 200);
  assert.equal(linkRes.body.ok, true);
  assert.equal(upstreamCalls.at(-1).action, 'send_private_msg');
  assert.equal(upstreamCalls.at(-1).params.user_id, 10002);
  assert.match(upstreamCalls.at(-1).params.message, /https:\/\/haiguitang\.net\/\?roomId=soup-1/);

  const guiRes = await postOwnerDm({
    chatId: 'group:100000001',
    kind: 'gui',
    url: 'https://haiguitang.net/?roomId=soup-1',
  });
  assert.equal(guiRes.status, 200);
  assert.equal(guiRes.body.ok, true);
  assert.equal(execCalls.at(-1).cmd, '/usr/local/bin/whale-gui');
  assert.deepEqual(execCalls.at(-1).args, ['open']);
  assert.equal(execCalls.at(-1).opts.input, 'https://haiguitang.net/?roomId=soup-1\n');

  const gui = { chatId: 'group:100000001', kind: 'gui', url: 'https://haiguitang.net/' };
  const withMention = { ...gui, url: gui.url + '@' + bridge.botQQ };
  assert.equal((await postOwnerDm(withMention)).body.ok, true);
  assert.equal(execCalls.at(-1).opts.input, gui.url + '\n');
  const publicUrl = 'https://example.org/@profile?q=test#page';
  assert.equal((await postOwnerDm({ ...gui, url: publicUrl })).body.ok, true);
  assert.equal(execCalls.at(-1).opts.input, publicUrl + '\n');
  assert.equal((await postOwnerDm({ ...withMention, source: 'studio' })).body.ok, true);
  assert.equal(execCalls.at(-1).opts.input, withMention.url + '\n');
  const previousCalls = execCalls.length;
  for (const url of ['http://example.org/', 'https://localhost/', 'https://127.0.0.1/',
    'https://[::1]/', 'https://example.org:8080/', 'https://u:p@example.org/', 'file:///etc/',
    'https://example.org/\nextra', 'https://host.internal/']) {
    assert.equal((await postOwnerDm({ ...gui, url })).status, 400);
  }
  assert.equal(execCalls.length, previousCalls);

  const handoffRes = await postOwnerDm({
    chatId: 'group:100000001',
    kind: 'handoff',
    session: '0123456789abcdef01234567',
  });
  assert.equal(handoffRes.status, 200);
  assert.equal(handoffRes.body.ok, true);
  assert.equal(execCalls.at(-1).cmd, '/usr/local/bin/whale-handoff');
  assert.deepEqual(execCalls.at(-1).args, ['--async', '0123456789abcdef01234567']);

  // Studio source allowed without chatId
  const studioRes = await postOwnerDm({
    source: 'studio',
    kind: 'link',
    url: 'https://example.com/test',
  });
  assert.equal(studioRes.status, 200);
  assert.equal(studioRes.body.ok, true);
});
