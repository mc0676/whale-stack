import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  PERMISSION_SCOPES,
  REASON_CODES,
  TASK_STATUSES,
  createLifePlanner,
} from '../index.mjs';

const T0 = 1_700_000_000_000;

test('allows no plan (IDLE) when there are no tasks or active interests', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 80, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 2000, updatedAt: T0 });

  const decision = planner.decide(T0 + 1000);
  assert.equal(decision.action, LIFE_ACTIONS.IDLE);
  assert.equal(decision.hasPlan, false);
  assert.equal(decision.plan, null);
  assert.equal(decision.sideEffects, false);
  assert.equal(decision.executeSend, false);
  assert.equal(decision.backgroundTaskStarted, false);
});

test('prioritizes active user interaction over autonomous tasks and interests', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 90, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 10_000, chatReserveMicroCny: 5000, updatedAt: T0 });

  planner.enqueueTask({
    taskId: 'study-1',
    kind: 'study',
    topicId: 'topic-a',
    priority: 90,
    energyCost: 15,
    budgetCostMicroCny: 500,
    sourceDomain: 'study-feed',
    eventId: 'evt-1',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  planner.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-1',
    timestamp: T0 + 100,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-alpha',
  });

  const decision = planner.decide(T0 + 200);
  assert.equal(decision.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(decision.reason, REASON_CODES.USER_INTERACTION_ACTIVE);
  assert.equal(decision.target.sessionKey, 'sess-alpha');
  assert.equal(decision.sideEffects, false);
  assert.equal(decision.executeSend, false);
});

test('interrupts active study on user interaction and resumes after interaction ends', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 85, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 10_000, chatReserveMicroCny: 5000, updatedAt: T0 });

  planner.enqueueTask({
    taskId: 'study-resume-1',
    kind: 'study',
    topicId: 'topic-graph',
    priority: 70,
    energyCost: 15,
    budgetCostMicroCny: 500,
    progress: 0.4,
    sourceDomain: 'study-feed',
    eventId: 'evt-study-1',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const d1 = planner.decide(T0 + 100);
  assert.equal(d1.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d1.resumed, false);
  assert.equal(d1.taskId, 'study-resume-1');

  // User starts talking -> interrupt
  planner.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-2',
    timestamp: T0 + 200,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-beta',
  });

  const d2 = planner.decide(T0 + 300);
  assert.equal(d2.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(d2.reason, REASON_CODES.USER_INTERRUPTED_AUTONOMOUS);
  assert.equal(d2.interruptedTaskId, 'study-resume-1');

  const viewDuringChat = planner.getStateView();
  const interruptedTask = viewDuringChat.tasks.find((t) => t.taskId === 'study-resume-1');
  assert.equal(interruptedTask.status, TASK_STATUSES.INTERRUPTED);

  // User interaction ends -> resume interrupted task
  planner.setInteraction({
    active: false,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-3',
    timestamp: T0 + 400,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-beta',
  });

  const d3 = planner.decide(T0 + 500);
  assert.equal(d3.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d3.resumed, true);
  assert.equal(d3.reason, REASON_CODES.RESUMED_INTERRUPTED_TASK);
  assert.equal(d3.taskId, 'study-resume-1');
  assert.equal(d3.progress, 0.4);
});

