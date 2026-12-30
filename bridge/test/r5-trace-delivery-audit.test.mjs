import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyOutboundRisk,
  auditDeliveryRecords,
  auditSqliteReadOnly,
  LEAK_CATEGORIES,
  SAFE_FIXED_NOTICES,
  OUTBOUND_PATHS,
} from '../src/delivery-audit.mjs';
import { buildOfflineTempScenario } from '../../qa/r5-trace/fixtures/abstract-scenario.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const CLI_PATH = path.join(REPO_ROOT, 'qa', 'r5-trace', 'run-audit.mjs');

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

test('R5 D1: classifyOutboundRisk flags introspect, think, boundary, monologue, stack, and tech logs', () => {
  const cases = [
    ['<内省>x</内省> text', LEAK_CATEGORIES.INTROSPECT_LEAK, 'group'],
    ['＜内省＞unclosed', LEAK_CATEGORIES.INTROSPECT_LEAK, 'private'],
    ['<think>plan</think> ok', LEAK_CATEGORIES.THINK_TAG_LEAK, 'group'],
    ['<thinking>unclosed', LEAK_CATEGORIES.THINK_TAG_LEAK, 'bili'],
    ['<user_message>meta</user_message> ok', LEAK_CATEGORIES.BOUNDARY_META_LEAK, 'group'],
    ['Time sampled while preparing turn: 0', LEAK_CATEGORIES.BOUNDARY_META_LEAK, 'group'],
    ['不确定12345是谁，先查一下记录', LEAK_CATEGORIES.MONOLOGUE_TOOL_LEAK, 'group'],
    ['<tool_call>{"name":"x"}</tool_call>', LEAK_CATEGORIES.MONOLOGUE_TOOL_LEAK, 'private'],
    ['TypeError: boom\n    at f (/srv/app/a.mjs:1:2)\n    at g (/srv/app/b.mjs:3:4)', LEAK_CATEGORIES.STACK_TRACE_LEAK, 'group'],
    ['Traceback (most recent call last):\n  File "/srv/a.py", line 10, in x', LEAK_CATEGORIES.STACK_TRACE_LEAK, 'private'],
    ['12:34:56.789 [ERROR] [whale] fail code=1', LEAK_CATEGORIES.TECH_LOG_LEAK, 'group'],
    ['[whale] ECONNREFUSED 127.0.0.1:3010', LEAK_CATEGORIES.TECH_LOG_LEAK, 'private'],
    ['{"status":"failed","retcode":1400}', LEAK_CATEGORIES.TECH_LOG_LEAK, 'group'],
  ];

  for (const [text, expectedCat, chatType] of cases) {
    const res = classifyOutboundRisk(text, { chatType });
    assert.deepEqual(Object.keys(res), ['categories', 'safeNotice', 'techDiscussionExempt', 'riskLevel']);
    assert.equal(res.riskLevel, 'high', `expected high for ${expectedCat}`);
    assert.equal(res.categories.includes(expectedCat), true, `missing ${expectedCat} in ${JSON.stringify(res)}`);
  }
});

test('R5 D2: classifyOutboundRisk exempts safe fixed notices and normal technical discussions', () => {
  for (const notice of SAFE_FIXED_NOTICES) {
    const res = classifyOutboundRisk(notice, { chatType: 'private' });
    assert.equal(res.safeNotice, true);
    assert.equal(res.riskLevel, 'none');
    assert.deepEqual(res.categories, []);
  }

  const techDiscussions = [
    'We handle HTTP 500 and ETIMEDOUT retries with backoff in SQLite.',
    'If a TypeError happens we catch it and return a short fallback.',
    'Our outbound filter strips `<think>` and `<user_message>` tags safely.',
    'Avoid calling console.log with raw retcode payloads.',
  ];
  for (const text of techDiscussions) {
    const res = classifyOutboundRisk(text, { chatType: 'group' });
    assert.equal(res.riskLevel, 'none', `false positive on: ${text}`);
    assert.deepEqual(res.categories, []);
    assert.equal(res.techDiscussionExempt, true);
  }
});

