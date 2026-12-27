import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  parseChatIdFromSessionId,
  extractUserMessageInfo,
  splitRenderedSections,
  apply,
} from '../adapters/dsh-bridge-context/index.js';
import { mountDirectory } from '../adapters/dsh-bridge-context/tool-directory.mjs';

test('parseChatIdFromSessionId supports group, private, and /new collision suffixes', () => {
  assert.equal(parseChatIdFromSessionId('onebot-group-100000001'), 'group:100000001');
  assert.equal(parseChatIdFromSessionId('onebot-group-100000001-mwpa14en'), 'group:100000001');
  assert.equal(parseChatIdFromSessionId('onebot-private-10002-abc123'), 'private:10002');
  assert.equal(parseChatIdFromSessionId('bili-whale'), '');
});

test('extractUserMessageInfo finds latest <user_message mid="..."> ignoring runtime-context', () => {
  const info = extractUserMessageInfo([
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<user_message mid="wrong">' }] },
    { role: 'user', source: { kind: 'plugin:dsh-onebot' }, content: [{ type: 'text', text: '[12:00 A(1)·成员] <user_message qq="1" nickname="A" mid="9988">\nhi\n</user_message>' }] },
  ]);
  assert.equal(info.index, 1);
  assert.equal(info.mid, '9988');
});

test('splitRenderedSections separates bridge annotations from group delta lines', () => {
  const res = splitRenderedSections({
    annotations: { flags: ['random_poke', 'merged_batch'], meta: { mergedCount: 2 } },
    deltaMessages: [{ ts: 1700000000, userId: '11', nick: '甲', isBot: false, text: '吃啥' }],
  });
  assert.match(res.annotationText, /\[随机插话·未@我\]/);
  assert.match(res.annotationText, /连续 2 条消息合并/);
  assert.match(res.deltaText, /\[群聊增量上下文/);
  assert.match(res.deltaText, /甲\(11\): 吃啥/);
});

test('dsh-bridge-context apply injects delta before <user_message> and updates scoped context', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      annotations: { flags: ['random_poke'], meta: {} },
      deltaMessages: [{ ts: 1700000000, userId: '22', nick: '乙', isBot: false, text: '今天好冷' }],
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const handlers = {};
  const contextSpecs = {};
  const mockCtx = {
    on(evt, fn) { handlers[evt] = fn; return () => {}; },
    systemPrompt: {
      section() { return () => {}; },
      context(spec) { contextSpecs[spec.name] = spec; return () => {}; },
    },
  };

  apply(mockCtx, { bridgeUrl: `http://127.0.0.1:${port}/bridge`, timeoutMs: 1000 });

  const agent = {
    session: { id: 'onebot-group-100000001' },
  };

  const userMsg = {
    role: 'user',
    source: { kind: 'plugin:dsh-onebot' },
    content: [{ type: 'text', text: '<user_message qq="33" nickname="丙" mid="555">\n确实\n</user_message>' }],
  };
  const out = await handlers['agent/pre-step'](
    { agent, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMsg] })
  );

  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0].source.kind, 'plugin:dsh-bridge-context');
  assert.match(out.messages[0].content[0].text, /乙\(22\): 今天好冷/);
  assert.equal(out.messages[1], userMsg);
  assert.match(contextSpecs['bridge:turn-annotation'].text({ session: agent.session, agent }), /\[随机插话·未@我\]/);

  await new Promise((r) => srv.close(r));
});

test('dsh-bridge-context applies per-chat model route before step preparation', async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (u.pathname.endsWith('/model-route')) {
      res.end(JSON.stringify({ chatId: 'group:100000001', provider: 'deepseek-official', model: 'deepseek-flash' }));
    } else {
      res.end(JSON.stringify({ annotations: { flags: [], meta: {} }, deltaMessages: [] }));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const handlers = {};
  const mockCtx = {
    on(evt, fn) { handlers[evt] = fn; return () => {}; },
    systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
  };
  apply(mockCtx, { bridgeUrl: `http://127.0.0.1:${port}/bridge`, timeoutMs: 1000 });

  const selected = [];
  const agent = {
    session: { id: 'onebot-group-100000001' },
    model: { select: (sel) => selected.push(sel) },
  };
  const userMsg = {
    role: 'user',
    source: { kind: 'plugin:dsh-onebot' },
    content: [{ type: 'text', text: '<user_message mid="555">\nhi\n</user_message>' }],
  };
  const out = await handlers['agent/pre-step'](
    { agent, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMsg] })
  );

  assert.equal(selected.length, 1);
  assert.deepEqual(selected[0], { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(out.messages.length, 1); // no delta rows → no injection, user message unchanged

  await new Promise((r) => srv.close(r));
});

