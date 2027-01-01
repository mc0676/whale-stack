import {
  DEFAULTS,
  LIFE_ACTIONS,
  REASON_CODES,
  TASK_STATUSES,
} from './constants.mjs';
import {
  clampProgress,
  createInitialState,
  decayInterests,
  exportStateSnapshot,
  hasDedupeKey,
  hydrateStateSnapshot,
  isCooldownActive,
  pruneExpiredState,
  registerDedupeKey,
  setCooldownEntry,
} from './state.mjs';
import {
  assertNonEmptyString,
  assertTimestamp,
  canPrivateShareWithScope,
  canStudyWithScope,
  validateBudgetInput,
  validateEnergyInput,
  validateInteractionInput,
  validateInterestSignal,
  validateTaskInput,
} from './validate.mjs';

function makeDecision(action, fields) {
  return Object.freeze({
    action,
    sideEffects: false,
    executeSend: false,
    backgroundTaskStarted: false,
    ...fields,
  });
}

function checkBudgetForCost(budget, costMicroCny) {
  if (costMicroCny <= 0) {
    return { ok: true, reason: null };
  }
  if (budget.exhausted || budget.autonomousRemainingMicroCny <= 0) {
    return { ok: false, reason: REASON_CODES.BUDGET_EXHAUSTED };
  }
  if (budget.autonomousRemainingMicroCny < costMicroCny) {
    return { ok: false, reason: REASON_CODES.BUDGET_INSUFFICIENT };
  }
  return { ok: true, reason: null };
}

