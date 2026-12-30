import {
  ALL_SCOPES_KEY,
  DAY_MS,
  UTC8_OFFSET_MS,
  VALID_KINDS,
  formatDateRangeHalfOpen,
  parseDateKeyEnd,
  parseDateKeyEndExclusive,
  parseDateKeyStart,
} from './constants.mjs';

export const TIMELINE_NOTE = '按现有记录回看（按当前版本入库时间）；不含历史版本，不模拟已删除记忆、历史关系强度或历史使用热度。节点亮度与使用次数来自当前统计。';

export function createInitialFilterState() {
  return {
    search: '',
    kinds: new Set([...VALID_KINDS, 'unknown']),
    scope: ALL_SCOPES_KEY,
    category: 'all',
    usedOnly: false,
    personOnly: false,
    sortBy: 'default',
    displayMetric: 'hitsUsed',
    dateFrom: '',
    dateTo: '',
    includeUnknownDate: false,
    timelineMaxAt: null,
    timelineCutoffExclusive: null,
    lodMode: 'auto',
    selectedId: null,
    hoveredId: null,
    activeListIndex: -1,
  };
}

/**
 * 筛选条件变更时清空详情与高亮选中状态。
 */
export function clearSelectionState(filterState) {
  filterState.selectedId = null;
  filterState.activeListIndex = -1;
}

/**
 * 校验筛选后的选中节点是否仍可见；不可见时清空。
 */
export function reconcileSelectionAfterFilter(prevSelectedId, visibleIdSet) {
  if (prevSelectedId == null) return { selectedId: null, cleared: false };
  if (visibleIdSet && visibleIdSet.has(prevSelectedId)) {
    return { selectedId: prevSelectedId, cleared: false };
  }
  return { selectedId: null, cleared: true };
}

/**
 * 跨快照 update 时的选中状态校验：
 * 匿名无日期成员编号仅在单次快照内有效，绝不跨快照合并或保留选中。
 */
export function reconcileSelectionAfterUpdate(prevSelectedNode, visibleIdSet) {
  if (!prevSelectedNode || prevSelectedNode.id == null) {
    return { selectedId: null, cleared: false, reason: null };
  }
  if (prevSelectedNode.isDatelessMember) {
    return { selectedId: null, cleared: true, reason: 'anonymous-member-isolated' };
  }
  if (visibleIdSet && visibleIdSet.has(prevSelectedNode.id)) {
    return { selectedId: prevSelectedNode.id, cleared: false, reason: null };
  }
  return { selectedId: null, cleared: true, reason: 'missing-in-next-snapshot' };
}

function passesNonTimeFilters(node, query, kinds, scope, personOnly, category = 'all', usedOnly = false) {
  if (personOnly && node.kind !== 'person') return false;
  if (category && category !== 'all' && node.category !== category) return false;
  if (usedOnly && !(node.hitsUsed !== null && node.hitsUsed > 0) && !(node.toolUsed !== null && node.toolUsed > 0)) {
    return false;
  }
  if (kinds && !kinds.has(node.kind)) return false;
  if (scope !== ALL_SCOPES_KEY && node.scopeKey !== scope) return false;
  if (query.length > 0 && !node.searchBlob.includes(query)) return false;
  return true;
}

/**
 * 计算不含日期/时间轴条件的基础可见掩码（用于时间轴分桶与阶段对比基线）。
 */
export function computeBaseVisibleMask(graph, filterState) {
  const n = graph?.nodes?.length ?? 0;
  const mask = new Uint8Array(n);
  if (n === 0) return mask;
  const query = typeof filterState.search === 'string'
    ? filterState.search.trim().toLowerCase()
    : '';
  const kinds = filterState.kinds instanceof Set ? filterState.kinds : null;
  const scope = typeof filterState.scope === 'string' ? filterState.scope : ALL_SCOPES_KEY;
  const personOnly = Boolean(filterState.personOnly);
  const category = typeof filterState.category === 'string' ? filterState.category : 'all';
  const usedOnly = Boolean(filterState.usedOnly);

  for (let i = 0; i < n; i += 1) {
    if (passesNonTimeFilters(graph.nodes[i], query, kinds, scope, personOnly, category, usedOnly)) {
      mask[i] = 1;
    }
  }
  return mask;
}