test('R5 D3: auditDeliveryRecords tracks duplicate confirmations, attribution rejects, and bili 0-tool 0-outbound', () => {
  const report = auditDeliveryRecords({
    turns: [
      { traceKey: 't1', channel: 'bili', at: 1000, endedAt: 2000, status: '结束 · 未关联出站', replyCount: 0, toolCount: 0 },
      { traceKey: 't2', channel: 'group', at: 3000, endedAt: 4000, status: '已回复', replyCount: 1, replyKeys: ['m1'], confirmed: true },
    ],
    messages: [
      { channel: 'group', midKey: 'm1', text: 'ok' },
      { channel: 'group', midKey: 'm1', text: 'ok' }, // duplicate confirmation
      { channel: 'bili', midKey: 'bili-k#unconfirmed-1-a', text: 'pending' },
      { channel: 'bili', midKey: 'bili-k#failed-1-b', text: 'failed' },
      { channel: 'private', midKey: 'm-orphan', text: '这次处理出错了，没能继续。' },
    ],
    auditLogs: [
      { action: 'attribution_rejected', channel: 'bili' },
      { action: 'outbound_drop', dropReason: 'empty_after_boundary_strip', channel: 'group' },
      { action: 'repeat_echo', channel: 'group' },
    ],
    now: 5000,
  });

  assert.equal(report.deliveryAnomalies.biliZeroToolZeroOutbound, 1);
  assert.equal(report.deliveryAnomalies.duplicateConfirmations, 1);
  assert.equal(report.deliveryAnomalies.unknownReceipts, 1);
  assert.equal(report.deliveryAnomalies.failedDeliveries, 1);
  assert.equal(report.deliveryAnomalies.attributionRejected, 1);
  assert.equal(report.operatorMatrix.channelConfirmed, 1);
  assert.equal(report.operatorMatrix.generatedNotDelivered, 2);
  assert.equal(report.operatorMatrix.systemDirectNotice, 2); // 1 safe fixed notice + 1 repeat_echo
  assert.equal(report.pathGaps.totalPaths, OUTBOUND_PATHS.length);
  assert.ok(report.pathGaps.withoutUnifiedSanitizer >= 8);
});

test('R5 D4: auditSqliteReadOnly runs read-only, verifies 5-way matrix, and leaks zero canaries or body hashes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r5-deliv-'));
  try {
    const s = await buildOfflineTempScenario({ baseDir: dir });
    const gwBefore = fs.statSync(s.gatewayDbPath).mtimeMs;
    const hhBefore = fs.statSync(s.healthDbPath).mtimeMs;

    const report = auditSqliteReadOnly({
      gatewayDbPath: s.gatewayDbPath,
      healthDbPath: s.healthDbPath,
      healthKeyPath: s.healthKeyPath,
      auditLogDir: s.auditLogDir,
      now: s.now,
    });

    assert.equal(report.inputs.readOnly, true);
    assert.equal(fs.statSync(s.gatewayDbPath).mtimeMs, gwBefore);
    assert.equal(fs.statSync(s.healthDbPath).mtimeMs, hhBefore);

    assert.equal(report.operatorMatrix.toolConfirmedNone, 1);
    assert.equal(report.operatorMatrix.channelConfirmed, 3);
    assert.equal(report.operatorMatrix.systemDirectNotice, 5); // noticeWait + noticeEnd + repeat_echo + 2 safe fixed notices
    assert.equal(report.deliveryAnomalies.biliZeroToolZeroOutbound, 1);
    assert.equal(report.deliveryAnomalies.unknownReceipts, 1);
    assert.equal(report.deliveryAnomalies.failedDeliveries, 2); // t4 发送失败 + #failed- row
    assert.equal(report.deliveryAnomalies.staleActiveTurns, 1);
    assert.equal(report.deliveryAnomalies.attributionRejected, 1);
    assert.equal(report.leakScreening.totalFlagged, 5);
    assert.equal(report.leakScreening.safeFixedNotices, 2);
    assert.equal(report.leakScreening.techDiscussionExempt, 1);
    assert.equal(report.toolAudit.turns.checked, 3);
    assert.equal(report.toolAudit.turns.unchecked, 3);
    assert.equal(report.toolAudit.completeness.denominator, 9);
    assert.equal(report.toolAudit.completeness.numerator, 6);
    assert.equal(report.toolAudit.completeness.notObservedByListener, 1);

    const serialized = JSON.stringify(report);
    for (const canary of s.canaries) {
      assert.equal(serialized.includes(canary), false, `canary leaked: ${canary}`);
      assert.equal(serialized.includes(sha256(canary)), false, `canary hash leaked: ${canary}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R5 D5: CLI --mode offline and --mode events exit 0 with concise <5KB markdown and no leaks', () => {
  const mdOffline = execFileSync(process.execPath, [CLI_PATH, '--mode', 'offline'], { encoding: 'utf8' });
  const mdEvents = execFileSync(process.execPath, [CLI_PATH, '--mode', 'events'], { encoding: 'utf8' });

  assert.ok(Buffer.byteLength(mdOffline, 'utf8') < 5120, `offline markdown too large: ${Buffer.byteLength(mdOffline, 'utf8')}`);
  assert.ok(Buffer.byteLength(mdEvents, 'utf8') < 5120, `events markdown too large: ${Buffer.byteLength(mdEvents, 'utf8')}`);
  assert.equal(mdOffline.includes('CANARY_'), false);
  assert.equal(mdOffline.includes('出口接入差距'), true);
  assert.equal(mdEvents.includes('不推断为重试'), true);
});
