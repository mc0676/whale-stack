import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  reconstructShadowMatrix,
  wilsonCI,
  clopperPearsonCI,
  oneSidedUpperBound,
  minSampleSizeForZeroMiss,
  estimateAmbientTurnsRequired,
  sweepScoreThresholds,
  mergeHistograms,
  evaluateGoNoGo,
} from '../lib/metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..');
const RECORDED_PATH = path.join(AUDIT_ROOT, 'data', 'recorded-stats.json');
const CLI_PATH = path.join(AUDIT_ROOT, 'run-audit.mjs');

function loadRecorded() {
  return JSON.parse(fs.readFileSync(RECORDED_PATH, 'utf8'));
}

test('reconstructShadowMatrix decodes Window 2 counters and rejects inconsistent counts', () => {
  const rec = loadRecorded();
  const res = reconstructShadowMatrix(rec.live_shadow_window2_20261228.gateCounters);
  assert.equal(res.valid, true);
  assert.deepEqual(res.matrix, { tp: 0, fp: 4, tn: 3, fn: 0 });
  assert.equal(res.totals.total, 7);
  assert.equal(res.totals.repliedTotal, 0);
  assert.equal(res.totals.silentTotal, 7);
  assert.equal(res.replyMissRate, null);
  assert.equal(res.replyMissUpper95, null);
  assert.equal(res.replyRecall, null);
  assert.ok(Math.abs(res.silentBlockRate - 3 / 7) < 1e-12);
  assert.ok(res.warnings.some((w) => w.includes('repliedTotal=0')));

  const invalid1 = reconstructShadowMatrix({
    shadowChecks: 5,
    shadowMatchedCore: 2,
    shadowWouldBlockSilent: 3,
    shadowWouldMissReply: 0,
  });
  assert.equal(invalid1.valid, false);
  assert.ok(invalid1.errors.some((e) => e.includes('tp=-1')));

  const invalid2 = reconstructShadowMatrix({
    shadowChecks: 3,
    shadowMatchedCore: 3,
    shadowWouldBlockSilent: 1,
    shadowWouldMissReply: 2,
  });
  assert.equal(invalid2.valid, false);
  assert.ok(invalid2.errors.some((e) => e.includes('fp=-2')));
});

test('exact confidence intervals and zero-miss sample size math match analytical formulas', () => {
  const upper1 = oneSidedUpperBound(0, 3, 0.95);
  assert.ok(Math.abs(upper1 - (1 - Math.pow(0.05, 1 / 3))) < 1e-10);
  assert.ok(Math.abs(upper1 - 0.6316) < 0.001);

  const cp = clopperPearsonCI(0, 3, 0.05);
  assert.equal(cp.low, 0);
  assert.ok(Math.abs(cp.high - (1 - Math.pow(0.025, 1 / 3))) < 1e-6);
  assert.ok(Math.abs(cp.high - 0.7076) < 0.001);

  const w = wilsonCI(3, 7);
  assert.ok(w.low > 0.15 && w.low < 0.20);
  assert.ok(w.high > 0.70 && w.high < 0.76);
  assert.deepEqual(wilsonCI(0, 0), { low: null, high: null });

  assert.equal(minSampleSizeForZeroMiss(0.10, 0.95), 29);
  assert.equal(minSampleSizeForZeroMiss(0.15, 0.95), 19);
  assert.equal(minSampleSizeForZeroMiss(0.05, 0.95), 59);

  const rec = loadRecorded();
  const baseReplyRate = rec.baseline_20261228.ambientTurns.replyRate;
  assert.equal(estimateAmbientTurnsRequired(29, baseReplyRate), 213);
});

test('threshold sweep reproduces replay v2 and merged (v2 + window 1) metrics', () => {
  const rec = loadRecorded();
  const v2Rows = sweepScoreThresholds(rec.replay_v2_20261228.histogram, [5, 6]);
  const v2At5 = v2Rows.find((r) => r.threshold === 5);
  const v2At6 = v2Rows.find((r) => r.threshold === 6);

  assert.deepEqual(v2At5.matrix, { tp: 3, fp: 10, tn: 9, fn: 0 });
  assert.equal(v2At5.replyMissRate, 0);
  assert.ok(Math.abs(v2At5.silentBlockRate - 9 / 19) < 1e-12);

  assert.deepEqual(v2At6.matrix, { tp: 1, fp: 4, tn: 15, fn: 2 });
  assert.ok(Math.abs(v2At6.replyMissRate - 2 / 3) < 1e-12);
  assert.ok(Math.abs(v2At6.silentBlockRate - 15 / 19) < 1e-12);

  const merged = mergeHistograms(
    rec.replay_v2_20261228.histogram,
    rec.live_shadow_window1_20261228.histogram
  );
  const mRows = sweepScoreThresholds(merged, [5, 6]);
  const mAt5 = mRows.find((r) => r.threshold === 5);
  const mAt6 = mRows.find((r) => r.threshold === 6);

  assert.equal(mAt5.totals.total, 26);
  assert.deepEqual(mAt5.matrix, { tp: 4, fp: 13, tn: 9, fn: 0 });
  assert.equal(mAt5.replyMissRate, 0);
  assert.ok(Math.abs(mAt5.silentBlockRate - 9 / 22) < 1e-12);

  assert.deepEqual(mAt6.matrix, { tp: 2, fp: 4, tn: 18, fn: 2 });
  assert.equal(mAt6.replyMissRate, 0.5);
  assert.ok(Math.abs(mAt6.silentBlockRate - 18 / 22) < 1e-12);
});

