import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridgeR8, normalizeR8Config, toAbstractDomain } from '../src/r8-wiring.mjs';

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

test('normalizeR8Config defaults directly active and honors env/config disable', () => {
  const def = normalizeR8Config({}, {});
  assert.equal(def.enabled, true);
  assert.equal(def.filterOutbound, true);
  assert.equal(def.introspectToLongTermMemory, true);
  assert.equal(def.life, true);
  assert.equal(def.requireFreshInterests, true);

  const envOff = normalizeR8Config({ r8: { enabled: true } }, { WHALE_R8_ENABLED: '0' });
  assert.equal(envOff.enabled, false);

  const cfgOff = normalizeR8Config({ r8: { enabled: false, requireFreshInterests: false } }, {});
  assert.equal(cfgOff.enabled, false);
  assert.equal(cfgOff.requireFreshInterests, false);
});

test('guardOutboundMessage strips <thinking>, <内省>, and zero-width obfuscated tags on string and segment arrays', () => {
  const r8 = createBridgeR8({ cfg: {}, now: () => T0 });

  for (const sample of [
    'hi <thinking>secret</thinking> bye',
    'hi <内省>内心独白</内省> bye',
    'hi <内\u200B省>隐藏独白</内省> bye',
  ]) {
    const res = r8.guardOutboundMessage(sample, { chatType: 'group' });
    assert.equal(res.drop, false);
    assert.equal(res.changed, true);
    assert.equal(res.message, 'hi  bye');
    assert.ok(!res.message.includes('secret') && !res.message.includes('独白'));
  }

  // Only hidden tag -> dropped
  const dropped = r8.guardOutboundMessage('<thinking>only internal</thinking>', { chatType: 'group' });
  assert.equal(dropped.drop, true);

  // Segment array preserves non-text segments while stripping tags from text segments
  const segRes = r8.guardOutboundMessage(
    [
      { type: 'reply', data: { id: '42' } },
      { type: 'text', data: { text: 'hello <thinking>internal</thinking>' } },
      { type: 'text', data: { text: ' <内\u200B省>mood</内省>world' } },
      { type: 'image', data: { file: 'abc.png' } },
    ],
    { chatType: 'group' },
  );
  assert.equal(segRes.drop, false);
  assert.equal(segRes.changed, true);
  assert.equal(segRes.message.some((s) => s.type === 'reply' && s.data.id === '42'), true);
  assert.equal(segRes.message.some((s) => s.type === 'image' && s.data.file === 'abc.png'), true);
  const combinedText = segRes.message.filter((s) => s.type === 'text').map((s) => s.data.text).join('');
  assert.equal(combinedText, 'hello  world');
  assert.ok(!combinedText.includes('internal') && !combinedText.includes('mood'));
});

