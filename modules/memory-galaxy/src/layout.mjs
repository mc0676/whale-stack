import { VALID_KINDS } from './constants.mjs';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const KIND_ORDER = new Map([...VALID_KINDS, 'unknown'].map((k, idx) => [k, idx]));
const GROUP_INTERNAL_SCOPES = new Set(['长期记忆', '当天记忆', '未完事项', '当前群']);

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

function shouldUseGroupHubLayout(graph) {
  const n = graph.nodes.length;
  if (n < 7 || n > 320) return false;
  if (graph.datelessMemberCount > 0) return true;
  if (graph.scopes.length === 0) return false;
  return graph.scopes.every(s => GROUP_INTERNAL_SCOPES.has(s));
}

function computeBounds(xs, ys, padMin = 56, padRatio = 0.08) {
  const n = xs.length;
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
  const pad = Math.max(padMin, Math.max(maxX - minX, maxY - minY) * padRatio);
  minX -= pad;
  maxX += pad;
  minY -= pad;
  maxY += pad;
  return {
    minX,
    maxX,
    minY,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function resolveGroupHubLayout(graph, start) {
  const n = graph.nodes.length;
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  const anchorX = new Float32Array(n);
  const anchorY = new Float32Array(n);
  const locked = new Uint8Array(n);

  const hubs = [];
  const daily = [];
  const loops = [];
  const longTerm = [];

  for (let i = 0; i < n; i += 1) {
    const node = graph.nodes[i];
    if (node.category === 'person_hub' || node.isDatelessMember) hubs.push(i);
    else if (node.category === 'daily_digest') daily.push(i);
    else if (node.category === 'open_loop') loops.push(i);
    else longTerm.push(i);
  }

  // 核心人物枢纽内环：按度数稳定排布，避免高连接枢纽相邻挤在一起
  hubs.sort((a, b) => {
    const d = (graph.degree[b] || 0) - (graph.degree[a] || 0);
    if (d !== 0) return d;
    return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
  });

  const hubAngles = new Map();
  const hubSet = new Set(hubs);
  const innerRadius = hubs.length <= 1
    ? 0
    : Math.max(96, Math.min(205, 68 + hubs.length * 16));

  for (let h = 0; h < hubs.length; h += 1) {
    const idx = hubs[h];
    // 交错排布让高度数节点分散在对角象限
    const slot = h % 2 === 0 ? Math.floor(h / 2) : hubs.length - 1 - Math.floor(h / 2);
    const ang = hubs.length === 1 ? 0 : (slot / hubs.length) * Math.PI * 2 - Math.PI / 2;
    const r = hubs.length === 1 ? 0 : innerRadius;
    const px = Math.cos(ang) * r;
    const py = Math.sin(ang) * r;
    xs[idx] = px;
    ys[idx] = py;
    anchorX[idx] = px;
    anchorY[idx] = py;
    hubAngles.set(idx, ang);
  }

  // 计算长期记忆到关联人物的圆周均值角度；多人共享放中线，孤立放外弧
  const connected = [];
  const isolated = [];
  const angleGroups = new Map();

  for (let i = 0; i < longTerm.length; i += 1) {
    const idx = longTerm[i];
    const incident = graph.incidentEdgesByIndex[idx] || [];
    const linkedHubs = [];
    for (let j = 0; j < incident.length; j += 1) {
      const edge = graph.edges[incident[j]];
      const other = edge.fromIndex === idx ? edge.toIndex : edge.fromIndex;
      if (hubSet.has(other)) linkedHubs.push(other);
    }

    if (linkedHubs.length > 0) {
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < linkedHubs.length; k += 1) {
        const ang = hubAngles.get(linkedHubs[k]) ?? 0;
        sx += Math.cos(ang);
        sy += Math.sin(ang);
      }
      const meanAngle = Math.atan2(sy, sx);
      const bucketKey = linkedHubs.length === 1
        ? `hub:${linkedHubs[0]}`
        : `mix:${Math.round(((meanAngle + Math.PI) / (Math.PI * 2)) * 24)}`;
      const usedScore = graph.nodes[idx].usageState === 'used' ? 1 : 0;
      connected.push({ idx, meanAngle, bucketKey, usedScore, linkedCount: linkedHubs.length });
      if (!angleGroups.has(bucketKey)) angleGroups.set(bucketKey, []);
      angleGroups.get(bucketKey).push(idx);
    } else {
      isolated.push(idx);
    }
  }

  const baseOuter = Math.max(
    hubs.length > 0 ? innerRadius + 105 : 95,
    185 + Math.sqrt(Math.max(1, longTerm.length)) * 24,
  );

  // 按扇区键分组并在关联角度周围展开弧形簇：已用记忆在较近内轨，未用记忆在外轨
  connected.sort((a, b) => {
    if (a.bucketKey !== b.bucketKey) return a.bucketKey.localeCompare(b.bucketKey);
    if (b.usedScore !== a.usedScore) return b.usedScore - a.usedScore;
    const hb = graph.nodes[b.idx].hitsUsed ?? -1;
    const ha = graph.nodes[a.idx].hitsUsed ?? -1;
    if (hb !== ha) return hb - ha;
    return graph.nodes[a.idx].id.localeCompare(graph.nodes[b.idx].id);
  });

  const groupCursor = new Map();
  for (let i = 0; i < connected.length; i += 1) {
    const item = connected[i];
    const groupSize = angleGroups.get(item.bucketKey).length;
    const pos = groupCursor.get(item.bucketKey) || 0;
    groupCursor.set(item.bucketKey, pos + 1);

    const spreadAngle = groupSize <= 1
      ? 0
      : Math.min(Math.PI * 0.52, (groupSize - 1) * 0.17);
    const offsetAngle = groupSize <= 1
      ? 0
      : ((pos / (groupSize - 1)) - 0.5) * spreadAngle;
    const ang = item.meanAngle + offsetAngle;
    const isUsed = item.usedScore > 0;
    const band = pos % 2;
    const radius = item.linkedCount >= 2
      ? baseOuter * (isUsed ? 0.78 : 0.90) + band * 34
      : baseOuter * (isUsed ? 0.86 : 1.04) + band * 44;

    const jitter = ((hashString(graph.nodes[item.idx].id) & 0xff) / 255 - 0.5) * 14;
    const px = Math.cos(ang) * (radius + jitter);
    const py = Math.sin(ang) * (radius + jitter);
    xs[item.idx] = px;
    ys[item.idx] = py;
    anchorX[item.idx] = px;
    anchorY[item.idx] = py;
  }

  // 孤立长期记忆排布于底部外弧
  isolated.sort((a, b) => {
    const hb = graph.nodes[b].hitsUsed ?? -1;
    const ha = graph.nodes[a].hitsUsed ?? -1;
    if (hb !== ha) return hb - ha;
    return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
  });
  for (let i = 0; i < isolated.length; i += 1) {
    const idx = isolated[i];
    const frac = isolated.length === 1 ? 0.5 : i / (isolated.length - 1);
    const ang = Math.PI * 0.18 + frac * Math.PI * 0.64;
    const r = baseOuter + 82 + (i % 2) * 38;
    const px = Math.cos(ang) * r;
    const py = Math.sin(ang) * r;
    xs[idx] = px;
    ys[idx] = py;
    anchorX[idx] = px;
    anchorY[idx] = py;
  }

  const sectors = [];
  if (longTerm.length > 0 || hubs.length > 0) {
    sectors.push({
      scopeKey: '长期记忆',
      label: hubs.length > 0 ? '人物关系与长期记忆' : '长期记忆',
      x: 0,
      y: 0,
      radius: Math.max(140, baseOuter + (isolated.length > 0 ? 115 : 42)),
      count: hubs.length + longTerm.length,
    });
  }

  // 当日回顾专属左上星区（视觉隔离，避免与长期记忆混在一起）
  if (daily.length > 0) {
    daily.sort((a, b) => (graph.nodes[b].createdAt ?? -1) - (graph.nodes[a].createdAt ?? -1));
    const dx = -baseOuter - 148;
    const dy = -Math.max(120, baseOuter * 0.42);
    const spacingY = 74;
    for (let i = 0; i < daily.length; i += 1) {
      const idx = daily[i];
      const offsetY = (i - (daily.length - 1) * 0.5) * spacingY;
      const px = dx + (i % 2 === 1 ? -18 : 14);
      const py = dy + offsetY;
      xs[idx] = px;
      ys[idx] = py;
      anchorX[idx] = px;
      anchorY[idx] = py;
      locked[idx] = 1;
    }
    sectors.push({
      scopeKey: '当天记忆',
      label: '当日 / 近期回顾',
      x: dx,
      y: dy,
      radius: Math.max(76, daily.length * 42 + 24),
      count: daily.length,
    });
  }

  // 未完事项专属右上星区
  if (loops.length > 0) {
    loops.sort((a, b) => (graph.nodes[b].createdAt ?? -1) - (graph.nodes[a].createdAt ?? -1));
    const lx = baseOuter + 148;
    const ly = -Math.max(120, baseOuter * 0.42);
    const spacingY = 74;
    for (let i = 0; i < loops.length; i += 1) {
      const idx = loops[i];
      const offsetY = (i - (loops.length - 1) * 0.5) * spacingY;
      const px = lx + (i % 2 === 1 ? 18 : -14);
      const py = ly + offsetY;
      xs[idx] = px;
      ys[idx] = py;
      anchorX[idx] = px;
      anchorY[idx] = py;
      locked[idx] = 1;
    }
    sectors.push({
      scopeKey: '未完事项',
      label: '未完事项',
      x: lx,
      y: ly,
      radius: Math.max(76, loops.length * 42 + 24),
      count: loops.length,
    });
  }

  // 轻量防重叠推离 + 弹簧拉顺（保持确定性）
  const iterations = 18;
  const minDist = n <= 60 ? 58 : n <= 140 ? 44 : 34;
  const dxArr = new Float32Array(n);
  const dyArr = new Float32Array(n);
  const edges = graph.edges;

  for (let iter = 0; iter < iterations; iter += 1) {
    dxArr.fill(0);
    dyArr.fill(0);

    // 锚点微弱回归保持结构
    for (let i = 0; i < n; i += 1) {
      if (locked[i]) continue;
      dxArr[i] += (anchorX[i] - xs[i]) * 0.2;
      dyArr[i] += (anchorY[i] - ys[i]) * 0.2;
    }

    // 边弹簧让记忆轻微靠拢关联人物
    for (let i = 0; i < edges.length; i += 1) {
      const e = edges[i];
      const a = e.fromIndex;
      const b = e.toIndex;
      const vx = xs[b] - xs[a];
      const vy = ys[b] - ys[a];
      const k = 0.025;
      if (!locked[a]) { dxArr[a] += vx * k; dyArr[a] += vy * k; }
      if (!locked[b]) { dxArr[b] -= vx * k; dyArr[b] -= vy * k; }
    }

    // 确定性最小间距斥力（n <= 240 时 O(n^2) 仅 ~2.8 万次，耗时 < 2ms）
    if (n <= 240) {
      const minDist2 = minDist * minDist;
      for (let i = 0; i < n; i += 1) {
        if (locked[i]) continue;
        for (let j = i + 1; j < n; j += 1) {
          if (locked[j]) continue;
          let rx = xs[i] - xs[j];
          let ry = ys[i] - ys[j];
          const d2 = rx * rx + ry * ry;
          if (d2 >= minDist2) continue;
          if (d2 < 0.01) {
            const ang = ((i * 7 + j * 13) * GOLDEN_ANGLE);
            rx = Math.cos(ang);
            ry = Math.sin(ang);
          } else {
            const d = Math.sqrt(d2);
            rx /= d;
            ry /= d;
          }
          const overlap = (minDist - Math.sqrt(Math.max(0.01, d2))) * 0.42;
          dxArr[i] += rx * overlap;
          dyArr[i] += ry * overlap;
          dxArr[j] -= rx * overlap;
          dyArr[j] -= ry * overlap;
        }
      }
    }

    const damping = 0.85 * (1 - iter / (iterations + 6));
    for (let i = 0; i < n; i += 1) {
      if (locked[i]) continue;
      let sx = dxArr[i] * damping;
      let sy = dyArr[i] * damping;
      const mag = Math.hypot(sx, sy);
      if (mag > 26) {
        const s = 26 / mag;
        sx *= s;
        sy *= s;
      }
      xs[i] += sx;
      ys[i] += sy;
    }
  }

  return {
    xs,
    ys,
    bounds: computeBounds(xs, ys, 72, 0.09),
    sectors,
    iterations,
    layoutMs: nowMs() - start,
  };
}

/**
 * 确定性银河星域布局 + O(N + E) 局部弹簧/密度松弛。
 * - 极小图（n <= 6）：均衡星座环；
 * - 单群语义小图（7 <= n <= 320，含匿名枢纽或单群域）：人物中心 + 当日回顾/未完事项分区；
 * - 大图 / 多域抽象图：多星域 Vogel 黄金角螺旋 + 网格密度斥力（5000 节点 / 10000 边快速稳定收敛）。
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

  if (n <= 6) {
    const xs = new Float32Array(n);
    const ys = new Float32Array(n);
    const ringRadius = n === 1 ? 0 : Math.max(118, n * 38);
    const ordered = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const degDiff = (graph.degree[b] || 0) - (graph.degree[a] || 0);
      if (degDiff !== 0) return degDiff;
      return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
    });
    for (let k = 0; k < n; k += 1) {
      const idx = ordered[k];
      const ang = (k / n) * Math.PI * 2 - Math.PI / 2;
      xs[idx] = Math.cos(ang) * ringRadius;
      ys[idx] = Math.sin(ang) * ringRadius;
    }
    const sectors = [];
    if (graph.scopes.length <= 1) {
      const label = graph.scopes[0] || '当前群';
      sectors.push({
        scopeKey: label,
        label,
        x: 0,
        y: 0,
        radius: ringRadius + 52,
        count: n,
      });
    }
    const pad = 82;
    const minX = -ringRadius - pad;
    const maxX = ringRadius + pad;
    const minY = -ringRadius - pad;
    const maxY = ringRadius + pad;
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
      iterations: 0,
      layoutMs: nowMs() - start,
    };
  }

  if (shouldUseGroupHubLayout(graph)) {
    return resolveGroupHubLayout(graph, start);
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
  const isSmallGraph = n <= 120;
  const worldScale = isSmallGraph ? Math.max(240, Math.sqrt(n) * 48) : Math.max(260, Math.sqrt(n) * 32);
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
    const sectorRadius = isSmallGraph
      ? Math.max(150, Math.sqrt(indices.length) * 34)
      : Math.max(76, Math.sqrt(indices.length) * 19.5);

    sectors.push({
      scopeKey: key,
      label: key === '__unknown__' ? '未知域' : key,
      x: cx,
      y: cy,
      radius: sectorRadius,
      count: indices.length,
    });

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
        const degDiff = (graph.degree[b] || 0) - (graph.degree[a] || 0);
        if (degDiff !== 0) return degDiff;
        return na.id.localeCompare(nb.id);
      });

      const subAngle = subCount === 1
        ? 0
        : (k / subCount) * Math.PI * 2 + ((hashString(`${key}:${sortedKinds[k]}`) % 100) / 100) * 0.25;
      const subOffset = subCount === 1 ? 0 : sectorRadius * 0.42;
      const scx = cx + Math.cos(subAngle) * subOffset;
      const scy = cy + Math.sin(subAngle) * subOffset;
      const spreadBase = Math.max(
        isSmallGraph ? 28 : 15,
        sectorRadius * (subCount === 1 ? 0.92 : 0.56) / Math.sqrt(Math.max(1, bucket.length)),
      );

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
  const iterations = n > 800 ? 6 : isSmallGraph ? 24 : 16;
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  const cellSize = isSmallGraph
    ? 68
    : Math.max(36, Math.min(92, worldScale / Math.max(12, Math.sqrt(n) * 0.55)));
  const invCell = 1 / cellSize;

  const tableSize = 1 << Math.min(14, Math.max(9, Math.ceil(Math.log2(Math.max(64, n * 2)))));
  const tableMask = tableSize - 1;
  const bucketX = new Float32Array(tableSize);
  const bucketY = new Float32Array(tableSize);
  const bucketCount = new Uint16Array(tableSize);

  const springStrength = n > 800 ? 0.065 : isSmallGraph ? 0.055 : 0.095;
  const anchorPull = n > 800 ? 0.24 : isSmallGraph ? 0.22 : 0.16;
  const repelStrength = n > 800 ? 0.16 : isSmallGraph ? 0.34 : 0.24;
  const maxStep = cellSize * 0.42;

  const edges = graph.edges;

  for (let iter = 0; iter < iterations; iter += 1) {
    dx.fill(0);
    dy.fill(0);
    bucketX.fill(0);
    bucketY.fill(0);
    bucketCount.fill(0);

    for (let i = 0; i < n; i += 1) {
      const gx = Math.floor(xs[i] * invCell);
      const gy = Math.floor(ys[i] * invCell);
      const slot = (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) & tableMask;
      bucketX[slot] += xs[i];
      bucketY[slot] += ys[i];
      bucketCount[slot] += 1;
    }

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

  return {
    xs,
    ys,
    bounds: computeBounds(xs, ys, 48, 0.06),
    sectors,
    iterations,
    layoutMs: nowMs() - start,
  };
}
