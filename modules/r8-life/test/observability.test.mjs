import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  createLifeAdapter,
  createShadowLifecycle,
} from '../index.mjs';

function buildObservabilityReport(events, { minSamples = 5 } = {}) {
  const counts = {
    proposed: 0,
    deferred: 0,
    abandoned: 0,
    userInterrupted: 0,
    noAction: 0,
    preConfirmRejected: 0,
    confirmed: 0,
    duplicates: 0,
    executedActions: 0,
    actualSpendMicroCny: 0,
    maxReservedMicroCny: 0,
    finalReservedMicroCny: 0,
  };
  const failureAttribution = {};

  for (const ev of events) {
    if (ev.willExecute === true || ev.executeSend === true) {
      counts.executedActions += 1;
    }
    if (typeof ev.reservedMicroCny === 'number' && ev.reservedMicroCny > counts.maxReservedMicroCny) {
      counts.maxReservedMicroCny = ev.reservedMicroCny;
    }
    if (ev.kind === 'step') {
      if (ev.status === 'proposed') counts.proposed += 1;
      else if (ev.action === LIFE_ACTIONS.DEFER) counts.deferred += 1;
      else if (ev.action === LIFE_ACTIONS.RESPOND_USER) counts.userInterrupted += 1;
      else counts.noAction += 1;

      if (ev.reason === 'duplicate_ignored') counts.duplicates += 1;
    } else if (ev.kind === 'confirm') {
      if (ev.ok) {
        counts.confirmed += 1;
      } else {
        counts.preConfirmRejected += 1;
        const r = ev.reason || 'unknown';
        failureAttribution[r] = (failureAttribution[r] ?? 0) + 1;
        if (ev.cancelledReservation) counts.abandoned += 1;
      }
    } else if (ev.kind === 'cancel' || ev.kind === 'fail' || ev.kind === 'revoke') {
      counts.abandoned += 1;
    }
    if (typeof ev.finalReservedMicroCny === 'number') {
      counts.finalReservedMicroCny = ev.finalReservedMicroCny;
    }
  }

  const totalSamples = events.length;
  const status =
    totalSamples < minSamples
      ? 'insufficient_data'
      : counts.executedActions > 0 || counts.finalReservedMicroCny !== 0
        ? 'anomaly'
        : 'ok';

  return {
    status,
    totalSamples,
    counts,
    failureAttribution,
  };
}

test('insufficient data does not falsely report healthy (ok)', () => {
  const empty = buildObservabilityReport([], { minSamples: 5 });
  assert.equal(empty.status, 'insufficient_data');

  const tiny = buildObservabilityReport([{ kind: 'step', action: LIFE_ACTIONS.IDLE }], { minSamples: 5 });
  assert.equal(tiny.status, 'insufficient_data');
});