/**
 * 应用搜索、类型、匿名来源域、仅看人物、UTC+8 创建日期范围与时间轴截止。
 * - 时间区间支持左闭右开 timelineCutoffExclusive（createdAt < cutoff）；同时兼容 timelineMaxAt。
 * - 启用时间筛选时，匿名无日期成员按“已出现的有日期邻居”动态决定是否展示。
 * - 仅当边的两端节点都可见时，该有效边才会进入 visibleEdgeIndices。
 */
export function applyFilters(graph, filterState) {
  const n = graph?.nodes?.length ?? 0;
  const visibleMask = new Uint8Array(n);
  const visibleIndices = [];
  const visibleIdSet = new Set();

  if (n === 0) {
    return {
      visibleIndices,
      visibleMask,
      visibleIdSet,
      visibleEdgeIndices: [],
      visibleDegree: new Uint32Array(0),
      maxVisibleDegree: 0,
      dateRangeActive: false,
      timelineActive: false,
    };
  }

  const query = typeof filterState.search === 'string'
    ? filterState.search.trim().toLowerCase()
    : '';
  const kinds = filterState.kinds instanceof Set ? filterState.kinds : null;
  const scope = typeof filterState.scope === 'string' ? filterState.scope : ALL_SCOPES_KEY;
  const personOnly = Boolean(filterState.personOnly);
  const category = typeof filterState.category === 'string' ? filterState.category : 'all';
  const usedOnly = Boolean(filterState.usedOnly);

  const fromMs = parseDateKeyStart(filterState.dateFrom);
  const toExclusiveMs = parseDateKeyEndExclusive(filterState.dateTo);
  const toInclusiveCompat = parseDateKeyEnd(filterState.dateTo);
  const dateRangeActive = fromMs !== null || toExclusiveMs !== null;
  let effectiveFrom = fromMs;
  let effectiveToExclusive = toExclusiveMs;
  if (fromMs !== null && toInclusiveCompat !== null && fromMs > toInclusiveCompat) {
    effectiveFrom = parseDateKeyStart(filterState.dateTo);
    effectiveToExclusive = parseDateKeyEndExclusive(filterState.dateFrom);
  }

  const timelineCutoffExclusive = (
    typeof filterState.timelineCutoffExclusive === 'number'
    && Number.isFinite(filterState.timelineCutoffExclusive)
  ) ? filterState.timelineCutoffExclusive : null;
  const timelineMaxAt = (
    typeof filterState.timelineMaxAt === 'number'
    && Number.isFinite(filterState.timelineMaxAt)
  ) ? filterState.timelineMaxAt : null;

  const timelineActive = timelineCutoffExclusive !== null || timelineMaxAt !== null;
  const requireDateMatch = dateRangeActive || timelineActive;
  const includeUnknownDate = Boolean(filterState.includeUnknownDate);

  const datelessCandidates = [];

  for (let i = 0; i < n; i += 1) {
    const node = graph.nodes[i];
    if (!passesNonTimeFilters(node, query, kinds, scope, personOnly, category, usedOnly)) continue;

    if (requireDateMatch) {
      if (node.createdAt === null) {
        if (node.isDatelessMember) {
          datelessCandidates.push(i);
          continue;
        }
        if (!includeUnknownDate) continue;
      } else {
        if (effectiveFrom !== null && node.createdAt < effectiveFrom) continue;
        if (effectiveToExclusive !== null && node.createdAt >= effectiveToExclusive) continue;
        if (timelineCutoffExclusive !== null && node.createdAt >= timelineCutoffExclusive) continue;
        if (timelineMaxAt !== null && node.createdAt > timelineMaxAt) continue;
      }
    }

    visibleMask[i] = 1;
    visibleIndices.push(i);
    visibleIdSet.add(node.id);
  }

  // 匿名无日期成员：按已出现的有日期可见邻居决定是否展示
  if (requireDateMatch && datelessCandidates.length > 0) {
    const edges = graph.edges;
    for (let k = 0; k < datelessCandidates.length; k += 1) {
      const idx = datelessCandidates[k];
      const incident = graph.incidentEdgesByIndex[idx] || [];
      let hasVisibleDatedNeighbor = false;
      for (let j = 0; j < incident.length; j += 1) {
        const edge = edges[incident[j]];
        const otherIndex = edge.fromIndex === idx ? edge.toIndex : edge.fromIndex;
        if (visibleMask[otherIndex] === 1 && graph.nodes[otherIndex].createdAt !== null) {
          hasVisibleDatedNeighbor = true;
          break;
        }
      }
      if (hasVisibleDatedNeighbor) {
        visibleMask[idx] = 1;
        visibleIndices.push(idx);
        visibleIdSet.add(graph.nodes[idx].id);
      }
    }
  }

  const visibleEdgeIndices = [];
  const visibleDegree = new Uint32Array(n);
  const edges = graph.edges;
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    if (visibleMask[edge.fromIndex] === 1 && visibleMask[edge.toIndex] === 1) {
      visibleEdgeIndices.push(i);
      visibleDegree[edge.fromIndex] += 1;
      visibleDegree[edge.toIndex] += 1;
    }
  }

  let maxVisibleDegree = 0;
  for (let i = 0; i < visibleIndices.length; i += 1) {
    const d = visibleDegree[visibleIndices[i]];
    if (d > maxVisibleDegree) maxVisibleDegree = d;
  }

  const sortBy = filterState.sortBy || 'default';
  if (sortBy === 'degree') {
    visibleIndices.sort((a, b) => {
      const dd = visibleDegree[b] - visibleDegree[a];
      if (dd !== 0) return dd;
      return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
    });
  } else if (sortBy === 'hitsUsed') {
    visibleIndices.sort((a, b) => {
      const ha = graph.nodes[a].hitsUsed ?? -1;
      const hb = graph.nodes[b].hitsUsed ?? -1;
      if (hb !== ha) return hb - ha;
      return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
    });
  } else if (sortBy === 'createdAt') {
    visibleIndices.sort((a, b) => {
      const ta = graph.nodes[a].createdAt ?? -1;
      const tb = graph.nodes[b].createdAt ?? -1;
      if (tb !== ta) return tb - ta;
      return graph.nodes[a].id.localeCompare(graph.nodes[b].id);
    });
  }

  return {
    visibleIndices,
    visibleMask,
    visibleIdSet,
    visibleEdgeIndices,
    visibleDegree,
    maxVisibleDegree,
    dateRangeActive,
    timelineActive,
  };
}

