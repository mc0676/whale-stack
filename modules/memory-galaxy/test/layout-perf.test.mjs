import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSnapshot } from '../src/data.mjs';
import { computeGalaxyLayout } from '../src/layout.mjs';
import {
  buildClusterAggregates,
  buildSpatialIndex,
  hitTestPoint,
  queryVisibleIndices,
} from '../src/spatial.mjs';
import { applyFilters, createInitialFilterState } from '../src/state.mjs';
import { generateAbstractDataset } from '../src/synthetic.mjs';

test('星图布局具备严格确定性', () => {
  const snapshot = generateAbstractDataset({ nodeCount: 160, edgeCount: 360, seed: 42 });
  const graph = normalizeSnapshot(snapshot);
  const l1 = computeGalaxyLayout(graph);
  const l2 = computeGalaxyLayout(graph);

  assert.equal(l1.xs.length, 160);
  assert.deepEqual(Array.from(l1.xs), Array.from(l2.xs));
  assert.deepEqual(Array.from(l1.ys), Array.from(l2.ys));
});

test('5000 节点与 10000 边：布局有效、空间命中准确、聚合数量守恒', () => {
  const snapshot = generateAbstractDataset({ nodeCount: 5000, edgeCount: 10000 });
  const graph = normalizeSnapshot(snapshot);
  assert.equal(graph.nodes.length, 5000);
  assert.equal(graph.edges.length, 10000);

  const layout = computeGalaxyLayout(graph);
  assert.equal(layout.xs.length, 5000);
  assert.equal(layout.ys.length, 5000);
  for (let i = 0; i < 5000; i += 1) {
    assert.ok(Number.isFinite(layout.xs[i]), `xs[${i}] 非有限值`);
    assert.ok(Number.isFinite(layout.ys[i]), `ys[${i}] 非有限值`);
  }
  assert.ok(layout.layoutMs < 3000, `布局耗时过长: ${layout.layoutMs.toFixed(2)}ms`);

  const spatial = buildSpatialIndex(graph, layout);
  const filtered = applyFilters(graph, createInitialFilterState());
  const inView = queryVisibleIndices(spatial, layout.bounds, filtered.visibleMask);
  assert.equal(inView.length, 5000);

  // 命中测试可准确定位到已知节点附近
  const targetIdx = 123;
  const hit = hitTestPoint(
    spatial,
    layout,
    graph,
    layout.xs[targetIdx],
    layout.ys[targetIdx],
    18,
    filtered.visibleMask,
    -1,
  );
  assert.ok(hit >= 0);

  // 聚簇聚合：所有簇的节点数之和精确等于可见节点数
  const clusters = buildClusterAggregates(
    graph,
    layout,
    inView,
    { tx: 640, ty: 360, scale: 0.25 },
    54,
  );
  const sum = clusters.reduce((acc, c) => acc + c.count, 0);
  assert.equal(sum, 5000);
  assert.ok(clusters.length < 5000);
});