test('offline observability covers month-end UTC+8, zero daily quota, shadow no-op, snapshot consistency, and <4KB summary', () => {
  const dom = { kind: 'group_chat', domainId: 'obs-dom', sessionId: 'obs-sess' };
  const baseCtx = {
    domain: dom,
    scopeId: 'sc-obs',
    subjectId: 'sub-obs',
    allowStudy: true,
    studyCostMicroCny: 300,
  };

  // 1. Shadow observation (enabled: false) triggers zero behavior
  const shadow = createLifeAdapter({
    enabled: false,
    context: baseCtx,
    budgetContract: { autonomous: { micro_cny: 3000 }, chatReserve: { micro_cny: 1000 } },
  });
  const tMonthEnd = Date.UTC(2027, 0, 31, 15, 30, 0); // 2027-01-31 23:30:00 UTC+8
  const shadowOut = shadow.evaluate({
    now: tMonthEnd,
    interests: [{ domain: dom, scopeId: 'sc-obs', subjectId: 'sub-obs', topicKey: 't-shadow', timestamp: tMonthEnd - 100, eventIds: ['s1', 's2'] }],
  });
  assert.equal(shadowOut.action, LIFE_ACTIONS.IDLE);
  assert.equal(shadowOut.willExecute, false);

  // 2. Enabled adapter across UTC+8 month-end (Jan 31 23:30 -> Feb 1 08:00 UTC+8)
  const adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: baseCtx,
    budgetContract: { autonomous: { micro_cny: 3000 }, chatReserve: { micro_cny: 1000 }, perRequestMaxMicroCny: 500 },
  });

  const trace = [];
  // Month-end 23:30 UTC+8 -> DND REST (noAction)
  const rDnd = adapter.evaluate({ now: tMonthEnd, interests: [] });
  trace.push({ ...rDnd, kind: 'step', reservedMicroCny: adapter.getReservedMicroCny() });

  // Feb 1 08:00 UTC+8 (00:00 UTC) -> propose, then snapshot restart, then confirm + settle
  const tFeb1 = Date.UTC(2027, 1, 1, 0, 0, 0);
  const ints = [{ domain: dom, scopeId: 'sc-obs', subjectId: 'sub-obs', topicKey: 't-feb', timestamp: tFeb1 - 100, eventIds: ['f1', 'f2'] }];
  const rProp = adapter.evaluate({ now: tFeb1, interests: ints });
  assert.deepEqual(rProp.allowedEffects, ['read']);
  trace.push({ ...rProp, kind: 'step', reservedMicroCny: adapter.getReservedMicroCny() });

  // Snapshot restore preserves user-priority & pre-confirm gate consistency
  const snap = JSON.parse(JSON.stringify(adapter.exportSnapshot()));
  const restored = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: baseCtx,
    budgetContract: { autonomous: { micro_cny: 3000 }, chatReserve: { micro_cny: 1000 }, perRequestMaxMicroCny: 500 },
  });
  restored.hydrateSnapshot(snap);

  const rConfirm = restored.reverifyAndConfirm(rProp.proposalId, { now: tFeb1 + 100, authorized: true });
  trace.push({ ...rConfirm, kind: 'confirm', reservedMicroCny: restored.getReservedMicroCny() });
  restored.settle(rProp.proposalId, { now: tFeb1 + 200 });

  // Zero daily quota -> DEFER
  restored.setBudgetContract({ autonomous: { micro_cny: 0 }, chatReserve: { micro_cny: 1000 } });
  const rZero = restored.evaluate({
    now: tFeb1 + 1000,
    interests: [{ domain: dom, scopeId: 'sc-obs', subjectId: 'sub-obs', topicKey: 't-zero', timestamp: tFeb1 + 900, eventIds: ['z1', 'z2'] }],
  });
  trace.push({ ...rZero, kind: 'step', reservedMicroCny: restored.getReservedMicroCny() });

  // User interaction -> RESPOND_USER
  const rChat = restored.evaluate({
    now: tFeb1 + 2000,
    activeChannels: { groupActive: true, privateActive: false },
    interests: ints,
  });
  trace.push({ ...rChat, kind: 'step', reservedMicroCny: restored.getReservedMicroCny(), finalReservedMicroCny: restored.getReservedMicroCny() });

  const report = buildObservabilityReport(trace);
  const jsonBytes = Buffer.byteLength(JSON.stringify(report), 'utf8');
  assert.ok(jsonBytes <= 4096, `Summary exceeded 4KB: ${jsonBytes}`);
  assert.equal(report.status, 'ok');
  assert.equal(report.counts.executedActions, 0);
  assert.equal(report.counts.actualSpendMicroCny, 0);
  assert.equal(report.counts.proposed, 1);
  assert.equal(report.counts.confirmed, 1);
  assert.equal(report.counts.deferred, 1);
  assert.equal(report.counts.userInterrupted, 1);
  assert.equal(report.counts.finalReservedMicroCny, 0);
});

