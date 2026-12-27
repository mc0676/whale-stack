import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY_MS, computeDegreeBrightness, parseDateKeyStart } from '../src/constants.mjs';
import { normalizeSnapshot } from '../src/data.mjs';
import { computeGalaxyLayout } from '../src/layout.mjs';
import {
  TIMELINE_NOTE,
  applyFilters,
  buildTimelineBuckets,
  computeBaseVisibleMask,
  computeStageComparison,
  createInitialFilterState,
  reconcileSelectionAfterUpdate,
} from '../src/state.mjs';
import {
  generateAbstractDataset,
  generateGroupZeroHitsDataset,
  generateThreeNodeDataset,
} from '../src/synthetic.mjs';
import { mount } from '../index.mjs';
import { createMockEnv } from './helpers/mock-dom.mjs';

test('生产形态全零计数小图：零值可见、提示切换且不称连接数为亲密度', () => {
  const env = createMockEnv({ width: 1280 });
  try {
    const data = generateGroupZeroHitsDataset({ recordCount: 30, memberCount: 8 });
    const graph = normalizeSnapshot(data);
    assert.equal(graph.allHitsUsedZero, true);
    assert.equal(graph.datelessMemberCount, 8);
    assert.equal(graph.datedNodeCount, 30);

    const ctrl = mount(env.container, data);
    env.flushRaf();

    const zeroBanner = env.container.querySelector('[data-role="zero-hits-banner"]');
    assert.ok(zeroBanner);
    assert.equal(zeroBanner.classList.contains('wmg-hidden'), false);
    assert.match(zeroBanner.textContent, /均为 0/);
    assert.match(zeroBanner.textContent, /不代表亲密度/);

    // 切换到“按连接数量”后全零横幅收起，图例明确“非亲密度”
    const degreeBtn = env.container.querySelector('[data-metric="degree"]');
    degreeBtn.dispatchEvent({ type: 'click' });
    env.flushRaf();
    assert.equal(degreeBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(zeroBanner.classList.contains('wmg-hidden'), true);
    const legend = env.container.querySelector('[data-role="legend"]');
    assert.match(legend.textContent, /连接数量/);
    assert.match(legend.textContent, /非亲密度/);

    // 时间轴提示包含“按现有记录回看”与禁止模拟声明
    const note = env.container.querySelector('[data-role="timeline-note"]');
    assert.match(note.textContent, /按现有记录回看/);
    assert.match(TIMELINE_NOTE, /不模拟已删除记忆/);

    // 对数连接度亮度：0 连接仍清晰可见（0.28）且严格单调
    assert.equal(computeDegreeBrightness(0, 10).value, 0.28);
    assert.ok(computeDegreeBrightness(0, 10).value < computeDegreeBrightness(3, 10).value);
    assert.equal(computeDegreeBrightness(10, 10).value, 1);

    ctrl.destroy();
  } finally {
    env.restoreGlobals();
  }
});

test('三节点极小图：可读布局、全零可见且阶段对比门槛生效', () => {
  const data = generateThreeNodeDataset();
  const graph = normalizeSnapshot(data);
  const layout = computeGalaxyLayout(graph);
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.edges.length, 2);
  assert.equal(layout.iterations, 0);

  // 三个节点两两之间有充足间距
  const d01 = Math.hypot(layout.xs[0] - layout.xs[1], layout.ys[0] - layout.ys[1]);
  const d12 = Math.hypot(layout.xs[1] - layout.xs[2], layout.ys[1] - layout.ys[2]);
  assert.ok(d01 > 100 && d12 > 100, `极小图节点间距过近: ${d01}, ${d12}`);

  const stage = computeStageComparison(graph);
  assert.equal(stage.available, false);
  assert.match(stage.reason, /至少 6 条/);
});

