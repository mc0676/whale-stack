import { LIFE_ACTIONS, MODULE_VERSION } from './constants.mjs';
import { createShadowLifecycle } from './lifecycle.mjs';
import { sameReviewedDomain } from './reviewed.mjs';
import { assertFiniteNumber, assertPositiveTimestamp as assertPositiveMs } from './validate.mjs';

export function adaptBudgetContract(budgetContract) {
  if (!budgetContract || typeof budgetContract !== 'object' || Array.isArray(budgetContract)) {
    throw new TypeError('budgetContract must be a plain object');
  }
  const autoMicroCny = assertFiniteNumber(
    budgetContract.autonomous?.micro_cny ?? 0,
    'budgetContract.autonomous.micro_cny',
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  );
  const chatReserveMicroCny = assertFiniteNumber(
    budgetContract.chatReserve?.micro_cny ?? 0,
    'budgetContract.chatReserve.micro_cny',
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  );
  const perRequestMaxMicroCny = assertFiniteNumber(
    budgetContract.perRequestMaxMicroCny ?? autoMicroCny,
    'budgetContract.perRequestMaxMicroCny',
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  );
  const turnRemainingMicroCny = assertFiniteNumber(
    budgetContract.turnRemainingMicroCny ?? autoMicroCny,
    'budgetContract.turnRemainingMicroCny',
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  );

  return {
    perRequestMaxMicroCny,
    turnRemainingMicroCny,
    cumulativeRemainingMicroCny: autoMicroCny,
    chatReserveMicroCny,
  };
}

function evaluateDndWindow(now, timezoneOffsetMinutes, dnd) {
  if (!dnd || !dnd.enabled) {
    return { inDnd: false, nextWakeAt: null };
  }
  const startHour = dnd.startHour ?? 23;
  const endHour = dnd.endHour ?? 7;
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new RangeError('dnd.startHour must be an integer in [0, 23]');
  }
  if (!Number.isInteger(endHour) || endHour < 0 || endHour > 23) {
    throw new RangeError('dnd.endHour must be an integer in [0, 23]');
  }

  const offsetMs = timezoneOffsetMinutes * 60_000;
  const localMs = now + offsetMs;
  const localDate = new Date(localMs);
  const localHour = localDate.getUTCHours();

  const inDnd =
    startHour <= endHour
      ? localHour >= startHour && localHour < endHour
      : localHour >= startHour || localHour < endHour;

  if (!inDnd) {
    return { inDnd: false, nextWakeAt: null };
  }

  const localMidnight = Date.UTC(
    localDate.getUTCFullYear(),
    localDate.getUTCMonth(),
    localDate.getUTCDate(),
    0,
    0,
    0,
    0
  );
  const endLocalMs =
    startHour <= endHour
      ? localMidnight + endHour * 3600_000
      : localHour >= startHour
        ? localMidnight + (24 + endHour) * 3600_000
        : localMidnight + endHour * 3600_000;

  return {
    inDnd: true,
    nextWakeAt: endLocalMs - offsetMs,
  };
}

