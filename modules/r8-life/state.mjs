import { DEFAULTS, MODULE_VERSION, TASK_STATUSES } from './constants.mjs';
import {
  assertFiniteNumber,
  assertNonEmptyString,
  assertTimestamp,
  validateBudgetInput,
  validateCooldownInput,
  validateEnergyInput,
  validateInteractionInput,
  validateInterestSignal,
  validateTaskInput,
} from './validate.mjs';

export function createInitialState(now = 0) {
  assertTimestamp(now, 'now');
  return {
    version: MODULE_VERSION,
    lastDecisionAt: null,
    energy: { current: 80, max: 100, updatedAt: now },
    budget: {
      autonomousRemainingMicroCny: 0,
      chatReserveMicroCny: 0,
      exhausted: true,
      updatedAt: now,
    },
    interaction: null,
    activeTaskId: null,
    interests: new Map(),
    tasks: new Map(),
    cooldowns: new Map(),
    dedupeRegistry: new Map(),
  };
}

export function pruneExpiredState(state, now) {
  assertTimestamp(now, 'now');
  for (const [key, expiresAt] of state.dedupeRegistry.entries()) {
    if (expiresAt <= now) {
      state.dedupeRegistry.delete(key);
    }
  }
  for (const [key, cd] of state.cooldowns.entries()) {
    if (cd.until <= now) {
      state.cooldowns.delete(key);
    }
  }
}

export function decayInterests(state, now, halfLifeMs = DEFAULTS.INTEREST_HALF_LIFE_MS) {
  assertTimestamp(now, 'now');
  if (halfLifeMs <= 0) return;
  for (const [topicId, item] of state.interests.entries()) {
    const elapsed = now - item.timestamp;
    if (elapsed <= 0) continue;
    const factor = Math.pow(0.5, elapsed / halfLifeMs);
    const nextScore = Number((item.score * factor).toFixed(6));
    item.score = nextScore;
    item.timestamp = now;
    if (nextScore < 0.01) {
      state.interests.delete(topicId);
    }
  }
}

export function registerDedupeKey(state, key, expiresAt, maxEntries = DEFAULTS.MAX_DEDUPE_ENTRIES) {
  const cleanKey = assertNonEmptyString(key, 'dedupeKey');
  assertTimestamp(expiresAt, 'expiresAt');
  if (state.dedupeRegistry.has(cleanKey)) {
    state.dedupeRegistry.delete(cleanKey);
  }
  state.dedupeRegistry.set(cleanKey, expiresAt);
  while (state.dedupeRegistry.size > maxEntries) {
    const oldestKey = state.dedupeRegistry.keys().next().value;
    state.dedupeRegistry.delete(oldestKey);
  }
}

export function hasDedupeKey(state, key, now) {
  const expiresAt = state.dedupeRegistry.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    state.dedupeRegistry.delete(key);
    return false;
  }
  return true;
}

export function isCooldownActive(state, key, now) {
  const cd = state.cooldowns.get(key);
  if (!cd) return false;
  if (cd.until <= now) {
    state.cooldowns.delete(key);
    return false;
  }
  return true;
}

export function setCooldownEntry(state, input, maxCooldowns = DEFAULTS.MAX_COOLDOWNS) {
  const cd = validateCooldownInput(input);
  if (state.cooldowns.has(cd.key)) {
    state.cooldowns.delete(cd.key);
  }
  state.cooldowns.set(cd.key, cd);
  while (state.cooldowns.size > maxCooldowns) {
    const oldestKey = state.cooldowns.keys().next().value;
    state.cooldowns.delete(oldestKey);
  }
  return cd;
}

export function exportStateSnapshot(state) {
  return {
    version: MODULE_VERSION,
    lastDecisionAt: state.lastDecisionAt,
    energy: { ...state.energy },
    budget: { ...state.budget },
    interaction: state.interaction ? { ...state.interaction } : null,
    activeTaskId: state.activeTaskId,
    interests: Array.from(state.interests.values()).map((x) => ({ ...x })),
    tasks: Array.from(state.tasks.values()).map((x) => ({ ...x })),
    cooldowns: Array.from(state.cooldowns.values()).map((x) => ({ ...x })),
    dedupeRegistry: Array.from(state.dedupeRegistry.entries()).map(([key, expiresAt]) => ({
      key,
      expiresAt,
    })),
  };
}

export function hydrateStateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('Snapshot must be a plain object');
  }
  if (snapshot.version !== MODULE_VERSION) {
    throw new TypeError(`Unsupported snapshot version: ${snapshot.version}`);
  }
  const state = createInitialState(snapshot.energy?.updatedAt ?? 0);
  state.lastDecisionAt =
    snapshot.lastDecisionAt !== undefined && snapshot.lastDecisionAt !== null
      ? assertTimestamp(snapshot.lastDecisionAt, 'lastDecisionAt')
      : null;
  state.energy = validateEnergyInput(snapshot.energy);
  state.budget = validateBudgetInput(snapshot.budget);
  state.interaction = snapshot.interaction ? validateInteractionInput(snapshot.interaction) : null;
  state.activeTaskId =
    snapshot.activeTaskId !== null && snapshot.activeTaskId !== undefined
      ? assertNonEmptyString(snapshot.activeTaskId, 'activeTaskId')
      : null;

  if (Array.isArray(snapshot.interests)) {
    for (const item of snapshot.interests) {
      const valid = validateInterestSignal(item);
      state.interests.set(valid.topicId, valid);
    }
  }
  if (Array.isArray(snapshot.tasks)) {
    for (const item of snapshot.tasks) {
      const valid = validateTaskInput(item);
      state.tasks.set(valid.taskId, {
        ...valid,
        interruptedAt:
          item.interruptedAt !== undefined && item.interruptedAt !== null
            ? assertTimestamp(item.interruptedAt, 'interruptedAt')
            : null,
        lastReason: typeof item.lastReason === 'string' ? item.lastReason : null,
      });
    }
  }
  if (Array.isArray(snapshot.cooldowns)) {
    for (const item of snapshot.cooldowns) {
      const valid = validateCooldownInput(item);
      state.cooldowns.set(valid.key, valid);
    }
  }
  if (Array.isArray(snapshot.dedupeRegistry)) {
    for (const entry of snapshot.dedupeRegistry) {
      const key = assertNonEmptyString(entry?.key, 'dedupeRegistry.key');
      const expiresAt = assertTimestamp(entry?.expiresAt, 'dedupeRegistry.expiresAt');
      state.dedupeRegistry.set(key, expiresAt);
    }
  }

  if (state.activeTaskId) {
    const activeTask = state.tasks.get(state.activeTaskId);
    if (!activeTask || activeTask.status !== TASK_STATUSES.ACTIVE) {
      state.activeTaskId = null;
    }
  }

  return state;
}

export function clampProgress(value) {
  return assertFiniteNumber(value, 'progress', { min: 0, max: 1 });
}
