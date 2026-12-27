import assert from 'node:assert/strict';
import test from 'node:test';
import { mount } from '../index.mjs';
import { SCOPED_CSS } from '../src/styles.mjs';
import { generateEdgeCaseDataset } from '../src/synthetic.mjs';
import { createMockEnv } from './helpers/mock-dom.mjs';

test('样式规则全部限定在 .wmg-root 作用域下', () => {
  const withoutComments = SCOPED_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectorBlocks = withoutComments.match(/([^{}]+)\{/g) || [];
  assert.ok(selectorBlocks.length > 10);
  for (const rawBlock of selectorBlocks) {
    const selectors = rawBlock.slice(0, -1).split(',').map(s => s.trim()).filter(Boolean);
    for (const sel of selectors) {
      assert.ok(sel.startsWith('.wmg-root'), `样式选择器未限定在 .wmg-root 内: ${sel}`);
    }
  }
});

test('空数据与异常版本显示未知且无演示兜底数据', () => {
  const env = createMockEnv({ width: 1280 });
  try {
    const ctrl = mount(env.container, { version: 99, asOf: null, nodes: [], edges: [] });
    env.flushRaf();

    const banner = env.container.querySelector('[data-role="diagnostics-banner"]');
    assert.ok(banner);
    assert.match(banner.textContent, /version=99/);
    assert.match(env.container.textContent, /截至 未知/);
    assert.match(env.container.textContent, /未加载任何演示数据/);

    const note = env.container.querySelector('[data-role="timeline-note"]');
    assert.ok(note);
    assert.match(note.textContent, /当前统计/);

    ctrl.destroy();
  } finally {
    env.restoreGlobals();
  }
});

test('脚本样式注入文本安全渲染，零值与未知值区分，无编辑/删除操作', () => {
  const env = createMockEnv({ width: 1280 });
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = () => {
    fetchCalled = true;
    throw new Error('Forbidden fetch');
  };

  try {
    const ctrl = mount(env.container, generateEdgeCaseDataset());
    env.flushRaf();

    // 不产生额外 script/img 元素，仅保留组件自身的 style 标签
    assert.equal(env.container.querySelectorAll('script').length, 0);
    assert.equal(env.container.querySelectorAll('img').length, 0);
    assert.equal(env.container.querySelectorAll('style').length, 1);

    // 列表中安全呈现原始脚本字面量
    const listbox = env.container.querySelector('[data-role="node-list"]');
    assert.ok(listbox);
    assert.match(listbox.textContent, /<script>alert\(1\)<\/script>/);

    // 键盘操作：ArrowDown 选中第一项 (E-001)
    listbox.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    env.flushRaf();
    const detailTitle = env.container.querySelector('[data-role="detail-title"]');
    const detailSummary = env.container.querySelector('[data-role="detail-summary"]');
    assert.ok(detailTitle);
    assert.match(detailTitle.textContent, /<script>alert\(1\)<\/script>/);
    assert.match(detailSummary.textContent, /<style>body\{display:none!important\}<\/style>/);

    // ArrowDown 选中第二项 (E-002 零值节点)
    listbox.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    env.flushRaf();
    const detailPanel = env.container.querySelector('[data-role="detail-panel"]');
    assert.match(detailPanel.textContent, /使用次数0/);

    // ArrowDown 选中第三项 (E-003 未知值节点)
    listbox.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    env.flushRaf();
    assert.match(detailPanel.textContent, /使用次数未知/);

    // 筛选变更后详情立即清空
    const searchInput = env.container.querySelector('[data-role="search-input"]');
    searchInput.value = '越界';
    searchInput.dispatchEvent({ type: 'input' });
    env.flushRaf();
    assert.equal(env.container.querySelector('[data-role="detail-title"]'), null);
    assert.ok(env.container.querySelector('[data-role="detail-empty"]'));

    // 无写入/编辑/删除按钮
    const buttons = env.container.querySelectorAll('button');
    for (const btn of buttons) {
      assert.doesNotMatch(btn.textContent, /编辑|删除|保存|新建|写入/);
    }

    assert.equal(fetchCalled, false);
    ctrl.destroy();
  } finally {
    globalThis.fetch = origFetch;
    env.restoreGlobals();
  }
});

test('桌面/移动布局切换、重复挂载与彻底销毁清理', () => {
  const env = createMockEnv({ width: 1280 });
  try {
    const ctrl1 = mount(env.container, generateEdgeCaseDataset());
    env.flushRaf();
    const root1 = env.container.querySelector('.wmg-root');
    assert.equal(root1.getAttribute('data-layout'), 'desktop');

    // 缩窄到移动宽度，检查标签页切换
    env.resize(390, 760);
    assert.equal(root1.getAttribute('data-layout'), 'mobile');
    const detailTab = env.container.querySelector('[data-pane="detail"]');
    detailTab.dispatchEvent({ type: 'click' });
    assert.equal(root1.getAttribute('data-mobile-pane'), 'detail');

    const listenersBeforeRemount = env.registry.activeListeners;
    assert.ok(listenersBeforeRemount > 0);

    // 同一容器重复挂载应自动销毁旧实例，监听器数量不翻倍叠加
    const ctrl2 = mount(env.container, generateEdgeCaseDataset());
    assert.equal(env.container.querySelectorAll('.wmg-root').length, 1);
    assert.ok(env.registry.activeListeners <= listenersBeforeRemount);

    // 触发时间轴播放，确认定时器在 destroy 时被清理
    const playBtn = env.container.querySelector('[data-role="timeline-play"]');
    playBtn.dispatchEvent({ type: 'click' });
    assert.equal(playBtn.textContent, '暂停');

    // update 与销毁
    ctrl2.update({ version: 1, asOf: null, nodes: [], edges: [] });
    ctrl2.destroy();
    // 幂等二次 destroy 与销毁后 update 不抛错
    ctrl2.destroy();
    ctrl2.update({ version: 1, asOf: null, nodes: [], edges: [] });
    // 旧实例重复 destroy 不抛错
    ctrl1.destroy();

    assert.equal(env.container.children.length, 0);
    assert.equal(env.registry.activeListeners, 0);
    assert.equal(env.registry.activeObservers, 0);
    assert.equal(env.registry.activeRafs, 0);
  } finally {
    env.restoreGlobals();
  }
});