export function createLifePlanner(options = {}) {
  const cfg = {
    lowEnergyThreshold: options.lowEnergyThreshold ?? DEFAULTS.LOW_ENERGY_THRESHOLD,
    minStudyEnergy: options.minStudyEnergy ?? DEFAULTS.MIN_STUDY_ENERGY,
    minShareEnergy: options.minShareEnergy ?? DEFAULTS.MIN_SHARE_ENERGY,
    minStudyInterest: options.minStudyInterest ?? DEFAULTS.MIN_STUDY_INTEREST,
    minShareInterest: options.minShareInterest ?? DEFAULTS.MIN_SHARE_INTEREST,
    shareCooldownMs: options.shareCooldownMs ?? DEFAULTS.SHARE_COOLDOWN_MS,
    studyCooldownMs: options.studyCooldownMs ?? DEFAULTS.STUDY_COOLDOWN_MS,
    defaultDeferMs: options.defaultDeferMs ?? DEFAULTS.DEFAULT_DEFER_MS,
    dedupeWindowMs: options.dedupeWindowMs ?? DEFAULTS.DEDUPE_WINDOW_MS,
    interestHalfLifeMs: options.interestHalfLifeMs ?? DEFAULTS.INTEREST_HALF_LIFE_MS,
    defaultStudyBudgetCostMicroCny: options.defaultStudyBudgetCostMicroCny ?? 1000,
    maxTasks: options.maxTasks ?? DEFAULTS.MAX_TASKS,
    maxInterests: options.maxInterests ?? DEFAULTS.MAX_INTERESTS,
  };

  let state = options.snapshot
    ? hydrateStateSnapshot(options.snapshot)
    : createInitialState(options.now ?? 0);

  function setEnergy(input) {
    const next = validateEnergyInput(input);
    if (next.updatedAt < state.energy.updatedAt) {
      return { ...state.energy, staleIgnored: true, reason: REASON_CODES.STALE_STATE_IGNORED };
    }
    state.energy = next;
    return { ...state.energy, staleIgnored: false };
  }

  function setBudget(input) {
    const next = validateBudgetInput(input);
    if (next.updatedAt < state.budget.updatedAt) {
      return { ...state.budget, staleIgnored: true, reason: REASON_CODES.STALE_STATE_IGNORED };
    }
    state.budget = next;
    return { ...state.budget, staleIgnored: false };
  }

  function setInteraction(input) {
    if (input === null) {
      state.interaction = null;
      return null;
    }
    const next = validateInteractionInput(input);
    if (state.interaction && next.timestamp < state.interaction.timestamp) {
      return { ...state.interaction, staleIgnored: true, reason: REASON_CODES.STALE_STATE_IGNORED };
    }
    state.interaction = next;
    return { ...state.interaction, staleIgnored: false };
  }

  function setCooldown(input) {
    const existing = input && typeof input.key === 'string' ? state.cooldowns.get(input.key.trim()) : null;
    if (existing && typeof input.until === 'number' && existing.until > input.until) {
      return { ...existing, staleIgnored: true, reason: REASON_CODES.STALE_STATE_IGNORED };
    }
    return setCooldownEntry(state, input);
  }

  function recordInterest(input) {
    const signal = validateInterestSignal(input);
    pruneExpiredState(state, signal.timestamp);
    const eventKey = `interest:${signal.sourceDomain}:${signal.eventId}`;
    if (hasDedupeKey(state, eventKey, signal.timestamp)) {
      return { accepted: false, duplicate: true, reason: REASON_CODES.DUPLICATE_IGNORED };
    }
    const existing = state.interests.get(signal.topicId);
    if (existing && existing.timestamp > signal.timestamp) {
      return {
        accepted: false,
        duplicate: false,
        stale: true,
        reason: REASON_CODES.STALE_STATE_IGNORED,
      };
    }
    registerDedupeKey(state, eventKey, signal.timestamp + cfg.dedupeWindowMs);

    if (state.interests.has(signal.topicId)) {
      state.interests.delete(signal.topicId);
    }
    state.interests.set(signal.topicId, signal);
    while (state.interests.size > cfg.maxInterests) {
      const oldest = state.interests.keys().next().value;
      state.interests.delete(oldest);
    }
    return { accepted: true, duplicate: false, topicId: signal.topicId, score: signal.score };
  }

  function enqueueTask(input) {
    const task = validateTaskInput(input);
    pruneExpiredState(state, task.timestamp);

    const eventKey = `task-event:${task.sourceDomain}:${task.eventId}`;
    const dedupeKey = `task-dedupe:${task.sourceDomain}:${task.dedupeKey}`;
    if (
      state.tasks.has(task.taskId) ||
      hasDedupeKey(state, eventKey, task.timestamp) ||
      hasDedupeKey(state, dedupeKey, task.timestamp)
    ) {
      return { accepted: false, duplicate: true, reason: REASON_CODES.DUPLICATE_IGNORED };
    }

    for (const existing of state.tasks.values()) {
      if (
        existing.sourceDomain === task.sourceDomain &&
        existing.dedupeKey === task.dedupeKey &&
        existing.status !== TASK_STATUSES.COMPLETED &&
        existing.status !== TASK_STATUSES.DROPPED
      ) {
        return { accepted: false, duplicate: true, reason: REASON_CODES.DUPLICATE_IGNORED };
      }
    }

    registerDedupeKey(state, eventKey, task.timestamp + cfg.dedupeWindowMs);
    registerDedupeKey(state, dedupeKey, task.timestamp + cfg.dedupeWindowMs);

    state.tasks.set(task.taskId, {
      ...task,
      interruptedAt: null,
      lastReason: null,
    });

    while (state.tasks.size > cfg.maxTasks) {
      const oldestId = state.tasks.keys().next().value;
      if (oldestId !== state.activeTaskId) {
        state.tasks.delete(oldestId);
      } else {
        break;
      }
    }

    return { accepted: true, duplicate: false, taskId: task.taskId };
  }

  function completeTask(taskId, { now, progress = 1 } = {}) {
    const id = assertNonEmptyString(taskId, 'taskId');
    if (now !== undefined) assertTimestamp(now, 'now');
    const task = state.tasks.get(id);
    if (!task) return { ok: false };
    task.status = TASK_STATUSES.COMPLETED;
    task.progress = clampProgress(progress);
    if (state.activeTaskId === id) {
      state.activeTaskId = null;
    }
    return { ok: true, taskId: id };
  }

  function evaluateTaskGate(task, now) {
    if (task.kind === 'share' && !canPrivateShareWithScope(task.permissionScope)) {
      return { ok: false, reason: REASON_CODES.PERMISSION_DENIED, deferrable: false };
    }
    if (task.kind !== 'share' && !canStudyWithScope(task.permissionScope)) {
      return { ok: false, reason: REASON_CODES.PERMISSION_DENIED, deferrable: false };
    }

    if (task.topicId && state.interests.has(task.topicId)) {
      const interest = state.interests.get(task.topicId);
      if (interest.timestamp <= now && interest.score < cfg.minStudyInterest) {
        return { ok: false, reason: REASON_CODES.INTEREST_BELOW_THRESHOLD, deferrable: false };
      }
    }

    const cooldownKeys = [
      `action:${task.kind}`,
      task.topicId ? `${task.kind}:topic:${task.topicId}` : null,
    ].filter(Boolean);

    for (const key of cooldownKeys) {
      if (isCooldownActive(state, key, now)) {
        return { ok: false, reason: REASON_CODES.COOLDOWN_ACTIVE, deferrable: true };
      }
    }

    if (state.energy.current < task.energyCost) {
      return { ok: false, reason: REASON_CODES.ENERGY_INSUFFICIENT, deferrable: true };
    }

    const budgetCheck = checkBudgetForCost(state.budget, task.budgetCostMicroCny);
    if (!budgetCheck.ok) {
      return { ok: false, reason: budgetCheck.reason, deferrable: true };
    }

    return { ok: true, reason: null, deferrable: false };
  }

  function interruptActiveTask(now) {
    if (!state.activeTaskId) return null;
    const active = state.tasks.get(state.activeTaskId);
    state.activeTaskId = null;
    if (!active) return null;
    active.status = TASK_STATUSES.INTERRUPTED;
    active.interruptedAt = now;
    active.lastReason = REASON_CODES.USER_INTERRUPTED_AUTONOMOUS;
    return active.taskId;
  }

  function decide(now) {
    assertTimestamp(now, 'now');
    if (state.lastDecisionAt !== null && now < state.lastDecisionAt) {
      return makeDecision(LIFE_ACTIONS.IDLE, {
        hasPlan: false,
        plan: null,
        reason: REASON_CODES.STALE_TIME_IGNORED,
        timestamp: now,
      });
    }
    state.lastDecisionAt = now;
    pruneExpiredState(state, now);
    decayInterests(state, now, cfg.interestHalfLifeMs);

    // 1. Always prioritize active user interaction
    if (state.interaction && state.interaction.active) {
      const interruptedTaskId = interruptActiveTask(now);
      return makeDecision(LIFE_ACTIONS.RESPOND_USER, {
        hasPlan: true,
        priority: 'immediate',
        reason: interruptedTaskId
          ? REASON_CODES.USER_INTERRUPTED_AUTONOMOUS
          : REASON_CODES.USER_INTERACTION_ACTIVE,
        interruptedTaskId,
        target: {
          sourceDomain: state.interaction.sourceDomain,
          eventId: state.interaction.eventId,
          permissionScope: state.interaction.permissionScope,
          sessionKey: state.interaction.sessionKey,
        },
        timestamp: now,
      });
    }

    // 2. Low energy -> Rest
    if (state.energy.current <= cfg.lowEnergyThreshold) {
      const interruptedTaskId = interruptActiveTask(now);
      return makeDecision(LIFE_ACTIONS.REST, {
        hasPlan: true,
        reason: REASON_CODES.ENERGY_LOW,
        energy: state.energy.current,
        interruptedTaskId,
        timestamp: now,
      });
    }

    // 3. Resume interrupted tasks first
    const interruptedTasks = Array.from(state.tasks.values())
      .filter(
        (t) =>
          t.status === TASK_STATUSES.INTERRUPTED &&
          t.timestamp <= now &&
          (t.deferUntil === null || t.deferUntil <= now)
      )
      .sort((a, b) => b.priority - a.priority || (b.interruptedAt ?? 0) - (a.interruptedAt ?? 0));

    const deferredIds = [];
    let firstBlockReason = null;

    for (const task of interruptedTasks) {
      const gate = evaluateTaskGate(task, now);
      if (gate.ok) {
        task.status = TASK_STATUSES.ACTIVE;
        task.lastReason = REASON_CODES.RESUMED_INTERRUPTED_TASK;
        state.activeTaskId = task.taskId;
        return makeDecision(
          task.kind === 'share' ? LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE : LIFE_ACTIONS.CONTINUE_STUDY,
          {
            hasPlan: true,
            resumed: true,
            reason: REASON_CODES.RESUMED_INTERRUPTED_TASK,
            taskId: task.taskId,
            topicId: task.topicId,
            sourceDomain: task.sourceDomain,
            eventId: task.eventId,
            permissionScope: task.permissionScope,
            progress: task.progress,
            timestamp: now,
          }
        );
      }
      if (!firstBlockReason) firstBlockReason = gate.reason;
      if (gate.deferrable) {
        task.status = TASK_STATUSES.DEFERRED;
        task.deferUntil = now + cfg.defaultDeferMs;
        task.lastReason = gate.reason;
        deferredIds.push(task.taskId);
      } else {
        task.status = TASK_STATUSES.DROPPED;
        task.lastReason = gate.reason;
      }
    }

    // 4. Active task already running (if not interrupted)
    if (state.activeTaskId) {
      const active = state.tasks.get(state.activeTaskId);
      if (active && active.status === TASK_STATUSES.ACTIVE) {
        if (active.timestamp > now) {
          active.status = TASK_STATUSES.PENDING;
          state.activeTaskId = null;
        } else {
          const gate = evaluateTaskGate(active, now);
        if (gate.ok) {
          return makeDecision(
            active.kind === 'share' ? LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE : LIFE_ACTIONS.CONTINUE_STUDY,
            {
              hasPlan: true,
              resumed: false,
              reason: REASON_CODES.TASK_SELECTED,
              taskId: active.taskId,
              topicId: active.topicId,
              sourceDomain: active.sourceDomain,
              eventId: active.eventId,
              permissionScope: active.permissionScope,
              progress: active.progress,
              timestamp: now,
            }
          );
        }
        state.activeTaskId = null;
        active.status = gate.deferrable ? TASK_STATUSES.DEFERRED : TASK_STATUSES.DROPPED;
        active.deferUntil = gate.deferrable ? now + cfg.defaultDeferMs : null;
        active.lastReason = gate.reason;
        if (!firstBlockReason) firstBlockReason = gate.reason;
        if (gate.deferrable) deferredIds.push(active.taskId);
        }
      }
    }

    // 5. Pending or due deferred tasks
    const candidateTasks = Array.from(state.tasks.values())
      .filter(
        (t) =>
          t.timestamp <= now &&
          (t.deferUntil === null || t.deferUntil <= now) &&
          (t.status === TASK_STATUSES.PENDING || t.status === TASK_STATUSES.DEFERRED)
      )
      .sort((a, b) => {
        const scoreA = a.priority + (a.topicId ? (state.interests.get(a.topicId)?.score ?? 0) * 20 : 0);
        const scoreB = b.priority + (b.topicId ? (state.interests.get(b.topicId)?.score ?? 0) * 20 : 0);
        return scoreB - scoreA || a.timestamp - b.timestamp || a.taskId.localeCompare(b.taskId);
      });

    for (const task of candidateTasks) {
      const gate = evaluateTaskGate(task, now);
      if (gate.ok) {
        if (task.kind === 'share') {
          const shareDedupe = `share-topic:${task.topicId ?? task.taskId}`;
          if (hasDedupeKey(state, shareDedupe, now)) {
            task.status = TASK_STATUSES.DROPPED;
            task.lastReason = REASON_CODES.DUPLICATE_IGNORED;
            continue;
          }
          registerDedupeKey(state, shareDedupe, now + cfg.dedupeWindowMs);
          setCooldownEntry(state, {
            key: 'action:share',
            until: now + cfg.shareCooldownMs,
            reason: REASON_CODES.SHARE_SUGGESTED,
          });
          task.status = TASK_STATUSES.COMPLETED;
          task.lastReason = REASON_CODES.SHARE_SUGGESTED;
          return makeDecision(LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE, {
            hasPlan: true,
            resumed: false,
            reason: REASON_CODES.SHARE_SUGGESTED,
            taskId: task.taskId,
            topicId: task.topicId,
            sourceDomain: task.sourceDomain,
            eventId: task.eventId,
            permissionScope: task.permissionScope,
            timestamp: now,
          });
        }

        task.status = TASK_STATUSES.ACTIVE;
        task.lastReason = REASON_CODES.TASK_SELECTED;
        state.activeTaskId = task.taskId;
        return makeDecision(LIFE_ACTIONS.CONTINUE_STUDY, {
          hasPlan: true,
          resumed: false,
          reason: REASON_CODES.TASK_SELECTED,
          taskId: task.taskId,
          topicId: task.topicId,
          sourceDomain: task.sourceDomain,
          eventId: task.eventId,
          permissionScope: task.permissionScope,
          progress: task.progress,
          timestamp: now,
        });
      }

      if (!firstBlockReason) firstBlockReason = gate.reason;
      if (gate.deferrable) {
        task.status = TASK_STATUSES.DEFERRED;
        task.deferUntil = now + cfg.defaultDeferMs;
        task.lastReason = gate.reason;
        deferredIds.push(task.taskId);
      } else {
        task.status = TASK_STATUSES.DROPPED;
        task.lastReason = gate.reason;
      }
    }

    // 6. Interest-driven suggestion or self-directed study
    const sortedInterests = Array.from(state.interests.values())
      .filter((item) => item.timestamp <= now)
      .sort((a, b) => b.score - a.score || b.timestamp - a.timestamp || a.topicId.localeCompare(b.topicId));

    for (const interest of sortedInterests) {
      if (
        interest.shareWorthy &&
        interest.score >= cfg.minShareInterest &&
        canPrivateShareWithScope(interest.permissionScope) &&
        state.energy.current >= cfg.minShareEnergy &&
        !isCooldownActive(state, 'action:share', now) &&
        !isCooldownActive(state, `share:topic:${interest.topicId}`, now) &&
        !hasDedupeKey(state, `share-topic:${interest.topicId}`, now)
      ) {
        registerDedupeKey(state, `share-topic:${interest.topicId}`, now + cfg.dedupeWindowMs);
        setCooldownEntry(state, {
          key: 'action:share',
          until: now + cfg.shareCooldownMs,
          reason: REASON_CODES.SHARE_SUGGESTED,
        });
        setCooldownEntry(state, {
          key: `share:topic:${interest.topicId}`,
          until: now + cfg.shareCooldownMs,
          reason: REASON_CODES.SHARE_SUGGESTED,
        });
        return makeDecision(LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE, {
          hasPlan: true,
          resumed: false,
          reason: REASON_CODES.SHARE_SUGGESTED,
          topicId: interest.topicId,
          targetDomain: interest.targetDomain,
          sourceDomain: interest.sourceDomain,
          eventId: interest.eventId,
          permissionScope: interest.permissionScope,
          score: interest.score,
          timestamp: now,
        });
      }
    }

    for (const interest of sortedInterests) {
      if (
        interest.score >= cfg.minStudyInterest &&
        canStudyWithScope(interest.permissionScope) &&
        state.energy.current >= cfg.minStudyEnergy &&
        !isCooldownActive(state, `study:topic:${interest.topicId}`, now)
      ) {
        const budgetCheck = checkBudgetForCost(state.budget, cfg.defaultStudyBudgetCostMicroCny);
        if (!budgetCheck.ok) {
          if (!firstBlockReason) firstBlockReason = budgetCheck.reason;
          continue;
        }
        return makeDecision(LIFE_ACTIONS.CONTINUE_STUDY, {
          hasPlan: true,
          resumed: false,
          reason: REASON_CODES.INTEREST_SHIFTED,
          topicId: interest.topicId,
          sourceDomain: interest.sourceDomain,
          eventId: interest.eventId,
          permissionScope: interest.permissionScope,
          score: interest.score,
          timestamp: now,
        });
      }
    }

    // 7. If queued tasks were blocked & deferred, report DEFER
    if (deferredIds.length > 0) {
      return makeDecision(LIFE_ACTIONS.DEFER, {
        hasPlan: true,
        reason: firstBlockReason ?? REASON_CODES.DEFERRED_FOR_CONSTRAINTS,
        deferredTaskIds: deferredIds,
        timestamp: now,
      });
    }

    // 8. Allowed to have no plan (IDLE)
    return makeDecision(LIFE_ACTIONS.IDLE, {
      hasPlan: false,
      plan: null,
      reason: firstBlockReason ?? REASON_CODES.NO_PLAN_IDLE,
      timestamp: now,
    });
  }

  return {
    setEnergy,
    setBudget,
    setInteraction,
    setCooldown,
    recordInterest,
    enqueueTask,
    completeTask,
    decide,
    exportSnapshot: () => exportStateSnapshot(state),
    hydrateSnapshot: (snapshot) => {
      state = hydrateStateSnapshot(snapshot);
    },
    getStateView: () => exportStateSnapshot(state),
  };
}
