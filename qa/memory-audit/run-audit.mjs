#!/usr/bin/env node
/**
 * Offline memory full-lifecycle audit CLI (zero network, zero paid calls, read-only).
 *
 * Usage:
 *   node qa/memory-audit/run-audit.mjs --mode recorded|fixture|json|sqlite [--compare-by date|kind|domain|all] [--format md|json]
 *   node qa/memory-audit/run-audit.mjs --input <dataset.json> [--since YYYY-MM-DD] [--prev-snapshot <prev.json>] [--format md|json]
 *   node qa/memory-audit/run-audit.mjs --memory-db <p> [--gateway-db <p>] [--formation-db <p>] [--background-db <p>] [--since YYYY-MM-DD] [--prev-snapshot <prev.json>] [--format md|json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtPct, ratio } from './lib/anonymize.mjs';
import { sanitizeOutput, sanitizeString } from './lib/sanitize.mjs';
import { analyzeFunnel, diffSnapshots } from './lib/funnel.mjs';
import { runAllDetectors } from './lib/detectors.mjs';
import { sliceByDate, sliceByKind, sliceByDomain, compareSlices } from './lib/compare.mjs';
import { loadFromSqlite } from './lib/sqlite-reader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RECORDED = path.join(HERE, 'data', 'recorded-baseline.json');
const DEFAULT_FIXTURE = path.join(HERE, 'data', 'abstract-fixture.json');

function readJsonNoBom(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function parseArgs(argv) {
  const args = {
    mode: '',
    input: '',
    memoryDb: '',
    gatewayDb: '',
    formationDb: '',
    backgroundDb: '',
    compareBy: 'all',
    baseline: '',
    target: '',
    format: 'md',
    trustedQQs: [],
    minStreak: 5,
    since: '2026-12-25',
    prevSnapshot: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode') args.mode = argv[++i] || '';
    else if (a === '--input') args.input = argv[++i] || '';
    else if (a === '--memory-db') args.memoryDb = argv[++i] || '';
    else if (a === '--gateway-db') args.gatewayDb = argv[++i] || '';
    else if (a === '--formation-db') args.formationDb = argv[++i] || '';
    else if (a === '--background-db') args.backgroundDb = argv[++i] || '';
    else if (a === '--compare-by') args.compareBy = argv[++i] || 'all';
    else if (a === '--baseline') args.baseline = argv[++i] || '';
    else if (a === '--target') args.target = argv[++i] || '';
    else if (a === '--format') args.format = argv[++i] || 'md';
    else if (a === '--trusted-qqs') args.trustedQQs = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--min-streak') args.minStreak = Number(argv[++i]) || 5;
    else if (a === '--since') args.since = argv[++i] || '2026-12-25';
    else if (a === '--prev-snapshot') args.prevSnapshot = argv[++i] || '';
    else if (a === '--help' || a === '-h') args.help = true;
  }
  if (!args.mode) {
    if (args.memoryDb || args.gatewayDb || args.formationDb || args.backgroundDb) args.mode = 'sqlite';
    else if (args.input) args.mode = 'json';
    else args.mode = 'fixture';
  }
  return args;
}

function fmtNum(v) {
  return v === null || v === undefined ? '未知' : String(v);
}

function modeLabel(mode) {
  if (mode === 'recorded') return '历史文档脱敏统计基线（非实时）';
  if (mode === 'fixture') return '离线抽象夹具（非线上实测）';
  if (mode === 'sqlite') return '本地只读 SQLite 脱敏实测';
  return '自定义离线 JSON 数据集';
}

function auditRecorded(recorded) {
  const s = recorded.snapshots;
  const b25 = s.batch2_baseline_20261225;
  const b26 = s.batch2_24h_20261226;
  const ev27 = s.evidence_p0_20261227;
  const f21 = s.formation_20261221;
  return {
    mode: 'recorded',
    sourceKind: 'historical_recorded_baseline',
    recordedRange: recorded.recordedRange,
    sourceDocuments: recorded.sourceDocuments,
    metrics: {
      formationExpiredHistorical: f21.historicalExpired,
      batch2ActiveRetrievedDelta: b26.activeEverRetrieved - b25.activeEverRetrieved,
      batch2ActiveInjectedRate: ratio(b26.activeEverInjected, b26.activeEverRetrieved),
      batch2ActiveUsedFromInjected: ratio(b26.activeEverUsed, b26.activeEverInjected),
      batch2EventUsedFromInjected: ratio(b26.usedEvents, b26.injectedEvents),
      pollutionDelta: b26.systemReminderPollution - b25.systemReminderPollution,
      evidenceRecoveryRate: ratio(ev27.recoveredTotal, ev27.oldMissingTotal),
      weightAvg: b26.weightAvg,
      weightMax: b26.weightMax,
    },
    snapshots: s,
    unverified: recorded.unverified,
  };
}

function auditDataset(dataset, opts) {
  const cutoffTs = /^\d{4}-\d{2}-\d{2}$/.test(opts.since)
    ? `${opts.since}T00:00:00+08:00`
    : opts.since;
  const funnel = analyzeFunnel(dataset);
  const findings = runAllDetectors(dataset, { minStreak: opts.minStreak, cutoffTs });
  const slices = {};
  if (opts.compareBy === 'all' || opts.compareBy === 'date') {
    slices.byDate = sliceByDate(dataset, findings);
  }
  if (opts.compareBy === 'all' || opts.compareBy === 'kind') {
    slices.byKind = sliceByKind(dataset);
  }
  if (opts.compareBy === 'all' || opts.compareBy === 'domain') {
    slices.byDomain = sliceByDomain(dataset, findings);
  }
  let comparison = null;
  if (opts.baseline && opts.target) {
    const pool = opts.compareBy === 'date'
      ? slices.byDate
      : opts.compareBy === 'kind'
        ? slices.byKind
        : slices.byDomain;
    comparison = compareSlices(pool, opts.baseline, opts.target);
  }
  const result = {
    mode: opts.mode,
    sourceKind: opts.mode === 'fixture' ? 'offline_abstract_fixture' : opts.mode,
    since: opts.since,
    schema: dataset.schema || 'custom',
    funnel,
    findings,
    slices,
    comparison,
    snapshotDiff: null,
  };
  if (opts.prevSnapshot) {
    const prev = readJsonNoBom(opts.prevSnapshot);
    result.snapshotDiff = diffSnapshots(prev, result);
  }
  return result;
}

function renderRecordedMd(res) {
  const m = res.metrics;
  const s = res.snapshots;
  return [
    `# 记忆审计历史基线复核（${res.recordedRange} · ${modeLabel(res.mode)}）`,
    '',
    `- 来源：${res.sourceDocuments.map((d) => `\`${d}\``).join('、')}`,
    '',
    '| 维度 | 数值 | 说明 |',
    '|---|---|---|',
    `| 历史整理过期 | ${m.formationExpiredHistorical} 条 | 2026-12-21 记录，不补跑 |`,
    `| 活跃记忆曾经召回 | ${s.batch2_baseline_20261225.activeEverRetrieved} → ${s.batch2_24h_20261226.activeEverRetrieved}（+${m.batch2ActiveRetrievedDelta}） | 第二批上线后 21h（累计快照差分） |`,
    `| 活跃记忆注入覆盖 | ${s.batch2_24h_20261226.activeEverInjected}/${s.batch2_24h_20261226.activeEverRetrieved} (${fmtPct(m.batch2ActiveInjectedRate)}) | 共 ${s.batch2_24h_20261226.injectedEvents} 次注入事件 |`,
    `| 注入→使用转化（按条 / 按次） | ${fmtPct(m.batch2ActiveUsedFromInjected)} / ${fmtPct(m.batch2EventUsedFromInjected)} | 2 条 / 2 次使用 |`,
    `| \`weight\` 均/最大 | ${m.weightAvg} / ${m.weightMax} | 未自动抬权 |`,
    `| \`<system-reminder>\` 污染 | ${s.batch2_baseline_20261225.systemReminderPollution} → ${s.batch2_24h_20261226.systemReminderPollution} | 清零 |`,
    `| P0 证据恢复率 | ${s.evidence_p0_20261227.recoveredTotal}/${s.evidence_p0_20261227.oldMissingTotal} (${fmtPct(m.evidenceRecoveryRate)}) | 34 条证据不足继续隐藏 |`,
    '',
    '## 未验证项',
    ...res.unverified.map((u) => `- ${u}`),
  ].join('\n');
}

function renderDatasetMd(res) {
  const st = res.funnel.stages;
  const cv = res.funnel.conversions;
  const ch = res.funnel.channels;
  const sb = res.funnel.statusBreakdown;
  const pv = res.funnel.stageProvenance;
  const lines = [
    `# 记忆全链路离线审计报告（mode=${res.mode} · ${modeLabel(res.mode)}）`,
    '',
    '## 1. 6 阶段完整漏斗（含数据源、分母与时间窗）',
    '| 阶段 | 关键指标 | 转化/覆盖 | 口径/时间窗 |',
    '|---|---|---|---|',
    `| 收录（Intake） | 队列 ${st.intake.formationQueueTotal}；记忆总 ${st.intake.memoriesTotal}（活跃 ${st.intake.activeMemories}，停用/取代 ${st.intake.retiredOrSuperseded}） | 收录→提交 ${fmtPct(cv.intakeToCurated)} | ${pv.intake.timeWindow} |`,
    `| 整理（Curation） | committed=${st.curation.committed} / excluded=${st.curation.excluded} / expired=${st.curation.expired} / oversize=${st.curation.oversize} / backlog=${st.curation.backlog}；活跃版本 ${st.curation.activeRevisions} | 整理良率 ${fmtPct(st.curation.curationYieldRate)} | 分母: ${pv.curation.denominatorLabel} |`,
    `| 索引（Indexing） | 可索引 ${st.indexing.activePublicNonEphemeral}；有 \`about\` 边 ${st.indexing.indexedWithAboutEdge}；无边 ${st.indexing.noEdgeCount}；scoped=${st.indexing.scopedCount} / evidence=${st.indexing.evidenceCount} / revoked=${st.indexing.revokedCount} | 边覆盖率 ${fmtPct(st.indexing.edgeCoverageRate)} | ${pv.indexing.timeWindow} |`,
    `| 检索（Retrieval） | 自动：累计召回 ${fmtNum(st.retrieval.autoRecall.hitsRetrievedTotal)}（${fmtNum(st.retrieval.autoRecall.everRetrievedMemories)} 条），事件 ${st.retrieval.autoRecall.autoAttempts}（命中 ${st.retrieval.autoRecall.autoHits} / 零命中 ${fmtNum(st.retrieval.autoRecall.autoZeroHits)} / 主动跳过 ${fmtNum(st.retrieval.autoRecall.autoIntentionalSkipped)} / 降级 ${st.retrieval.autoRecall.autoDegraded}）；工具：尝试 ${st.retrieval.toolQuery.toolAttempts}（ok ${st.retrieval.toolQuery.toolOk} / empty ${st.retrieval.toolQuery.toolEmpty} / err ${st.retrieval.toolQuery.toolErrorTotal}） | — | ${pv.retrieval.timeWindow} |`,
    `| 注入（Injection） | 自动注入累计 ${fmtNum(st.injection.autoInjectedTotal)}（${fmtNum(st.injection.everInjectedMemories)} 条）；工具返回 ${st.injection.toolDeliveredTotal}；当日回顾 ${st.injection.dayDigestsTotal} | 自动召回→注入 ${fmtPct(cv.autoRetrievedToInjected)} | ${pv.injection.timeWindow} |`,
    `| 使用（Usage） | 自动使用累计 ${fmtNum(st.usage.autoUsedTotal)}（活跃 ${fmtNum(st.usage.activeEverUsedMemories)} 条）；工具使用 ${st.usage.toolUsedTotal}；\`weight\` 变更 ${fmtNum(st.usage.weightImmutabilityCheck.mutatedCount)} 条 | 自动注入→使用 ${fmtPct(cv.autoInjectedToUsed)}；工具返回→使用 ${fmtPct(cv.toolReturnedToUsed)} | ${pv.usage.timeWindow} |`,
    '',
    '## 2. 三通道分口与六态分列',
    '| 通道 | 尝试 | 命中率 | 零命中/空率 | 降级/错误率 | 交付数 | 使用数 | 使用转化率 | 可观测性 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|',
    `| 自动召回 | ${ch.auto_recall.attempts} | ${fmtPct(ch.auto_recall.hitRate)} | ${fmtPct(ch.auto_recall.zeroHitRate)} | ${fmtPct(ch.auto_recall.degradedRate)} | ${fmtNum(ch.auto_recall.deliveredItems)} | ${fmtNum(ch.auto_recall.usedItems)} | ${fmtPct(ch.auto_recall.useConversionRate)} | ${ch.auto_recall.observability} |`,
    `| 主动查询 | ${ch.tool_query.attempts} | ${fmtPct(ch.tool_query.hitRate)} | ${fmtPct(ch.tool_query.emptyRate)} | ${fmtPct(ch.tool_query.errorRate)} | ${ch.tool_query.deliveredItems} | ${ch.tool_query.usedItems} | ${fmtPct(ch.tool_query.useConversionRate)} | observed |`,
    `| 当日回顾 | ${ch.day_review.dayReviewEventsCount} | N/A | N/A | N/A | digest=${ch.day_review.dayDigestsTotal} / loop=${ch.day_review.openLoopsOpen} | seen=${fmtNum(ch.day_review.dayDigestSeenCount)} | N/A | scalar_only |`,
    '',
    `> ${ch.separationNote}`,
    '',
    `- 六态分列：命中 \`${sb.hit}\` / 自动零命中 \`${fmtNum(sb.zeroHit)}\` / 工具空 \`${sb.toolEmpty}\` / 主动跳过 \`${fmtNum(sb.intentionalSkip)}\` / 降级与错误 \`${sb.degradedOrError}\` / 未知 \`${sb.unknown}\` / 计数重置 \`${sb.counterReset}\` / 缺表 \`${sb.missingTables.length}\` / 缺列 \`${sb.missingColumns.length}\``,
  ];

  if (ch.auto_recall.recent24hTelemetry) {
    const t = ch.auto_recall.recent24hTelemetry;
    lines.push(`- \`console_turns\` 近 24h 召回遥测：总 \`${t.total}\`（命中 ${t.hit} / 零命中 ${t.zeroHit} / 主动跳过 ${t.intentionalSkip} / 降级 ${t.degraded} / 未知 ${t.unknown}，合格命中率 ${fmtPct(t.eligibleHitRate)}）`);
  }

  lines.push(
    '',
    `## 3. 六大风险检测（总计 ${res.findings.totalFindings} 项，高危检测器 ${res.findings.highSeverityDetectors} 个，since=${res.since}）`,
    '| 检测器 | 严重度 | 检出数 | 可观测性 | 摘要 |',
    '|---|---|---:|---|---|'
  );

  for (const d of Object.values(res.findings.detectors)) {
    lines.push(`| \`${d.id}\` | ${d.severity} | ${d.count} | ${d.observability?.status || 'observed'} | ${d.summary} |`);
  }

  const unobsNotes = Object.values(res.findings.detectors)
    .filter((d) => d.observability && d.observability.status !== 'observed')
    .map((d) => `- \`${d.id}\`：${d.observability.note}`);
  if (unobsNotes.length) {
    lines.push('', '### 可观测性边界声明', ...unobsNotes);
  }

  if (res.slices.byDate) {
    lines.push('', '## 4. 按日期对比（北京时间，不含累计 `hits_*`）', '| 日期 | 新建 | 自动命中/零命中/主动跳过/降级 | 自动命中率 | 工具 ok/empty/err | 工具命中率 | 异常 |', '|---|---:|---|---:|---|---:|---:|');
    for (const s of Object.values(res.slices.byDate)) {
      lines.push(`| ${s.date} | ${s.memoriesCreated} | ${s.autoHits}/${s.autoZeroHits}/${s.autoIntentionalSkipped}/${s.autoDegraded} | ${fmtPct(s.autoHitRate)} | ${s.toolOk}/${s.toolEmpty}/${s.toolErrors} | ${fmtPct(s.toolHitRate)} | ${s.anomalyCount} |`);
    }
  }
  if (res.slices.byKind) {
    lines.push('', '## 5. 按记忆类型对比（累计口径）', '| 类型 | 总/活 | scoped | 边覆盖率 | 召回/注入/使用 | 使用率 | 活跃版本 |', '|---|---:|---:|---:|---|---:|---:|');
    for (const s of Object.values(res.slices.byKind)) {
      lines.push(`| ${s.kind} | ${s.total}/${s.active} | ${s.scopedCount} | ${fmtPct(s.edgeCoverageRate)} | ${s.hitsRetrieved}/${s.hitsInjected}/${s.hitsUsed} | ${fmtPct(s.useRate)} | ${s.activeRevisions} |`);
    }
  }
  if (res.slices.byDomain) {
    lines.push('', '## 6. 按匿名会话域对比', '| 匿名域 | 类型 | 记忆总/私/scoped | 自动命中率 | 工具命中率 | 证据存活率 | 最大连零 | 泄露风险 |', '|---|---|---:|---:|---:|---:|---:|---:|');
    for (const s of Object.values(res.slices.byDomain)) {
      lines.push(`| \`${s.domain}\` | ${s.domainKind} | ${s.memoriesTotal}/${s.privateMemories}/${s.scopedCount} | ${fmtPct(s.autoHitRate)} | ${fmtPct(s.toolHitRate)} | ${fmtPct(s.evidenceAliveRate)} | ${s.maxZeroHitStreak} | ${s.leakageCount} |`);
    }
  }

  const caps = res.funnel.capabilities;
  if (caps && caps.source === 'sqlite_probe') {
    lines.push('', '## 7. 只读 SQLite 探测状态', `- 数据库状态：\`${JSON.stringify(caps.databases)}\``);
    if (caps.missingTables.length) lines.push(`- 缺失表：${caps.missingTables.map((t) => `\`${t}\``).join('、')}`);
    if (caps.missingColumns.length) lines.push(`- 缺失列：${caps.missingColumns.map((c) => `\`${c}\``).join('、')}`);
  }

  if (res.snapshotDiff) {
    lines.push('', '## 8. 跨快照差分（周期真实增量）', '| 指标 | 上次 | 本次 | 增量 | 计数重置 |', '|---|---:|---:|---:|---|');
    for (const [k, v] of Object.entries(res.snapshotDiff.metrics)) {
      lines.push(`| \`${k}\` | ${fmtNum(v.prev)} | ${fmtNum(v.next)} | ${fmtNum(v.delta)} | ${v.counterReset ? 'YES' : 'no'} |`);
    }
  }

  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node qa/memory-audit/run-audit.mjs [--mode recorded|fixture|json|sqlite] [--input <path>] [--memory-db <p> --gateway-db <p> --formation-db <p> --background-db <p>] [--since YYYY-MM-DD] [--prev-snapshot <p>] [--compare-by date|kind|domain|all] [--format md|json]');
    return;
  }

  let result;
  if (args.mode === 'recorded') {
    result = sanitizeOutput(auditRecorded(readJsonNoBom(DEFAULT_RECORDED)));
    console.log(args.format === 'json' ? JSON.stringify(result, null, 2) : sanitizeString(renderRecordedMd(result)));
    return;
  }

  let dataset;
  if (args.mode === 'sqlite') {
    dataset = loadFromSqlite({
      memoryDb: args.memoryDb,
      gatewayDb: args.gatewayDb,
      formationDb: args.formationDb,
      backgroundDb: args.backgroundDb,
      trustedQQs: args.trustedQQs,
    });
  } else if (args.mode === 'json') {
    dataset = readJsonNoBom(args.input);
  } else {
    dataset = readJsonNoBom(DEFAULT_FIXTURE);
  }

  result = sanitizeOutput(auditDataset(dataset, args));
  console.log(args.format === 'json' ? JSON.stringify(result, null, 2) : sanitizeString(renderDatasetMd(result)));
}

main();
