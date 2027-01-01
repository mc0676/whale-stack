import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createLifeAdapter,
} from '../index.mjs';

const T0 = Date.UTC(2027, 0, 1, 14, 0, 0);

function makeBiliDomain(sessionId = 'bili-dm-1') {
  return { kind: 'private_chat', domainId: 'bili', sessionId };
}

function makeBiliInterest(topicKey, ts, eventIds, domain = makeBiliDomain(), extra = {}) {
  return {
    domain,
    scopeId: 'bili-ro',
    subjectId: 'bili-sub-1',
    topicKey,
    timestamp: ts,
    eventIds,
    shareWorthy: true,
    ...extra,
  };
}

test('R7/Bili read-only rollout: legacy polling handles inbound while adapter only emits read-only suggestions and blocks unsafe states', () => {
  const dom = makeBiliDomain();
  const baseCtx = {
    domain: dom,
    scopeId: 'bili-ro',
    subjectId: 'bili-sub-1',
    allowStudy: true,
    allowPrivateShare: false,
    trustedSubject: false, // Not whitelisted by default
    studyCostMicroCny: 200,
  };
  const budgetOk = {
    autonomous: { micro_cny: 2000 },
    chatReserve: { micro_cny: 1000 },
    perRequestMaxMicroCny: 500,
  };

  let legacyInboundHandled = 0;
  const runLegacyPollTick = () => {
    legacyInboundHandled += 1;
  };

  const adapter = createLifeAdapter({
    enabled: false, // Default off
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: baseCtx,
    budgetContract: budgetOk,
  });

  const ints = [makeBiliInterest('bili-topic-1', T0 - 100, ['ev-1', 'ev-2'], dom)];

  // 1. Default-off: legacy polling works, adapter is inert
  runLegacyPollTick();
  const offRes = adapter.evaluate({ now: T0, interests: ints });
  assert.equal(offRes.enabled, false);
  assert.equal(offRes.action, LIFE_ACTIONS.IDLE);

  // 2. Enable read-only gray rollout
  adapter.setEnabled(true);

  // Guard A: globalLurk blocks proactive study/share
  adapter.setGlobalLurk(true);
  assert.equal(adapter.evaluate({ now: T0 + 10, interests: ints }).action, LIFE_ACTIONS.IDLE);
  adapter.setGlobalLurk(false);

  // Guard B: manualPaused blocks proactive study/share
  adapter.setManualPaused(true, { now: T0 + 20 });
  assert.equal(adapter.evaluate({ now: T0 + 30, interests: ints }).action, LIFE_ACTIONS.IDLE);
  adapter.setManualPaused(false, { now: T0 + 40 });

  // Guard C: no whitelist / untrusted + allowStudy=false -> never suggests private share
  adapter.setContext({ ...baseCtx, allowStudy: false, allowPrivateShare: true, trustedSubject: false });
  const untrustedRes = adapter.evaluate({ now: T0 + 50, interests: ints });
  assert.notEqual(untrustedRes.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.notEqual(untrustedRes.action, LIFE_ACTIONS.CONTINUE_STUDY);

  // Guard D: missing channel capability (both allowStudy & allowPrivateShare false)
  adapter.setContext({ ...baseCtx, allowStudy: false, allowPrivateShare: false, trustedSubject: true });
  const noCapRes = adapter.evaluate({ now: T0 + 60, interests: ints });
  assert.equal(noCapRes.action, LIFE_ACTIONS.IDLE);

  // Guard E: zero quota -> defer, never share
  adapter.setContext(baseCtx);
  adapter.setBudgetContract({ autonomous: { micro_cny: 0 }, chatReserve: { micro_cny: 1000 } });
  const zeroQuotaRes = adapter.evaluate({ now: T0 + 70, interests: ints });
  assert.equal(zeroQuotaRes.action, LIFE_ACTIONS.DEFER);
  adapter.setBudgetContract(budgetOk);

  // Guard F: active group/private chat prioritizes user response, never preempts
  const activeChatRes = adapter.evaluate({
    now: T0 + 80,
    activeChannels: { groupActive: false, privateActive: true },
    interests: ints,
  });
  assert.equal(activeChatRes.action, LIFE_ACTIONS.RESPOND_USER);

  // Normal read-only browse suggestion (never executes or sends)
  const normalRes = adapter.evaluate({ now: T0 + 90, interests: ints });
  assert.equal(normalRes.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.deepEqual(normalRes.allowedEffects, ['read']);
  assert.equal(normalRes.willExecute, false);
  assert.equal(normalRes.executeSend, false);

  // Guard G: session switch before confirm cancels reservation
  adapter.setContext({ ...baseCtx, domain: makeBiliDomain('bili-dm-2') });
  const switchedConfirm = adapter.reverifyAndConfirm(normalRes.proposalId, {
    now: T0 + 100,
    authorized: true,
  });
  assert.equal(switchedConfirm.ok, false);
  assert.equal(switchedConfirm.reason, 'session_switched');
  assert.equal(adapter.getReservedMicroCny(), 0);
  assert.equal(legacyInboundHandled, 1);
});

test('one-click rollback permanently invalidates complex in-flight state and blocks auto-recovery across restart', () => {
  const dom = makeBiliDomain('bili-rb');
  const ctx = {
    domain: dom,
    scopeId: 'bili-ro',
    subjectId: 'bili-sub-1',
    allowStudy: true,
    studyCostMicroCny: 300,
  };
  const budget = {
    autonomous: { micro_cny: 3000 },
    chatReserve: { micro_cny: 1000 },
    perRequestMaxMicroCny: 500,
  };

  const adapter = createLifeAdapter({
    enabled: true,
    context: ctx,
    budgetContract: budget,
  });

  const ints = [makeBiliInterest('bili-rb-topic', T0 - 50, ['r1', 'r2'], dom)];
  const p = adapter.evaluate({ now: T0, interests: ints });
  assert.equal(p.status, 'proposed');
  assert.equal(adapter.getReservedMicroCny(), 300);

  // One-click rollback: disable + manual pause
  adapter.setEnabled(false);
  adapter.setManualPaused(true, { now: T0 + 10 });
  assert.equal(adapter.getReservedMicroCny(), 0);

  // Restart from snapshot after rollback -> old proposal remains invalid and disabled state persists
  const snap = JSON.parse(JSON.stringify(adapter.exportSnapshot()));
  const restored = createLifeAdapter({ enabled: false, context: ctx, budgetContract: budget });
  restored.hydrateSnapshot(snap);

  const afterRestart = restored.evaluate({ now: T0 + 20, interests: ints });
  assert.equal(afterRestart.enabled, false);
  assert.equal(afterRestart.action, LIFE_ACTIONS.IDLE);

  // Old proposalId cannot be confirmed even if re-enabled later
  restored.setEnabled(true);
  const oldConfirm = restored.reverifyAndConfirm(p.proposalId, { now: T0 + 30, authorized: true });
  assert.equal(oldConfirm.ok, false);
  assert.equal(restored.getReservedMicroCny(), 0);
});