export function createLifeAdapter(options = {}) {
  let enabled = options.enabled === true; // Default-disabled gray rollout
  const defaultRequireFreshInterests = Boolean(options.requireFreshInterests);
  const reconcilePending = Boolean(options.reconcilePending);
  let globalLurk = Boolean(options.globalLurk);
  let manualPaused = Boolean(options.manualPaused);
  let timezoneOffsetMinutes = options.timezoneOffsetMinutes ?? 480; // Default UTC+8
  if (!Number.isInteger(timezoneOffsetMinutes) || timezoneOffsetMinutes < -720 || timezoneOffsetMinutes > 840) {
    throw new RangeError('timezoneOffsetMinutes must be an integer in [-720, 840]');
  }
  let dnd = options.dnd ? { ...options.dnd } : { enabled: false, startHour: 23, endHour: 7 };

  let baseContext = {
    ...options.context,
    nightStartHour: options.context?.nightStartHour ?? 0,
    nightEndHour: options.context?.nightEndHour ?? 0, // Adapter handles timezone-aware DND
  };
  let currentBudget = adaptBudgetContract(options.budgetContract);

  const lifecycle = createShadowLifecycle({
    context: baseContext,
    budget: currentBudget,
    sessionOptions: options.sessionOptions,
    interestMaxAgeMs: options.interestMaxAgeMs,
    interestHalfLifeMs: options.interestHalfLifeMs,
    minInterestScore: options.minInterestScore,
    reconcilePending,
  });

  function invalidateAllPending(now) {
    const snap = lifecycle.exportSnapshot();
    const cancelledIds = [];
    let released = 0;
    for (const p of snap.session.proposals) {
      if (p.status === 'pending') {
        const res = lifecycle.cancel(p.proposalId, { now });
        if (res.ok) {
          cancelledIds.push(p.proposalId);
          released += res.releasedMicroCny ?? 0;
        }
      }
    }
    return { cancelledIds, releasedMicroCny: released };
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
    return enabled;
  }

  function setGlobalLurk(flag) {
    globalLurk = Boolean(flag);
    return globalLurk;
  }

  function setManualPaused(flag, { now } = {}) {
    manualPaused = Boolean(flag);
    let invalidated = { cancelledIds: [], releasedMicroCny: 0 };
    if (manualPaused && now !== undefined) {
      assertPositiveMs(now, 'now');
      invalidated = invalidateAllPending(now);
    }
    return { manualPaused, ...invalidated };
  }

  function setBudgetContract(budgetContract) {
    currentBudget = adaptBudgetContract(budgetContract);
    lifecycle.setBudget(currentBudget);
    return { ...currentBudget };
  }

  function setContext(nextContext) {
    baseContext = {
      ...nextContext,
      nightStartHour: nextContext.nightStartHour ?? 0,
      nightEndHour: nextContext.nightEndHour ?? 0,
    };
    return lifecycle.setContext(baseContext);
  }

  function revoke(args) {
    return lifecycle.revoke(args);
  }

  function makeSafeOutput(fields) {
    return Object.freeze({
      enabled,
      kind: 'abstract_read_suggestion',
      allowedEffects: Object.freeze(['read']),
      willExecute: false,
      executeSend: false,
      sideEffects: false,
      backgroundTaskStarted: false,
      ...fields,
    });
  }

  function evaluate({ now, interests, activeChannels } = {}) {
    assertPositiveMs(now, 'now');

    if (!enabled) {
      return makeSafeOutput({
        action: LIFE_ACTIONS.IDLE,
        status: 'disabled',
        reason: 'feature_disabled',
        proposalId: null,
        reservedMicroCny: 0,
        nextWakeAt: null,
      });
    }

    if (manualPaused) {
      invalidateAllPending(now);
      return makeSafeOutput({
        action: LIFE_ACTIONS.IDLE,
        status: 'paused',
        reason: 'manual_paused',
        proposalId: null,
        reservedMicroCny: 0,
        nextWakeAt: null,
      });
    }

    if (globalLurk) {
      return makeSafeOutput({
        action: LIFE_ACTIONS.IDLE,
        status: 'lurking',
        reason: 'global_lurk',
        proposalId: null,
        reservedMicroCny: 0,
        nextWakeAt: null,
      });
    }

    const interacting = Boolean(
      activeChannels?.groupActive || activeChannels?.privateActive || baseContext.interacting
    );
    lifecycle.setContext({ ...baseContext, interacting });

    if (interacting) {
      const res = lifecycle.step(now, interests !== undefined ? { interests } : {});
      return makeSafeOutput({
        ...res,
        nextWakeAt: null,
      });
    }

    const dndState = evaluateDndWindow(now, timezoneOffsetMinutes, dnd);
    if (dndState.inDnd) {
      lifecycle.sweepExpired(now);
      return makeSafeOutput({
        action: LIFE_ACTIONS.REST,
        status: 'dnd',
        reason: 'dnd_quiet_window',
        proposalId: null,
        reservedMicroCny: 0,
        nextWakeAt: dndState.nextWakeAt,
      });
    }

    const res = lifecycle.step(now, interests !== undefined ? { interests } : {});

    let nextWakeAt = null;
    if (res.status === 'proposed' && res.expiresAt) {
      nextWakeAt = res.expiresAt;
    } else if (Array.isArray(interests) && res.action === LIFE_ACTIONS.IDLE) {
      let earliestFuture = null;
      for (const item of interests) {
        if (
          item &&
          item.domain &&
          sameReviewedDomain(item.domain, baseContext.domain) &&
          item.scopeId === baseContext.scopeId &&
          item.subjectId === baseContext.subjectId &&
          Number.isInteger(item.timestamp) &&
          item.timestamp > now
        ) {
          if (earliestFuture === null || item.timestamp < earliestFuture) {
            earliestFuture = item.timestamp;
          }
        }
      }
      nextWakeAt = earliestFuture;
    }

    return makeSafeOutput({
      ...res,
      nextWakeAt,
    });
  }

  function exportSnapshot() {
    return {
      version: MODULE_VERSION,
      enabled,
      globalLurk,
      manualPaused,
      timezoneOffsetMinutes,
      dnd: { ...dnd },
      lifecycle: lifecycle.exportSnapshot(),
    };
  }

  function hydrateSnapshot(snap) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
      throw new TypeError('snapshot must be a plain object');
    }
    if (snap.version !== MODULE_VERSION) {
      throw new TypeError(`Unsupported snapshot version: ${snap.version}`);
    }
    if (snap.timezoneOffsetMinutes !== undefined) {
      if (
        !Number.isInteger(snap.timezoneOffsetMinutes) ||
        snap.timezoneOffsetMinutes < -720 ||
        snap.timezoneOffsetMinutes > 840
      ) {
        throw new RangeError('snapshot.timezoneOffsetMinutes must be an integer in [-720, 840]');
      }
      timezoneOffsetMinutes = snap.timezoneOffsetMinutes;
    }
    lifecycle.hydrateSnapshot(snap.lifecycle);
    enabled = Boolean(snap.enabled);
    globalLurk = Boolean(snap.globalLurk);
    manualPaused = Boolean(snap.manualPaused);
    if (snap.dnd) dnd = { ...snap.dnd };
  }

  function reverifyAndConfirm(proposalId, args = {}) {
    const now = args.now;
    if (!enabled || manualPaused || globalLurk) {
      if (now !== undefined) {
        assertPositiveMs(now, 'now');
        const c = lifecycle.cancel(proposalId, { now });
        return makeSafeOutput({
          ok: false,
          verified: false,
          cancelledReservation: c.ok,
          releasedMicroCny: c.releasedMicroCny ?? 0,
          reason: !enabled ? 'feature_disabled' : manualPaused ? 'manual_paused' : 'global_lurk',
        });
      }
    }
    if (now !== undefined) {
      assertPositiveMs(now, 'now');
      if (args.activeChannels?.groupActive || args.activeChannels?.privateActive) {
        const c = lifecycle.cancel(proposalId, { now });
        return makeSafeOutput({
          ok: false,
          verified: false,
          cancelledReservation: c.ok,
          releasedMicroCny: c.releasedMicroCny ?? 0,
          reason: 'user_interaction_active',
        });
      }
      const dndState = evaluateDndWindow(now, timezoneOffsetMinutes, dnd);
      if (dndState.inDnd) {
        const c = lifecycle.cancel(proposalId, { now });
        return makeSafeOutput({
          ok: false,
          verified: false,
          cancelledReservation: c.ok,
          releasedMicroCny: c.releasedMicroCny ?? 0,
          reason: 'dnd_quiet_window',
        });
      }
    }
    return lifecycle.reverifyAndConfirm(proposalId, {
      ...args,
      requireFreshInterests: args.requireFreshInterests ?? defaultRequireFreshInterests,
    });
  }

  return {
    setEnabled,
    setGlobalLurk,
    setManualPaused,
    setBudgetContract,
    setContext,
    revoke,
    evaluate,
    reverifyAndConfirm,
    cancel: lifecycle.cancel,
    settle: lifecycle.settle,
    fail: lifecycle.fail,
    getReservedMicroCny: lifecycle.getReservedMicroCny,
    exportSnapshot,
    hydrateSnapshot,
  };
}

