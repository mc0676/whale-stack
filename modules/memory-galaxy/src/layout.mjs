import { VALID_KINDS } from './constants.mjs';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const KIND_ORDER = new Map([...VALID_KINDS, 'unknown'].map((k, idx) => [k, idx]));

/**
 * 纯确定性 FNV-1a 32 位字符串哈希。零 Math.random()。
 */
export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function nowMs() {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

/**
 * 确定性银河星域布局 + O(N + E) 局部弹簧/密度松弛。
 * - 按匿名 scope 划分星域中心；
 * - 星域内按 kind 分成子星团；
 * - 节点按 hitsUsed 降序沿 Vogel 黄金角螺旋排布（高频靠近核心）；
 * - 使用 TypedArray 与网格密度斥力保证 5000 节点 / 10000 边快速稳定收敛。
 */
export function computeGalaxyLayout(graph) {
  const start = nowMs();
  const n = graph?.nodes?.length ?? 0;
  const e = graph?.edges?.length ?? 0;

  if (n === 0) {
    return {
      xs: new Float32Array(0),
      ys: new Float32Array(0),
      bounds: { minX: -120, maxX: 120, minY: -120, maxY: 120, width: 240, height: 240 },
      sectors: [],
      iterations: 0,
      layoutMs: nowMs() - start,
    };
  }

  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  const anchorX = new Float32Array(n);
  const anchorY = new Float32Array(n);

  // 按 scopeKey 分组并稳定排序
  const scopeGroups = new Map();
  for (let i = 0; i < n; i += 1) {
    const key = graph.nodes[i].scopeKey;
    let arr = scopeGroups.get(key);
    if (!arr) {
      arr = [];
      scopeGroups.set(key, arr);
    }
    arr.push(i);
  }

  const orderedScopeKeys = Array.from(scopeGroups.keys()).sort((a, b) => a.localeCompare(b));
  const sectorCount = orderedScopeKeys.length;
  const worldScale = Math.max(260, Math.sqrt(n) * 32);
  const sectorRingRadius = sectorCount === 1 ? 0 : worldScale * 0.54;
  const sectors = [];

  for (let s = 0; s < sectorCount; s += 1) {
    const key = orderedScopeKeys[s];
    const indices = scopeGroups.get(key);
    const seed = hashString(key);
    const jitterAngle = ((seed % 1000) / 1000 - 0.5) * 0.14;
    const baseAngle = sectorCount === 1 ? 0 : (s / sectorCount) * Math.PI * 2 - Math.PI / 2 + jitterAngle;
    const ringFactor = sectorCount === 1 ? 0 : (0.86 + 0.24 * ((s % 2) === 0 ? 1 : -0.35));
    const cx = Math.cos(baseAngle) * sectorRingRadius * ringFactor;
    const cy = Math.sin(baseAngle) * sectorRingRadius * ringFactor;
    const sectorRadius = Math.max(76, Math.sqrt(indices.length) * 19.5);

    sectors.push({
      scopeKey: key,
      label: key === '__unknown__' ? '未知域' : key,
      x: cx,
      y: cy,
      radius: sectorRadius,
      count: indices.length,
    });

    // 域内按 kind 划分局部子星团
    const kindBuckets = new Map();
    for (let j = 0; j < indices.length; j += 1) {
      const idx = indices[j];
      const kind = graph.nodes[idx].kind;
      let bucket = kindBuckets.get(kind);
      if (!bucket) {
        bucket = [];
        kindBuckets.set(kind, bucket);
      }
      bucket.push(idx);
    }

    const sortedKinds = Array.from(kindBuckets.keys()).sort(
      (a, b) => (KIND_ORDER.get(a) ?? 99) - (KIND_ORDER.get(b) ?? 99),
    );
    const subCount = sortedKinds.length;

    for (let k = 0; k < subCount; k += 1) {
      const bucket = kindBuckets.get(sortedKinds[k]);
      bucket.sort((a, b) => {
        const na = graph.nodes[a];
        const nb = graph.nodes[b];
        const ha = na.hitsUsed ?? -1;
        const hb = nb.hitsUsed ?? -1;
        if (hb !== ha) return hb - ha;
        return na.id.localeCompare(nb.id);
      });

      const subAngle = subCount === 1
        ? 0
        : (k / subCount) * Math.PI * 2 + ((hashString(`${key}:${sortedKinds[k]}`) % 100) / 100) * 0.25;
      const subOffset = subCount === 1 ? 0 : sectorRadius * 0.42;
      const scx = cx + Math.cos(subAngle) * subOffset;
      const scy = cy + Math.sin(subAngle) * subOffset;
      const spreadBase = Math.max(15, sectorRadius * (subCount === 1 ? 0.92 : 0.56) / Math.sqrt(Math.max(1, bucket.length)));

      for (let m = 0; m < bucket.length; m += 1) {
        const idx = bucket[m];
        const h = hashString(graph.nodes[idx].id);
        const radius = m === 0 ? 0 : Math.sqrt(m) * spreadBase * (0.94 + ((h & 0xff) / 255) * 0.12);
        const theta = m * GOLDEN_ANGLE + ((h >>> 8) & 0xff) * 0.002;
        const px = scx + Math.cos(theta) * radius;
        const py = scy + Math.sin(theta) * radius;
        xs[idx] = px;
        ys[idx] = py;
        anchorX[idx] = px;
        anchorY[idx] = py;
      }
    }
  }

  // O(N + E) 局部弹簧 + 网格密度斥力松弛
  const iterations = n > 800 ? 6 : 16;
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  const cellSize = Math.max(36, Math.min(92, worldScale / Math.max(12, Math.sqrt(n) * 0.55)));
  const invCell = 1 / cellSize;

  // 对网格密度斥力使用平铺哈希桶，避免每轮分配 JS Map
  const tableSize = 1 << Math.min(14, Math.max(9, Math.ceil(Math.log2(Math.max(64, n * 2)))));
  const tableMask = tableSize - 1;
  const bucketX = new Float32Array(tableSize);
  const bucketY = new Float32Array(tableSize);
  const bucketCount = new Uint16Array(tableSize);

  const springStrength = n > 800 ? 0.065 : 0.095;
  const anchorPull = n > 800 ? 0.24 : 0.16;
  const repelStrength = n > 800 ? 0.16 : 0.24;
  const maxStep = cellSize * 0.42;

  const edges = graph.edges;

  for (let iter = 0; iter < iterations; iter += 1) {
    dx.fill(0);
    dy.fill(0);
    bucketX.fill(0);
    bucketY.fill(0);
    bucketCount.fill(0);

    // 1. 累计网格密度质心
    for (let i = 0; i < n; i += 1) {
      const gx = Math.floor(xs[i] * invCell);
      const gy = Math.floor(ys[i] * invCell);
      const slot = (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) & tableMask;
      bucketX[slot] += xs[i];
      bucketY[slot] += ys[i];
      bucketCount[slot] += 1;
    }

    // 2. 节点远离过度拥挤的网格质心 + 轻微锚点引力保持星域结构
    for (let i = 0; i < n; i += 1) {
      const px = xs[i];
      const py = ys[i];
      const gx = Math.floor(px * invCell);
      const gy = Math.floor(py * invCell);
      const slot = (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) & tableMask;
      const cnt = bucketCount[slot];
      if (cnt > 1) {
        const mx = bucketX[slot] / cnt;
        const my = bucketY[slot] / cnt;
        let rx = px - mx;
        let ry = py - my;
        const d2 = rx * rx + ry * ry;
        if (d2 < 0.01) {
          const ang = (i * GOLDEN_ANGLE);
          rx = Math.cos(ang);
          ry = Math.sin(ang);
        } else {
          const inv = 1 / Math.sqrt(d2);
          rx *= inv;
          ry *= inv;
        }
        const push = Math.min(maxStep, repelStrength * (cnt - 1) * (cellSize * 0.22));
        dx[i] += rx * push;
        dy[i] += ry * push;
      }

      dx[i] += (anchorX[i] - px) * anchorPull;
      dy[i] += (anchorY[i] - py) * anchorPull;
    }

    // 3. 边弹簧引力（强度越高拉得越近）
    for (let i = 0; i < e; i += 1) {
      const edge = edges[i];
      const a = edge.fromIndex;
      const b = edge.toIndex;
      const vx = xs[b] - xs[a];
      const vy = ys[b] - ys[a];
      const w = edge.strength == null ? 0.35 : (0.15 + edge.strength * 0.85);
      const k = springStrength * w;
      const fx = vx * k;
      const fy = vy * k;
      dx[a] += fx;
      dy[a] += fy;
      dx[b] -= fx;
      dy[b] -= fy;
    }

    // 4. 阻尼应用并限制单步位移
    const cooling = 1 - iter / (iterations + 2);
    for (let i = 0; i < n; i += 1) {
      let sx = dx[i] * cooling;
      let sy = dy[i] * cooling;
      const mag2 = sx * sx + sy * sy;
      if (mag2 > maxStep * maxStep) {
        const s = maxStep / Math.sqrt(mag2);
        sx *= s;
        sy *= s;
      }
      xs[i] += sx;
      ys[i] += sy;
    }
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const px = xs[i];
    const py = ys[i];
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }

  if (!Number.isFinite(minX)) {
    minX = -120; maxX = 120; minY = -120; maxY = 120;
  }
  const pad = Math.max(48, Math.max(maxX - minX, maxY - minY) * 0.06);
  minX -= pad;
  maxX += pad;
  minY -= pad;
  maxY += pad;

  return {
    xs,
    ys,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    },
    sectors,
    iterations,
    layoutMs: nowMs() - start,
  };
}
