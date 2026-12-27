import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNKNOWN_TEXT,
  computeBrightness,
  computeEdgeWidth,
  formatTimestamp,
} from '../src/constants.mjs';
import { normalizeSnapshot } from '../src/data.mjs';
import { generateEdgeCaseDataset } from '../src/synthetic.mjs';

test('version 校验：缺失或非 1 时标记异常且不抛错', () => {
  const gMissing = normalizeSnapshot({ nodes: [], edges: [] });
  assert.equal(gMissing.versionStatus, 'missing');
  assert.equal(gMissing.nodes.length, 0);

  const gMismatch = normalizeSnapshot({ version: 2, asOf: 1000, nodes: [], edges: [] });
  assert.equal(gMismatch.versionStatus, 'mismatch');
  assert.equal(gMismatch.rawVersion, 2);

  const gNull = normalizeSnapshot(null);
  assert.equal(gNull.versionStatus, 'missing');
  assert.equal(gNull.diagnostics.invalidPayload, true);
  assert.equal(gNull.asOf, null);
  assert.equal(formatTimestamp(gNull.asOf), UNKNOWN_TEXT);
});

test('断边、自环与重复 ID 严格过滤并记录诊断，不推断额外边', () => {
  const graph = normalizeSnapshot(generateEdgeCaseDataset());

  assert.equal(graph.versionStatus, 'ok');
  // E-001 重复一次应被去重保留首条
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.diagnostics.duplicateNodeIds, 1);
  assert.equal(graph.nodeById.get('E-001').kind, 'knowledge');

  // 断边 2 条 + 自环 1 条应被过滤，仅剩 3 条有效边
  assert.equal(graph.edges.length, 3);
  assert.equal(graph.diagnostics.brokenEdges, 2);
  assert.equal(graph.diagnostics.selfLoopEdges, 1);
  // 强度 1.8 截断为 1
  assert.equal(graph.diagnostics.clampedStrengthCount, 1);
  const clamped = graph.edges.find(e => e.from === 'E-001' && e.to === 'E-004');
  assert.equal(clamped.strength, 1);
  // 未知类型与未知强度统计
  assert.equal(graph.diagnostics.unknownKindCount, 1);
  assert.equal(graph.diagnostics.unknownStrengthCount, 1);
});

test('合法零值与未知值严格区分', () => {
  const graph = normalizeSnapshot(generateEdgeCaseDataset());
  const zeroNode = graph.nodeById.get('E-002');
  const unknownNode = graph.nodeById.get('E-003');

  assert.equal(zeroNode.createdAt, 0);
  assert.equal(zeroNode.lastUsedAt, 0);
  assert.equal(zeroNode.hitsUsed, 0);
  assert.equal(zeroNode.hitsInjected, 0);
  assert.equal(zeroNode.hitsRetrieved, 0);
  assert.equal(zeroNode.brightness.known, true);
  assert.notEqual(formatTimestamp(zeroNode.createdAt), UNKNOWN_TEXT);

  assert.equal(unknownNode.createdAt, null);
  assert.equal(unknownNode.lastUsedAt, null);
  assert.equal(unknownNode.hitsUsed, null);
  assert.equal(unknownNode.hitsInjected, null);
  assert.equal(unknownNode.hitsRetrieved, null);
  assert.equal(unknownNode.label, null);
  assert.equal(unknownNode.scope, null);
  assert.equal(unknownNode.summary, null);
  assert.equal(unknownNode.sourceLabel, null);
  assert.equal(unknownNode.brightness.known, false);
  assert.equal(formatTimestamp(unknownNode.createdAt), UNKNOWN_TEXT);

  const zeroEdge = graph.edges.find(e => e.from === 'E-001' && e.to === 'E-002');
  const unknownEdge = graph.edges.find(e => e.from === 'E-002' && e.to === 'E-003');
  assert.equal(zeroEdge.strength, 0);
  assert.equal(unknownEdge.strength, null);
});

test('非法节点 ID 被跳过且不破坏索引一致性', () => {
  const graph = normalizeSnapshot({
    version: 1,
    asOf: 1700000000000,
    nodes: [
      { id: '', kind: 'person', label: 'empty' },
      { id: '   ', kind: 'person', label: 'space' },
      { id: 123, kind: 'person', label: 'num' },
      null,
      { id: 'OK-1', kind: 'person', label: 'valid', hitsUsed: 5 },
    ],
    edges: [],
  });
  assert.equal(graph.nodes.length, 1);
  assert.equal(graph.diagnostics.invalidNodeIds, 3);
  assert.equal(graph.diagnostics.invalidNodeEntries, 1);
  assert.equal(graph.nodeIndexById.get('OK-1'), 0);
});

test('亮度对数映射与边宽强度映射单调且有界', () => {
  const bUnknown = computeBrightness(null, 100);
  const b0 = computeBrightness(0, 100);
  const b1 = computeBrightness(1, 100);
  const b10 = computeBrightness(10, 100);
  const b100 = computeBrightness(100, 100);

  assert.equal(bUnknown.known, false);
  assert.equal(b0.known, true);
  assert.ok(bUnknown.value < b0.value);
  assert.ok(b0.value < b1.value);
  assert.ok(b1.value < b10.value);
  assert.ok(b10.value < b100.value);
  assert.equal(b100.value, 1);

  const wUnknown = computeEdgeWidth(null);
  const w0 = computeEdgeWidth(0);
  const wHalf = computeEdgeWidth(0.5);
  const w1 = computeEdgeWidth(1);
  assert.equal(wUnknown, 0.7);
  assert.equal(w0, 0.7);
  assert.ok(w0 < wHalf && wHalf < w1);
  assert.equal(computeEdgeWidth(99), w1);
});
