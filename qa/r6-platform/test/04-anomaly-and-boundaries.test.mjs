import test from 'node:test';
import assert from 'node:assert/strict';
import { action, capability, createRegistry, event, resource } from '../../../modules/platform-core/index.mjs';
import { createHost } from '../../../bridge/adapters/platform-v1/host.mjs';
import { makeCapability, makeEvent, makeMessageEvent, makeResource } from '../helpers/fixtures.mjs';

test('non-plain objects, null-prototype objects, and prototype/authority injection payloads are rejected', () => {
  class FakeEvent {
    constructor(obj) { Object.assign(this, obj); }
  }
  const base = makeEvent();
  assert.throws(() => event(new FakeEvent(base)), { code: 'invalid_fields' });
  assert.throws(() => event(Object.assign(Object.create(null), base)), { code: 'invalid_fields' });
  assert.throws(() => event(null), { code: 'invalid_fields' });
  assert.throws(() => event(undefined), { code: 'invalid_fields' });
  assert.throws(() => event([]), { code: 'invalid_fields' });

  // JSON-parsed __proto__ injection on event, sender, conversation, resource, and action args
  const protoEvt = JSON.parse(JSON.stringify(base).replace('"version":1', '"version":1,"__proto__":{"owner":true}'));
  assert.throws(() => event(protoEvt), { code: 'invalid_fields' });

  const protoSender = JSON.parse('{"id":"u1","label":"x","__proto__":{"isAdmin":true}}');
  assert.throws(() => event(makeEvent({ sender: protoSender })), { code: 'invalid_fields' });

  assert.throws(() => event(makeEvent({ sender: { id: 'u1', isOwner: true } })), { code: 'invalid_fields' });
  assert.throws(() => event(makeEvent({ conversation: { id: 'c1', kind: 'dm', chatId: 'leak' } })), { code: 'invalid_fields' });
  assert.throws(() => resource(makeResource({ cookie: 'secret' })), { code: 'invalid_fields' });

  const def = capability(makeCapability({ params: { query: 'text' } }));
  const protoArgs = JSON.parse('{"query":"ok","__proto__":{"admin":true}}');
  assert.throws(() => action({ version: 1, id: 'a1', name: def.name, args: protoArgs }, def), { code: 'invalid_fields' });
});

test('inbound event with conflicting duplicate resource IDs fails begin(), while identical duplicates succeed', () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_ok', scenes: ['watch'], params: { video: 'ref' } }), (ctx) => ctx.refs.video.label);

  // Identical duplicate resource in same event is allowed
  const sameRes = makeResource({ id: 'dup-1', label: 'Same' });
  const tOk = reg.begin(
    makeEvent({ content: [{ type: 'resource', resource: sameRes }, { type: 'resource', resource: { ...sameRes } }] }),
    { turnId: 't-same', scene: 'watch', authorize: () => true },
  );
  tOk.close();

  // Conflicting metadata for same resource id in inbound content fails
  const conflictA = makeResource({ id: 'dup-2', label: 'Alpha' });
  const conflictB = makeResource({ id: 'dup-2', label: 'Beta' });
  assert.throws(
    () => reg.begin(
      makeEvent({ content: [{ type: 'resource', resource: conflictA }, { type: 'resource', resource: conflictB }] }),
      { turnId: 't-conflict', scene: 'watch', authorize: () => true },
    ),
    { code: 'resource_conflict' },
  );
});

test('re-entrant turn.close() inside authorize denies cleanly and never executes handler', async () => {
  let turn;
  let handlerRan = false;
  let closeOnPhase = 'execute';

  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_reent', scenes: ['watch'], params: {} }), () => {
    handlerRan = true;
    return 'should-not-run';
  });

  turn = reg.begin(makeEvent(), {
    turnId: 't-reent-exec',
    scene: 'watch',
    authorize(ctx) {
      if (ctx.phase === closeOnPhase) {
        turn.close();
        return true; // even returning true after close MUST fail closed
      }
      return true;
    },
  });
  turn.open(['bili.browse_reent']);
  await assert.rejects(
    turn.execute({ version: 1, id: 'a1', name: 'bili.browse_reent', args: {} }),
    { code: 'forbidden' },
  );
  assert.equal(handlerRan, false);

  // Also test re-entrant close during open phase
  closeOnPhase = 'open';
  let turn2;
  turn2 = reg.begin(makeEvent({ id: 'e2' }), {
    turnId: 't-reent-open',
    scene: 'watch',
    authorize(ctx) {
      if (ctx.phase === 'open') {
        turn2.close();
        return true;
      }
      return true;
    },
  });
  assert.throws(() => turn2.open(['bili.browse_reent']), { code: 'forbidden' });
  assert.throws(() => turn2.list(), { code: 'closed' });
});

test('handler calling remember() after close rejects with closed, and turn survives normal handler throws', async () => {
  let turn;
  let mode = 'sync_throw';

  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_anom', scenes: ['watch'], params: {} }), async (ctx) => {
    if (mode === 'sync_throw') throw new Error('sync_failure');
    if (mode === 'async_reject') return Promise.reject(new Error('async_failure'));
    if (mode === 'self_close_then_remember') {
      turn.close();
      return ctx.remember(makeResource({ id: 'late-res' }));
    }
    return 'recovered';
  });

  turn = reg.begin(makeEvent(), { turnId: 't-anom', scene: 'watch', authorize: () => true });
  turn.open(['bili.browse_anom']);

  await assert.rejects(turn.execute({ version: 1, id: 'a-sync', name: 'bili.browse_anom', args: {} }), /sync_failure/);

  mode = 'async_reject';
  await assert.rejects(turn.execute({ version: 1, id: 'a-async', name: 'bili.browse_anom', args: {} }), /async_failure/);

  // Turn remains healthy after handler exceptions when using a fresh action id
  mode = 'ok';
  assert.equal(await turn.execute({ version: 1, id: 'a-ok', name: 'bili.browse_anom', args: {} }), 'recovered');

  // Calling remember() after turn is closed must throw closed
  mode = 'self_close_then_remember';
  await assert.rejects(turn.execute({ version: 1, id: 'a-late', name: 'bili.browse_anom', args: {} }), { code: 'closed' });
});

test('malformed call/execute payloads and repeated close/dispose are handled safely', async () => {
  const reg = createRegistry();
  reg.register(makeCapability({ name: 'bili.browse_x', scenes: ['watch'], params: {} }), () => 'ok');
  const host = createHost(reg);
  const turn = host.start(makeMessageEvent(), { turnId: 't-mal', scene: 'watch', authorize: () => true });
  turn.whale_open(['bili.browse_x']);

  for (const bad of [null, undefined, {}, { name: 'bili.browse_x' }, { version: 1, id: 'a1', name: 'bili.browse_x', args: {}, extra: 1 }]) {
    await assert.rejects(turn.call(bad));
  }

  // Idempotent close and dispose
  turn.close();
  turn.close();
  host.dispose();
  host.dispose();
});