test('mountDirectory keeps modlens_read_image open, hides read_image, and gates other tools', () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_ALL_QQ = '1';
  try {
    const handlers = {};
    const denied = [];
    const registered = [];
    const mockCtx = {
      on: (ev, fn) => { handlers[ev] = fn; },
    };
    mountDirectory(mockCtx, parseChatIdFromSessionId);

    const agent = {
      session: { id: 'onebot-group-200000001-test' },
      ctx: {
        tools: {
          definitions: () => [
            { name: 'modlens_read_image' },
            { name: 'read_image' },
            { name: 'bash' },
          ],
          executable: () => true,
          restrict: ({ deny }) => {
            denied.push(...deny);
            return () => {};
          },
          register: (tool) => {
            registered.push(tool);
            return () => {};
          },
        },
      },
    };
    handlers['agent/inbox/claimed']({ agent, turn: 1 });
    assert.deepEqual(denied, ['bash', 'read_image']);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, 'whale_open');
    assert.match(registered[0].description, /shell\/bash/);
    assert.doesNotMatch(registered[0].description, /read_image|modlens_read_image/);
  } finally {
    process.env.WHALE_ALL_QQ = prevAll;
  }
});

test('dsh-bridge-context allows disabling or overriding runtimeRules, worldContext, and scene', async () => {
  const sectionsDefault = {};
  apply({
    on: () => () => {},
    systemPrompt: {
      section(spec) { sectionsDefault[spec.name] = spec.text(); return () => {}; },
      context() { return () => {}; },
    },
  }, {});
  assert.ok(sectionsDefault['bridge:runtime-rules']);
  assert.ok(sectionsDefault['bridge:world-context']);

  const sectionsDisabled = {};
  apply({
    on: () => () => {},
    systemPrompt: {
      section(spec) { sectionsDisabled[spec.name] = spec.text(); return () => {}; },
      context() { return () => {}; },
    },
  }, { runtimeRules: false, worldContext: '' });
  assert.equal(sectionsDisabled['bridge:runtime-rules'], undefined);
  assert.equal(sectionsDisabled['bridge:world-context'], undefined);

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      annotations: { flags: [], meta: { sceneTag: 'private-owner' } },
      deltaMessages: [{ ts: 1700000000, userId: '22', nick: '乙', isBot: false, text: 'hi' }],
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const sectionsCustom = {};
  const handlers = {};
  const contextSpecs = {};
  apply({
    on(evt, fn) { handlers[evt] = fn; return () => {}; },
    systemPrompt: {
      section(spec) { sectionsCustom[spec.name] = spec.text(); return () => {}; },
      context(spec) { contextSpecs[spec.name] = spec; return () => {}; },
    },
  }, {
    bridgeUrl: `http://127.0.0.1:${port}/bridge`,
    runtimeRules: 'custom-runtime',
    worldContext: 'custom-world',
    scene: { 'private-owner': '[场景·自定义私聊]' },
  });
  assert.equal(sectionsCustom['bridge:runtime-rules'], 'custom-runtime');
  assert.equal(sectionsCustom['bridge:world-context'], 'custom-world');

  const agent = { session: { id: 'onebot-private-22' } };
  await handlers['agent/pre-step'](
    { agent, signal: { aborted: false } },
    async () => ({
      kind: 'enter',
      messages: [{ role: 'user', source: { kind: 'plugin:dsh-onebot' }, content: [{ type: 'text', text: '<user_message mid="1">hi</user_message>' }] }],
    })
  );
  assert.match(contextSpecs['bridge:turn-annotation'].text({ session: agent.session, agent }), /\[场景·自定义私聊\]/);
  await new Promise((r) => srv.close(r));
});

test('dsh-bridge-context registers bridge:turn-anchor only when turnAnchor is set and only for chat sessions', () => {
  const withoutAnchor = {};
  apply({
    on: () => () => {},
    systemPrompt: {
      section() { return () => {}; },
      context(spec) { withoutAnchor[spec.name] = spec; return () => {}; },
    },
  }, { turnAnchor: '   ' });
  assert.equal(withoutAnchor['bridge:turn-anchor'], undefined);

  const withAnchor = {};
  apply({
    on: () => () => {},
    systemPrompt: {
      section() { return () => {}; },
      context(spec) { withAnchor[spec.name] = spec; return () => {}; },
    },
  }, { turnAnchor: '  [状态锚点] 测试  ' });
  const spec = withAnchor['bridge:turn-anchor'];
  assert.ok(spec);
  assert.equal(spec.order, 915);
  assert.equal(spec.text({ session: { id: 'onebot-private-22' } }), '[状态锚点] 测试');
  assert.equal(spec.text({ session: { id: 'onebot-group-100000001' } }), '[状态锚点] 测试');
  assert.equal(spec.text({ session: { id: 'bili-whale-chat' } }), '[状态锚点] 测试');
  assert.equal(spec.text({ session: { id: 'web-main' } }), '');
});

