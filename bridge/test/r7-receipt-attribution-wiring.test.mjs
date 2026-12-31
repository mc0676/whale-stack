import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  RECEIPT_ATTRIBUTION_MODES,
  createBridgeReceiptAttribution,
  normalizeReceiptAttributionConfig,
} from '../src/receipt-attribution-wiring.mjs';

function makeDb() {
  return new DatabaseSync(':memory:');
}

test('receipt-attribution-wiring: off default no-op and fail-closed on invalid mode', () => {
  assert.deepEqual(RECEIPT_ATTRIBUTION_MODES, {
    OFF: 'off',
    SHADOW: 'shadow',
    ACTIVE: 'active',
  });

  const defCfg = normalizeReceiptAttributionConfig({}, {});
  assert.equal(defCfg.mode, 'off');
  assert.equal(defCfg.fallbackGraceMs, 3000);
  assert.equal(defCfg.sessionPostEndMaxMs, 60000);
  assert.equal(defCfg.snapshotIntervalMs, 30000);

  // Invalid env and config modes fail closed to 'off'
  assert.equal(
    normalizeReceiptAttributionConfig(
      { storage: { receiptAttribution: { mode: 'active' } } },
      { WHALE_RECEIPT_ATTRIBUTION_MODE: 'bogus_mode' },
    ).mode,
    'off',
  );
  assert.equal(
    normalizeReceiptAttributionConfig(
      { storage: { receiptAttribution: { mode: 'invalid' } } },
      {},
    ).mode,
    'off',
  );

  // Env overrides config when valid
  assert.equal(
    normalizeReceiptAttributionConfig(
      { storage: { receiptAttribution: { mode: 'off' } } },
      { WHALE_RECEIPT_ATTRIBUTION_MODE: 'shadow' },
    ).mode,
    'shadow',
  );

  const db = makeDb();
  const attr = createBridgeReceiptAttribution({ db, cfg: {}, env: {} });
  assert.equal(attr.mode, 'off');
  assert.equal(attr.onTurnStart({ trace: 'group:100/m1', chat: 'group:100', sid: 's1', mid: 'm1', at: 1000 }), null);
  assert.equal(attr.onTurnAdopt({ trace: 'group:100/m1', sid: 's1', adoptedAt: 1100 }), null);
  assert.equal(attr.onTurnEnd({ trace: 'group:100/m1', endedAt: 1500 }), null);
  assert.equal(attr.onDispatch({ dispatchId: 'd1', trace: 'group:100/m1', chat: 'group:100', at: 1200 }), null);
  assert.equal(attr.onReceipt({ chat: 'group:100', dispatchId: 'd1', status: 'confirmed', at: 2000 }), null);
  assert.equal(attr.compareShadow({ legacyTrace: 'group:100/m1', attributionResult: null }), null);
  assert.equal(attr.resolveActive({ chat: 'group:100', dispatchId: 'd1', status: 'confirmed', at: 2000 }), null);
  assert.equal(attr.snapshot(), null);
  assert.deepEqual(attr.listPendingReviews(), []);
  assert.equal(attr.flush(), false);
  assert.equal(attr.close(), false);

  // Snapshot table should not even be created when mode === 'off'
  const tbl = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='whale_receipt_attribution_snapshot'",
  ).get();
  assert.equal(tbl, undefined);
  db.close();
});

