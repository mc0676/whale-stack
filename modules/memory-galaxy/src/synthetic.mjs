import { DAY_MS, SNAPSHOT_VERSION, VALID_KINDS } from './constants.mjs';

/**
 * 确定性 Mulberry32 PRNG，仅用于抽象合成基准与手动预览页。
 */
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EDGE_KINDS = ['related', 'co_occurs', 'mentions', 'refines', 'same_topic'];

/**
 * 生成仅含抽象编号与数字统计的合成星图数据集。
 * 不含任何真实聊天、昵称、身份标识或原生事件。
 */
export function generateAbstractDataset({
  nodeCount = 5000,
  edgeCount = 10000,
  scopeCount = 8,
  seed = 20261227,
  asOf = Date.UTC(2026, 11, 27, 10, 0, 0),
} = {}) {
  const rand = createRng(seed);
  const scopes = Array.from({ length: scopeCount }, (_, i) => `scope-${String(i + 1).padStart(2, '0')}`);
  const sources = Array.from({ length: 12 }, (_, i) => `source-${String(i + 1).padStart(2, '0')}`);
  const nodes = [];

  for (let i = 0; i < nodeCount; i += 1) {
    const num = String(i + 1).padStart(4, '0');
    const kind = VALID_KINDS[Math.floor(rand() * VALID_KINDS.length)];
    const scope = scopes[Math.floor(rand() * scopes.length)];
    const ageDays = Math.floor(rand() * 180);
    const createdAt = asOf - ageDays * DAY_MS - Math.floor(rand() * DAY_MS);

    // 幂律使用次数：部分节点为 0（合法零值），少量核心节点高频
    const u = rand();
    const hitsUsed = u < 0.14 ? 0 : Math.floor((u ** 4) * 420);
    const hitsInjected = hitsUsed + Math.floor(rand() * (hitsUsed === 0 ? 5 : 40));
    const hitsRetrieved = hitsInjected + Math.floor(rand() * 60);
    const lastUsedAt = hitsUsed === 0
      ? null
      : Math.min(asOf, createdAt + Math.floor(rand() * Math.max(1, asOf - createdAt)));

    nodes.push({
      id: `M-${num}`,
      kind,
      label: `抽象节点 #${num}`,
      scope,
      createdAt,
      lastUsedAt,
      hitsRetrieved,
      hitsInjected,
      hitsUsed,
      summary: `抽象合成条目 ${num}（类型=${kind}，域=${scope}），仅用于性能压测与布局预览。`,
      sourceLabel: sources[Math.floor(rand() * sources.length)],
    });
  }

  const edges = [];
  const usedPairs = new Set();
  const maxPossible = Math.floor((nodeCount * (nodeCount - 1)) / 2);
  const targetEdges = Math.min(edgeCount, maxPossible);
  let attempts = 0;

  while (edges.length < targetEdges && attempts < targetEdges * 6) {
    attempts += 1;
    const a = Math.floor(rand() * nodeCount);
    // 70% 概率同域附近连边，30% 跨星域连接
    let b;
    if (rand() < 0.7) {
      const span = Math.max(2, Math.floor(nodeCount / scopeCount));
      b = (a + 1 + Math.floor(rand() * span)) % nodeCount;
    } else {
      b = Math.floor(rand() * nodeCount);
    }
    if (a === b) continue;
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = lo * nodeCount + hi;
    if (usedPairs.has(key)) continue;
    usedPairs.add(key);

    edges.push({
      from: nodes[a].id,
      to: nodes[b].id,
      kind: EDGE_KINDS[Math.floor(rand() * EDGE_KINDS.length)],
      strength: Number((0.08 + rand() * 0.92).toFixed(3)),
    });
  }

  return {
    version: SNAPSHOT_VERSION,
    asOf,
    nodes,
    edges,
  };
}

/**
 * 异常与安全边界抽象样本：
 * 覆盖断边、自环、重复 ID、零值、未知值、未知类型与脚本/样式文本。
 */