test('匿名无日期成员按已出现的有日期邻居动态显隐，且计算左闭右开关系增量', () => {
  const d1 = parseDateKeyStart('2026-12-01') + 3600_000;
  const d2 = parseDateKeyStart('2026-12-03') + 3600_000;
  const d2EndExclusive = parseDateKeyStart('2026-12-02');
  const d3EndExclusive = parseDateKeyStart('2026-12-04');

  const graph = normalizeSnapshot({
    version: 1,
    asOf: d2 + DAY_MS,
    nodes: [
      { id: 'p1', kind: 'person', scope: '当前群', label: '成员 1', sourceLabel: '当前快照内匿名编号', createdAt: null },
      { id: 'p2', kind: 'person', scope: '当前群', label: '成员 2', sourceLabel: '当前快照内匿名编号', createdAt: null },
      { id: 'm1', kind: 'event', scope: '当前群', label: '早期事件', createdAt: d1, hitsUsed: 0 },
      { id: 'm2', kind: 'event', scope: '当前群', label: '后期事件', createdAt: d2, hitsUsed: 0 },
    ],
    edges: [
      { from: 'p1', to: 'm1', kind: '关联人物', strength: null },
      { from: 'p1', to: 'm2', kind: '关联人物', strength: null },
      { from: 'p2', to: 'm2', kind: '关联人物', strength: null },
    ],
  });

  const state = createInitialFilterState();
  // 截至 2026-12-02 00:00 (不含)：仅 m1 与其邻居 p1 出现，p2 未出现
  state.timelineCutoffExclusive = d2EndExclusive;
  let res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['m1', 'p1']);
  assert.equal(res.visibleEdgeIndices.length, 1);

  // 截至 2026-12-04 00:00 (不含)：m2、p2 现身，3 条有效边全部可见
  state.timelineCutoffExclusive = d3EndExclusive;
  res = applyFilters(graph, state);
  assert.deepEqual(Array.from(res.visibleIdSet).sort(), ['m1', 'm2', 'p1', 'p2']);
  assert.equal(res.visibleEdgeIndices.length, 3);

  // 分桶增量守恒
  const buckets = buildTimelineBuckets(graph, 10, computeBaseVisibleMask(graph, createInitialFilterState()));
  const totalAddedNodes = buckets.buckets.reduce((s, b) => s + b.addedNodes, 0);
  const totalAddedMembers = buckets.buckets.reduce((s, b) => s + b.addedMembers, 0);
  const totalAddedEdges = buckets.buckets.reduce((s, b) => s + b.addedEdges, 0);
  assert.equal(totalAddedNodes, 2);
  assert.equal(totalAddedMembers, 2);
  assert.equal(totalAddedEdges, 3);
  assert.equal(buckets.buckets[0].addedMembers, 1);
  assert.equal(buckets.buckets[2].addedMembers, 1);
  assert.equal(buckets.buckets[2].addedEdges, 2);
});

test('阶段对比：多日充足数据输出左闭右开阶段与差值，单日或未知日期拒绝对比', () => {
  const rich = normalizeSnapshot(generateGroupZeroHitsDataset({ recordCount: 24, memberCount: 6 }));
  const cmp = computeStageComparison(rich);
  assert.equal(cmp.available, true);
  assert.match(cmp.stage1.rangeLabel, /^\[2026-\d{2}-\d{2}, 2026-\d{2}-\d{2}\)$/);
  assert.match(cmp.stage2.rangeLabel, /^\[2026-\d{2}-\d{2}, 2026-\d{2}-\d{2}\)$/);
  assert.equal(cmp.stage1.nodes + cmp.stage2.nodes, 24);
  assert.equal(cmp.delta.nodes, cmp.stage2.nodes - cmp.stage1.nodes);

  // 单日 8 条记录应拒绝阶段对比
  const sameDay = parseDateKeyStart('2026-12-10') + 1000;
  const singleDayGraph = normalizeSnapshot({
    version: 1,
    asOf: sameDay + 10000,
    nodes: Array.from({ length: 8 }, (_, i) => ({
      id: `s${i}`, kind: 'event', scope: '当前群', createdAt: sameDay + i * 1000, hitsUsed: 0,
    })),
    edges: [],
  });
  assert.equal(computeStageComparison(singleDayGraph).available, false);

  // 全未知日期应拒绝阶段对比
  const unknownDateGraph = normalizeSnapshot({
    version: 1,
    asOf: null,
    nodes: Array.from({ length: 8 }, (_, i) => ({
      id: `u${i}`, kind: 'event', scope: '当前群', createdAt: null, hitsUsed: 0,
    })),
    edges: [],
  });
  assert.equal(computeStageComparison(unknownDateGraph).available, false);
});