test('fault injection identifies every failure class accurately', () => {
  const dom = { kind: 'group_chat', domainId: 'fi-dom', sessionId: 'fi-sess' };
  const baseCtx = {
    domain: dom,
    scopeId: 'sc-fi',
    subjectId: 'sub-fi',
    allowStudy: true,
    interacting: false,
    energy: 80,
    studyCostMicroCny: 200,
    nightStartHour: 0,
    nightEndHour: 6,
  };
  const budget = {
    perRequestMaxMicroCny: 500,
    turnRemainingMicroCny: 5000,
    cumulativeRemainingMicroCny: 5000,
    chatReserveMicroCny: 500,
  };

  const trace = [];
  const t0 = Date.UTC(2027, 0, 2, 10, 0, 0);

  // 1. Missing authorization
  const lc = createShadowLifecycle({ context: baseCtx, budget, sessionOptions: { cooldownMs: 100, dedupeWindowMs: 100 } });
  const p1 = lc.step(t0, { interests: [{ domain: dom, scopeId: 'sc-fi', subjectId: 'sub-fi', topicKey: 'f1', timestamp: t0 - 10, eventIds: ['a1', 'a2'] }] });
  trace.push({ kind: 'confirm', ...lc.reverifyAndConfirm(p1.proposalId, { now: t0 + 1, authorized: false }) });
  lc.cancel(p1.proposalId, { now: t0 + 2 });

  // 2. User interrupt before confirm
  const p2 = lc.step(t0 + 200, { interests: [{ domain: dom, scopeId: 'sc-fi', subjectId: 'sub-fi', topicKey: 'f2', timestamp: t0 + 190, eventIds: ['b1', 'b2'] }] });
  lc.setContext({ ...baseCtx, interacting: true });
  trace.push({ kind: 'confirm', ...lc.reverifyAndConfirm(p2.proposalId, { now: t0 + 201, authorized: true }) });
  lc.setContext(baseCtx);

  // 3. Budget tier exhausted before confirm
  const p3 = lc.step(t0 + 400, { interests: [{ domain: dom, scopeId: 'sc-fi', subjectId: 'sub-fi', topicKey: 'f3', timestamp: t0 + 390, eventIds: ['c1', 'c2'] }] });
  lc.setBudget({ ...budget, cumulativeRemainingMicroCny: 100 });
  trace.push({ kind: 'confirm', ...lc.reverifyAndConfirm(p3.proposalId, { now: t0 + 401, authorized: true }) });
  lc.setBudget(budget);

  // 4. Evidence retracted before confirm
  const ints4 = [{ domain: dom, scopeId: 'sc-fi', subjectId: 'sub-fi', topicKey: 'f4', timestamp: t0 + 590, eventIds: ['d1', 'd2'] }];
  const p4 = lc.step(t0 + 600, { interests: ints4 });
  trace.push({
    kind: 'confirm',
    ...lc.reverifyAndConfirm(p4.proposalId, {
      now: t0 + 601,
      authorized: true,
      interests: [{ ...ints4[0], retracted: true }],
    }),
  });

  // 5. Permission revoked before confirm
  const p5 = lc.step(t0 + 800, { interests: [{ domain: dom, scopeId: 'sc-fi', subjectId: 'sub-fi', topicKey: 'f5', timestamp: t0 + 790, eventIds: ['e1', 'e2'] }] });
  lc.setContext({ ...baseCtx, allowStudy: false });
  trace.push({ kind: 'confirm', ...lc.reverifyAndConfirm(p5.proposalId, { now: t0 + 801, authorized: true }), finalReservedMicroCny: lc.getReservedMicroCny() });

  const report = buildObservabilityReport(trace);
  assert.equal(report.status, 'ok');
  assert.equal(report.counts.preConfirmRejected, 5);
  assert.equal(report.failureAttribution.authorization_required, 1);
  assert.equal(report.failureAttribution.user_interaction_active, 1);
  assert.equal(report.failureAttribution.budget_tier_exhausted, 1);
  assert.equal(report.failureAttribution.evidence_retracted_or_expired, 1);
  assert.equal(report.failureAttribution.permission_denied, 1);
  assert.equal(report.counts.finalReservedMicroCny, 0);
});
