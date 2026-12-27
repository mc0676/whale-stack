/**
 * O(N) 均匀网格空间索引，用于快速视口裁剪与鼠标命中检测。
 */
export function buildSpatialIndex(graph, layout) {
  const n = graph?.nodes?.length ?? 0;
  if (n === 0) {
    return {
      cellSize: 64,
      minX: 0,
      minY: 0,
      cols: 0,
      rows: 0,
      cells: [],
    };
  }

  const { bounds, xs, ys } = layout;
  const targetGrid = Math.max(8, Math.min(80, Math.ceil(Math.sqrt(n) * 0.65)));
  const span = Math.max(bounds.width, bounds.height, 1);
  const cellSize = Math.max(24, span / targetGrid);
  const minX = bounds.minX;
  const minY = bounds.minY;
  const cols = Math.max(1, Math.ceil(bounds.width / cellSize));
  const rows = Math.max(1, Math.ceil(bounds.height / cellSize));
  const cells = Array.from({ length: cols * rows }, () => null);

  for (let i = 0; i < n; i += 1) {
    const cx = Math.min(cols - 1, Math.max(0, Math.floor((xs[i] - minX) / cellSize)));
    const cy = Math.min(rows - 1, Math.max(0, Math.floor((ys[i] - minY) / cellSize)));
    const key = cy * cols + cx;
    let bucket = cells[key];
    if (!bucket) {
      bucket = [];
      cells[key] = bucket;
    }
    bucket.push(i);
  }

  return {
    cellSize,
    minX,
    minY,
    cols,
    rows,
    cells,
  };
}

/**
 * 视口裁剪：返回落入 worldRect 内且通过 visibleMask 的节点索引数组。
 */
export function queryVisibleIndices(spatial, worldRect, visibleMask) {
  const out = [];
  if (!spatial || spatial.cols === 0 || spatial.rows === 0) return out;

  const { cellSize, minX, minY, cols, rows, cells } = spatial;
  const x0 = Math.max(0, Math.floor((worldRect.minX - minX) / cellSize));
  const x1 = Math.min(cols - 1, Math.floor((worldRect.maxX - minX) / cellSize));
  const y0 = Math.max(0, Math.floor((worldRect.minY - minY) / cellSize));
  const y1 = Math.min(rows - 1, Math.floor((worldRect.maxY - minY) / cellSize));

  if (x1 < x0 || y1 < y0) return out;

  for (let cy = y0; cy <= y1; cy += 1) {
    const rowBase = cy * cols;
    for (let cx = x0; cx <= x1; cx += 1) {
      const bucket = cells[rowBase + cx];
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const idx = bucket[i];
        if (!visibleMask || visibleMask[idx] === 1) {
          out.push(idx);
        }
      }
    }
  }
  return out;
}

/**
 * 命中测试：仅扫描命中点附近网格单元，返回最近可见节点下标（未命中返回 -1）。
 */
export function hitTestPoint(
  spatial,
  layout,
  graph,
  worldX,
  worldY,
  hitRadiusWorld,
  visibleMask,
  selectedIndex = -1,
) {
  if (!spatial || spatial.cols === 0 || spatial.rows === 0) return -1;
  const { cellSize, minX, minY, cols, rows, cells } = spatial;
  const { xs, ys } = layout;

  const padCells = Math.max(1, Math.ceil(hitRadiusWorld / cellSize));
  const cxCenter = Math.floor((worldX - minX) / cellSize);
  const cyCenter = Math.floor((worldY - minY) / cellSize);
  const x0 = Math.max(0, cxCenter - padCells);
  const x1 = Math.min(cols - 1, cxCenter + padCells);
  const y0 = Math.max(0, cyCenter - padCells);
  const y1 = Math.min(rows - 1, cyCenter + padCells);

  let bestIndex = -1;
  let bestScore = Infinity;

  for (let cy = y0; cy <= y1; cy += 1) {
    const rowBase = cy * cols;
    for (let cx = x0; cx <= x1; cx += 1) {
      const bucket = cells[rowBase + cx];
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const idx = bucket[i];
        if (visibleMask && visibleMask[idx] !== 1) continue;
        const dx = xs[idx] - worldX;
        const dy = ys[idx] - worldY;
        const dist = Math.hypot(dx, dy);
        const node = graph.nodes[idx];
        const bonus = (idx === selectedIndex ? 1.25 : 1) + node.brightness.value * 0.25;
        const effectiveRadius = hitRadiusWorld * bonus;
        if (dist <= effectiveRadius) {
          const score = dist / bonus;
          if (score < bestScore) {
            bestScore = score;
            bestIndex = idx;
          }
        }
      }
    }
  }
  return bestIndex;
}

/**
 * 大图缩小时的屏幕空间网格聚簇聚合。
 * 保证所有簇的 count 之和精确等于传入 visibleIndices.length。
 */
export function buildClusterAggregates(
  graph,
  layout,
  visibleIndices,
  transform,
  cellSizePx = 54,
) {
  if (!visibleIndices || visibleIndices.length === 0) return [];
  const { xs, ys } = layout;
  const { tx, ty, scale } = transform;
  const invCell = 1 / Math.max(12, cellSizePx);
  const buckets = new Map();

  for (let i = 0; i < visibleIndices.length; i += 1) {
    const idx = visibleIndices[i];
    const sx = xs[idx] * scale + tx;
    const sy = ys[idx] * scale + ty;
    const gx = Math.floor(sx * invCell);
    const gy = Math.floor(sy * invCell);
    const key = `${gx},${gy}`;
    let cluster = buckets.get(key);
    const node = graph.nodes[idx];
    if (!cluster) {
      cluster = {
        sumX: 0,
        sumY: 0,
        count: 0,
        maxBrightness: -1,
        repIndex: idx,
        kindCounts: new Map(),
      };
      buckets.set(key, cluster);
    }
    cluster.sumX += sx;
    cluster.sumY += sy;
    cluster.count += 1;
    if (node.brightness.value > cluster.maxBrightness) {
      cluster.maxBrightness = node.brightness.value;
      cluster.repIndex = idx;
    }
    cluster.kindCounts.set(node.kind, (cluster.kindCounts.get(node.kind) || 0) + 1);
  }

  const out = [];
  for (const c of buckets.values()) {
    let dominantKind = 'unknown';
    let bestKindCount = -1;
    for (const [kind, cnt] of c.kindCounts.entries()) {
      if (cnt > bestKindCount) {
        bestKindCount = cnt;
        dominantKind = kind;
      }
    }
    out.push({
      screenX: c.sumX / c.count,
      screenY: c.sumY / c.count,
      count: c.count,
      maxBrightness: c.maxBrightness,
      repIndex: c.repIndex,
      dominantKind,
    });
  }
  return out;
}
