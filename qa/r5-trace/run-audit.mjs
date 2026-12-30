#!/usr/bin/env node
/**
 * Read-only tool trace and outbound delivery audit CLI (zero network, zero paid calls).
 *
 * Usage:
 *   node qa/r5-trace/run-audit.mjs --mode offline [--slow-ms 5000] [--format md|json]
 *   node qa/r5-trace/run-audit.mjs --mode events [--slow-ms 5000] [--format md|json]
 *   node qa/r5-trace/run-audit.mjs --mode sqlite --gateway-db <p> [--health-db <p>] [--health-key <p>] [--audit-log-dir <d>] [--since-days 7] [--slow-ms 5000] [--format md|json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditToolEvents } from '../../modules/tool-trace/index.mjs';
import { auditSqliteReadOnly } from '../../bridge/src/delivery-audit.mjs';
import { buildAbstractToolEventStream, buildOfflineTempScenario } from './fixtures/abstract-scenario.mjs';

function parseArgs(argv) {
  const args = {
    mode: 'offline',
    gatewayDb: '',
    healthDb: '',
    healthKey: '',
    auditLogDir: '',
    sinceDays: 0,
    slowMs: 5000,
    format: 'md',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode') args.mode = argv[++i] || 'offline';
    else if (a === '--gateway-db') args.gatewayDb = argv[++i] || '';
    else if (a === '--health-db') args.healthDb = argv[++i] || '';
    else if (a === '--health-key') args.healthKey = argv[++i] || '';
    else if (a === '--audit-log-dir') args.auditLogDir = argv[++i] || '';
    else if (a === '--since-days') args.sinceDays = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--slow-ms') args.slowMs = Math.max(1, Number(argv[++i]) || 5000);
    else if (a === '--format') args.format = argv[++i] || 'md';
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function fmtPct(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : 'N/A';
}

function fmtMs(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? `${ms}ms` : 'N/A';
}

function renderEventsMd(r) {
  const l = r.lifecycle;
  const ig = r.integrity;
  const lat = r.latency;
  return [
    '# R5 工具追踪抽象事件核对（offline）',
    `- 生命周期：started=${l.started} emitted=${l.emitted} dropped=${l.dropped} pending=${l.unclosedPending}`,
    `- 终态分布：ok=${l.ok} error=${l.error} timeout=${l.timeout} cancelled=${l.cancelled} blocked=${l.blocked} unobservable=${l.unobservable}`,
    `- 完整性异常：dupStart=${ig.duplicateStarts} dupFinish=${ig.duplicateFinishes} unknownFinish=${ig.unknownFinishes} clockSkew=${ig.clockSkewFinishes} outOfOrder=${ig.outOfOrderCompletions} unknownTool=${ig.unknownToolCount}`,
    `- 重试口径：explicitRetries=${r.retries.explicitRetries} sameTurnSameNameRepeats=${r.retries.sameTurnSameNameRepeats}（不推断为重试）`,
    `- 耗时：valid=${lat.validCount} p50=${fmtMs(lat.p50Ms)} p95=${fmtMs(lat.p95Ms)} max=${fmtMs(lat.maxMs)} slow(>=${lat.slowThresholdMs}ms)=${lat.slowCount}`,
  ].join('\n');
}

function renderDeliveryMd(r, mode) {
  const om = r.operatorMatrix;
  const da = r.deliveryAnomalies;
  const ls = r.leakScreening;
  const pg = r.pathGaps;
  const ta = r.toolAudit;
  const lines = [
    `# R5 工具追踪与消息出口核对（${mode} · 只读 · 无原文/无哈希）`,
    '',
    '## 运维五分法',
    `- 工具确实无调用（已核对 0 调用回合）：${om.toolConfirmedNone}`,
    `- 工具漏记/缺结果/仅结果：${om.toolRecordingGap}`,
    `- 生成未投递（未关联/发送失败/非静默丢弃）：${om.generatedNotDelivered}`,
    `- 通道已确认：${om.channelConfirmed}`,
    `- 系统单独通知：${om.systemDirectNotice}`,
    `- 其他：主动沉默=${om.intentionalSilence} 取消/接替=${om.cancelledOrSuperseded} 超时/失败=${om.timeoutOrFailed} 进行中=${om.inProgress} 未核对工具回合=${om.uncheckedToolTurns}`,
  ];
  if (ta) {
    const c = ta.completeness;
    const lat = ta.latency;
    lines.push(
      '',
      '## 工具追踪完整率与耗时',
      `- 回合：总计=${ta.turns.total} 已核对=${ta.turns.checked} 未核对=${ta.turns.unchecked}（不入分母）`,
      `- 完整率：${fmtPct(c.rate)} (${c.numerator}/${c.denominator}) 漏记=${c.missedTotal} [监听未见=${c.notObservedByListener}, 已监听未入库=${c.observedNotPersisted}] 缺结果=${c.noResult} 仅结果=${c.resultOnly} 额外=${c.extraPersisted}`,
      `- 异常：孤立=${ta.integrity.orphanTotal} 重复=${ta.integrity.duplicateCallIds} unknown=${ta.integrity.unknownToolCalls} 缺结束时间=${ta.integrity.missingFinishedAt} 负耗时=${ta.integrity.negativeDuration}`,
      `- 重试：显式 retryOf=${ta.retries.explicitRetries} 同回合同名重复=${ta.retries.sameTurnSameNameRepeats}（不猜测重试）`,
      `- 耗时：valid=${lat.validCount} p50=${fmtMs(lat.p50Ms)} p95=${fmtMs(lat.p95Ms)} max=${fmtMs(lat.maxMs)} slow(>=${lat.slowThresholdMs}ms)=${lat.slowCount}`,
      `- 失败分类：ok=${ta.failureBreakdown.ok} error=${ta.failureBreakdown.error} timeout=${ta.failureBreakdown.timeout} cancelled=${ta.failureBreakdown.cancelled} blocked=${ta.failureBreakdown.blocked} unobservable=${ta.failureBreakdown.unobservable}`,
    );
  }
  lines.push(
    '',
    '## 投递异常与泄漏筛查',
    `- 投递异常：未投递=${da.generatedNotDelivered} B站0工具0出站=${da.biliZeroToolZeroOutbound} 已发未归属=${da.sentUnattributed} 未知回执=${da.unknownReceipts} 发送失败=${da.failedDeliveries} 重复确认=${da.duplicateConfirmations} 归属冲突=${da.attributionRejected} 滞留活跃回合=${da.staleActiveTurns}`,
    `- 泄漏筛查：筛查=${ls.totalScreened} 命中=${ls.totalFlagged} 安全固定提示=${ls.safeFixedNotices} 技术讨论豁免=${ls.techDiscussionExempt}`,
    `- 分类：${Object.entries(ls.byCategory).map(([k, v]) => `${k}=${v}`).join(' ')}`,
    '',
    `## 出口接入差距 (${pg.totalPaths} 条路径：统一净化=${pg.withUnifiedSanitizer} 未统一净化=${pg.withoutUnifiedSanitizer} 未落 messages=${pg.withoutMessageRecord} 未归属回合=${pg.withoutTurnAttribution})`,
    ...pg.paths.map((p) => `- ${p.id}: sanitize=${p.usesUnifiedSanitizer ? 'Y' : 'N'} record=${p.recordsToMessages ? 'Y' : 'N'} attr=${p.attributesToTurn} gaps=${p.gapCount}`),
  );
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node qa/r5-trace/run-audit.mjs --mode offline|events|sqlite [--gateway-db <p>] [--health-db <p>] [--health-key <p>] [--audit-log-dir <d>] [--since-days <n>] [--slow-ms <n>] [--format md|json]');
    return;
  }

  if (args.mode === 'events') {
    const result = auditToolEvents(buildAbstractToolEventStream(), { slowMs: args.slowMs });
    console.log(args.format === 'json' ? JSON.stringify(result, null, 2) : renderEventsMd(result));
    return;
  }

  if (args.mode === 'offline') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-r5-trace-'));
    try {
      const s = await buildOfflineTempScenario({ baseDir: dir });
      const result = auditSqliteReadOnly({
        gatewayDbPath: s.gatewayDbPath,
        healthDbPath: s.healthDbPath,
        healthKeyPath: s.healthKeyPath,
        auditLogDir: s.auditLogDir,
        slowMs: args.slowMs,
        now: s.now,
      });
      console.log(args.format === 'json' ? JSON.stringify(result, null, 2) : renderDeliveryMd(result, 'offline'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return;
  }

  if (args.mode === 'sqlite') {
    if (!args.gatewayDb && !args.healthDb) {
      throw new Error('--mode sqlite requires --gateway-db and/or --health-db');
    }
    const now = Date.now();
    const sinceMs = args.sinceDays > 0 ? now - args.sinceDays * 86_400_000 : null;
    const result = auditSqliteReadOnly({
      gatewayDbPath: args.gatewayDb,
      healthDbPath: args.healthDb,
      healthKeyPath: args.healthKey,
      auditLogDir: args.auditLogDir,
      sinceMs,
      untilMs: now + 60_000,
      slowMs: args.slowMs,
      now,
    });
    console.log(args.format === 'json' ? JSON.stringify(result, null, 2) : renderDeliveryMd(result, 'sqlite-ro'));
    return;
  }

  throw new Error(`Unsupported mode: ${args.mode}`);
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exitCode = 1;
});
