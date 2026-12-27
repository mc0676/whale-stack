import {
  ALL_SCOPES_KEY,
  VALID_KINDS,
  parseDateKeyEnd,
  parseDateKeyStart,
} from './constants.mjs';

export const TIMELINE_NOTE = '时间轴按创建时间展示新增；缺少历史快照，节点亮度与使用次数均来自当前统计。';

export function createInitialFilterState() {
  return {
    search: '',
    kinds: new Set([...VALID_KINDS, 'unknown']),
    scope: ALL_SCOPES_KEY,
    dateFrom: '',
    dateTo: '',
    includeUnknownDate: false,
    timelineMaxAt: null,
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
 * 校验更新后或筛选后的选中节点是否仍可见；不可见时清空。
 */
export function reconcileSelectionAfterFilter(prevSelectedId, visibleIdSet) {
  if (prevSelectedId == null) return { selectedId: null, cleared: false };
  if (visibleIdSet && visibleIdSet.has(prevSelectedId)) {
    return { selectedId: prevSelectedId, cleared: false };
  }
  return { selectedId: null, cleared: true };
}

/**
 * 应用搜索、类型、匿名来源域、UTC+8 创建日期范围与时间轴截止。
 * 仅当边的两端节点都可见时，该有效边才会进入 visibleEdgeIndices。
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
      dateRangeActive: false,
      timelineActive: false,
    };
  }

  const query = typeof filterState.search === 'string'
    ? filterState.search.trim().toLowerCase()
    : '';
  const kinds = filterState.kinds instanceof Set ? filterState.kinds : null;
  const scope = typeof filterState.scope === 'string' ? filterState.scope : ALL_SCOPES_KEY;

  const fromMs = parseDateKeyStart(filterState.dateFrom);
  const toMs = parseDateKeyEnd(filterState.dateTo);
  const dateRangeActive = fromMs !== null || toMs !== null;
  const effectiveFrom = fromMs !== null && toMs !== null ? Math.min(fromMs, toMs) : fromMs;
  const effectiveTo = fromMs !== null && toMs !== null ? Math.max(fromMs, toMs) : toMs;

  const timelineMaxAt = typeof filterState.timelineMaxAt === 'number' && Number.isFinite(filterState.timelineMaxAt)
    ? filterState.timelineMaxAt
    : null;
  const timelineActive = timelineMaxAt !== null;
  const requireDateMatch = dateRangeActive || timelineActive;
  const includeUnknownDate = Boolean(filterState.includeUnknownDate);

  for (let i = 0; i < n; i += 1) {
    const node = graph.nodes[i];

    if (kinds && !kinds.has(node.kind)) continue;
    if (scope !== ALL_SCOPES_KEY && node.scopeKey !== scope) continue;
    if (query.length > 0 && !node.searchBlob.includes(query)) continue;

    if (requireDateMatch) {
      if (node.createdAt === null) {
        if (!includeUnknownDate) continue;
      } else {
        if (effectiveFrom !== null && node.createdAt < effectiveFrom) continue;
        if (effectiveTo !== null && node.createdAt > effectiveTo) continue;
        if (timelineMaxAt !== null && node.createdAt > timelineMaxAt) continue;
      }
    }

    visibleMask[i] = 1;
    visibleIndices.push(i);
    visibleIdSet.add(node.id);
  }

  const visibleEdgeIndices = [];
  const edges = graph.edges;
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    if (visibleMask[edge.fromIndex] === 1 && visibleMask[edge.toIndex] === 1) {
      visibleEdgeIndices.push(i);
    }
  }

  return {
    visibleIndices,
    visibleMask,
    visibleIdSet,
    visibleEdgeIndices,
    dateRangeActive,
    timelineActive,
  };
}

/**
 * 计算选中节点的直接邻居与可见关联边（严格不推断间接关系）。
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
  const relations = [];

  for (let i = 0; i < incident.length; i += 1) {
    const edgeIndex = incident[i];
    const edge = graph.edges[edgeIndex];
    const isOutgoing = edge.fromIndex === node.index;
    const otherIndex = isOutgoing ? edge.toIndex : edge.fromIndex;
    const other = graph.nodes[otherIndex];
    if (!other || !visibleIdSet.has(other.id)) continue;

    neighborIdSet.add(other.id);
    neighborIndexSet.add(otherIndex);
    edgeIndexSet.add(edgeIndex);
    relations.push({
      edgeIndex,
      direction: isOutgoing ? 'out' : 'in',
      neighbor: other,
      kind: edge.kind,
      strength: edge.strength,
    });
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
    relations,
  };
}

/**
 * 按节点创建时间构建时间轴新增分桶与累计数量。
 */
export function buildTimelineBuckets(graph, bucketCount = 24) {
  const nodes = graph?.nodes ?? [];
  const count = Math.max(1, Math.floor(bucketCount));
  let minAt = Infinity;
  let maxAt = -Infinity;
  let knownCount = 0;
  let unknownCount = 0;

  for (let i = 0; i < nodes.length; i += 1) {
    const t = nodes[i].createdAt;
    if (t === null) {
      unknownCount += 1;
    } else {
      knownCount += 1;
      if (t < minAt) minAt = t;
      if (t > maxAt) maxAt = t;
    }
  }

  if (knownCount === 0) {
    return {
      minAt: null,
      maxAt: null,
      knownCount: 0,
      unknownCount,
      maxBucketAdded: 0,
      buckets: [],
    };
  }

  const span = Math.max(1, maxAt - minAt);
  const buckets = Array.from({ length: count }, (_, idx) => {
    const startAt = minAt + (idx / count) * span;
    const endAt = idx === count - 1 ? maxAt : minAt + ((idx + 1) / count) * span;
    return {
      index: idx,
      startAt,
      endAt,
      added: 0,
      cumulative: 0,
    };
  });

  for (let i = 0; i < nodes.length; i += 1) {
    const t = nodes[i].createdAt;
    if (t === null) continue;
    const rawIdx = maxAt === minAt
      ? count - 1
      : Math.floor(((t - minAt) / span) * count);
    const idx = Math.min(count - 1, Math.max(0, rawIdx));
    buckets[idx].added += 1;
  }

  let running = 0;
  let maxBucketAdded = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    running += buckets[i].added;
    buckets[i].cumulative = running;
    if (buckets[i].added > maxBucketAdded) maxBucketAdded = buckets[i].added;
  }

  return {
    minAt,
    maxAt,
    knownCount,
    unknownCount,
    maxBucketAdded,
    buckets,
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
