import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { reconcileBatch } from './reconcile.mjs';

function parseArgs(argv) {
  const args = { input: null, fixture: false, stdin: false, format: 'markdown' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--fixture') args.fixture = true;
    else if (a === '--stdin') args.stdin = true;
    else if (a === '--input' && argv[i + 1]) args.input = argv[++i];
    else if (a === '--format' && argv[i + 1]) args.format = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function fmt(v) {
  if (v === null || v === undefined) return 'N/A';
  if (typeof v === 'object' && 'min' in v && 'max' in v) return `[${v.min.toFixed(6)}, ${v.max.toFixed(6)}]`;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(6);
  return String(v);
}

function renderMarkdown(result) {
  const s = result.summary;
  const lines = [
    '# 离线倍率与计费对账报告',
    '',
    `- 核算单位: ${result.currency} (UTC${result.timezoneOffsetMinutes >= 0 ? '+' : ''}${result.timezoneOffsetMinutes / 60})`,
    `- 记录总数: ${s.totalRecords} (消费 ${s.chargeCount} / 退款 ${s.refundCount} / 赠金 ${s.grantCount})`,
    `- 标价基准合计: ${fmt(s.listBaselineTotal)}`,
    `- 倍率后应扣合计: ${fmt(s.expectedTotal)}`,
    `- 实际毛扣费: ${fmt(s.actualChargeTotal)} | 退款: ${fmt(s.refundTotal)} | 赠金: ${fmt(s.grantTotal)} | 净实扣: ${fmt(s.netActualTotal)}`,
    `- 差额 (实扣 - 应扣): ${fmt(s.diffTotal)} | 可解释比例: ${fmt(s.explainedRatio)} | 综合有效倍率: ${fmt(s.effectiveMultiplier)}`,
    `- 剩余不确定性: ${s.residualUncertainty.length ? s.residualUncertainty.join(', ') : '无'}`,
    '',
    '## 按模型汇总',
    '| 模型 | 笔数 | 输入 | 缓存读 | 输出 | 应扣 | 实扣 | 差额 | 有效倍率 | 不同倍率 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const m of result.byModel) {
    lines.push(`| ${m.key} | ${m.count} | ${m.input} | ${m.cacheRead} | ${m.output} | ${fmt(m.expectedCost)} | ${fmt(m.actualCharge)} | ${fmt(m.diff)} | ${fmt(m.effectiveMultiplier)} | ${m.distinctMultipliers.join(', ') || 'N/A'} |`);
  }
  lines.push('', '## 已证实异常');
  if (s.confirmedAnomalies.length === 0) lines.push('- 无');
  for (const a of s.confirmedAnomalies) lines.push(`- \`${a.type}\`: ${JSON.stringify(a)}`);
  lines.push('', '## 可能原因');
  if (s.possibleCauses.length === 0) lines.push('- 无');
  for (const c of s.possibleCauses) lines.push(`- \`${c.type}\`: ${JSON.stringify(c)}`);
  lines.push('', '## 下一步最小证据');
  if (s.minimalNextEvidence.length === 0) lines.push('- 无');
  for (const e of s.minimalNextEvidence) lines.push(`- ${e}`);
  return lines.join('\n');
}

const args = parseArgs(process.argv.slice(2));
let raw;
if (args.fixture) {
  raw = readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8');
} else if (args.input) {
  raw = readFileSync(args.input, 'utf8');
} else if (args.stdin) {
  raw = readFileSync(0, 'utf8');
} else {
  throw new Error('specify --fixture, --input <file>, or --stdin');
}

const result = reconcileBatch(JSON.parse(raw));
if (args.format === 'json') {
  console.log(JSON.stringify(result, null, 2));
} else if (args.format === 'markdown') {
  console.log(renderMarkdown(result));
} else {
  throw new Error(`unsupported format: ${args.format}`);
}
