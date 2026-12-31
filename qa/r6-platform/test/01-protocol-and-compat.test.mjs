import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import * as protocol from '../../../modules/platform-core/protocol.mjs';
import * as platformCore from '../../../modules/platform-core/index.mjs';
import * as hostMod from '../../../bridge/adapters/platform-v1/host.mjs';
import * as biliAdapterMod from '../../../modules/bili-adapter/index.mjs';
import { makeAction, makeCapability, makeEvent, makeMessageEvent, makeResource } from '../helpers/fixtures.mjs';

const { event, resource, capability, action, token, fields, check } = protocol;

test('public API compatibility: frozen entrypoints export required functions', () => {
  for (const fn of ['check', 'fields', 'token', 'resource', 'event', 'capability', 'action']) {
    assert.equal(typeof protocol[fn], 'function', `protocol.${fn} must be a function`);
  }
  for (const fn of ['createRegistry', 'event', 'resource', 'capability', 'action']) {
    assert.equal(typeof platformCore[fn], 'function', `platform-core.${fn} must be a function`);
  }
  assert.equal(typeof hostMod.createHost, 'function');
  assert.equal(typeof biliAdapterMod.createBiliAdapter, 'function');
});

test('version compatibility: only version 1 is accepted across resource, event, and action', () => {
  const def = capability(makeCapability());
  for (const badVersion of [0, 2, -1, 1.5, '1', null, undefined, NaN, true]) {
    assert.throws(() => resource(makeResource({ version: badVersion })), { code: 'unsupported_version' });
    assert.throws(() => event(makeEvent({ version: badVersion })), { code: 'unsupported_version' });
    assert.throws(() => action(makeAction({ version: badVersion }), def), { code: 'invalid_action' });
  }
  assert.equal(resource(makeResource({ version: 1 })).version, 1);
  assert.equal(event(makeEvent({ version: 1 })).version, 1);
  assert.equal(action(makeAction({ version: 1 }), def).version, 1);
});

test('embedded cross-platform content preserves inner resource provider and mixed segments', () => {
  const biliVideo = makeResource({ platform: 'bili', kind: 'video', id: 'bv-demo-1', label: 'Embedded Video' });
  const extDoc = makeResource({ platform: 'web-ext', kind: 'article', id: 'doc:42', label: 'Ext Doc' });
  const evt = event(makeMessageEvent({
    platform: 'qq',
    conversation: { id: 'group:10001', kind: 'group' },
    sender: { id: 'member-1', label: 'Member' },
    replyTo: 'evt-parent-9',
    content: [
      { type: 'text', text: 'check this link' },
      { type: 'mention', id: 'bot-1' },
      { type: 'resource', resource: biliVideo },
      { type: 'resource', resource: extDoc },
    ],
  }));

  assert.equal(evt.platform, 'qq');
  assert.equal(evt.replyTo, 'evt-parent-9');
  assert.equal(evt.content.length, 4);
  assert.equal(evt.content[0].text, 'check this link');
  assert.equal(evt.content[1].id, 'bot-1');
  assert.equal(evt.content[2].resource.platform, 'bili');
  assert.equal(evt.content[3].resource.platform, 'web-ext');
});

test('deep copy and freeze prevent caller post-mutation and direct mutation of protocol objects', () => {
  const resIn = makeResource();
  const convIn = { id: 'conv-1', kind: 'feed' };
  const senderIn = { id: 'actor-1', label: 'Alice' };
  const contentIn = [{ type: 'resource', resource: resIn }, { type: 'text', text: 'hi' }];
  const evtIn = makeEvent({ conversation: convIn, sender: senderIn, content: contentIn });

  const evt = event(evtIn);
  convIn.id = 'mutated';
  senderIn.id = 'mutated';
  resIn.platform = 'mutated';
  contentIn.push({ type: 'text', text: 'injected' });

  assert.equal(evt.conversation.id, 'conv-1');
  assert.equal(evt.sender.id, 'actor-1');
  assert.equal(evt.content.length, 2);
  assert.equal(evt.content[0].resource.platform, 'bili');

  assert.throws(() => { evt.platform = 'qq'; }, TypeError);
  assert.throws(() => { evt.conversation.id = 'x'; }, TypeError);
  assert.throws(() => { evt.sender.label = 'x'; }, TypeError);
  assert.throws(() => { evt.content.push({ type: 'text', text: 'x' }); }, TypeError);
  assert.throws(() => { evt.content[0].resource.kind = 'x'; }, TypeError);

  const scenesIn = ['browse', 'watch'];
  const paramsIn = { video: 'ref' };
  const cap = capability(makeCapability({ scenes: scenesIn, params: paramsIn }));
  scenesIn.push('dm');
  paramsIn.extra = 'text';
  assert.deepEqual(cap.scenes, ['browse', 'watch']);
  assert.deepEqual(cap.params, { video: 'ref' });
  assert.throws(() => { cap.scenes.push('social'); }, TypeError);
  assert.throws(() => { cap.params.video = 'text'; }, TypeError);

  const argsIn = { video: 'res-vid-1' };
  const act = action(makeAction({ args: argsIn }), cap);
  argsIn.video = 'tampered';
  assert.equal(act.args.video, 'res-vid-1');
  assert.throws(() => { act.args.video = 'tampered'; }, TypeError);
});

