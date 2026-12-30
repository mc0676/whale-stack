import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFunnel } from '../lib/funnel.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(AUDIT_ROOT, rel), 'utf8'));
}

test('analyzeFunnel computes full 6-stage funnel, keeps channels separated, and verifies weight immutability', () => {
  const fixture = readJson('data/abstract-fixture.json');
  const res = analyzeFunnel(fixture);
  const st = res.stages;

  // Stage 1: Intake
  assert.equal(st.intake.formationQueueTotal, 6);
  assert.equal(st.intake.memoriesTotal, 12);
  assert.equal(st.intake.activeMemories, 11);
  assert.equal(st.intake.retiredOrSuperseded, 1);

  // Stage 2: Curation
  assert.equal(st.curation.committed, 2);
  assert.equal(st.curation.excluded, 1);
  assert.equal(st.curation.expired, 1);
  assert.equal(st.curation.backlog, 2);
  assert.equal(st.curation.activeRevisions, 4);
  assert.equal(st.curation.curationYieldRate, 0.5);

  // Stage 3: Indexing (eligible active, privacy=0, kind!='ephemeral': m1,m2,m3,m4,m5,m6,m11,m12 = 8)
  // With about edge: m1,m2,m3,m5,m12 = 5
  assert.equal(st.indexing.activePublicNonEphemeral, 8);
  assert.equal(st.indexing.indexedWithAboutEdge, 5);
  assert.equal(st.indexing.noEdgeCount, 3);
  assert.ok(Math.abs(st.indexing.edgeCoverageRate - 5 / 8) < 1e-12);

  // Stage 4/5/6: Dual-channel strict separation
  assert.equal(st.retrieval.autoRecall.hitsRetrievedTotal, 20);
  assert.equal(st.injection.autoInjectedTotal, 17);
  assert.equal(st.usage.autoUsedTotal, 6);
  assert.equal(st.retrieval.autoRecall.autoAttempts, 13);
  assert.equal(st.retrieval.autoRecall.autoSkippedTotal, 7);
  assert.equal(st.retrieval.autoRecall.autoDegraded, 2);

  assert.equal(st.retrieval.toolQuery.toolAttempts, 8);
  assert.equal(st.retrieval.toolQuery.toolOk, 2);
  assert.equal(st.retrieval.toolQuery.toolEmpty, 5);
  assert.equal(st.retrieval.toolQuery.toolErrorTotal, 1);
  assert.equal(st.retrieval.toolQuery.toolReturnedTotal, 9);
  assert.equal(st.usage.toolUsedTotal, 2);
  assert.equal(st.retrieval.toolQuery.sourceOfTotals, 'whale_read_stats');

  // Channels must not be summed together
  assert.equal(res.channels.auto_recall.deliveredItems, 17);
  assert.equal(res.channels.tool_query.deliveredItems, 9);
  assert.ok(res.channels.separationNote.includes('禁止相加混算'));

  // Weight immutability
  assert.equal(st.usage.weightImmutabilityCheck.ok, true);
  assert.equal(st.usage.weightImmutabilityCheck.mutatedCount, 0);
  assert.equal(st.usage.weightImmutabilityCheck.mean, 1);
});

test('analyzeFunnel returns null conversions when denominators are zero and flags weight mutations', () => {
  const empty = analyzeFunnel({});
  assert.equal(empty.conversions.intakeToCurated, null);
  assert.equal(empty.conversions.activeToIndexed, null);
  assert.equal(empty.conversions.autoRetrievedToInjected, null);
  assert.equal(empty.conversions.autoInjectedToUsed, null);
  assert.equal(empty.conversions.toolReturnedToUsed, null);
  assert.equal(empty.channels.auto_recall.hitRate, null);
  assert.equal(empty.channels.tool_query.hitRate, null);

  const mutated = analyzeFunnel({
    memories: [
      { id: 'x1', kind: 'fact', isActive: 1, privacy: 0, weight: 1.0 },
      { id: 'x2', kind: 'fact', isActive: 1, privacy: 0, weight: 1.35 },
    ],
  });
  assert.equal(mutated.stages.usage.weightImmutabilityCheck.ok, false);
  assert.equal(mutated.stages.usage.weightImmutabilityCheck.mutatedCount, 1);
  assert.equal(mutated.stages.usage.weightImmutabilityCheck.max, 1.35);
});

test('recorded-baseline.json schema and key metrics remain consistent with documented reports', () => {
  const rec = readJson('data/recorded-baseline.json');
  const b25 = rec.snapshots.batch2_baseline_20261225;
  const b26 = rec.snapshots.batch2_24h_20261226;
  const ev27 = rec.snapshots.evidence_p0_20261227;

  assert.equal(b25.activeEverRetrieved, 497);
  assert.equal(b26.activeEverRetrieved, 499);
  assert.equal(b26.activeEverInjected, 11);
  assert.equal(b26.injectedEvents, 14);
  assert.equal(b26.activeEverUsed, 2);
  assert.equal(b26.systemReminderPollution, 0);
  assert.equal(ev27.recoveredEvents + ev27.recoveredPersons, ev27.recoveredTotal);
  assert.equal(ev27.recoveredTotal + ev27.hiddenInsufficientEvidence, ev27.oldMissingTotal);
});