/**
 * 计算选中节点的直接一跳邻居与可见关联边（严格不推断间接关系）。
 */
export function getSelectionFocus(graph, visibleIdSet, selectedId) {
  if (!selectedId || !visibleIdSet || !visibleIdSet.has(selectedId)) {
    return null;
  }
  const node = graph.nodeById.get(selectedId);
  if (!node) return null;

  const incident = graph.incidentEdgesByIndex[node.index] || [];
  const neighborIdSet = new Set();
  const neighborIndexSet = new Set();
  const edgeIndexSet = new Set();
  const neighborKindCounts = {};
  const relations = [];
  const personNeighbors = [];
  const memoryNeighbors = [];
  const seenNeighbors = new Set();
  let usedNeighborCount = 0;

  for (let i = 0; i < incident.length; i += 1) {
    const edgeIndex = incident[i];
    const edge = graph.edges[edgeIndex];
    const isOutgoing = edge.fromIndex === node.index;
    const otherIndex = isOutgoing ? edge.toIndex : edge.fromIndex;
    const other = graph.nodes[otherIndex];
    if (!other || !visibleIdSet.has(other.id)) continue;

    if (!neighborIdSet.has(other.id)) {
      neighborKindCounts[other.kind] = (neighborKindCounts[other.kind] || 0) + 1;
      if (other.usageState === 'used') usedNeighborCount += 1;
    }
    neighborIdSet.add(other.id);
    neighborIndexSet.add(otherIndex);
    edgeIndexSet.add(edgeIndex);
    const rel = {
      edgeIndex,
      direction: isOutgoing ? 'out' : 'in',
      neighbor: other,
      kind: edge.kind,
      strength: edge.strength,
    };
    relations.push(rel);
    if (!seenNeighbors.has(other.id)) {
      seenNeighbors.add(other.id);
      if (other.category === 'person_hub') personNeighbors.push(rel);
      else memoryNeighbors.push(rel);
    }
  }

  relations.sort((a, b) => {
    const sa = a.strength ?? -1;
    const sb = b.strength ?? -1;
    if (sb !== sa) return sb - sa;
    return a.neighbor.id.localeCompare(b.neighbor.id);
  });

  return {
    node,
    neighborIdSet,
    neighborIndexSet,
    edgeIndexSet,
    neighborKindCounts,
    personNeighbors,
    memoryNeighbors,
    usedNeighborCount,
    relations,
  };
}