test('dsh-bridge-context syncs per-session permission presets in system-prompt/assemble', async () => {
  let modeResp = { mode: 'workspace-write', active: false, explicit: false };
  const resetCalls = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/bridge/session-permission') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chatId: u.searchParams.get('chatId'), sessionId: u.searchParams.get('sessionId'), ...modeResp }));
      return;
    }
    if (u.pathname === '/bridge/session-permission/reset') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        resetCalls.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  let currentPreset = 'workspace-write';
  const presetCalls = [];
  const handlers = {};
  const presetsSvc = {
    current: () => currentPreset,
    set: (_session, preset) => { currentPreset = preset; presetCalls.push(preset); },
  };
  apply({
    get: (name) => name === 'permissionPresets' ? presetsSvc : (name === 'sandboxPolicy' ? { resolve: () => ({ workspaceRoot: '/root' }) } : undefined),
    on(evt, fn) { handlers[evt] = fn; return () => {}; },
    systemPrompt: {
      section() { return () => {}; },
      context() { return () => {}; },
    },
  }, { bridgeUrl: `http://127.0.0.1:${port}/bridge` });

  const agent = { session: { id: 'onebot-private-10002-s1', header: { cwd: '/root' } } };
  const makeAssembly = () => ({
    contexts: [
      { name: 'sandbox:policy', text: 'Current DSH file policy: workspace-write.' },
      { name: 'approval:policy', text: 'Approval prompts are enabled.' },
    ],
  });

  // Untouched default session: no set() calls
  const a0 = await handlers['system-prompt/assemble'](makeAssembly(), { agent, scope: agent }, async () => makeAssembly());
  assert.deepEqual(presetCalls, []);
  assert.match(a0.contexts[0].text, /workspace-write/);

  // Elevated session: switches to danger-full-access and rewrites contexts
  modeResp = { mode: 'danger-full-access', active: true, explicit: true };
  const a1 = await handlers['system-prompt/assemble'](makeAssembly(), { agent, scope: agent }, async () => makeAssembly());
  assert.deepEqual(presetCalls, ['danger-full-access']);
  assert.match(a1.contexts[0].text, /danger-full-access/);
  assert.match(a1.contexts[1].text, /disabled/);

  // Explicitly closed via 鲸 收权: switches back to workspace-write and rewrites contexts
  modeResp = { mode: 'workspace-write', active: false, explicit: true };
  const a2 = await handlers['system-prompt/assemble'](makeAssembly(), { agent, scope: agent }, async () => makeAssembly());
  assert.deepEqual(presetCalls, ['danger-full-access', 'workspace-write']);
  assert.match(a2.contexts[0].text, /workspace-write/);
  assert.match(a2.contexts[1].text, /enabled/);

  // Disposed notifies gateway
  handlers['agent/disposed']({ agent });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(resetCalls, [{ chatId: 'private:10002', sessionId: 'onebot-private-10002-s1' }]);

  await new Promise((r) => srv.close(r));
});