test('event types, content count limits, and empty-content rules', () => {
  // message.received requires at least 1 segment
  assert.throws(() => event(makeMessageEvent({ content: [] })), { code: 'empty_message' });

  // non-message.received types allow empty content
  for (const type of ['content.available', 'message.recalled', 'session.started']) {
    const e = event(makeEvent({ type, content: [] }));
    assert.equal(e.type, type);
    assert.equal(e.content.length, 0);
  }

  // invalid event types
  for (const badType of ['message.sent', 'admin.exec', '', null, 123]) {
    assert.throws(() => event(makeEvent({ type: badType })), { code: 'invalid_type' });
  }

  // exactly 64 segments succeeds, 65 fails
  const segs64 = Array.from({ length: 64 }, (_, i) => ({ type: 'text', text: `s${i}` }));
  assert.equal(event(makeMessageEvent({ content: segs64 })).content.length, 64);
  assert.throws(
    () => event(makeMessageEvent({ content: [...segs64, { type: 'text', text: 's64' }] })),
    { code: 'invalid_content' },
  );

  // sparse array fails invalid_segment
  const sparse = new Array(2);
  sparse[0] = { type: 'text', text: 'ok' };
  assert.throws(() => event(makeMessageEvent({ content: sparse })), { code: 'invalid_segment' });
});

test('token, name, label, timestamp, and UTF-8 byte-size boundaries', () => {
  // token boundaries: 1..128 chars, leading char cannot be dot
  assert.equal(token('a'), 'a');
  assert.equal(token('a'.repeat(128)).length, 128);
  assert.equal(token('bili:peer:123_abc-def.9'), 'bili:peer:123_abc-def.9');
  for (const bad of ['', 'a'.repeat(129), '.hidden', '../etc', 'has space', 'a/b', '中文', 123, null]) {
    assert.throws(() => token(bad), { code: 'invalid_id' });
  }

  // label boundaries: <=120 chars, no ASCII control chars
  assert.equal(resource(makeResource({ label: undefined })).label, '');
  assert.equal(resource(makeResource({ label: 'x'.repeat(120) })).label.length, 120);
  for (const badLabel of ['x'.repeat(121), 'line\nbreak', 'tab\there', 'nul\x00byte', 'del\x7fchar', 123]) {
    assert.throws(() => resource(makeResource({ label: badLabel })), { code: 'invalid_label' });
  }

  // name boundaries on platform/kind/scene
  assert.equal(resource(makeResource({ kind: 'a' + '0'.repeat(31) })).kind.length, 32);
  for (const badName of ['', 'Upper', '1digit', 'a.b', 'a:b', 'a'.repeat(33)]) {
    assert.throws(() => resource(makeResource({ kind: badName })), { code: 'invalid_name' });
  }

  // timestamp boundaries
  for (const badAt of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '12345']) {
    assert.throws(() => event(makeEvent({ at: badAt })), { code: 'invalid_time' });
  }

  // UTF-8 byte size limit for event (65536 bytes)
  const bigOk = event(makeMessageEvent({ content: [{ type: 'text', text: 'a'.repeat(60000) }] }));
  assert.ok(Buffer.byteLength(JSON.stringify(bigOk)) <= 65536);
  assert.throws(
    () => event(makeMessageEvent({ content: [{ type: 'text', text: '汉'.repeat(22000) }] })),
    { code: 'event_too_large' },
  );
});

