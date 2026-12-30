import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSnapshot } from '../../modules/memory-galaxy/src/data.mjs';
import { computeGalaxyLayout } from '../../modules/memory-galaxy/src/layout.mjs';
import {
  applyFilters,
  createInitialFilterState,
  getSelectionFocus,
} from '../../modules/memory-galaxy/src/state.mjs';
import {
  generateGroupZeroHitsDataset,
  generateRealisticGroupDataset,
} from '../../modules/memory-galaxy/src/synthetic.mjs';
import { mount } from '../../modules/memory-galaxy/index.mjs';
import { createMockEnv } from '../../modules/memory-galaxy/test/helpers/mock-dom.mjs';

test('多域群快照语义分类、toolReads/toolUsed 解析与 overview 统计准确', () => {
  const data = generateRealisticGroupDataset({ includeDaily: true, includeOpenLoops: true });
  const graph = normalizeSnapshot(data);

  assert.equal(graph.overview.personHubCount, 8);
  assert.equal(graph.overview.dailyDigestCount, 2);
  assert.equal(graph.overview.openLoopCount, 2);
  assert.equal(graph.overview.longTermCount, 34);
  assert.equal(graph.overview.hasDailyDigest, true);
  assert.equal(graph.overview.hasRawDailyTranscript, false);
  assert.ok(graph.overview.usedCount > 0);
  assert.ok(graph.overview.toolReadCount >= 6);
  assert.ok(graph.overview.toolUsedCount >= 3);

  const m1 = graph.nodeById.get('m1');
  assert.equal(m1.category, 'long_term');
  assert.equal(m1.toolReads, 2);
  assert.equal(m1.toolUsed, 1);
  assert.equal(m1.usageState, 'used');

  const d1 = graph.nodeById.get('day20261230');
  assert.equal(d1.category, 'daily_digest');
  const l0 = graph.nodeById.get('loop0');
  assert.equal(l0.category, 'open_loop');
  const p1 = graph.nodeById.get('p1');
  assert.equal(p1.category, 'person_hub');
});

test('category 与 usedOnly 筛选准确，且一跳聚焦区分人物与记忆邻居', () => {
  const graph = normalizeSnapshot(generateRealisticGroupDataset());
  const state = createInitialFilterState();

  state.category = 'daily_digest';
  let res = applyFilters(graph, state);
  assert.equal(res.visibleIndices.length, 2);
  assert.equal(res.visibleEdgeIndices.length, 0);

  state.category = 'open_loop';
  res = applyFilters(graph, state);
  assert.equal(res.visibleIndices.length, 2);

  state.category = 'all';
  state.usedOnly = true;
  res = applyFilters(graph, state);
  assert.ok(res.visibleIndices.length > 0);
  for (const idx of res.visibleIndices) {
    assert.equal(graph.nodes[idx].usageState, 'used');
  }

  state.usedOnly = false;
  res = applyFilters(graph, state);
  const focus = getSelectionFocus(graph, res.visibleIdSet, 'p1');
  assert.ok(focus);
  assert.equal(focus.personNeighbors.length, 0);
  assert.ok(focus.memoryNeighbors.length > 0);
  assert.ok(focus.usedNeighborCount >= 1);
});

test('多域单群枢纽布局：确定性、无重叠、当日回顾与未完事项独立分区', () => {
  const data = generateRealisticGroupDataset({ recordCount: 34, memberCount: 8 });
  const graph = normalizeSnapshot(data);
  const l1 = computeGalaxyLayout(graph);
  const l2 = computeGalaxyLayout(graph);

  assert.deepEqual(Array.from(l1.xs), Array.from(l2.xs));
  assert.deepEqual(Array.from(l1.ys), Array.from(l2.ys));
  assert.ok(l1.sectors.some(s => s.scopeKey === '当天记忆'));
  assert.ok(l1.sectors.some(s => s.scopeKey === '未完事项'));

  const dailySec = l1.sectors.find(s => s.scopeKey === '当天记忆');
  const loopSec = l1.sectors.find(s => s.scopeKey === '未完事项');
  assert.ok(dailySec.x < 0 && loopSec.x > 0, '当日回顾应在左侧、未完事项应在右侧分区');

  // 所有节点坐标有限且无完全重合
  for (let i = 0; i < graph.nodes.length; i += 1) {
    assert.ok(Number.isFinite(l1.xs[i]) && Number.isFinite(l1.ys[i]));
    for (let j = i + 1; j < graph.nodes.length; j += 1) {
      const dist = Math.hypot(l1.xs[i] - l1.xs[j], l1.ys[i] - l1.ys[j]);
      assert.ok(dist > 8, `节点 ${graph.nodes[i].id} 与 ${graph.nodes[j].id} 重叠 (dist=${dist.toFixed(2)})`);
    }
  }
});