test('deduplicates duplicate events, tasks, and repeated share suggestions', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 90, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 10_000, chatReserveMicroCny: 2000, updatedAt: T0 });

  const r1 = planner.enqueueTask({
    taskId: 't-1',
    kind: 'study',
    topicId: 'topic-dedupe',
    dedupeKey: 'dedupe-key-1',
    sourceDomain: 'feed',
    eventId: 'evt-d-1',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  assert.equal(r1.accepted, true);

  // Same dedupeKey with different taskId/eventId is rejected
  const r2 = planner.enqueueTask({
    taskId: 't-2',
    kind: 'study',
    topicId: 'topic-dedupe',
    dedupeKey: 'dedupe-key-1',
    sourceDomain: 'feed',
    eventId: 'evt-d-2',
    timestamp: T0 + 100,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  assert.equal(r2.accepted, false);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.reason, REASON_CODES.DUPLICATE_IGNORED);

  // Same interest signal eventId is rejected
  const i1 = planner.recordInterest({
    topicId: 'topic-share',
    score: 0.9,
    shareWorthy: true,
    targetDomain: 'private-peer',
    sourceDomain: 'memory',
    eventId: 'evt-int-1',
    timestamp: T0 + 200,
    permissionScope: PERMISSION_SCOPES.PRIVATE_SHARE_ALLOWED,
  });
  assert.equal(i1.accepted, true);

  const i2 = planner.recordInterest({
    topicId: 'topic-share',
    score: 0.95,
    shareWorthy: true,
    targetDomain: 'private-peer',
    sourceDomain: 'memory',
    eventId: 'evt-int-1',
    timestamp: T0 + 300,
    permissionScope: PERMISSION_SCOPES.PRIVATE_SHARE_ALLOWED,
  });
  assert.equal(i2.accepted, false);
  assert.equal(i2.duplicate, true);

  // Complete task so interest share suggestion is evaluated
  planner.completeTask('t-1', { now: T0 + 400 });
  const s1 = planner.decide(T0 + 500);
  assert.equal(s1.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.equal(s1.executeSend, false);

  // Next decide on same topic should NOT repeat the same share suggestion
  const s2 = planner.decide(T0 + 600);
  assert.notEqual(s2.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
});

test('defers paid tasks when autonomous budget is exhausted while allowing user response', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 80, max: 100, updatedAt: T0 });
  planner.setBudget({
    autonomousRemainingMicroCny: 0,
    chatReserveMicroCny: 5000,
    exhausted: true,
    updatedAt: T0,
  });

  planner.enqueueTask({
    taskId: 'paid-study-1',
    kind: 'study',
    topicId: 'topic-costly',
    budgetCostMicroCny: 1200,
    sourceDomain: 'study-feed',
    eventId: 'evt-cost-1',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const d1 = planner.decide(T0 + 100);
  assert.equal(d1.action, LIFE_ACTIONS.DEFER);
  assert.equal(d1.reason, REASON_CODES.BUDGET_EXHAUSTED);
  assert.deepEqual(d1.deferredTaskIds, ['paid-study-1']);

  // User interaction still works (uses chatReserve, not autonomous budget)
  planner.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-budget',
    timestamp: T0 + 200,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
  });
  const d2 = planner.decide(T0 + 300);
  assert.equal(d2.action, LIFE_ACTIONS.RESPOND_USER);
});