function toUtc8DayStart(ms) {
  const shifted = ms + UTC8_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - UTC8_OFFSET_MS;
}

/**
 * 基于当前可见节点与有效边构建左闭右开 [startAt, endExclusive) 时间轴分桶。
 * 计算每桶新增有日期节点、首次现身匿名成员、以及截至 endExclusive 的有效边增量。
 */
export function buildTimelineBuckets(graph, bucketCount = 24, baseVisibleMask = null) {
  const nodes = graph?.nodes ?? [];
  const edges = graph?.edges ?? [];
  const count = Math.max(1, Math.floor(bucketCount));
  let minAt = Infinity;
  let maxAt = -Infinity;
  let knownCount = 0;
  let unknownCount = 0;
  let datelessMemberCount = 0;

  for (let i = 0; i < nodes.length; i += 1) {
    if (baseVisibleMask && baseVisibleMask[i] !== 1) continue;
    const node = nodes[i];
    if (node.createdAt === null) {
      unknownCount += 1;
      if (node.isDatelessMember) datelessMemberCount += 1;
    } else {
      knownCount += 1;
      if (node.createdAt < minAt) minAt = node.createdAt;
      if (node.createdAt > maxAt) maxAt = node.createdAt;
    }
  }

  if (knownCount === 0) {
    return {
      minAt: null,
      maxAt: null,
      endExclusiveMax: null,
      knownCount: 0,
      unknownCount,
      datelessMemberCount,
      maxBucketAdded: 0,
      buckets: [],
    };
  }

  const minDay = toUtc8DayStart(minAt);
  const maxDay = toUtc8DayStart(maxAt);
  const dayCount = Math.round((maxDay - minDay) / DAY_MS) + 1;
  const endExclusiveMax = maxAt + 1;
  let buckets = [];

  if (dayCount >= 2 && dayCount <= count) {
    // 跨度不超过桶数时按北京时间自然日对齐，左闭右开 [当日00:00, 次日00:00)
    buckets = Array.from({ length: dayCount }, (_, idx) => {
      const startAt = minDay + idx * DAY_MS;
      const endExclusive = startAt + DAY_MS;
      return {
        index: idx,
        startAt,
        endAt: endExclusive - 1,
        endExclusive,
        added: 0,
        addedNodes: 0,
        addedMembers: 0,
        addedEdges: 0,
        cumulative: 0,
        cumulativeMembers: 0,
        cumulativeVisibleNodes: 0,
        cumulativeEdges: 0,
      };
    });
  } else {
    const span = Math.max(1, endExclusiveMax - minAt);
    buckets = Array.from({ length: count }, (_, idx) => {
      const startAt = minAt + Math.floor((idx / count) * span);
      const endExclusive = idx === count - 1
        ? endExclusiveMax
        : minAt + Math.floor(((idx + 1) / count) * span);
      return {
        index: idx,
        startAt,
        endAt: Math.max(startAt, endExclusive - 1),
        endExclusive,
        added: 0,
        addedNodes: 0,
        addedMembers: 0,
        addedEdges: 0,
        cumulative: 0,
        cumulativeMembers: 0,
        cumulativeVisibleNodes: 0,
        cumulativeEdges: 0,
      };
    });
  }

  const nodeBucket = new Int32Array(nodes.length).fill(-1);
  const memberFirstBucket = new Int32Array(nodes.length).fill(buckets.length);

  for (let i = 0; i < nodes.length; i += 1) {
    if (baseVisibleMask && baseVisibleMask[i] !== 1) continue;
    const t = nodes[i].createdAt;
    if (t === null) continue;
    let bIdx = buckets.length - 1;
    for (let b = 0; b < buckets.length; b += 1) {
      if (t >= buckets[b].startAt && t < buckets[b].endExclusive) {
        bIdx = b;
        break;
      }
    }
    nodeBucket[i] = bIdx;
    buckets[bIdx].added += 1;
    buckets[bIdx].addedNodes += 1;
  }

  // 计算每个匿名成员首次被有日期邻居带出的分桶下标
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (baseVisibleMask && (baseVisibleMask[e.fromIndex] !== 1 || baseVisibleMask[e.toIndex] !== 1)) {
      continue;
    }
    const na = nodes[e.fromIndex];
    const nb = nodes[e.toIndex];
    if (na.isDatelessMember && nb.createdAt !== null && nodeBucket[e.toIndex] >= 0) {
      if (nodeBucket[e.toIndex] < memberFirstBucket[e.fromIndex]) {
        memberFirstBucket[e.fromIndex] = nodeBucket[e.toIndex];
      }
    }
    if (nb.isDatelessMember && na.createdAt !== null && nodeBucket[e.fromIndex] >= 0) {
      if (nodeBucket[e.fromIndex] < memberFirstBucket[e.toIndex]) {
        memberFirstBucket[e.toIndex] = nodeBucket[e.fromIndex];
      }
    }
  }

  for (let i = 0; i < nodes.length; i += 1) {
    if (baseVisibleMask && baseVisibleMask[i] !== 1) continue;
    if (nodes[i].isDatelessMember && memberFirstBucket[i] < buckets.length) {
      buckets[memberFirstBucket[i]].addedMembers += 1;
    }
  }

  // 计算每条有效边首次两端均可见的分桶下标（仅针对当前已存在的记录和边）
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (baseVisibleMask && (baseVisibleMask[e.fromIndex] !== 1 || baseVisibleMask[e.toIndex] !== 1)) {
      continue;
    }
    const na = nodes[e.fromIndex];
    const nb = nodes[e.toIndex];
    const ba = na.createdAt !== null
      ? nodeBucket[e.fromIndex]
      : (na.isDatelessMember ? memberFirstBucket[e.fromIndex] : -1);
    const bb = nb.createdAt !== null
      ? nodeBucket[e.toIndex]
      : (nb.isDatelessMember ? memberFirstBucket[e.toIndex] : -1);
    if (ba < 0 || bb < 0 || ba >= buckets.length || bb >= buckets.length) continue;
    const appear = Math.max(ba, bb);
    buckets[appear].addedEdges += 1;
  }

  let runNodes = 0;
  let runMembers = 0;
  let runEdges = 0;
  let maxBucketAdded = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    runNodes += buckets[i].addedNodes;
    runMembers += buckets[i].addedMembers;
    runEdges += buckets[i].addedEdges;
    buckets[i].cumulative = runNodes;
    buckets[i].cumulativeMembers = runMembers;
    buckets[i].cumulativeVisibleNodes = runNodes + runMembers;
    buckets[i].cumulativeEdges = runEdges;
    if (buckets[i].added > maxBucketAdded) maxBucketAdded = buckets[i].added;
  }

  return {
    minAt,
    maxAt,
    endExclusiveMax: buckets[buckets.length - 1].endExclusive,
    knownCount,
    unknownCount,
    datelessMemberCount,
    maxBucketAdded,
    buckets,
  };
}