test('缺少当日回顾便签时明确提示不可用，不以今日入库长期记忆冒充当天对话', () => {
  const env = createMockEnv({ width: 1280 });
  try {
    const data = generateRealisticGroupDataset({ includeDaily: false, includeOpenLoops: false });
    const ctrl = mount(env.container, data, { embeddedInStandalone: true });
    env.flushRaf();

    const status = env.container.querySelector('[data-role="daily-status"]');
    assert.ok(status);
    assert.match(status.textContent, /当日记录不可用/);
    assert.match(status.textContent, /不等于当天对话/);

    const overview = env.container.querySelector('[data-role="group-overview"]');
    assert.ok(overview);
    assert.match(overview.textContent, /不可用/);

    // 独立页模式下重复标题隐藏
    const h2 = env.container.querySelector('.wmg-title');
    assert.ok(h2.classList.contains('is-standalone-hidden'));

    ctrl.destroy();
  } finally {
    env.restoreGlobals();
  }
});

test('搜索回退、update 清空时间轴截断、移动端列表点击显示底部快捷条并可收起详情', () => {
  const env = createMockEnv({ width: 390, height: 860 });
  try {
    const snap1 = generateRealisticGroupDataset({ seed: 11 });
    const snap2 = generateGroupZeroHitsDataset({ recordCount: 12, memberCount: 3, seed: 22 });
    const ctrl = mount(env.container, snap1);
    env.flushRaf();

    // 拖动时间轴到非全量位置
    const slider = env.container.querySelector('[data-role="timeline-slider"]');
    slider.value = '2';
    slider.dispatchEvent({ type: 'input' });
    env.flushRaf();
    assert.match(env.container.querySelector('[data-role="timeline-readout"]').textContent, /不含/);

    // update 新快照必须重置时间轴截断为全部时间
    ctrl.update(snap2);
    env.flushRaf();
    assert.match(env.container.querySelector('[data-role="timeline-readout"]').textContent, /全部时间/);

    // 搜索与清空按钮回退
    const search = env.container.querySelector('[data-role="search-input"]');
    const clearBtn = env.container.querySelector('[data-role="clear-search"]');
    search.value = 'ZZZ_NONE';
    search.dispatchEvent({ type: 'input' });
    env.flushRaf();
    assert.equal(clearBtn.classList.contains('wmg-hidden'), false);
    assert.equal(env.container.querySelectorAll('.wmg-list-item').length, 0);

    clearBtn.click ? clearBtn.click() : clearBtn.dispatchEvent({ type: 'click' });
    env.flushRaf();
    assert.equal(search.value, '');
    assert.equal(clearBtn.classList.contains('wmg-hidden'), true);
    assert.ok(env.container.querySelectorAll('.wmg-list-item').length > 0);

    // 移动端切到列表点击第一项，底部快捷条必须可见且位于 body 之外
    env.container.querySelector('[data-pane="list"]').dispatchEvent({ type: 'click' });
    const firstItem = env.container.querySelector('.wmg-list-item');
    firstItem.dispatchEvent({ type: 'click' });
    env.flushRaf();
    const selBar = env.container.querySelector('[data-role="mobile-selection-bar"]');
    assert.equal(selBar.classList.contains('wmg-hidden'), false);

    // 切到详情并点击收起详情返回星图
    env.container.querySelector('[data-pane="detail"]').dispatchEvent({ type: 'click' });
    const closeBtn = env.container.querySelector('[data-role="close-detail"]');
    assert.ok(closeBtn);
    closeBtn.dispatchEvent({ type: 'click' });
    assert.equal(env.container.querySelector('.wmg-root').getAttribute('data-mobile-pane'), 'map');

    ctrl.destroy();
    assert.equal(env.registry.activeListeners, 0);
  } finally {
    env.restoreGlobals();
  }
});