export function generateEdgeCaseDataset() {
  const base = Date.UTC(2026, 11, 20, 8, 0, 0);
  return {
    version: SNAPSHOT_VERSION,
    asOf: base + 5 * DAY_MS,
    nodes: [
      {
        id: 'E-001',
        kind: 'knowledge',
        label: '<script>alert(1)</script> 抽象条目',
        scope: 'scope-alpha',
        createdAt: base,
        lastUsedAt: base + DAY_MS,
        hitsRetrieved: 12,
        hitsInjected: 5,
        hitsUsed: 3,
        summary: '<style>body{display:none!important}</style><img src=x onerror=alert(2)> 纯文本校验',
        sourceLabel: 'source-a',
      },
      {
        id: 'E-001',
        kind: 'person',
        label: '重复 ID 应被忽略',
        scope: 'scope-beta',
        createdAt: base,
        lastUsedAt: null,
        hitsRetrieved: 99,
        hitsInjected: 99,
        hitsUsed: 99,
        summary: 'duplicate',
        sourceLabel: 'source-dup',
      },
      {
        id: 'E-002',
        kind: 'event',
        label: '零值统计条目',
        scope: 'scope-alpha',
        createdAt: 0,
        lastUsedAt: 0,
        hitsRetrieved: 0,
        hitsInjected: 0,
        hitsUsed: 0,
        summary: '合法零值应显示 0 而非未知。',
        sourceLabel: 'source-b',
      },
      {
        id: 'E-003',
        kind: 'invalid_kind',
        label: '',
        scope: null,
        createdAt: undefined,
        lastUsedAt: Number.NaN,
        hitsRetrieved: -3,
        hitsInjected: Number.POSITIVE_INFINITY,
        hitsUsed: null,
        summary: '   ',
        sourceLabel: undefined,
      },
      {
        id: 'E-004',
        kind: 'place',
        label: '越界强度邻居',
        scope: 'scope-beta',
        createdAt: base + 2 * DAY_MS,
        lastUsedAt: base + 3 * DAY_MS,
        hitsRetrieved: 20,
        hitsInjected: 15,
        hitsUsed: 10,
        summary: '用于验证强度截断与未知强度边。',
        sourceLabel: 'source-c',
      },
    ],
    edges: [
      { from: 'E-001', to: 'E-002', kind: 'related', strength: 0 },
      { from: 'E-001', to: 'E-004', kind: 'refines', strength: 1.8 },
      { from: 'E-002', to: 'E-003', kind: null, strength: null },
      { from: 'E-001', to: 'E-001', kind: 'self', strength: 0.5 },
      { from: 'E-001', to: 'E-MISSING', kind: 'broken', strength: 0.9 },
      { from: 'NO-SUCH-A', to: 'NO-SUCH-B', kind: 'broken', strength: 0.3 },
    ],
  };
}

/**
 * 贴合生产观察形态的单群全零计数抽象小图（默认 36 条记录 + 10 个无日期匿名成员）。
 * - hitsUsed 全为 0，strength 全为 null；
 * - 匿名成员编号仅在当前快照内有效，不含任何真实身份或聊天内容。
 */
export function generateGroupZeroHitsDataset({
  recordCount = 36,
  memberCount = 10,
  seed = 20261227,
  asOf = Date.UTC(2026, 11, 27, 10, 0, 0),
} = {}) {
  const rand = createRng(seed);
  const nodes = [];
  const edges = [];

  for (let i = 0; i < memberCount; i += 1) {
    nodes.push({
      id: `p${i + 1}`,
      kind: 'person',
      scope: '当前群',
      label: `成员 ${i + 1}`,
      sourceLabel: '当前快照内匿名编号',
      createdAt: null,
      lastUsedAt: null,
      hitsRetrieved: null,
      hitsInjected: null,
      hitsUsed: null,
      summary: null,
    });
  }

  const recordKinds = ['person', 'event', 'person'];
  for (let i = 0; i < recordCount; i += 1) {
    const id = `m${i + 1}`;
    const kind = recordKinds[i % recordKinds.length];
    const dayOffset = Math.floor((i / Math.max(1, recordCount)) * 12);
    const createdAt = asOf - (12 - dayOffset) * DAY_MS + Math.floor(rand() * (DAY_MS * 0.7));
    nodes.push({
      id,
      kind,
      scope: '当前群',
      label: `${kind === 'event' ? '抽象事件' : '抽象记录'} #${String(i + 1).padStart(2, '0')}`,
      sourceLabel: `${kind === 'event' ? '事件' : '人物记录'} v1`,
      createdAt,
      lastUsedAt: null,
      hitsRetrieved: Math.floor(rand() * 8),
      hitsInjected: Math.floor(rand() * 4),
      hitsUsed: 0,
      summary: `抽象合成条目 ${id}（hitsUsed=0），用于验证小图可读性与入库时间轴回放。`,
    });

    const primary = Math.floor(rand() * memberCount);
    edges.push({ from: `p${primary + 1}`, to: id, kind: '关联人物', strength: null });
    if (memberCount > 1 && rand() < 0.45) {
      const secondary = (primary + 1 + Math.floor(rand() * (memberCount - 1))) % memberCount;
      edges.push({ from: `p${secondary + 1}`, to: id, kind: '关联人物', strength: null });
    }
  }

  return {
    version: SNAPSHOT_VERSION,
    asOf,
    total: recordCount,
    count: recordCount,
    nodes,
    edges,
  };
}

/**
 * 极小 3 节点图：1 个匿名成员 + 2 条全零记录，验证极小图可读性与阶段对比门槛。
 */
export function generateThreeNodeDataset() {
  const base = Date.UTC(2026, 11, 26, 10, 0, 0);
  return {
    version: SNAPSHOT_VERSION,
    asOf: base + DAY_MS,
    total: 2,
    count: 2,
    nodes: [
      {
        id: 'p1',
        kind: 'person',
        scope: '当前群',
        label: '成员 1',
        sourceLabel: '当前快照内匿名编号',
        createdAt: null,
      },
      {
        id: 'm1',
        kind: 'event',
        scope: '当前群',
        label: '抽象事件 #01',
        sourceLabel: '事件 v1',
        createdAt: base,
        hitsRetrieved: 0,
        hitsInjected: 0,
        hitsUsed: 0,
        summary: '三节点极小样本条目 1。',
      },
      {
        id: 'm2',
        kind: 'person',
        scope: '当前群',
        label: '抽象记录 #02',
        sourceLabel: '人物记录 v1',
        createdAt: base + 3600_000,
        hitsRetrieved: 0,
        hitsInjected: 0,
        hitsUsed: 0,
        summary: '三节点极小样本条目 2。',
      },
    ],
    edges: [
      { from: 'p1', to: 'm1', kind: '关联人物', strength: null },
      { from: 'p1', to: 'm2', kind: '关联人物', strength: null },
    ],
  };
}

