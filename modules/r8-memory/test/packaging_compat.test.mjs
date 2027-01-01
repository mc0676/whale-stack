import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_FILES = [
  'index.mjs',
  'constants.mjs',
  'validate.mjs',
  'engine.mjs',
  'reviewed.mjs',
  'ledger.mjs',
  'selector.mjs',
  'adapter.mjs',
  'lifecycle.mjs',
];

function createCleanBundle() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r8 打包 验收 '));
  const bundleDir = path.join(root, '子目录 模块');
  const workDir = path.join(root, '工作 目录');
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  for (const file of RUNTIME_FILES) {
    fs.copyFileSync(path.join(MODULE_DIR, file), path.join(bundleDir, file));
  }
  return { root, bundleDir, workDir };
}

function runNodeScript(script, cwd, envOverrides = {}) {
  const cleanEnv = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    ...envOverrides,
  };
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
}

test('clean minimal bundle imports cleanly from Chinese-space path with arbitrary cwd and zero side effects', () => {
  const { root, bundleDir, workDir } = createCleanBundle();
  try {
    const entryUrl = pathToFileURL(path.join(bundleDir, 'index.mjs')).href;
    const beforeWork = fs.readdirSync(workDir);
    const beforeBundle = fs.readdirSync(bundleDir).sort();

    const out = runNodeScript(
      `import * as r8 from ${JSON.stringify(entryUrl)};
       console.log(JSON.stringify({ exportsCount: Object.keys(r8).length }));`,
      workDir,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.exportsCount, 25);
    assert.deepEqual(fs.readdirSync(workDir), beforeWork);
    assert.deepEqual(fs.readdirSync(bundleDir).sort(), beforeBundle);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('identical outputs across 3 system timezones, UTC+8 midnight/04:00 cutovers, and shuffled load orders', () => {
  const { root, bundleDir, workDir } = createCleanBundle();
  try {
    const entryUrl = pathToFileURL(path.join(bundleDir, 'index.mjs')).href;
    const tMidnightUtc8 = Date.parse('2026-12-31T16:00:00Z'); // 2027-01-01 00:00:00+08:00
    const t0400Utc8 = Date.parse('2026-12-31T20:00:00Z'); // 2027-01-01 04:00:00+08:00

    const makeScript = (reversed) => `
      import * as r8 from ${JSON.stringify(entryUrl)};
      const rows = [
        { decision: 'pass', event: { version: 1, eventId: 'e1', timestamp: ${tMidnightUtc8 - 1000}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:tz', value: 'v1' } },
        { decision: 'pass', event: { version: 1, eventId: 'e2', timestamp: ${t0400Utc8}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:tz', value: 'v1' } },
        { decision: 'pass', event: { version: 1, eventId: 'e3_st', timestamp: ${tMidnightUtc8 - 31 * 86400000}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:st', value: 'v2', ttlClass: 'short_term' } }
      ];
      const ordered = ${reversed ? 'rows.slice().reverse()' : 'rows'};
      const rev = r8.analyzeReviewed(ordered, ${t0400Utc8});
      const ledger = r8.createReviewedLedger();
      ledger.ingest(ordered, ${t0400Utc8});
      const sel = r8.selectMemorySuggestions({
        asOf: ${t0400Utc8},
        trustedScope: { sourceDomain: 'd1', permissionScope: 'sc1' },
        byteBudget: 2048,
        candidates: [
          { id: 'c_b', sourceDomain: 'd1', permissionScope: 'sc1', subjectId: 'u1', topicKey: 't:b', category: 'fact', value: '乙', timestamp: ${tMidnightUtc8} },
          { id: 'c_a', sourceDomain: 'd1', permissionScope: 'sc1', subjectId: 'u1', topicKey: 't:a', category: 'fact', value: '甲', timestamp: ${t0400Utc8} }
        ]${reversed ? '.reverse()' : ''}
      });
      console.log(JSON.stringify({ interests: rev.interests, ledger: ledger.snapshot(), sel: sel.selected }));
    `;

    const tzList = ['UTC', 'Asia/Shanghai', 'America/Los_Angeles'];
    const outputs = [];
    for (const tz of tzList) {
      outputs.push(JSON.parse(runNodeScript(makeScript(false), workDir, { TZ: tz })));
      outputs.push(JSON.parse(runNodeScript(makeScript(true), workDir, { TZ: tz })));
    }

    for (let i = 1; i < outputs.length; i++) {
      assert.deepEqual(outputs[i], outputs[0], `Mismatch on tz/order run #${i}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cross-process restart preserves snapshot/tombstones and unrecoverable old records/snapshots fail closed or downgrade', () => {
  const { root, bundleDir, workDir } = createCleanBundle();
  try {
    const entryUrl = pathToFileURL(path.join(bundleDir, 'index.mjs')).href;
    const T0 = 1_760_000_000_000;

    // Process 1: ingest, retract e1, export snapshot JSON
    const snapJson = runNodeScript(
      `import { createReviewedLedger } from ${JSON.stringify(entryUrl)};
       const ledger = createReviewedLedger();
       ledger.ingest([
         { decision: 'pass', event: { version: 1, eventId: 'e1', timestamp: ${T0 - 2000}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:1', value: 'v1' } },
         { decision: 'pass', event: { version: 1, eventId: 'e2', timestamp: ${T0 - 1000}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:1', value: 'v1' } }
       ], ${T0});
       ledger.retract({ eventId: 'e1', domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', timestamp: ${T0 - 500} }, ${T0});
       console.log(JSON.stringify(ledger.snapshot()));`,
      workDir,
    );

    // Process 2: restore snapshot, verify replay blocked, verify unrecoverable snapshot & old record downgrade
    const p2Out = runNodeScript(
      `import { createReviewedLedger, adaptLegacyMemoryRecords } from ${JSON.stringify(entryUrl)};
       const snap = ${snapJson};
       const ledger = createReviewedLedger({ snapshot: snap });
       const replay = ledger.ingest([
         { decision: 'pass', event: { version: 1, eventId: 'e1', timestamp: ${T0 - 2000}, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'u1', topicKey: 't:1', value: 'v1' } }
       ], ${T0});
       let corruptedThrew = false;
       try { createReviewedLedger({ snapshot: { version: 0, partitions: [] } }); } catch { corruptedThrew = true; }
       const oldAdapted = adaptLegacyMemoryRecords([{ id: 'legacy_1', eventRole: 'ingestion', value: 'old_unbacked', timestamp: ${T0 - 1000} }], { asOf: ${T0} });
       console.log(JSON.stringify({
         interestsLen: replay.interests.length,
         replayBlocked: replay.diagnostics.retractedReplayBlocked.length,
         corruptedThrew,
         oldDowngraded: oldAdapted.downgraded.length,
         backfilledCount: oldAdapted.backfilledCount
       }));`,
      workDir,
    );

    const parsed = JSON.parse(p2Out);
    assert.deepEqual(parsed, {
      interestsLen: 0,
      replayBlocked: 1,
      corruptedThrew: true,
      oldDowngraded: 1,
      backfilledCount: 0,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