/**
 * 阶段对比（仅在数据足够时开放，不模拟历史删除/关系强度/历史热度）。
 * 门槛：至少 6 条有日期可见节点，且至少跨 2 个不同北京时间自然日，拆分后两阶段均非空。
 */
export function computeStageComparison(graph, baseVisibleMask = null) {
  const nodes = graph?.nodes ?? [];
  const edges = graph?.edges ?? [];
  const datedTimes = [];
  const daySet = new Set();

  for (let i = 0; i < nodes.length; i += 1) {
    if (baseVisibleMask && baseVisibleMask[i] !== 1) continue;
    const t = nodes[i].createdAt;
    if (t === null) continue;
    datedTimes.push(t);
    daySet.add(toUtc8DayStart(t));
  }

  const datedCount = datedTimes.length;
  const distinctDays = daySet.size;

  if (datedCount < 6) {
    return {
      available: false,
      reason: `有日期记录仅 ${datedCount} 条（需至少 6 条），暂不展示阶段对比。`,
      datedCount,
      distinctDays,
    };
  }

  if (distinctDays < 2) {
    return {
      available: false,
      reason: '有日期记录仅集中在 1 个北京自然日内，不足以划分前后阶段。',
      datedCount,
      distinctDays,
    };
  }

  const sortedDays = Array.from(daySet).sort((a, b) => a - b);
  const splitDayIdx = Math.floor(sortedDays.length / 2);
  const stage1Start = sortedDays[0];
  const splitAt = sortedDays[splitDayIdx];
  const stage2EndExclusive = sortedDays[sortedDays.length - 1] + DAY_MS;

  let s1Nodes = 0;
  let s2Nodes = 0;
  const nodeStage = new Int8Array(nodes.length);

  for (let i = 0; i < nodes.length; i += 1) {
    if (baseVisibleMask && baseVisibleMask[i] !== 1) continue;
    const t = nodes[i].createdAt;
    if (t === null) continue;
    if (t >= stage1Start && t < splitAt) {
      s1Nodes += 1;
      nodeStage[i] = 1;
    } else if (t >= splitAt && t < stage2EndExclusive) {
      s2Nodes += 1;
      nodeStage[i] = 2;
    }
  }

  if (s1Nodes === 0 || s2Nodes === 0) {
    return {
      available: false,
      reason: '按日期拆分后其中一阶段无可见记录，暂不展示阶段对比。',
      datedCount,
      distinctDays,
    };
  }

  const memberStage = new Int8Array(nodes.length);
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (baseVisibleMask && (baseVisibleMask[e.fromIndex] !== 1 || baseVisibleMask[e.toIndex] !== 1)) {
      continue;
    }
    const na = nodes[e.fromIndex];
    const nb = nodes[e.toIndex];
    if (na.isDatelessMember && nodeStage[e.toIndex] > 0) {
      if (memberStage[e.fromIndex] === 0 || nodeStage[e.toIndex] < memberStage[e.fromIndex]) {
        memberStage[e.fromIndex] = nodeStage[e.toIndex];
      }
    }
    if (nb.isDatelessMember && nodeStage[e.fromIndex] > 0) {
      if (memberStage[e.toIndex] === 0 || nodeStage[e.fromIndex] < memberStage[e.toIndex]) {
        memberStage[e.toIndex] = nodeStage[e.fromIndex];
      }
    }
  }

  let s1Members = 0;
  let s2Members = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    if (memberStage[i] === 1) s1Members += 1;
    else if (memberStage[i] === 2) s2Members += 1;
  }

  let s1Edges = 0;
  let s2Edges = 0;
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (baseVisibleMask && (baseVisibleMask[e.fromIndex] !== 1 || baseVisibleMask[e.toIndex] !== 1)) {
      continue;
    }
    const sa = nodes[e.fromIndex].createdAt !== null ? nodeStage[e.fromIndex] : memberStage[e.fromIndex];
    const sb = nodes[e.toIndex].createdAt !== null ? nodeStage[e.toIndex] : memberStage[e.toIndex];
    if (sa === 0 || sb === 0) continue;
    if (sa === 1 && sb === 1) s1Edges += 1;
    else s2Edges += 1;
  }

  return {
    available: true,
    datedCount,
    distinctDays,
    note: '按现有记录回看（左闭右开北京时段），不模拟已删除记忆或历史热度。',
    stage1: {
      startAt: stage1Start,
      endExclusive: splitAt,
      rangeLabel: formatDateRangeHalfOpen(stage1Start, splitAt),
      nodes: s1Nodes,
      members: s1Members,
      edges: s1Edges,
    },
    stage2: {
      startAt: splitAt,
      endExclusive: stage2EndExclusive,
      rangeLabel: formatDateRangeHalfOpen(splitAt, stage2EndExclusive),
      nodes: s2Nodes,
      members: s2Members,
      edges: s2Edges,
    },
    delta: {
      nodes: s2Nodes - s1Nodes,
      members: s2Members - s1Members,
      edges: s2Edges - s1Edges,
    },
  };
}

/**
 * 列表键盘导航边界计算。
 */
export function getNextListIndex(currentIndex, key, totalCount, pageSize = 10) {
  if (!Number.isInteger(totalCount) || totalCount <= 0) return -1;
  const maxIdx = totalCount - 1;
  const cur = Number.isInteger(currentIndex) ? currentIndex : -1;

  switch (key) {
    case 'ArrowDown':
      return cur < 0 ? 0 : Math.min(maxIdx, cur + 1);
    case 'ArrowUp':
      return cur < 0 ? maxIdx : Math.max(0, cur - 1);
    case 'Home':
      return 0;
    case 'End':
      return maxIdx;
    case 'PageDown':
      return cur < 0 ? 0 : Math.min(maxIdx, cur + Math.max(1, pageSize));
    case 'PageUp':
      return cur < 0 ? maxIdx : Math.max(0, cur - Math.max(1, pageSize));
    default:
      return cur;
  }
}