test('handles interest decay and interest shift', () => {
  const planner = createLifePlanner({
    now: T0,
    interestHalfLifeMs: 1000,
    minStudyInterest: 0.3,
  });
  planner.setEnergy({ current: 85, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 10_000, chatReserveMicroCny: 2000, updatedAt: T0 });

  planner.recordInterest({
    topicId: 'old-topic',
    score: 0.8,
    sourceDomain: 'feed',
    eventId: 'evt-old',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  // After 3 half-lives (3000ms), 0.8 * 0.125 = 0.1 < 0.3 -> no longer studied
  const d1 = planner.decide(T0 + 3000);
  assert.equal(d1.action, LIFE_ACTIONS.IDLE);

  // New rising interest arrives -> shifts to new-topic
  planner.recordInterest({
    topicId: 'new-topic',
    score: 0.85,
    sourceDomain: 'feed',
    eventId: 'evt-new',
    timestamp: T0 + 3100,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const d2 = planner.decide(T0 + 3200);
  assert.equal(d2.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d2.topicId, 'new-topic');
  assert.equal(d2.reason, REASON_CODES.INTEREST_SHIFTED);
});

test('enforces permissionScope, cooldowns, and low energy rest', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 80, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 1000, updatedAt: T0 });

  // shareWorthy interest but permissionScope only allows study, NOT private share
  planner.recordInterest({
    topicId: 'topic-restricted',
    score: 0.9,
    shareWorthy: true,
    sourceDomain: 'memory',
    eventId: 'evt-perm-1',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const d1 = planner.decide(T0 + 100);
  assert.notEqual(d1.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.equal(d1.action, LIFE_ACTIONS.CONTINUE_STUDY);

  // Low energy forces REST
  planner.setEnergy({ current: 20, max: 100, updatedAt: T0 + 200 });
  const d2 = planner.decide(T0 + 300);
  assert.equal(d2.action, LIFE_ACTIONS.REST);
  assert.equal(d2.reason, REASON_CODES.ENERGY_LOW);
});

test('validates abstract contract fields strictly', () => {
  const planner = createLifePlanner({ now: T0 });
  assert.throws(
    () =>
      planner.enqueueTask({
        taskId: 'bad-1',
        sourceDomain: '',
        eventId: 'e1',
        timestamp: T0,
        permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
      }),
    TypeError
  );
  assert.throws(
    () =>
      planner.recordInterest({
        topicId: 't1',
        score: 1.5,
        sourceDomain: 'feed',
        eventId: 'e2',
        timestamp: T0,
        permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
      }),
    RangeError
  );
});

test('does not activate future-scheduled tasks or interests before their timestamp is due', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 85, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 1000, updatedAt: T0 });

  planner.enqueueTask({
    taskId: 'future-study',
    kind: 'study',
    topicId: 'topic-future',
    sourceDomain: 'study-feed',
    eventId: 'evt-future-1',
    timestamp: T0 + 100_000,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  planner.recordInterest({
    topicId: 'topic-future-int',
    score: 0.9,
    sourceDomain: 'memory',
    eventId: 'evt-future-int-1',
    timestamp: T0 + 100_000,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const beforeDue = planner.decide(T0 + 1);
  assert.equal(beforeDue.action, LIFE_ACTIONS.IDLE);
  assert.equal(beforeDue.hasPlan, false);

  const atDue = planner.decide(T0 + 100_000);
  assert.equal(atDue.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(atDue.taskId, 'future-study');
});

test('ignores stale out-of-order updates to energy, budget, interaction, and interest', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 80, max: 100, updatedAt: T0 + 1000 });
  const staleEnergy = planner.setEnergy({ current: 10, max: 100, updatedAt: T0 + 500 });
  assert.equal(staleEnergy.staleIgnored, true);
  assert.equal(staleEnergy.current, 80);

  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 1000, exhausted: false, updatedAt: T0 + 1000 });
  const staleBudget = planner.setBudget({ autonomousRemainingMicroCny: 0, chatReserveMicroCny: 1000, exhausted: true, updatedAt: T0 + 500 });
  assert.equal(staleBudget.staleIgnored, true);
  assert.equal(staleBudget.exhausted, false);

  planner.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-new-chat',
    timestamp: T0 + 1000,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-new',
  });
  const staleInteraction = planner.setInteraction({
    active: false,
    sourceDomain: 'chat-session',
    eventId: 'evt-old-chat',
    timestamp: T0 + 500,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-old',
  });
  assert.equal(staleInteraction.staleIgnored, true);
  assert.equal(staleInteraction.active, true);

  planner.recordInterest({
    topicId: 'topic-order',
    score: 0.9,
    sourceDomain: 'feed',
    eventId: 'evt-int-new',
    timestamp: T0 + 1000,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  const staleInt = planner.recordInterest({
    topicId: 'topic-order',
    score: 0.1,
    sourceDomain: 'feed',
    eventId: 'evt-int-old',
    timestamp: T0 + 500,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  assert.equal(staleInt.accepted, false);
  assert.equal(staleInt.stale, true);

  const d = planner.decide(T0 + 1100);
  assert.equal(d.action, LIFE_ACTIONS.RESPOND_USER);
});

test('isolates identical eventId and dedupeKey across different sourceDomains', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 85, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 1000, updatedAt: T0 });

  const a = planner.enqueueTask({
    taskId: 'task-a',
    kind: 'study',
    topicId: 'topic-a',
    dedupeKey: 'shared-dedupe',
    sourceDomain: 'domain-a',
    eventId: 'shared-evt',
    timestamp: T0,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  const b = planner.enqueueTask({
    taskId: 'task-b',
    kind: 'study',
    topicId: 'topic-b',
    dedupeKey: 'shared-dedupe',
    sourceDomain: 'domain-b',
    eventId: 'shared-evt',
    timestamp: T0 + 10,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  assert.equal(a.accepted, true);
  assert.equal(b.accepted, true);
});

test('enforces time regression guard and permission boundaries after snapshot restore', () => {
  const planner = createLifePlanner({ now: T0 });
  planner.setEnergy({ current: 85, max: 100, updatedAt: T0 });
  planner.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 1000, updatedAt: T0 });
  planner.enqueueTask({
    taskId: 'task-snap-1',
    kind: 'study',
    topicId: 'topic-snap',
    sourceDomain: 'feed',
    eventId: 'evt-snap-1',
    timestamp: T0 + 100,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  const d1 = planner.decide(T0 + 5000);
  assert.equal(d1.action, LIFE_ACTIONS.CONTINUE_STUDY);

  const snap = planner.exportSnapshot();
  // Downgrade permission in snapshot to verify permission boundary on restore
  snap.tasks[0].permissionScope = PERMISSION_SCOPES.LOCAL_ONLY;
  const restored = createLifePlanner({ snapshot: snap });

  // Time regression before lastDecisionAt is rejected safely
  const regressed = restored.decide(T0 + 4000);
  assert.equal(regressed.action, LIFE_ACTIONS.IDLE);
  assert.equal(regressed.reason, REASON_CODES.STALE_TIME_IGNORED);

  // At valid forward time, downgraded permission task is blocked/dropped
  const afterRestore = restored.decide(T0 + 6000);
  assert.equal(afterRestore.action, LIFE_ACTIONS.IDLE);
  assert.equal(afterRestore.reason, REASON_CODES.PERMISSION_DENIED);
});
