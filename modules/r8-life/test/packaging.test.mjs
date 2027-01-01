import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  createLifeAdapter,
  createReviewedSession,
  createShadowLifecycle,
  hydrateStateSnapshot,
} from '../index.mjs';

const RUNTIME_FILES = [
  'index.mjs',
  'constants.mjs',
  'validate.mjs',
  'state.mjs',
  'planner.mjs',
  'reviewed.mjs',
  'session.mjs',
  'lifecycle.mjs',
  'longterm-sim.mjs',
  'adapter.mjs',
];

const MODULE_DIR = path.resolve(import.meta.dirname, '..');

test('minimal clean package in Chinese+space path imports cleanly, exits with code 0, and restarts across processes', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-pkg-'));
  const pkgDir = path.join(tmpRoot, '鲸栈 打包 验收');
  fs.mkdirSync(pkgDir, { recursive: true });

  try {
    for (const file of RUNTIME_FILES) {
      fs.copyFileSync(path.join(MODULE_DIR, file), path.join(pkgDir, file));
    }

    const entryUrl = pathToFileURL(path.join(pkgDir, 'index.mjs')).href;
    const t0 = Date.UTC(2027, 0, 1, 14, 59, 0); // 22:59 UTC+8

    // Process 1: import from Chinese+space path, arbitrary cwd (tmpRoot), clean env, default-off -> enable -> propose -> export snapshot
    const p1Script = `
      import { createLifeAdapter } from ${JSON.stringify(entryUrl)};
      const dom = { kind: 'group_chat', domainId: 'pkg-d', sessionId: 'pkg-s' };
      const ctx = { domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', allowStudy: true, studyCostMicroCny: 250 };
      const budget = { autonomous: { micro_cny: 2000 }, chatReserve: { micro_cny: 500 } };

      const dark = createLifeAdapter({ context: ctx, budgetContract: budget });
      const dRes = dark.evaluate({ now: ${t0}, interests: [] });
      if (dRes.enabled !== false || dRes.reason !== 'feature_disabled') process.exit(2);

      const live = createLifeAdapter({ enabled: true, timezoneOffsetMinutes: 480, dnd: { enabled: true, startHour: 23, endHour: 7 }, context: ctx, budgetContract: budget });
      const pRes = live.evaluate({
        now: ${t0},
        interests: [{ domain: dom, scopeId: 'sc-1', subjectId: 'sub-1', topicKey: 't-pkg', timestamp: ${t0 - 100}, eventIds: ['e1', 'e2'] }],
      });
      if (pRes.status !== 'proposed' || pRes.willExecute !== false) process.exit(3);
      console.log(JSON.stringify({ proposalId: pRes.proposalId, snap: live.exportSnapshot() }));
    `;

    const out1 = execFileSync(process.execPath, ['--input-type=module', '-e', p1Script], {
      cwd: tmpRoot,
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out1.trim());
    assert.ok(parsed.proposalId);

    // Process 2: hydrate snapshot across process boundary, confirm, settle, emergency stop, exit cleanly
    const p2Script = `
      import { createLifeAdapter } from ${JSON.stringify(entryUrl)};
      const payload = ${JSON.stringify(parsed)};
      const live = createLifeAdapter({
        enabled: true,
        context: payload.snap.lifecycle.context,
        budgetContract: { autonomous: { micro_cny: 2000 }, chatReserve: { micro_cny: 500 } },
      });
      live.hydrateSnapshot(payload.snap);
      const c = live.reverifyAndConfirm(payload.proposalId, { now: ${t0 + 1000}, authorized: true });
      if (!c.ok) process.exit(4);
      live.settle(payload.proposalId, { now: ${t0 + 2000} });
      live.setEnabled(false);
      const off = live.evaluate({ now: ${t0 + 3000}, interests: [] });
      if (off.enabled !== false || live.getReservedMicroCny() !== 0) process.exit(5);
      console.log('P2_OK');
    `;

    const out2 = execFileSync(process.execPath, ['--input-type=module', '-e', p2Script], {
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.equal(out2.trim(), 'P2_OK');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('UTC+8 midnight and DND behavior is identical across host TZ settings (UTC vs Asia/Shanghai vs America/New_York DST)', () => {
  const script = `
    import { createLifeAdapter } from ${JSON.stringify(pathToFileURL(path.join(MODULE_DIR, 'index.mjs')).href)};
    const dom = { kind: 'group_chat', domainId: 'tz-d', sessionId: 'tz-s' };
    const a = createLifeAdapter({
      enabled: true,
      timezoneOffsetMinutes: 480,
      dnd: { enabled: true, startHour: 23, endHour: 7 },
      context: { domain: dom, scopeId: 'sc', subjectId: 'sub', allowStudy: true, studyCostMicroCny: 100 },
      budgetContract: { autonomous: { micro_cny: 1000 }, chatReserve: { micro_cny: 500 } },
    });
    // 2027-06-15 15:30 UTC == 23:30 UTC+8 (DST active in America/New_York)
    const t = Date.UTC(2027, 5, 15, 15, 30, 0);
    const res = a.evaluate({ now: t, interests: [] });
    console.log(JSON.stringify({ action: res.action, reason: res.reason, nextWakeAt: res.nextWakeAt }));
  `;

  const results = [];
  for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH ?? '', TZ: tz },
      encoding: 'utf8',
    });
    results.push(JSON.parse(out.trim()));
  }

  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
  assert.equal(results[0].action, 'rest');
  assert.equal(results[0].reason, 'dnd_quiet_window');
  assert.equal(results[0].nextWakeAt, Date.UTC(2027, 5, 15, 23, 0, 0));
});

test('rejects unsupported/old snapshot versions across all entry points', () => {
  assert.throws(() => hydrateStateSnapshot({ version: 0 }), TypeError);
  assert.throws(() => createReviewedSession({ snapshot: { version: 2 } }), TypeError);
  const lc = createShadowLifecycle({
    context: { domain: { kind: 'group_chat', domainId: 'd', sessionId: 's' }, scopeId: 'sc', subjectId: 'sub' },
    budget: { perRequestMaxMicroCny: 100, turnRemainingMicroCny: 100, cumulativeRemainingMicroCny: 100 },
  });
  assert.throws(() => lc.hydrateSnapshot({ version: 99 }), TypeError);
  const ad = createLifeAdapter({
    context: { domain: { kind: 'group_chat', domainId: 'd', sessionId: 's' }, scopeId: 'sc', subjectId: 'sub' },
    budgetContract: { autonomous: { micro_cny: 100 }, chatReserve: { micro_cny: 100 } },
  });
  assert.throws(() => ad.hydrateSnapshot({ version: 0 }), TypeError);
});
