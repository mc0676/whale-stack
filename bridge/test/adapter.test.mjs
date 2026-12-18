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