test('匿名成员编号绝不跨快照合并或保留选中态，支持人物定位、一跳返回与播放暂停', () => {
  const snap1 = generateGroupZeroHitsDataset({ recordCount: 16, memberCount: 4, seed: 101 });
  const snap2 = generateGroupZeroHitsDataset({ recordCount: 16, memberCount: 4, seed: 202 });

  const g1 = normalizeSnapshot(snap1);
  const p1Node = g1.nodeById.get('p1');
  assert.equal(p1Node.isDatelessMember, true);
  assert.deepEqual(
    reconcileSelectionAfterUpdate(p1Node, new Set(['p1', 'm1'])),
    { selectedId: null, cleared: true, reason: 'anonymous-member-isolated' },
  );

  const env = createMockEnv({ width: 390, height: 844 });
  try {
    const ctrl = mount(env.container, snap1, { now: () => Date.UTC(2026, 11, 27, 12, 0, 0) });
    env.flushRaf();

    const root = env.container.querySelector('.wmg-root');
    assert.equal(root.getAttribute('data-layout'), 'mobile');

    // 通过人物快速定位选择 p1
    const picker = env.container.querySelector('[data-role="person-picker"]');
    picker.value = 'p1';
    picker.dispatchEvent({ type: 'change' });
    env.flushRaf();

    assert.ok(env.container.querySelector('[data-role="anonymous-member-note"]'));
    assert.ok(env.container.querySelector('[data-role="one-hop-summary"]'));
    const mobileBar = env.container.querySelector('[data-role="mobile-selection-bar"]');
    assert.equal(mobileBar.classList.contains('wmg-hidden'), false);

    // 跳转到一跳邻居后应出现“返回上一节点”按钮
    const firstNeighbor = env.container.querySelector('[data-neighbor-id]');
    assert.ok(firstNeighbor);
    firstNeighbor.dispatchEvent({ type: 'click' });
    env.flushRaf();
    assert.ok(env.container.querySelector('[data-role="selection-back"]'));

    // 再次定位到 p1，然后 update 新快照（虽也含 p1，但不得保留选中态）
    picker.value = 'p1';
    picker.dispatchEvent({ type: 'change' });
    env.flushRaf();
    assert.ok(env.container.querySelector('[data-role="anonymous-member-note"]'));

    ctrl.update(snap2);
    env.flushRaf();
    assert.equal(env.container.querySelector('[data-role="detail-title"]'), null);
    assert.equal(mobileBar.classList.contains('wmg-hidden'), true);

    // 仅看人物切换与时间轴播放/暂停
    const personOnlyBtn = env.container.querySelector('[data-role="person-only-toggle"]');
    personOnlyBtn.dispatchEvent({ type: 'click' });
    assert.equal(personOnlyBtn.getAttribute('aria-pressed'), 'true');

    const playBtn = env.container.querySelector('[data-role="timeline-play"]');
    playBtn.dispatchEvent({ type: 'click' });
    assert.equal(playBtn.textContent, '暂停');
    playBtn.dispatchEvent({ type: 'click' });
    assert.equal(playBtn.textContent, '播放新增');

    ctrl.destroy();
    assert.equal(env.registry.activeListeners, 0);
    assert.equal(env.registry.activeObservers, 0);
    assert.equal(env.registry.activeRafs, 0);
  } finally {
    env.restoreGlobals();
  }
});

test('5000 节点 / 10000 边开启连接度排序与时间轴分桶无异常退化', () => {
  const snapshot = generateAbstractDataset({ nodeCount: 5000, edgeCount: 10000 });
  const graph = normalizeSnapshot(snapshot);
  const state = createInitialFilterState();
  state.sortBy = 'degree';

  const t0 = performance.now();
  const filtered = applyFilters(graph, state);
  const buckets = buildTimelineBuckets(graph, 24, filtered.visibleMask);
  const cmp = computeStageComparison(graph, filtered.visibleMask);
  const elapsed = performance.now() - t0;

  assert.equal(filtered.visibleIndices.length, 5000);
  assert.ok(filtered.visibleDegree[filtered.visibleIndices[0]] >= filtered.visibleDegree[filtered.visibleIndices[4999]]);
  assert.equal(buckets.knownCount, 5000);
  assert.equal(buckets.buckets[buckets.buckets.length - 1].cumulativeEdges, 10000);
  assert.equal(cmp.available, true);
  assert.ok(elapsed < 1000, `5000节点筛选+时间轴耗时过长: ${elapsed.toFixed(2)}ms`);
});