test('receipt-attribution-wiring: shadow mode tracks parity & divergence without mutating legacy behavior', () => {
  let clock = 10_000;
  const db = makeDb();
  const attr = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'shadow', snapshotIntervalMs: 0 } } },
    env: {},
    now: () => clock,
  });

  assert.equal(attr.mode, 'shadow');

  // Turn 1 starts, adopts, dispatches, and ends at t=10_000
  attr.onTurnStart({ trace: 'group:100/m1', chat: 'group:100', sid: 's1', mid: 'm1', at: 9_000 });
  attr.onTurnAdopt({ trace: 'group:100/m1', sid: 's1', adoptedAt: 9_100 });
  attr.onDispatch({ dispatchId: 'disp-1', trace: 'group:100/m1', chat: 'group:100', sid: 's1', replyTo: 'm1', at: 9_500 });
  attr.onTurnEnd({ trace: 'group:100/m1', endedAt: 10_000 });

  // 1) Parity case: both legacy and engine attribute to group:100/m1
  const r1 = attr.onReceipt({
    chat: 'group:100',
    dispatchId: 'disp-1',
    messageId: 'out-1',
    status: 'confirmed',
    at: 10_500,
  });
  const legacyResult = Object.freeze({ trace: 'group:100/m1', sid: 's1' });
  const cmp1 = attr.compareShadow({ legacyTrace: legacyResult.trace, attributionResult: r1 });
  assert.equal(cmp1.parity, true);
  assert.equal(cmp1.diverged, false);
  assert.equal(cmp1.kind, 'parity');
  assert.equal(cmp1.legacyTrace, 'group:100/m1');
  assert.equal(cmp1.engineTrace, 'group:100/m1');
  assert.equal(legacyResult.trace, 'group:100/m1'); // untouched

  // 2) Divergence case: +9s late receipt with dispatchId — legacy returned null, engine matched
  attr.onDispatch({ dispatchId: 'disp-2', trace: 'group:100/m1', chat: 'group:100', sid: 's1', at: 9_900 });
  clock = 19_000;
  const r2 = attr.onReceipt({
    chat: 'group:100',
    dispatchId: 'disp-2',
    messageId: 'out-2',
    status: 'confirmed',
    at: 19_000,
  });
  const cmp2 = attr.compareShadow({ legacyTrace: null, attributionResult: r2 });
  assert.equal(cmp2.parity, false);
  assert.equal(cmp2.diverged, true);
  assert.equal(cmp2.kind, 'engine_only');
  assert.equal(cmp2.engineTrace, 'group:100/m1');

  // Shadow mode MUST NOT return active overrides
  assert.equal(
    attr.resolveActive({ chat: 'group:100', dispatchId: 'disp-2', status: 'confirmed', at: 19_000 }),
    null,
  );

  const st = attr.stats();
  assert.equal(st.mode, 'shadow');
  assert.equal(st.shadowComparisons, 2);
  assert.equal(st.shadowDivergences, 1);
  assert.equal(st.pendingReviewCount, 0);

  attr.close();
  db.close();
});