export function runAdapterDryRun({ startMs } = {}) {
  const t0 = startMs ?? Date.UTC(2027, 0, 1, 14, 0, 0);
  const dom = { kind: 'group_chat', domainId: 'dry-dom', sessionId: 'dry-sess' };
  const budgetContract = {
    prices: {},
    request: { input: 0, output: 0, total: 0, micro_cny: 0 },
    turn: { input: 0, output: 0, total: 0, micro_cny: 0 },
    day: { input: 0, output: 0, total: 0, micro_cny: 0 },
    all: { input: 0, output: 0, total: 0, micro_cny: 0 },
    autonomous: { input: 0, output: 0, total: 0, micro_cny: 2000 },
    chatReserve: { input: 0, output: 0, total: 0, micro_cny: 1000 },
    perRequestMaxMicroCny: 800,
    turnRemainingMicroCny: 2000,
  };

  // 1. Default-disabled dark launch check
  const dark = createLifeAdapter({
    context: { domain: dom, scopeId: 'sc-dry', subjectId: 'sub-dry', allowStudy: true, studyCostMicroCny: 400 },
    budgetContract,
  });
  const darkRes = dark.evaluate({ now: t0, interests: [] });
  const darkLaunchBlocked = darkRes.enabled === false && darkRes.reason === 'feature_disabled';

  // 2. Enabled dry-run
  const adapter = createLifeAdapter({
    enabled: true,
    timezoneOffsetMinutes: 480,
    dnd: { enabled: true, startHour: 23, endHour: 7 },
    context: { domain: dom, scopeId: 'sc-dry', subjectId: 'sub-dry', allowStudy: true, studyCostMicroCny: 400 },
    budgetContract,
  });

  const outputs = [];
  const r1 = adapter.evaluate({
    now: t0,
    interests: [{ domain: dom, scopeId: 'sc-dry', subjectId: 'sub-dry', topicKey: 'bili-topic-1', timestamp: t0 - 100, eventIds: ['e1', 'e2'] }],
  });
  outputs.push(r1);

  // Pause invalidates reserved proposal
  adapter.setManualPaused(true, { now: t0 + 100 });
  const pauseInvalidatedReserved = adapter.getReservedMicroCny() === 0;
  adapter.setManualPaused(false, { now: t0 + 200 });

  const r2 = adapter.evaluate({
    now: t0 + 300,
    interests: [{ domain: dom, scopeId: 'sc-dry', subjectId: 'sub-dry', topicKey: 'bili-topic-2', timestamp: t0 + 250, eventIds: ['e3', 'e4'] }],
  });
  outputs.push(r2);
  if (r2.proposalId) {
    const c = adapter.reverifyAndConfirm(r2.proposalId, { now: t0 + 400, authorized: true });
    if (c.ok) adapter.settle(r2.proposalId, { now: t0 + 500 });
  }

  return {
    darkLaunchBlocked,
    pauseInvalidatedReserved,
    allSuggestionsReadOnly: outputs.every(
      (o) => o.kind === 'abstract_read_suggestion' && o.allowedEffects.length === 1 && o.allowedEffects[0] === 'read'
    ),
    allNonExecuting: outputs.every((o) => o.willExecute === false && o.executeSend === false && o.sideEffects === false),
    finalReservedMicroCny: adapter.getReservedMicroCny(),
  };
}
