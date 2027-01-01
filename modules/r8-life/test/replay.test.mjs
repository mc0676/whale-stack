import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFE_ACTIONS,
  PERMISSION_SCOPES,
  REASON_CODES,
  createLifePlanner,
} from '../index.mjs';

test('offline lifecycle replay: study -> user interrupt -> snapshot restart -> resume -> budget exhausted -> rest -> interest shift share', () => {
  let now = 1_700_000_000_000;
  const p1 = createLifePlanner({
    now,
    defaultDeferMs: 5000,
    shareCooldownMs: 10_000,
    dedupeWindowMs: 60_000,
  });

  p1.setEnergy({ current: 90, max: 100, updatedAt: now });
  p1.setBudget({ autonomousRemainingMicroCny: 3000, chatReserveMicroCny: 2000, updatedAt: now });

  // Step 1: Enqueue study task
  p1.enqueueTask({
    taskId: 'study-core',
    kind: 'study',
    topicId: 'topic-systems',
    priority: 80,
    energyCost: 20,
    budgetCostMicroCny: 1000,
    progress: 0.25,
    sourceDomain: 'study-queue',
    eventId: 'evt-q-1',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  now += 1000;
  const step1 = p1.decide(now);
  assert.equal(step1.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(step1.taskId, 'study-core');

  // Step 2: User interaction interrupts
  now += 1000;
  p1.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-u-1',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-replay',
  });
  const step2 = p1.decide(now + 100);
  assert.equal(step2.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(step2.interruptedTaskId, 'study-core');

  // Step 3: Persist snapshot across restart
  const savedJson = JSON.stringify(p1.exportSnapshot());
  const p2 = createLifePlanner({ snapshot: JSON.parse(savedJson) });

  // Step 4: User interaction ends -> resume interrupted study
  now += 2000;
  p2.setInteraction({
    active: false,
    sourceDomain: 'chat-session',
    eventId: 'evt-u-2',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-replay',
  });
  const step4 = p2.decide(now + 100);
  assert.equal(step4.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(step4.resumed, true);
  assert.equal(step4.taskId, 'study-core');

  // Step 5: Complete study, then budget runs out for next paid task
  now += 1000;
  p2.completeTask('study-core', { now, progress: 1 });
  p2.setBudget({ autonomousRemainingMicroCny: 0, chatReserveMicroCny: 2000, exhausted: true, updatedAt: now });
  p2.enqueueTask({
    taskId: 'study-paid-2',
    kind: 'study',
    topicId: 'topic-ml',
    priority: 75,
    energyCost: 20,
    budgetCostMicroCny: 1500,
    sourceDomain: 'study-queue',
    eventId: 'evt-q-2',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  const step5 = p2.decide(now + 100);
  assert.equal(step5.action, LIFE_ACTIONS.DEFER);
  assert.equal(step5.reason, REASON_CODES.BUDGET_EXHAUSTED);

  // Step 6: Energy drops -> REST
  now += 1000;
  p2.setEnergy({ current: 15, max: 100, updatedAt: now });
  const step6 = p2.decide(now + 100);
  assert.equal(step6.action, LIFE_ACTIONS.REST);

  // Step 7: Energy recovers, new share-worthy interest arrives -> SUGGEST_PRIVATE_SHARE (suggestion only)
  now += 6000;
  p2.setEnergy({ current: 85, max: 100, updatedAt: now });
  p2.setBudget({ autonomousRemainingMicroCny: 5000, chatReserveMicroCny: 2000, exhausted: false, updatedAt: now });
  // Drop topic-ml interest below threshold so study-paid-2 is dropped instead of blocking
  p2.recordInterest({
    topicId: 'topic-ml',
    score: 0.1,
    sourceDomain: 'feed',
    eventId: 'evt-ml-drop',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  p2.recordInterest({
    topicId: 'topic-insight',
    score: 0.92,
    shareWorthy: true,
    targetDomain: 'private-peer',
    sourceDomain: 'memory',
    eventId: 'evt-insight-1',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.PRIVATE_SHARE_ALLOWED,
  });

  const step7 = p2.decide(now + 100);
  assert.equal(step7.action, LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE);
  assert.equal(step7.topicId, 'topic-insight');
  assert.equal(step7.executeSend, false);
  assert.equal(step7.sideEffects, false);
});

test('offline replay: due scheduling, cross-domain same ID, dedupe window expiry, and interrupt/resume', () => {
  let now = 1_700_000_000_000;
  const p = createLifePlanner({
    now,
    dedupeWindowMs: 5000,
    shareCooldownMs: 4000,
  });
  p.setEnergy({ current: 90, max: 100, updatedAt: now });
  p.setBudget({ autonomousRemainingMicroCny: 8000, chatReserveMicroCny: 2000, updatedAt: now });

  // Enqueue future task at now + 10000 and cross-domain tasks with same eventId
  p.enqueueTask({
    taskId: 'future-a',
    kind: 'study',
    topicId: 'topic-alpha',
    priority: 90,
    sourceDomain: 'domain-alpha',
    eventId: 'evt-common',
    timestamp: now + 10_000,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  p.enqueueTask({
    taskId: 'now-b',
    kind: 'study',
    topicId: 'topic-beta',
    priority: 50,
    sourceDomain: 'domain-beta',
    eventId: 'evt-common',
    timestamp: now,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });

  // Duplicate on domain-beta within dedupe window -> rejected
  const dup = p.enqueueTask({
    taskId: 'now-b-dup',
    kind: 'study',
    topicId: 'topic-beta',
    sourceDomain: 'domain-beta',
    eventId: 'evt-common',
    timestamp: now + 100,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  assert.equal(dup.accepted, false);
  assert.equal(dup.duplicate, true);

  // Before future-a is due, now-b runs
  const d1 = p.decide(now + 200);
  assert.equal(d1.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d1.taskId, 'now-b');

  // Interrupt now-b with user interaction
  p.setInteraction({
    active: true,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-1',
    timestamp: now + 500,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-1',
  });
  const d2 = p.decide(now + 600);
  assert.equal(d2.action, LIFE_ACTIONS.RESPOND_USER);
  assert.equal(d2.interruptedTaskId, 'now-b');

  // End interaction -> resume now-b
  p.setInteraction({
    active: false,
    sourceDomain: 'chat-session',
    eventId: 'evt-chat-2',
    timestamp: now + 1000,
    permissionScope: PERMISSION_SCOPES.LOCAL_ONLY,
    sessionKey: 'sess-1',
  });
  const d3 = p.decide(now + 1100);
  assert.equal(d3.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d3.resumed, true);
  assert.equal(d3.taskId, 'now-b');

  // Complete now-b, advance past dedupeWindowMs (5000ms) and past future-a due time (10000ms)
  p.completeTask('now-b', { now: now + 2000 });
  const d4 = p.decide(now + 10_000);
  assert.equal(d4.action, LIFE_ACTIONS.CONTINUE_STUDY);
  assert.equal(d4.taskId, 'future-a');

  // Dedupe window expired -> same eventId on domain-beta can be accepted again
  const afterExpiry = p.enqueueTask({
    taskId: 'now-b-2',
    kind: 'study',
    topicId: 'topic-beta',
    sourceDomain: 'domain-beta',
    eventId: 'evt-common',
    timestamp: now + 10_100,
    permissionScope: PERMISSION_SCOPES.STUDY_ALLOWED,
  });
  assert.equal(afterExpiry.accepted, true);
});