test('evaluateGoNoGo returns HOLD for recorded data, GO for sufficient good data, NO_GO for bad data', () => {
  const rec = loadRecorded();
  const w2Matrix = reconstructShadowMatrix(rec.live_shadow_window2_20261228.gateCounters);
  const hold = evaluateGoNoGo(w2Matrix, {
    callsTotal: rec.live_shadow_window2_20261228.callsTotal,
    callsErrors: rec.live_shadow_window2_20261228.callsErrors,
  });
  assert.equal(hold.verdict, 'HOLD_INSUFFICIENT_SAMPLE');
  assert.equal(hold.gaps.moreShadowChecks, 53);
  assert.equal(hold.gaps.moreReplied, 20);
  assert.equal(hold.gaps.moreSilent, 33);
  assert.equal(hold.gaps.zeroMiss29Gap, 29);

  // Synthetic passing sample: 25 replied (0 missed), 60 silent (30 blocked)
  const goodMatrix = reconstructShadowMatrix({
    shadowChecks: 85,
    shadowMatchedCore: 55, // tp=25 + tn=30
    shadowWouldBlockSilent: 30,
    shadowWouldMissReply: 0,
  });
  assert.equal(goodMatrix.valid, true);
  assert.equal(
    evaluateGoNoGo(goodMatrix, { callsTotal: 100, callsErrors: 0 }).verdict,
    'GO'
  );

  // Synthetic failing sample: high miss rate (4/20 = 20%)
  const badMatrix = reconstructShadowMatrix({
    shadowChecks: 80,
    shadowMatchedCore: 46, // tp=16 + tn=30
    shadowWouldBlockSilent: 30,
    shadowWouldMissReply: 4,
  });
  assert.equal(
    evaluateGoNoGo(badMatrix, { callsTotal: 100, callsErrors: 0 }).verdict,
    'NO_GO_QUALITY'
  );

  // Invalid matrix input
  assert.equal(
    evaluateGoNoGo({ valid: false, errors: ['bad'] }).verdict,
    'INVALID_INPUT'
  );
});

test('run-audit.mjs CLI supports default md/json and BOM-prefixed --wake-stats input', (t) => {
  const mdOut = execFileSync(process.execPath, [CLI_PATH, '--format', 'md'], { encoding: 'utf8' });
  assert.ok(mdOut.includes('HOLD_INSUFFICIENT_SAMPLE'));
  assert.ok(mdOut.includes('TP=0, FP=4, TN=3, FN=0'));
  assert.ok(mdOut.includes('repliedTotal=0'));

  const jsonOut = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, '--format', 'json'], { encoding: 'utf8' })
  );
  assert.equal(jsonOut.mode, 'recorded');
  assert.equal(jsonOut.window2.matrix.totals.repliedTotal, 0);
  assert.equal(jsonOut.mergedV2PlusW1.summary.silent.count, 22);
  assert.equal(jsonOut.mergedV2PlusW1.summary.replied.count, 4);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-wake-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sampleFile = path.join(dir, 'wake-stats-bom.json');
  const bomPayload = '\uFEFF' + JSON.stringify({
    ok: true,
    smallLlm: { origins: { wake_gate: { calls: 120, errors: 1 } } },
    wake: {
      tiers: { L1: 20, L2: 5, L3Legacy: 80, L3GateTriggered: 0 },
      gate: {
        shadowChecks: 75,
        shadowMatchedCore: 50,
        shadowWouldBlockSilent: 26,
        shadowWouldMissReply: 1,
      },
    },
  });
  fs.writeFileSync(sampleFile, bomPayload, 'utf8');

  const wsJson = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, '--wake-stats', sampleFile, '--format', 'json'], { encoding: 'utf8' })
  );
  assert.equal(wsJson.mode, 'wake-stats');
  assert.deepEqual(wsJson.matrix.matrix, { tp: 24, fp: 24, tn: 26, fn: 1 });
  assert.equal(wsJson.goNoGo.verdict, 'GO');
});