test('receipt-attribution-wiring: active +9s late receipt with dispatchId survives turn end AND SQLite restart', () => {
  let clock = 10_000;
  const db = makeDb();

  // Boot 1: register turn, adopt, dispatch, end turn, then close() to flush snapshot to SQLite
  const boot1 = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', snapshotIntervalMs: 0 } } },
    env: {},
    now: () => clock,
  });

  boot1.onTurnStart({ trace: 'group:200/m10', chat: 'group:200', sid: 's-200', mid: 'm10', at: 8_000 });
  boot1.onTurnAdopt({ trace: 'group:200/m10', sid: 's-200', adoptedAt: 8_100 });
  boot1.onDispatch({
    dispatchId: 'disp-late-1',
    trace: 'group:200/m10',
    chat: 'group:200',
    sid: 's-200',
    replyTo: 'm10',
    at: 9_800,
  });
  boot1.onDispatch({
    dispatchId: 'disp-late-restart',
    trace: 'group:200/m10',
    chat: 'group:200',
    sid: 's-200',
    replyTo: 'm10',
    at: 9_900,
  });
  boot1.onTurnEnd({ trace: 'group:200/m10', endedAt: 10_000 });

  // In-process +9s late receipt with dispatchId resolves cleanly
  clock = 19_000;
  const inProc = boot1.resolveActive({
    chat: 'group:200',
    dispatchId: 'disp-late-1',
    messageId: 'qq-msg-1',
    status: 'confirmed',
    at: 19_000,
  });
  assert.equal(inProc.matched, true);
  assert.equal(inProc.turnId, 'group:200/m10');
  assert.equal(inProc.needsReview, false);
  assert.equal(inProc.evidence, 'explicit_dispatch');
  assert.equal(inProc.lateMs, 9_000);
  assert.ok(inProc.anomalies.includes('late_receipt'));

  // Close Boot 1 -> synchronous flush to SQLite snapshot table
  assert.equal(boot1.close(), true);
  assert.equal(boot1.stats().lastSnapshotAt, 19_000);

  const row = db.prepare('SELECT id, updated_at, body FROM whale_receipt_attribution_snapshot WHERE id = 1').get();
  assert.equal(row.id, 1);
  assert.equal(row.updated_at, 19_000);
  assert.ok(row.body.includes('disp-late-restart'));

  // Boot 2: brand new instance on same DB hydrates snapshot and attributes +9s late receipt across restart!
  clock = 19_200;
  const boot2 = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', snapshotIntervalMs: 0 } } },
    env: {},
    now: () => clock,
  });
  assert.equal(boot2.stats().snapshotHydrated, true);
  assert.equal(boot2.stats().lastSnapshotAt, 19_000);

  const postRestart = boot2.resolveActive({
    chat: 'group:200',
    dispatchId: 'disp-late-restart',
    messageId: 'qq-msg-2',
    status: 'confirmed',
    at: 19_200,
  });
  assert.equal(postRestart.matched, true);
  assert.equal(postRestart.turnId, 'group:200/m10');
  assert.equal(postRestart.needsReview, false);
  assert.equal(postRestart.evidence, 'explicit_dispatch');
  assert.equal(postRestart.lateMs, 9_200);
  assert.ok(postRestart.anomalies.includes('late_receipt'));
  assert.ok(postRestart.anomalies.includes('cross_restart_attributed'));

  boot2.close();
  db.close();
});

test('receipt-attribution-wiring: +9s evidence-free receipt returns needsReview without false guess', () => {
  const db = makeDb();
  const attr = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', fallbackGraceMs: 3000, snapshotIntervalMs: 0 } } },
    env: {},
    now: () => 19_000,
  });

  attr.onTurnStart({ trace: 'private:999/m1', chat: 'private:999', sid: 's-priv', mid: 'm1', at: 8_000 });
  attr.onTurnAdopt({ trace: 'private:999/m1', sid: 's-priv', adoptedAt: 8_100 });
  attr.onTurnEnd({ trace: 'private:999/m1', endedAt: 10_000 });

  // +9s after turn end with NO dispatchId, NO trace, NO sid, NO replyTo
  const res = attr.resolveActive({
    chat: 'private:999',
    messageId: 'mystery-msg-1',
    status: 'confirmed',
    at: 19_000,
  });

  assert.equal(res.matched, false);
  assert.equal(res.turnId, null);
  assert.equal(res.needsReview, true);
  assert.equal(res.reasonCode, 'insufficient_evidence_after_turn_end');
  assert.deepEqual(res.candidates, ['private:999/m1']);

  assert.equal(attr.stats().pendingReviewCount, 1);
  const pending = attr.listPendingReviews(10);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].messageId, 'mystery-msg-1');
  assert.equal(pending[0].reason, 'insufficient_evidence_after_turn_end');

  attr.close();
  db.close();
});