test('recordIntrospectMemory ingests <内省> as long_term memory with zero raw text in snapshot and persists across restart', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r8-wiring-'));
  const snapshotPath = path.join(tmpDir, 'r8-ledger.json');
  try {
    const r8 = createBridgeR8({
      cfg: { r8: { snapshotPath } },
      now: () => T0,
    });

    const r1 = r8.recordIntrospectMemory({
      ts: T0 - 2000,
      chatId: 'private:123456',
      sessionId: 'sess-1',
      text: '今天聊到乌龙茶心情不错',
      eventId: 'intro-1',
    });
    const r2 = r8.recordIntrospectMemory({
      ts: T0 - 1000,
      chatId: 'private:123456',
      sessionId: 'sess-1',
      text: '今天聊到乌龙茶心情不错',
      eventId: 'intro-2',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.ttlClass, 'long_term');
    assert.equal(r2.ok, true);
    assert.equal(r2.interestsCount, 1);

    const rawSnap = fs.readFileSync(snapshotPath, 'utf8');
    assert.ok(!rawSnap.includes('乌龙茶'));
    assert.ok(!rawSnap.includes('123456'));

    // Restart from persisted snapshot
    const r8Restarted = createBridgeR8({
      cfg: { r8: { snapshotPath } },
      now: () => T0 + 1000,
    });
    assert.equal(r8Restarted.getInterests().length, 1);

    // Distinct group vs private domains for same numeric ID
    const g = toAbstractDomain('group:123456', 'sess-1');
    const p = toAbstractDomain('private:123456', 'sess-1');
    assert.notEqual(g.domain.kind, p.domain.kind);
    assert.notEqual(g.domain.domainId, p.domain.domainId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('retractMemoryEvent cancels pending life proposal and releases reserved budget, and setEnabled(false) acts as kill switch', () => {
  const dom = toAbstractDomain('private:999', 'sess-a');
  const r8 = createBridgeR8({
    cfg: {},
    now: () => T0,
    context: {
      domain: dom.domain,
      scopeId: dom.scopeId,
      subjectId: dom.subjectId,
      allowStudy: true,
      allowPrivateShare: false,
      trustedSubject: false,
      studyCostMicroCny: 200,
    },
    budgetContract: {
      prices: {},
      request: { input: 0, output: 0, total: 0, micro_cny: 0 },
      turn: { input: 0, output: 0, total: 0, micro_cny: 0 },
      day: { input: 0, output: 0, total: 0, micro_cny: 0 },
      all: { input: 0, output: 0, total: 0, micro_cny: 0 },
      autonomous: { input: 0, output: 0, total: 0, micro_cny: 2000 },
      chatReserve: { input: 0, output: 0, total: 0, micro_cny: 1000 },
      perRequestMaxMicroCny: 500,
      turnRemainingMicroCny: 2000,
    },
  });

  r8.recordIntrospectMemory({ ts: T0 - 2000, chatId: 'private:999', sessionId: 'sess-a', text: '记录一', eventId: 'e1' });
  r8.recordIntrospectMemory({ ts: T0 - 1000, chatId: 'private:999', sessionId: 'sess-a', text: '记录一', eventId: 'e2' });
  const prop = r8.evaluateLife({ now: T0 + 100 });
  assert.equal(prop.status, 'proposed');
  assert.equal(r8.getStatus().reservedMicroCny, 200);

  // Retract one supporting event -> stale proposal cancelled & reservation freed immediately
  const ret = r8.retractMemoryEvent({ chatId: 'private:999', sessionId: 'sess-a', eventId: 'e1', ts: T0 + 200 });
  assert.equal(ret.ok, true);
  assert.equal(ret.retractedCount, 1);
  assert.equal(ret.interestsCount, 0);
  assert.equal(ret.reservedMicroCny, 0);

  // Re-create proposal after cooldown window (using consistent value or retracting e2) and test one-click disable kill switch
  const T_AFTER_COOLDOWN = T0 + 31 * 60 * 1000;
  r8.retractMemoryEvent({ chatId: 'private:999', sessionId: 'sess-a', eventId: 'e2', ts: T_AFTER_COOLDOWN - 300 });
  r8.recordIntrospectMemory({ ts: T_AFTER_COOLDOWN - 200, chatId: 'private:999', sessionId: 'sess-a', text: '记录二', eventId: 'e3' });
  r8.recordIntrospectMemory({ ts: T_AFTER_COOLDOWN - 100, chatId: 'private:999', sessionId: 'sess-a', text: '记录二', eventId: 'e4' });
  const prop2 = r8.evaluateLife({ now: T_AFTER_COOLDOWN });
  assert.equal(prop2.status, 'proposed', `unexpected status: ${prop2.status} (${prop2.reason})`);
  assert.equal(r8.getStatus().reservedMicroCny, 200);

  r8.setEnabled(false);
  assert.equal(r8.getStatus().enabled, false);
  assert.equal(r8.getStatus().reservedMicroCny, 0);
  assert.equal(r8.guardOutboundMessage('<thinking>leak</thinking>').decision, 'bypass');
});