test('mountDirectory keeps ALWAYS_OPEN tools open and whale_owner_dm posts to /owner-dm', async () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_ALL_QQ = '1';
  const dmRequests = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/bridge/owner-dm' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        dmRequests.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: 'owner_notified' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const handlers = {};
    const denied = [];
    const registeredTools = [];
    const mockCtx = {
      on: (ev, fn) => { handlers[ev] = fn; return () => {}; },
      systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
      tools: { register: (def) => { registeredTools.push(def); return () => {}; } },
    };
    apply(mockCtx, { bridgeUrl: `http://127.0.0.1:${port}/bridge` });

    const ownerDmTool = registeredTools.find((t) => t.name === 'whale_owner_dm');
    const browser = registeredTools.find(t => t.name === 'whale_browser');
    const video = registeredTools.find(t => t.name === 'whale_video');
    assert.ok(video);
    assert.deepEqual(Object.keys(video.parameters.properties), ['bvid','mode','at']);
    assert.equal((await video.execute({}, {})).text, 'current_turn_required');
    assert.ok(browser);
    const guarded=await browser.execute({op:'gui_open',url:'https://example.com/'},{agent:{session:{id:'onebot-group-200000001-s1'}}});
    assert.equal(JSON.parse(guarded.text).error,'human_control_required');
    assert.equal((await browser.execute({ op: 'open' }, {})).text, 'browser_unavailable');
    assert.ok(ownerDmTool, 'whale_owner_dm should be registered');
    const res = await ownerDmTool.execute(
      { kind: 'link', url: 'https://example.com', note: 'hi' },
      { agent: { session: { id: 'onebot-group-200000001-s1' } } }
    );
    assert.equal(res.text, 'owner_notified');
    assert.equal(dmRequests.length, 1);
    assert.equal(dmRequests[0].chatId, 'group:200000001');
    assert.equal(dmRequests[0].kind, 'link');

    const agent = {
      session: { id: 'onebot-group-200000001-s1' },
      ctx: {
        tools: {
          definitions: () => [
            { name: 'modlens_read_image' },
            { name: 'qq_send_image' },
            { name: 'whale_owner_dm' },
            { name: 'whale_browser' },
            { name: 'whale_video' },
            ...['whale_memory','whale_recent_chat','whale_draw','whale_qq'].map(name=>({name})),
            { name: 'bash' },
          ],
          executable: () => true,
          restrict: ({ deny }) => { denied.push(...deny); return () => {}; },
          register: () => () => {},
        },
      },
    };
    handlers['agent/inbox/claimed']({ agent, turn: 1 });
    assert.ok(denied.includes('bash'));
    assert.ok(!denied.includes('modlens_read_image'));
    assert.ok(!denied.includes('qq_send_image'));
    assert.ok(!denied.includes('whale_owner_dm'));
    assert.ok(!denied.includes('whale_browser'));
    assert.ok(!denied.includes('whale_video'));
    assert.ok(registeredTools.some(t => t.name === 'whale_bili_search'));
    assert.equal(video.parameters.properties.bvid.pattern, undefined);
    assert.equal(video.parameters.properties.bvid.maxLength, 512);
    for (const n of ['whale_memory','whale_recent_chat','whale_draw','whale_qq','whale_bili_search'])assert.ok(!denied.includes(n));
    for (const n of ['whale_qq','whale_draw','whale_bili_search']) {
      const task=registeredTools.find(t=>t.name===n);
      assert.ok(task);
      assert.equal(JSON.parse((await task.execute({},{})).text).error,'current_turn_required');
      for(const field of ['chatId','sessionId','target','group_id','user_id','file_id'])assert.ok(!task.parameters.properties[field]);
    }
  } finally {
    if (prevAll === undefined) delete process.env.WHALE_ALL_QQ;
    else process.env.WHALE_ALL_QQ = prevAll;
    await new Promise((r) => srv.close(r));
  }
});

test('mountDirectory hides shell/file in group default sandbox and allows after elevation', async () => {
  const prevAll = process.env.WHALE_ALL_QQ;
  process.env.WHALE_ALL_QQ = '1';
  try {
    let sandboxed = true;
    let elevated = false;
    const handlers = {};
    const denied = [];
    const registered = [];
    const mockCtx = {
      on: (ev, fn) => { handlers[ev] = fn; return () => {}; },
    };
    mountDirectory(mockCtx, parseChatIdFromSessionId, undefined, {
      isGroupSandbox: () => sandboxed,
      verifyElevated: async () => elevated,
    });
    const makeAgent = () => ({
      session: { id: 'onebot-group-200000001-sbx' },
      ctx: {
        tools: {
          definitions: () => [
            { name: 'bash' },
            { name: 'read' },
            { name: 'whale_bili_search' },
            { name: 'qq_group_history' },
          ],
          executable: () => true,
          restrict: ({ deny }) => { denied.push(...deny); return () => {}; },
          register: (tool) => { registered.push(tool); return () => {}; },
        },
      },
    });
    const agent1 = makeAgent();
    handlers['agent/inbox/claimed']({ agent: agent1, turn: 1 });
    assert.ok(denied.includes('bash'));
    assert.ok(denied.includes('read'));
    assert.ok(!denied.includes('whale_bili_search'));
    const open1 = registered.at(-1);
    assert.doesNotMatch(open1.description, /shell\/bash|file\/read/);
    assert.match(open1.description, /qq\/qq_group_history/);

    // When unlocked at claim time, verifyElevated still guards whale_open.execute
    sandboxed = false;
    elevated = false;
    registered.length = 0;
    const agent2 = makeAgent();
    handlers['agent/inbox/claimed']({ agent: agent2, turn: 2 });
    const open2 = registered.at(-1);
    assert.match(open2.description, /shell\/bash/);
    const blocked = JSON.parse((await open2.execute({ paths: ['shell/bash'] }, { agent: agent2 })).text);
    assert.equal(blocked.status, 'sandbox_denied');

    elevated = true;
    const allowed = await open2.execute({ paths: ['shell/bash'] }, { agent: agent2 });
    assert.equal(allowed.text, 'ok');
  } finally {
    if (prevAll === undefined) delete process.env.WHALE_ALL_QQ;
    else process.env.WHALE_ALL_QQ = prevAll;
  }
});