test('receipt-attribution-wiring: next-turn-started + replyTo does NOT preempt prior turn', () => {
  const db = makeDb();
  const attr = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', snapshotIntervalMs: 0 } } },
    env: {},
    now: () => 15_000,
  });

  // Turn 1 starts, adopts, ends
  attr.onTurnStart({ trace: 'group:300/m1', chat: 'group:300', sid: 's-300', mid: 'm1', at: 10_000 });
  attr.onTurnAdopt({ trace: 'group:300/m1', sid: 's-300', adoptedAt: 10_100 });
  attr.onTurnEnd({ trace: 'group:300/m1', endedAt: 11_000 });

  // Turn 2 starts and is actively running
  attr.onTurnStart({ trace: 'group:300/m2', chat: 'group:300', sid: 's-300', mid: 'm2', at: 12_000 });
  attr.onTurnAdopt({ trace: 'group:300/m2', sid: 's-300', adoptedAt: 12_050 });

  // Late receipt arrives carrying replyTo='m1' -> MUST attribute to Turn 1, NOT running Turn 2!
  const res = attr.resolveActive({
    chat: 'group:300',
    replyTo: 'm1',
    messageId: 'reply-to-m1',
    status: 'confirmed',
    at: 15_000,
  });

  assert.equal(res.matched, true);
  assert.equal(res.turnId, 'group:300/m1');
  assert.equal(res.needsReview, false);
  assert.equal(res.evidence, 'explicit_reply_to');

  attr.close();
  db.close();
});

test('receipt-attribution-wiring: corrupt snapshot row fails open cleanly without crashing', () => {
  const db = makeDb();
  db.exec(`
    CREATE TABLE whale_receipt_attribution_snapshot(
      id INTEGER PRIMARY KEY CHECK(id=1),
      updated_at INTEGER NOT NULL,
      body TEXT NOT NULL
    )
  `);

  // Case 1: unparseable JSON
  db.prepare('INSERT INTO whale_receipt_attribution_snapshot(id, updated_at, body) VALUES(1, ?, ?)')
    .run(10_000, '{corrupt-not-json');

  const warnings1 = [];
  const attr1 = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', snapshotIntervalMs: 0 } } },
    env: {},
    logger: { warn: (msg) => warnings1.push(msg) },
    now: () => 20_000,
  });

  assert.equal(attr1.mode, 'active');
  assert.equal(attr1.stats().snapshotHydrated, false);
  assert.equal(attr1.stats().snapshotFailures, 1);
  assert.equal(warnings1.length, 1);

  // Can register turns and flush clean snapshot overwriting corrupt row
  attr1.onTurnStart({ trace: 'bili:owner/m1', chat: 'bili:owner', sid: 's-bili', mid: 'm1', at: 20_000 });
  assert.equal(attr1.flush(), true);
  attr1.close();

  // Case 2: valid JSON but invalid snapshot schema/version
  db.prepare('UPDATE whale_receipt_attribution_snapshot SET body = ? WHERE id = 1')
    .run(JSON.stringify({ version: 999, turns: 'not-an-array' }));

  const warnings2 = [];
  const attr2 = createBridgeReceiptAttribution({
    db,
    cfg: { storage: { receiptAttribution: { mode: 'active', snapshotIntervalMs: 0 } } },
    env: {},
    logger: { warn: (msg) => warnings2.push(msg) },
    now: () => 30_000,
  });

  assert.equal(attr2.mode, 'active');
  assert.equal(attr2.stats().snapshotHydrated, false);
  assert.equal(attr2.stats().snapshotFailures, 1);
  assert.equal(warnings2.length, 1);

  // Still works normally after fail-open
  attr2.onTurnStart({ trace: 'bili:owner/m2', chat: 'bili:owner', sid: 's-bili', mid: 'm2', at: 30_000 });
  attr2.onTurnAdopt({ trace: 'bili:owner/m2', sid: 's-bili', adoptedAt: 30_050 });
  const r = attr2.resolveActive({ chat: 'bili:owner', sid: 's-bili', messageId: 'bili-msg-2', status: 'confirmed', at: 30_500 });
  assert.equal(r.matched, true);
  assert.equal(r.turnId, 'bili:owner/m2');

  attr2.close();
  db.close();
});
