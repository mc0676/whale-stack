import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY_MS, parseDateKeyEnd, parseDateKeyStart } from '../src/constants.mjs';
import { normalizeSnapshot } from '../src/data.mjs';
import {
  TIMELINE_NOTE,
  applyFilters,
  buildTimelineBuckets,
  clearSelectionState,
  createInitialFilterState,
  getNextListIndex,
  getSelectionFocus,
  reconcileSelectionAfterFilter,
} from '../src/state.mjs';

function makeFixture() {
  const d1 = parseDateKeyStart('2026-12-01') + 3600_000;
  const d2 = parseDateKeyStart('2026-12-05') + 3600_000;
  const d3 = parseDateKeyStart('2026-12-10') + 3600_000;

  return normalizeSnapshot({
    version: 1,
    asOf: d3 + DAY_MS,
    nodes: [
      { id: 'N1', kind: 'person', label: '节点甲', scope: 'scope-1', createdAt: d1, hitsUsed: 8, summary: 'alpha keyword' },
      { id: 'N2', kind: 'event', label: '节点乙', scope: 'scope-1', createdAt: d2, hitsUsed: 4, summary: 'beta' },
      { id: 'N3', kind: 'knowledge', label: '节点丙', scope: 'scope-2', createdAt: d3, hitsUsed: 1, summary: 'alpha' },
      { id: 'N4', kind: 'place', label: '时间未知', scope: 'scope-2', createdAt: null, hitsUsed: 0, summary: 'gamma' },
    ],
    edges: [
      { from: 'N1', to: 'N2', kind: 'related', strength: 0.9 },
      { from: 'N2', to: 'N3', kind: 'mentions', strength: 0.5 },
      { from: 'N1', to: 'N4', kind: 'located', strength: 0.2 },
    ],
  });
}

test('搜索、类型、来源域与 UTC+8 日期范围组合筛选正确', () => {
  const graph = makeFixture();
  const state = createInitialFilterState();

  state.search = 'ALPHA';
  let res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N1', 'N3']);
  // N1-N3 无直接边，绝不推断
  assert.equal(res.visibleEdgeIndices.length, 0);

  state.search = '';
  state.scope = 'scope-1';
  res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N1', 'N2']);
  assert.equal(res.visibleEdgeIndices.length, 1);

  state.scope = '__all__';
  state.kinds = new Set(['person', 'event']);
  res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N1', 'N2']);

  state.kinds = new Set(['person', 'event', 'place', 'preference', 'knowledge', 'unknown']);
  state.dateFrom = '2026-12-02';
  state.dateTo = '2026-12-10';
  res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N2', 'N3']);

  // 允许保留时间未知节点
  state.includeUnknownDate = true;
  res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N2', 'N3', 'N4']);
});

test('时间轴分桶与按创建时间截断新增正确', () => {
  const graph = makeFixture();
  const timeline = buildTimelineBuckets(graph, 5);
  assert.equal(timeline.knownCount, 3);
  assert.equal(timeline.unknownCount, 1);
  assert.equal(timeline.buckets.length, 5);
  assert.equal(timeline.buckets[4].cumulative, 3);
  assert.match(TIMELINE_NOTE, /当前统计/);

  const state = createInitialFilterState();
  state.timelineMaxAt = parseDateKeyEnd('2026-12-05');
  const res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['N1', 'N2']);
});

test('选中聚焦仅返回可见直接邻居，且筛选后可正确清空', () => {
  const graph = makeFixture();
  const state = createInitialFilterState();
  state.selectedId = 'N1';

  const full = applyFilters(graph, state);
  const focus = getSelectionFocus(graph, full.visibleIdSet, state.selectedId);
  assert.ok(focus);
  // N1 直接连 N2 和 N4，不直接连 N3
  assert.deepEqual(Array.from(focus.neighborIdSet).sort(), ['N2', 'N4']);
  assert.equal(focus.relations.length, 2);
  assert.equal(focus.relations[0].neighbor.id, 'N2');

  const scoped = new Set(['N2', 'N3']);
  assert.deepEqual(reconcileSelectionAfterFilter('N1', scoped), { selectedId: null, cleared: true });
  assert.deepEqual(reconcileSelectionAfterFilter('N2', scoped), { selectedId: 'N2', cleared: false });

  clearSelectionState(state);
  assert.equal(state.selectedId, null);
  assert.equal(state.activeListIndex, -1);
});

test('列表键盘索引导航边界处理', () => {
  assert.equal(getNextListIndex(-1, 'ArrowDown', 0), -1);
  assert.equal(getNextListIndex(-1, 'ArrowDown', 5), 0);
  assert.equal(getNextListIndex(-1, 'ArrowUp', 5), 4);
  assert.equal(getNextListIndex(4, 'ArrowDown', 5), 4);
  assert.equal(getNextListIndex(0, 'ArrowUp', 5), 0);
  assert.equal(getNextListIndex(2, 'Home', 5), 0);
  assert.equal(getNextListIndex(2, 'End', 5), 4);
  assert.equal(getNextListIndex(1, 'PageDown', 5, 3), 4);
  assert.equal(getNextListIndex(2, 'PageUp', 5, 5), 0);
});