/**
 * 贴合真实生产多域结构的抽象群夹具：
 * 长期记忆（混合 hitsUsed=0 与 >0、toolReads/toolUsed）+ 当天记忆回顾 + 未完事项 + 匿名成员枢纽。
 */
export function generateRealisticGroupDataset({
  recordCount = 34,
  memberCount = 8,
  includeDaily = true,
  includeOpenLoops = true,
  seed = 50101,
  asOf = Date.UTC(2026, 11, 30, 10, 0, 0),
} = {}) {
  const rand = createRng(seed);
  const nodes = [];
  const edges = [];

  for (let i = 1; i <= memberCount; i += 1) {
    nodes.push({
      id: `p${i}`,
      kind: 'person',
      scope: '长期记忆',
      label: `成员 ${i}`,
      sourceLabel: '当前快照内匿名编号',
      createdAt: null,
    });
  }

  for (let i = 1; i <= recordCount; i += 1) {
    const id = `m${i}`;
    const isEvent = i % 3 === 0;
    const ageDays = Math.floor((recordCount - i) / 3);
    const createdAt = asOf - ageDays * DAY_MS - Math.floor(rand() * 3600_000 * 6);
    const hitsUsed = i <= Math.ceil(recordCount * 0.3) ? Math.floor(1 + rand() * 14) : 0;
    const hitsInjected = hitsUsed > 0 ? hitsUsed + Math.floor(rand() * 4) : (i <= Math.ceil(recordCount * 0.55) ? 1 + Math.floor(rand() * 3) : 0);
    const hitsRetrieved = hitsInjected + Math.floor(rand() * 5);
    const toolReads = i <= 6 ? 1 + (i % 3) : 0;
    const toolUsed = i <= 3 ? 1 : 0;
    const titlePrefix = isEvent ? '事件' : '人物记录';
    const label = isEvent
      ? `阶段事项 #${String(i).padStart(2, '0')}`
      : (i <= 6 ? `成员画像 #${String(i).padStart(2, '0')}` : `互动印象 #${String(i).padStart(2, '0')}`);

    nodes.push({
      id,
      kind: isEvent ? 'event' : 'person',
      scope: '长期记忆',
      label,
      summary: `匿名长期记忆条目 ${id}（类别=${titlePrefix}），用于验证多域群关系布局、使用亮度区分与一跳检索。`,
      sourceLabel: `${titlePrefix} v${1 + (i % 2)} · 查询返回 ${toolReads} · 回答匹配 ${toolUsed}`,
      createdAt,
      lastUsedAt: hitsUsed > 0 ? createdAt + 1800_000 : null,
      hitsRetrieved,
      hitsInjected,
      hitsUsed,
    });

    const pA = ((i - 1) % memberCount) + 1;
    edges.push({ from: `p${pA}`, to: id, kind: '关联人物', strength: null });
    if (memberCount > 2 && i % 2 === 0) {
      const pB = ((pA + 1 + (i % (memberCount - 2))) % memberCount) + 1;
      edges.push({ from: `p${pB}`, to: id, kind: '关联人物', strength: null });
    }
  }

  if (includeDaily) {
    nodes.push(
      {
        id: 'day20261230',
        kind: 'event',
        scope: '当天记忆',
        label: '今日回顾',
        summary: '匿名当日便签汇总：记录近期主题与待核对事项（无原文对话）。',
        sourceLabel: '当前群便签',
        createdAt: asOf - 1200_000,
      },
      {
        id: 'day20261229',
        kind: 'event',
        scope: '当天记忆',
        label: '昨日回顾',
        summary: '匿名昨日便签汇总：整理前一日主题节点关联情况。',
        sourceLabel: '当前群便签',
        createdAt: asOf - DAY_MS - 600_000,
      },
    );
  }

  if (includeOpenLoops) {
    nodes.push(
      {
        id: 'loop0',
        kind: 'event',
        scope: '未完事项',
        label: '未完事项 1',
        summary: '待跟进事项 A（匿名占位，48h 内有效）',
        sourceLabel: '当前群',
        createdAt: asOf - 7200_000,
      },
      {
        id: 'loop1',
        kind: 'event',
        scope: '未完事项',
        label: '未完事项 2',
        summary: '待跟进事项 B（匿名占位，48h 内有效）',
        sourceLabel: '当前群',
        createdAt: asOf - 14400_000,
      },
    );
  }

  return {
    version: SNAPSHOT_VERSION,
    asOf,
    total: recordCount,
    count: recordCount,
    nodes,
    edges,
  };
}
