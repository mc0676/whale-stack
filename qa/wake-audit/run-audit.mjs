#!/usr/bin/env node
/**
 * Offline WakePipeline evaluation CLI (zero network, zero paid calls).
 *
 * Modes:
 *   node qa/wake-audit/run-audit.mjs [--format json|md]
 *   node qa/wake-audit/run-audit.mjs --wake-stats <path> [--format json|md]
 *   node qa/wake-audit/run-audit.mjs --histogram <path> [--format json|md]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  reconstructShadowMatrix,
  sweepScoreThresholds,
  mergeHistograms,
  summarizeScoreSide,
  minSampleSizeForZeroMiss,
  estimateAmbientTurnsRequired,
  evaluateGoNoGo,
} from './lib/metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RECORDED = path.join(HERE, 'data', 'recorded-stats.json');

function readJsonNoBom(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function parseArgs(argv) {
  const args = {
    format: 'md',
    wakeStatsPath: '',
    histogramPath: '',
    recordedPath: DEFAULT_RECORDED,
    minConfidence: 0.5,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--format') args.format = argv[++i] || 'md';
    else if (a === '--wake-stats') args.wakeStatsPath = argv[++i] || '';
    else if (a === '--histogram') args.histogramPath = argv[++i] || '';
    else if (a === '--recorded') args.recordedPath = argv[++i] || DEFAULT_RECORDED;
    else if (a === '--min-confidence') args.minConfidence = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function fmtPct(v, digits = 1) {
  return v === null || v === undefined || !Number.isFinite(v) ? 'N/A' : `${(v * 100).toFixed(digits)}%`;
}

function fmtNum(v, digits = 2) {
  return v === null || v === undefined || !Number.isFinite(v) ? 'N/A' : v.toFixed(digits);
}

function buildWakeStatsAudit(doc, sourceLabel) {
  const gate = doc?.wake?.gate ?? doc?.gate ?? doc;
  const tiers = doc?.wake?.tiers ?? doc?.tiers ?? null;
  const wakeOrigin = doc?.smallLlm?.origins?.wake_gate ?? null;
  const matrix = reconstructShadowMatrix(gate);
  const goNoGo = evaluateGoNoGo(matrix, {
    callsTotal: wakeOrigin?.calls,
    callsErrors: wakeOrigin?.errors,
  });
  return {
    mode: 'wake-stats',
    source: sourceLabel,
    tiers,
    wakeOrigin,
    gateCounters: gate,
    matrix,
    goNoGo,
    sampleRequirements: {
      zeroMiss10pct95: minSampleSizeForZeroMiss(0.10, 0.95),
      zeroMiss15pct95: minSampleSizeForZeroMiss(0.15, 0.95),
      zeroMiss5pct95: minSampleSizeForZeroMiss(0.05, 0.95),
    },
  };
}

function buildHistogramAudit(doc, sourceLabel, activeMinConfidence = 0.5) {
  const histogram = doc?.histogram ?? doc;
  const sweep = sweepScoreThresholds(histogram, [3, 4, 5, 6, 7, 8]);
  const targetThreshold = Math.round(activeMinConfidence * 10);
  const selected = sweep.find((r) => r.threshold === targetThreshold) ?? sweep[0];
  const matrixLike = selected
    ? { valid: true, errors: [], warnings: [], ...selected }
    : { valid: false, errors: ['no threshold row'] };
  return {
    mode: 'histogram',
    source: sourceLabel,
    summary: {
      silent: summarizeScoreSide(histogram?.silent),
      replied: summarizeScoreSide(histogram?.replied),
    },
    sweep,
    selectedThreshold: selected?.threshold ?? targetThreshold,
    goNoGo: evaluateGoNoGo(matrixLike),
  };
}

function buildDefaultAudit(recorded) {
  const baseReplyRate = recorded.baseline_20261228?.ambientTurns?.replyRate ?? 0.13636363636363635;
  const v2Hist = recorded.replay_v2_20261228.histogram;
  const w1Hist = recorded.live_shadow_window1_20261228.histogram;
  const mergedHist = mergeHistograms(v2Hist, w1Hist);

  const v2Sweep = sweepScoreThresholds(v2Hist, [3, 4, 5, 6, 7, 8]);
  const w1Sweep = sweepScoreThresholds(w1Hist, [3, 4, 5, 6, 7, 8]);
  const mergedSweep = sweepScoreThresholds(mergedHist, [3, 4, 5, 6, 7, 8]);

  const w2Matrix = reconstructShadowMatrix(recorded.live_shadow_window2_20261228.gateCounters);
  const w2GoNoGo = evaluateGoNoGo(w2Matrix, {
    callsTotal: recorded.live_shadow_window2_20261228.callsTotal,
    callsErrors: recorded.live_shadow_window2_20261228.callsErrors,
  });

  const mergedAt5 = mergedSweep.find((r) => r.threshold === 5);
  const mergedGoNoGo = evaluateGoNoGo({ valid: true, errors: [], ...mergedAt5 }, {
    callsTotal: recorded.replay_v2_20261228.callsTotal + recorded.live_shadow_window1_20261228.callsTotal,
    callsErrors: recorded.replay_v2_20261228.callsErrors + recorded.live_shadow_window1_20261228.callsErrors,
  });

  const sampleSizeTable = [0.05, 0.10, 0.15, 0.20].map((maxMissRate) => {
    const minReplied = minSampleSizeForZeroMiss(maxMissRate, 0.95);
    return {
      maxMissRate,
      minReplied,
      estimatedAmbientTurns: estimateAmbientTurnsRequired(minReplied, baseReplyRate),
    };
  });

  return {
    mode: 'recorded',
    recordedDate: recorded.recordedDate,
    productionConfig: recorded.productionConfig,
    baseline: recorded.baseline_20261228,
    replayV1: recorded.replay_v1_20261228,
    replayV2: {
      ...recorded.replay_v2_20261228,
      summary: {
        silent: summarizeScoreSide(v2Hist.silent),
        replied: summarizeScoreSide(v2Hist.replied),
      },
      sweep: v2Sweep,
    },
    window1: {
      ...recorded.live_shadow_window1_20261228,
      summary: {
        silent: summarizeScoreSide(w1Hist.silent),
        replied: summarizeScoreSide(w1Hist.replied),
      },
      sweep: w1Sweep,
    },
    window2: {
      ...recorded.live_shadow_window2_20261228,
      matrix: w2Matrix,
      goNoGo: w2GoNoGo,
    },
    mergedV2PlusW1: {
      histogram: mergedHist,
      summary: {
        silent: summarizeScoreSide(mergedHist.silent),
        replied: summarizeScoreSide(mergedHist.replied),
      },
      sweep: mergedSweep,
      goNoGoAt5: mergedGoNoGo,
    },
    sampleSizeTable,
    unverified: recorded.unverified,
  };
}

function renderSweepTable(rows) {
  const lines = [
    '| 阈值 T (minConf) | TP | FP | TN | FN | 漏回应 (FN/回复) | 漏回应 95% 上界 | 沉默拦截 (TN/沉默) | 沉默拦截 Wilson 95% CI | 核心回合缩减 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of rows) {
    const missStr = r.totals.repliedTotal > 0 ? `${r.matrix.fn}/${r.totals.repliedTotal} (${fmtPct(r.replyMissRate)})` : 'N/A (0 回复)';
    const blockStr = r.totals.silentTotal > 0 ? `${r.matrix.tn}/${r.totals.silentTotal} (${fmtPct(r.silentBlockRate)})` : 'N/A';
    const wci = r.silentBlockWilson95.low !== null
      ? `[${fmtPct(r.silentBlockWilson95.low)}, ${fmtPct(r.silentBlockWilson95.high)}]`
      : 'N/A';
    lines.push(
      `| T≥${r.threshold} (${r.minConfidence.toFixed(1)}) | ${r.matrix.tp} | ${r.matrix.fp} | ${r.matrix.tn} | ${r.matrix.fn} | ${missStr} | ${fmtPct(r.replyMissUpper95)} | ${blockStr} | ${wci} | ${fmtPct(r.coreTurnReductionRate)} |`
    );
  }
  return lines.join('\n');
}

function renderMarkdown(result) {
  if (result.mode === 'wake-stats') {
    const m = result.matrix;
    const g = result.goNoGo;
    const lines = [
      `# 唤醒判定离线评估（wake-stats）`,
      '',
      `- 来源：\`${result.source}\``,
      `- 结论：**${g.verdict}**`,
      '',
    ];
    if (!m.valid) {
      lines.push(`- 数据校验失败：${m.errors.join('; ')}`);
      return lines.join('\n');
    }
    lines.push(
      '| 指标 | 数值 |',
      '|---|---|',
      `| TP (放行且回复) / FP (放行但沉默) | ${m.matrix.tp} / ${m.matrix.fp} |`,
      `| TN (拦截且沉默) / FN (误拦截/漏回应) | ${m.matrix.tn} / ${m.matrix.fn} |`,
      `| 样本总计 (回复 / 沉默) | ${m.totals.total} (${m.totals.repliedTotal} / ${m.totals.silentTotal}) |`,
      `| 漏回应率 | ${fmtPct(m.replyMissRate)}（单侧 95% 上界 ${fmtPct(m.replyMissUpper95)}） |`,
      `| 沉默拦截率 | ${fmtPct(m.silentBlockRate)} |`,
      `| 样本缺口（距 60 总 / 20 回复 / 40 沉默 / 29 零漏） | ${g.gaps.moreShadowChecks} / ${g.gaps.moreReplied} / ${g.gaps.moreSilent} / ${g.gaps.zeroMiss29Gap} |`
    );
    if (m.warnings?.length) {
      lines.push('', '## 告警', ...m.warnings.map((w) => `- ${w}`));
    }
    if (g.reasons?.length) {
      lines.push('', '## 未达标原因', ...g.reasons.map((r) => `- ${r}`));
    }
    return lines.join('\n');
  }

  if (result.mode === 'histogram') {
    return [
      `# 唤醒评分直方图离线评估`,
      '',
      `- 来源：\`${result.source}\``,
      `- 沉默样本 n=${result.summary.silent.count}，均值 ${fmtNum(result.summary.silent.mean)}`,
      `- 回复样本 n=${result.summary.replied.count}，均值 ${fmtNum(result.summary.replied.mean)}`,
      `- 当前阈值 T≥${result.selectedThreshold} 结论：**${result.goNoGo.verdict}**`,
      '',
      renderSweepTable(result.sweep),
    ].join('\n');
  }

  const w2 = result.window2.matrix;
  const lines = [
    `# 唤醒判定离线评估（recorded ${result.recordedDate}）`,
    '',
    `- 线上配置：\`shadow=${result.productionConfig.shadow}\`, \`minConfidence=${result.productionConfig.minConfidence}\`, \`minMessages=${result.productionConfig.minMessages}\`, \`cooldownMs=${result.productionConfig.cooldownMs}\`（代码默认 \`minConfidence=${result.productionConfig.defaultMinConfidenceInCode}\`）`,
    `- **Window 2 结论：\`${result.window2.goNoGo.verdict}\`**`,
    `- **合并样本 (v2+W1, T≥5) 结论：\`${result.mergedV2PlusW1.goNoGoAt5.verdict}\`**`,
    '',
    '## 1. 历史脱敏基线与 Window 2 混淆矩阵反推',
    `- 基线 2026-12-28 20:23：\`@\` ${result.baseline.atTurns.replied}/${result.baseline.atTurns.total} 回复；旁听 ${result.baseline.ambientTurns.total}（回复 ${result.baseline.ambientTurns.replied} / 沉默 ${result.baseline.ambientTurns.silent} = ${fmtPct(result.baseline.ambientTurns.silentRate)}）。`,
    `- 回放 v1（负向示例）：22/22 坍缩，拦截 19/19、漏回应 3/3 (100.0%)。`,
    `- 回放 v2（0–10 评分）：沉默 n=${result.replayV2.summary.silent.count}（均值 ${fmtNum(result.replayV2.summary.silent.mean)}），回复 n=${result.replayV2.summary.replied.count}（均值 ${fmtNum(result.replayV2.summary.replied.mean)}），p50=${result.replayV2.latencyP50Ms}ms。`,
    `- Window 2（21:36–23:16，\`8e6e7a4\`）：\`shadowChecks=${w2.input.shadowChecks}, matched=${w2.input.shadowMatchedCore}, wouldBlockSilent=${w2.input.shadowWouldBlockSilent}, wouldMissReply=${w2.input.shadowWouldMissReply}\` → **TP=${w2.matrix.tp}, FP=${w2.matrix.fp}, TN=${w2.matrix.tn}, FN=${w2.matrix.fn}**，回复样本 **repliedTotal=${w2.totals.repliedTotal}**，漏回应率=${fmtPct(w2.replyMissRate)}，沉默拦截率=${w2.matrix.tn}/${w2.totals.silentTotal} (${fmtPct(w2.silentBlockRate)})。`,
  ];
  if (w2.warnings?.length) {
    lines.push(...w2.warnings.map((w) => `  - ⚠ ${w}`));
  }
  lines.push(
    '',
    '## 2. 回放 v2 阈值扫描（n=22）',
    renderSweepTable(result.replayV2.sweep),
    '',
    '## 3. 合并视角（replay v2 + Window 1，n=26）',
    renderSweepTable(result.mergedV2PlusW1.sweep),
    '',
    '## 4. 零漏判最小样本量（单侧 95% 置信度，按 13.6% 旁听回复率估算）',
    '| 目标漏回应上界 | 所需回复样本数 | 估算所需旁听回合数 |',
    '|---:|---:|---:|',
    ...result.sampleSizeTable.map((r) => `| ≤${(r.maxMissRate * 100).toFixed(0)}% | ${r.minReplied} | ~${r.estimatedAmbientTurns} |`),
    '',
    '## 5. 未验证项',
    ...result.unverified.map((u) => `- ${u}`),
  );
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node qa/wake-audit/run-audit.mjs [--wake-stats <path> | --histogram <path> | --recorded <path>] [--min-confidence 0.5] [--format json|md]');
    return;
  }

  let result;
  if (args.wakeStatsPath) {
    result = buildWakeStatsAudit(readJsonNoBom(args.wakeStatsPath), args.wakeStatsPath);
  } else if (args.histogramPath) {
    result = buildHistogramAudit(readJsonNoBom(args.histogramPath), args.histogramPath, args.minConfidence);
  } else {
    result = buildDefaultAudit(readJsonNoBom(args.recordedPath));
  }

  if (args.format === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderMarkdown(result));
  }
}

main();
