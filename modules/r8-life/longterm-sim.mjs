import { LIFE_ACTIONS } from './constants.mjs';
import { createShadowLifecycle } from './lifecycle.mjs';

export function runLongTermSimulation({ startMs, days = 30 } = {}) {
  const baseMs = startMs ?? Date.UTC(2027, 0, 1, 0, 0, 0);
  const subjects = [
    {
      name: 'priv_trusted',
      domain: { kind: 'private_chat', domainId: 'dm-1', sessionId: 's-trust' },
      scopeId: 'sc-priv',
      subjectId: 'sub-trust',
      allowStudy: true,
      allowPrivateShare: true,
      trustedSubject: true,
    },
    {
      name: 'priv_untrusted',
      domain: { kind: 'private_chat', domainId: 'dm-2', sessionId: 's-untrust' },
      scopeId: 'sc-priv2',
      subjectId: 'sub-untrust',
      allowStudy: false,
      allowPrivateShare: true,
      trustedSubject: false,
    },
    {
      name: 'group_main',
      domain: { kind: 'group_chat', domainId: 'grp-1', sessionId: 's-grp' },
      scopeId: 'sc-grp',
      subjectId: 'sub-grp',
      allowStudy: true,
      allowPrivateShare: true,
      trustedSubject: true,
    },
  ];

  const initialCumulative = 50_000;
  let cumulativeRemaining = initialCumulative;

  let lc = createShadowLifecycle({
    context: {
      ...subjects[0],
      interacting: false,
      energy: 85,
      studyCostMicroCny: 300,
      nightStartHour: 0,
      nightEndHour: 6,
    },
    budget: {
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: 2000,
      cumulativeRemainingMicroCny: cumulativeRemaining,
      chatReserveMicroCny: 2000,
    },
    sessionOptions: {
      interestMaxAgeMs: 5 * 24 * 3600_000,
      interestHalfLifeMs: 48 * 3600_000,
      minInterestScore: 0.3,
      cooldownMs: 4 * 3600_000,
      proposalTtlMs: 3600_000,
      dedupeWindowMs: 8 * 3600_000,
    },
  });

  const actionCounts = {
    [LIFE_ACTIONS.RESPOND_USER]: 0,
    [LIFE_ACTIONS.REST]: 0,
    [LIFE_ACTIONS.CONTINUE_STUDY]: 0,
    [LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE]: 0,
    [LIFE_ACTIONS.DEFER]: 0,
    [LIFE_ACTIONS.IDLE]: 0,
  };

  let powerLosses = 0;
  let totalSuggestions = 0;
  let repeatedSuggestions = 0;
  const lastSuggestedAt = new Map();
  const totalTicks = days * 24;

  for (let tick = 0; tick < totalTicks; tick += 1) {
    const now = baseMs + tick * 3600_000;
    const day = Math.floor(tick / 24);
    const hour = tick % 24;
    const subj = subjects[tick % subjects.length];

    // Simulate power loss & snapshot restore every 3 days at 09:00
    if (day > 0 && day % 3 === 0 && hour === 9) {
      const snap = JSON.parse(JSON.stringify(lc.exportSnapshot()));
      const nextLc = createShadowLifecycle({
        context: snap.context,
        budget: snap.budget,
        sessionOptions: {
          interestMaxAgeMs: 5 * 24 * 3600_000,
          interestHalfLifeMs: 48 * 3600_000,
          minInterestScore: 0.3,
          cooldownMs: 4 * 3600_000,
          proposalTtlMs: 3600_000,
          dedupeWindowMs: 8 * 3600_000,
        },
      });
      nextLc.hydrateSnapshot(snap);
      lc = nextLc;
      powerLosses += 1;
    }

    const interacting = hour === 11 || hour === 21;
    const energy = hour === 22 ? 20 : 85;
    const zeroBudget = day % 7 === 4 && hour >= 13 && hour <= 15;

    lc.setContext({
      ...subj,
      interacting,
      energy,
      studyCostMicroCny: 300,
      nightStartHour: 0,
      nightEndHour: 6,
    });
    lc.setBudget({
      perRequestMaxMicroCny: 1000,
      turnRemainingMicroCny: zeroBudget ? 0 : 1500,
      cumulativeRemainingMicroCny: zeroBudget ? 0 : cumulativeRemaining,
      chatReserveMicroCny: 2000,
    });

    // Feed new interests at 08:00 and 15:00
    if (hour === 8 || hour === 15) {
      const topic = `lt-topic-d${day}-h${hour}`;
      lc.setReviewedInterests([
        {
          domain: subj.domain,
          scopeId: subj.scopeId,
          subjectId: subj.subjectId,
          topicKey: topic,
          timestamp: now - 60_000,
          eventIds: [`ev-${tick}-1`, `ev-${tick}-2`],
          shareWorthy: subj.name === 'priv_trusted' && hour === 15,
        },
      ]);
    }

    const res = lc.step(now);
    actionCounts[res.action] = (actionCounts[res.action] ?? 0) + 1;

    if (res.action === LIFE_ACTIONS.CONTINUE_STUDY || res.action === LIFE_ACTIONS.SUGGEST_PRIVATE_SHARE) {
      totalSuggestions += 1;
      const key = `${subj.name}:${res.topicId}`;
      const prev = lastSuggestedAt.get(key);
      if (prev !== undefined && now - prev < 4 * 3600_000) {
        repeatedSuggestions += 1;
      }
      lastSuggestedAt.set(key, now);

      if (res.action === LIFE_ACTIONS.CONTINUE_STUDY && res.proposalId) {
        // Every 5th study suggestion, user marks topic not_interested after confirm/cancel
        if (totalSuggestions % 5 === 0) {
          lc.cancel(res.proposalId, { now: now + 100 });
          lc.markTopicFeedback({
            domain: subj.domain,
            scopeId: subj.scopeId,
            subjectId: subj.subjectId,
            topicKey: res.topicId,
            kind: 'not_interested',
            now: now + 200,
          });
        } else {
          const v = lc.reverifyAndConfirm(res.proposalId, { now: now + 100, authorized: true });
          if (v.ok) {
            cumulativeRemaining -= res.reservedMicroCny;
            lc.settle(res.proposalId, { now: now + 200 });
          }
        }
      }
    }
  }

  return {
    days,
    totalTicks,
    powerLosses,
    repeatRate: totalSuggestions > 0 ? Number((repeatedSuggestions / totalSuggestions).toFixed(4)) : 0,
    userInterrupts: actionCounts[LIFE_ACTIONS.RESPOND_USER],
    idleOverhead: Number((actionCounts[LIFE_ACTIONS.IDLE] / totalTicks).toFixed(4)),
    budgetImpact: {
      initialCumulativeMicroCny: initialCumulative,
      spentMicroCny: initialCumulative - cumulativeRemaining,
      remainingCumulativeMicroCny: cumulativeRemaining,
      finalReservedMicroCny: lc.getReservedMicroCny(),
    },
    actionCounts,
  };
}