test('capability schema enforces tool naming, effect enum, scene count, and all reserved routing/authority params', () => {
  for (const effect of ['read', 'save', 'reply', 'publish', 'delete']) {
    assert.equal(capability(makeCapability({ effect })).effect, effect);
  }
  assert.throws(() => capability(makeCapability({ effect: 'admin' })), { code: 'invalid_effect' });

  // scenes count 1..16
  const scenes16 = Array.from({ length: 16 }, (_, i) => `scene_${i}`);
  assert.equal(capability(makeCapability({ scenes: scenes16 })).scenes.length, 16);
  assert.throws(() => capability(makeCapability({ scenes: [] })), { code: 'invalid_scene' });
  assert.throws(() => capability(makeCapability({ scenes: [...scenes16, 'scene_16'] })), { code: 'invalid_scene' });

  // invalid tool names
  for (const badTool of ['nodot', 'Bili.read', 'bili.Read', 'bili.a-b', '1b.read', 'a.b.c', '']) {
    assert.throws(() => capability(makeCapability({ name: badTool })), { code: 'invalid_tool' });
  }

  // reserved routing/authority/prototype param names
  const reservedKeys = [
    'target', 'recipient', 'chatId', 'conversation', 'sessionId', 'account',
    'sender', 'platform', 'owner', 'token', 'scope', '__proto__', 'constructor', 'prototype',
  ];
  for (const key of reservedKeys) {
    const params = {};
    Object.defineProperty(params, key, { value: 'text', enumerable: true, configurable: true, writable: true });
    assert.throws(() => capability(makeCapability({ params })), { code: 'invalid_param' }, `reserved param ${key} must be rejected`);
  }

  // invalid param types
  for (const badType of ['object', 'array', 'any', 'number', 'string', null]) {
    assert.throws(() => capability(makeCapability({ params: { query: badType } })), { code: 'invalid_param' });
  }
});

test('action validation enforces strict scalar types, required/extra fields, and UTF-8 args byte limit', () => {
  const def = capability(makeCapability({
    name: 'bili.browse_multi',
    params: { query: 'text', count: 'int', detailed: 'bool', video: 'ref' },
  }));

  const ok = action({
    version: 1,
    id: 'act-ok-1',
    name: def.name,
    args: { query: 'valid text', count: 0, detailed: false, video: 'res-vid-1' },
  }, def);
  assert.equal(ok.args.count, 0);
  assert.equal(ok.args.detailed, false);

  // missing param
  assert.throws(
    () => action({ version: 1, id: 'a1', name: def.name, args: { query: 'ok', count: 1, detailed: true } }, def),
    { code: 'missing_param' },
  );

  // extra param (routing injection attempt)
  assert.throws(
    () => action({
      version: 1,
      id: 'a2',
      name: def.name,
      args: { query: 'ok', count: 1, detailed: true, video: 'res-vid-1', chatId: 'group:1' },
    }, def),
    { code: 'invalid_fields' },
  );

  // mismatched tool name
  assert.throws(
    () => action({ version: 1, id: 'a3', name: 'bili.browse_other', args: { query: 'ok', count: 1, detailed: true, video: 'res-vid-1' } }, def),
    { code: 'invalid_action' },
  );

  // invalid int values
  for (const badInt of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    assert.throws(
      () => action({ version: 1, id: 'ai', name: def.name, args: { query: 'ok', count: badInt, detailed: true, video: 'res-vid-1' } }, def),
      { code: 'invalid_integer' },
    );
  }

  // invalid bool values
  for (const badBool of [0, 1, 'true', null, undefined]) {
    assert.throws(
      () => action({ version: 1, id: 'ab', name: def.name, args: { query: 'ok', count: 1, detailed: badBool, video: 'res-vid-1' } }, def),
      { code: 'invalid_boolean' },
    );
  }

  // invalid text values (blank or >8192 UTF-16 chars)
  for (const badText of ['', '   ', '\t\n ', 'a'.repeat(8193), 42, null]) {
    assert.throws(
      () => action({ version: 1, id: 'at', name: def.name, args: { query: badText, count: 1, detailed: true, video: 'res-vid-1' } }, def),
      { code: 'invalid_text' },
    );
  }

  // UTF-8 args byte limit (>16384 bytes even when <=8192 UTF-16 chars)
  assert.throws(
    () => action({
      version: 1,
      id: 'abig',
      name: def.name,
      args: { query: '字'.repeat(6000), count: 1, detailed: true, video: 'res-vid-1' },
    }, def),
    { code: 'args_too_large' },
  );

  // check and fields helpers keep expected error codes
  assert.throws(() => check(false, 'custom_code'), { code: 'custom_code' });
  assert.throws(() => fields({ a: 1, b: 2 }, ['a']), { code: 'invalid_fields' });
});
