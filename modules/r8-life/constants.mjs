export const MODULE_VERSION = 1;

export const LIFE_ACTIONS = Object.freeze({
  RESPOND_USER: 'respond_user',
  REST: 'rest',
  DEFER: 'defer',
  CONTINUE_STUDY: 'continue_study',
  SUGGEST_PRIVATE_SHARE: 'suggest_private_share',
  IDLE: 'idle',
});

export const LIFE_ACTION_LIST = Object.freeze(Object.values(LIFE_ACTIONS));

export const TASK_STATUSES = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  INTERRUPTED: 'interrupted',
  DEFERRED: 'deferred',
  COMPLETED: 'completed',
  DROPPED: 'dropped',
});

export const TASK_STATUS_LIST = Object.freeze(Object.values(TASK_STATUSES));

export const PERMISSION_SCOPES = Object.freeze({
  NONE: 'none',
  LOCAL_ONLY: 'local_only',
  STUDY_ALLOWED: 'study_allowed',
  PRIVATE_SHARE_ALLOWED: 'private_share_allowed',
  AUTONOMOUS_ALL: 'autonomous_all',
});

export const PERMISSION_SCOPE_LIST = Object.freeze(Object.values(PERMISSION_SCOPES));

export const REASON_CODES = Object.freeze({
  USER_INTERACTION_ACTIVE: 'user_interaction_active',
  USER_INTERRUPTED_AUTONOMOUS: 'user_interrupted_autonomous',
  RESUMED_INTERRUPTED_TASK: 'resumed_interrupted_task',
  ENERGY_LOW: 'energy_low',
  ENERGY_INSUFFICIENT: 'energy_insufficient',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  BUDGET_INSUFFICIENT: 'budget_insufficient',
  COOLDOWN_ACTIVE: 'cooldown_active',
  PERMISSION_DENIED: 'permission_denied',
  INTEREST_BELOW_THRESHOLD: 'interest_below_threshold',
  INTEREST_SHIFTED: 'interest_shifted',
  DUPLICATE_IGNORED: 'duplicate_ignored',
  STALE_STATE_IGNORED: 'stale_state_ignored',
  STALE_TIME_IGNORED: 'stale_time_ignored',
  NO_PLAN_IDLE: 'no_plan_idle',
  TASK_SELECTED: 'task_selected',
  SHARE_SUGGESTED: 'share_suggested',
  DEFERRED_FOR_CONSTRAINTS: 'deferred_for_constraints',
});

export const DEFAULTS = Object.freeze({
  LOW_ENERGY_THRESHOLD: 25,
  MIN_STUDY_ENERGY: 20,
  MIN_SHARE_ENERGY: 15,
  MIN_STUDY_INTEREST: 0.3,
  MIN_SHARE_INTEREST: 0.65,
  SHARE_COOLDOWN_MS: 30 * 60 * 1000,
  STUDY_COOLDOWN_MS: 5 * 60 * 1000,
  DEFAULT_DEFER_MS: 10 * 60 * 1000,
  DEDUPE_WINDOW_MS: 60 * 60 * 1000,
  MAX_DEDUPE_ENTRIES: 500,
  MAX_TASKS: 200,
  MAX_INTERESTS: 100,
  MAX_COOLDOWNS: 200,
  INTEREST_HALF_LIFE_MS: 12 * 60 * 60 * 1000,
});
