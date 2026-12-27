import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { normalizeSnapshot } from '../src/data.mjs';
import { computeGalaxyLayout } from '../src/layout.mjs';
import { buildClusterAggregates, buildSpatialIndex, queryVisibleIndices } from '../src/spatial.mjs';
import { applyFilters, createInitialFilterState } from '../src/state.mjs';
import { generateAbstractDataset } from '../src/synthetic.mjs';

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function fmtMs(ms) {
  return `${ms.toFixed(2)} ms`;
}

const NODE_COUNT = 5000;
const EDGE_COUNT = 10000;
const RUNS = 5;

const cpu = os.cpus()[0];
const envInfo = {
  node: process.version,
  platform: `${os.platform()} ${os.release()} (${os.arch()})`,
  cpu: cpu ? `${cpu.model} (${os.cpus().length} cores)` : `${os.cpus().length} cores`,
  totalMemGb: (os.totalmem() / 1024 ** 3).toFixed(1),
};

const genStart = performance.now();
const snapshot = generateAbstractDataset({ nodeCount: NODE_COUNT, edgeCount: EDGE_COUNT });
const genMs = performance.now() - genStart;

// 预热一次，避免冷启动干扰
{
  const g0 = normalizeSnapshot(snapshot);
  const l0 = computeGalaxyLayout(g0);
  buildSpatialIndex(g0, l0);
}

const normalizeTimes = [];
const layoutTimes = [];
const spatialTimes = [];
const filterTimes = [];
const clusterTimes = [];

let lastGraph = null;
let lastLayout = null;
let lastSpatial = null;
let lastClusterCount = 0;

for (let i = 0; i < RUNS; i += 1) {
  const t0 = performance.now();
  const graph = normalizeSnapshot(snapshot);
  const t1 = performance.now();
  const layout = computeGalaxyLayout(graph);
  const t2 = performance.now();
  const spatial = buildSpatialIndex(graph, layout);
  const t3 = performance.now();
  const state = createInitialFilterState();
  const filtered = applyFilters(graph, state);
  const t4 = performance.now();
  const inView = queryVisibleIndices(spatial, layout.bounds, filtered.visibleMask);
  const clusters = buildClusterAggregates(
    graph,
    layout,
    inView,
    { tx: 640, ty: 360, scale: 0.25 },
    54,
  );
  const t5 = performance.now();

  normalizeTimes.push(t1 - t0);
  layoutTimes.push(layout.layoutMs);
  spatialTimes.push(t3 - t2);
  filterTimes.push(t4 - t3);
  clusterTimes.push(t5 - t4);

  lastGraph = graph;
  lastLayout = layout;
  lastSpatial = spatial;
  lastClusterCount = clusters.length;
}

const mem = process.memoryUsage();
console.log('=== 记忆星图 5000 节点 / 10000 边 离线布局基准 ===');
console.log(`环境: Node ${envInfo.node} | ${envInfo.platform} | ${envInfo.cpu} | RAM ${envInfo.totalMemGb} GB`);
console.log(`规模: ${lastGraph.nodes.length} 节点, ${lastGraph.edges.length} 有效边, ${lastLayout.sectors.length} 星域, ${lastLayout.iterations} 轮松弛`);
console.log(`网格: ${lastSpatial.cols}x${lastSpatial.rows} (cellSize=${lastSpatial.cellSize.toFixed(1)}) | 缩放聚簇数=${lastClusterCount}`);
console.log(`合成数据生成: ${fmtMs(genMs)}`);
console.log(`归一化 (normalize): 中位 ${fmtMs(median(normalizeTimes))} (min ${fmtMs(Math.min(...normalizeTimes))}, max ${fmtMs(Math.max(...normalizeTimes))})`);
console.log(`布局计算 (layout):  中位 ${fmtMs(median(layoutTimes))} (min ${fmtMs(Math.min(...layoutTimes))}, max ${fmtMs(Math.max(...layoutTimes))})`);
console.log(`空间索引 (spatial): 中位 ${fmtMs(median(spatialTimes))} (min ${fmtMs(Math.min(...spatialTimes))}, max ${fmtMs(Math.max(...spatialTimes))})`);
console.log(`全量筛选 (filter):  中位 ${fmtMs(median(filterTimes))} (min ${fmtMs(Math.min(...filterTimes))}, max ${fmtMs(Math.max(...filterTimes))})`);
console.log(`聚簇聚合 (cluster): 中位 ${fmtMs(median(clusterTimes))} (min ${fmtMs(Math.min(...clusterTimes))}, max ${fmtMs(Math.max(...clusterTimes))})`);
console.log(`内存占用: RSS ${(mem.rss / 1024 ** 2).toFixed(1)} MB | Heap ${(mem.heapUsed / 1024 ** 2).toFixed(1)} MB`);
console.log('说明: 以上为 Node 离线实测计算耗时，不含浏览器 GPU 绘制，未测量且不报告任何帧率（FPS）。');
