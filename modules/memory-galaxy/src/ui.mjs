import {
  ALL_SCOPES_KEY,
  UNKNOWN_SCOPE_KEY,
  UNKNOWN_TEXT,
  VALID_KINDS,
  formatCount,
  formatStrength,
  formatTimestamp,
  getKindMeta,
} from './constants.mjs';
import { createGalaxyCanvasRenderer } from './canvas-renderer.mjs';
import { normalizeSnapshot } from './data.mjs';
import { computeGalaxyLayout } from './layout.mjs';
import { buildSpatialIndex, hitTestPoint } from './spatial.mjs';
import {
  TIMELINE_NOTE,
  applyFilters,
  buildTimelineBuckets,
  clearSelectionState,
  createInitialFilterState,
  getNextListIndex,
  getSelectionFocus,
  reconcileSelectionAfterFilter,
} from './state.mjs';
import { SCOPED_CSS } from './styles.mjs';

const LIST_ITEM_HEIGHT = 50;
const LIST_OVERSCAN = 6;
const DEFAULT_VIRTUAL_ROWS = 40;
const TIMELINE_STEP_MS = 180;
const MAX_RENDERED_NEIGHBORS = 120;

const mountedControllers = new WeakMap();

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function resolveLayoutMode(width) {
  if (width > 0 && width <= 720) return 'mobile';
  if (width > 720 && width <= 1040) return 'tablet';
  return 'desktop';
}

function getContainerWidth(container) {
  const rect = typeof container.getBoundingClientRect === 'function'
    ? container.getBoundingClientRect()
    : null;
  if (rect && rect.width > 0) return rect.width;
  if (typeof container.clientWidth === 'number' && container.clientWidth > 0) {
    return container.clientWidth;
  }
  return 1280;
}

function summarizeDiagnostics(graph) {
  const d = graph.diagnostics;
  const parts = [];
  if (d.invalidPayload) parts.push('快照不是有效对象');
  if (d.versionStatus === 'missing') parts.push('缺少 version 字段（预期为 1）');
  if (d.versionStatus === 'mismatch') parts.push(`version=${String(d.rawVersion)} 与预期 1 不一致`);
  if (d.invalidNodesArray) parts.push('nodes 不是数组');
  if (d.invalidEdgesArray) parts.push('edges 不是数组');
  if (d.duplicateNodeIds > 0) parts.push(`忽略重复 ID ${d.duplicateNodeIds} 条`);
  if (d.invalidNodeIds > 0) parts.push(`忽略非法 ID ${d.invalidNodeIds} 条`);
  if (d.invalidNodeEntries > 0) parts.push(`忽略异常节点 ${d.invalidNodeEntries} 条`);
  if (d.brokenEdges > 0) parts.push(`过滤断边 ${d.brokenEdges} 条`);
  if (d.selfLoopEdges > 0) parts.push(`过滤自环 ${d.selfLoopEdges} 条`);
  if (d.invalidEdgeEntries > 0) parts.push(`忽略异常边 ${d.invalidEdgeEntries} 条`);
  if (d.clampedStrengthCount > 0) parts.push(`截断越界强度 ${d.clampedStrengthCount} 条`);
  if (d.unknownKindCount > 0) parts.push(`未知类型 ${d.unknownKindCount} 条`);
  if (d.unknownStrengthCount > 0) parts.push(`未知强度边 ${d.unknownStrengthCount} 条`);
  return parts;
}

/**
 * 挂载只读记忆星图到指定容器。
 * - 不发起网络请求、不使用演示数据兜底、不持久化私有数据。
 * - 全部来自 snapshot 的文本均通过 textContent 渲染。
 * - 重复挂载同一容器会自动销毁前一个实例。
 */
export function mount(container, snapshot) {
  if (!container || typeof container !== 'object' || !container.ownerDocument) {
    throw new TypeError('mount(container, snapshot): container 必须是有效的 DOM 元素');
  }

  const prev = mountedControllers.get(container);
  if (prev) {
    prev.destroy();
  }

  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const listeners = [];
  let destroyed = false;
  let timelineTimer = null;

  function listen(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, options);
    listeners.push(() => {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, handler, options);
      }
    });
  }

  function stopTimelinePlay() {
    if (timelineTimer !== null) {
      clearInterval(timelineTimer);
      timelineTimer = null;
      if (playBtn) playBtn.textContent = '播放新增';
    }
  }

  // 构建容器作用域根节点与样式
  const root = el(doc, 'div', 'wmg-root');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', '只读记忆星图');
  root.setAttribute('data-layout', resolveLayoutMode(getContainerWidth(container)));
  root.setAttribute('data-mobile-pane', 'map');

  const styleEl = el(doc, 'style');
  styleEl.setAttribute('data-wmg-style', 'true');
  styleEl.textContent = SCOPED_CSS;
  root.appendChild(styleEl);

  // ── 顶栏 ──
  const header = el(doc, 'div', 'wmg-header');
  const titleEl = el(doc, 'h2', 'wmg-title', '记忆星图');
  const roBadge = el(doc, 'span', 'wmg-badge wmg-badge-ro', '只读');
  const asOfEl = el(doc, 'span', 'wmg-header-meta', `截至 ${UNKNOWN_TEXT}`);
  const countBadge = el(doc, 'span', 'wmg-badge', '0 节点 · 0 边');
  const diagBadge = el(doc, 'span', 'wmg-badge wmg-badge-warn wmg-hidden', '');

  const actions = el(doc, 'div', 'wmg-header-actions');
  const lodSelect = el(doc, 'select');
  lodSelect.setAttribute('aria-label', '渲染层级模式');
  lodSelect.setAttribute('data-role', 'lod-select');
  [
    ['auto', '自动分层'],
    ['cluster', '聚合视图'],
    ['points', '星点视图'],
  ].forEach(([val, label]) => {
    const opt = el(doc, 'option', '', label);
    opt.value = val;
    lodSelect.appendChild(opt);
  });

  const zoomOutBtn = el(doc, 'button', '', '−');
  zoomOutBtn.type = 'button';
  zoomOutBtn.setAttribute('aria-label', '缩小星图');
  const zoomInBtn = el(doc, 'button', '', '+');
  zoomInBtn.type = 'button';
  zoomInBtn.setAttribute('aria-label', '放大星图');
  const fitBtn = el(doc, 'button', '', '适配视图');
  fitBtn.type = 'button';
  fitBtn.setAttribute('data-role', 'fit-view');

  actions.appendChild(lodSelect);
  actions.appendChild(zoomOutBtn);
  actions.appendChild(zoomInBtn);
  actions.appendChild(fitBtn);

  header.appendChild(titleEl);
  header.appendChild(roBadge);
  header.appendChild(asOfEl);
  header.appendChild(countBadge);
  header.appendChild(diagBadge);
  header.appendChild(actions);
  root.appendChild(header);

  // ── 诊断横幅 ──
  const banner = el(doc, 'div', 'wmg-banner wmg-hidden');
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-role', 'diagnostics-banner');
  root.appendChild(banner);

  // ── 移动端三栏切换 ──
  const mobileTabs = el(doc, 'div', 'wmg-mobile-tabs');
  mobileTabs.setAttribute('role', 'tablist');
  mobileTabs.setAttribute('aria-label', '视图切换');
  const tabButtons = new Map();
  [
    ['map', '星图'],
    ['list', '节点列表'],
    ['detail', '节点详情'],
  ].forEach(([pane, label]) => {
    const btn = el(doc, 'button', '', label);
    btn.type = 'button';
    btn.setAttribute('data-pane', pane);
    btn.setAttribute('aria-pressed', pane === 'map' ? 'true' : 'false');
    tabButtons.set(pane, btn);
    mobileTabs.appendChild(btn);
  });
  root.appendChild(mobileTabs);

  // ── 主体三栏 ──
  const body = el(doc, 'div', 'wmg-body');

  // 左栏：筛选 + 虚拟列表
  const sidebar = el(doc, 'div', 'wmg-sidebar');
  const filtersBox = el(doc, 'div', 'wmg-filters');

  const searchRow = el(doc, 'div', 'wmg-search-row');
  const searchInput = el(doc, 'input');
  searchInput.type = 'search';
  searchInput.placeholder = '搜索标签 / 编号 / 域 / 摘要';
  searchInput.setAttribute('aria-label', '搜索记忆节点');
  searchInput.setAttribute('data-role', 'search-input');
  const resetFilterBtn = el(doc, 'button', '', '重置');
  resetFilterBtn.type = 'button';
  resetFilterBtn.setAttribute('data-role', 'reset-filters');
  searchRow.appendChild(searchInput);
  searchRow.appendChild(resetFilterBtn);
  filtersBox.appendChild(searchRow);

  const kindGroup = el(doc, 'div', 'wmg-kind-group');
  kindGroup.setAttribute('role', 'group');
  kindGroup.setAttribute('aria-label', '记忆类型筛选');
  filtersBox.appendChild(kindGroup);

  const filterGrid = el(doc, 'div', 'wmg-filter-grid');
  const scopeLabel = el(doc, 'label', 'wmg-field wmg-field-full', '来源域');
  const scopeSelect = el(doc, 'select');
  scopeSelect.setAttribute('aria-label', '来源域筛选');
  scopeSelect.setAttribute('data-role', 'scope-select');
  scopeLabel.appendChild(scopeSelect);

  const fromLabel = el(doc, 'label', 'wmg-field', '创建起始日期');
  const dateFromInput = el(doc, 'input');
  dateFromInput.type = 'date';
  dateFromInput.setAttribute('aria-label', '创建起始日期');
  dateFromInput.setAttribute('data-role', 'date-from');
  fromLabel.appendChild(dateFromInput);

  const toLabel = el(doc, 'label', 'wmg-field', '创建结束日期');
  const dateToInput = el(doc, 'input');
  dateToInput.type = 'date';
  dateToInput.setAttribute('aria-label', '创建结束日期');
  dateToInput.setAttribute('data-role', 'date-to');
  toLabel.appendChild(dateToInput);

  filterGrid.appendChild(scopeLabel);
  filterGrid.appendChild(fromLabel);
  filterGrid.appendChild(toLabel);
  filtersBox.appendChild(filterGrid);

  const unknownDateRow = el(doc, 'label', 'wmg-check-row');
  const unknownDateCheck = el(doc, 'input');
  unknownDateCheck.type = 'checkbox';
  unknownDateCheck.setAttribute('data-role', 'include-unknown-date');
  unknownDateRow.appendChild(unknownDateCheck);
  unknownDateRow.appendChild(el(doc, 'span', '', '日期/时间轴筛选时保留时间未知节点'));
  filtersBox.appendChild(unknownDateRow);

  sidebar.appendChild(filtersBox);

  const listHead = el(doc, 'div', 'wmg-list-head');
  const listSummary = el(doc, 'span', '', '列表 0 项');
  const listHint = el(doc, 'span', '', '↑↓/Enter/Esc');
  listHead.appendChild(listSummary);
  listHead.appendChild(listHint);
  sidebar.appendChild(listHead);

  const listbox = el(doc, 'div', 'wmg-listbox');
  listbox.setAttribute('role', 'listbox');
  listbox.setAttribute('tabindex', '0');
  listbox.setAttribute('aria-label', '记忆节点列表');
  listbox.setAttribute('data-role', 'node-list');
  const listSpacer = el(doc, 'div', 'wmg-list-spacer');
  const listSlice = el(doc, 'div', 'wmg-list-slice');
  listSpacer.appendChild(listSlice);
  listbox.appendChild(listSpacer);
  sidebar.appendChild(listbox);

  // 中栏：Canvas 星图 + 时间轴
  const stage = el(doc, 'div', 'wmg-stage');
  const canvasWrap = el(doc, 'div', 'wmg-canvas-wrap');
  const canvas = el(doc, 'canvas', 'wmg-canvas');
  canvas.setAttribute('tabindex', '0');
  canvas.setAttribute('aria-label', '记忆星图画布（方向键平移，加减键缩放，0 适配视图）');
  canvas.setAttribute('data-role', 'galaxy-canvas');
  canvasWrap.appendChild(canvas);

  const hud = el(doc, 'div', 'wmg-hud');
  const hudMode = el(doc, 'span', 'wmg-hud-pill', '明细视图');
  const hudCounts = el(doc, 'span', 'wmg-hud-pill', '视口 0');
  const hudScale = el(doc, 'span', 'wmg-hud-pill', '100%');
  hud.appendChild(hudMode);
  hud.appendChild(hudCounts);
  hud.appendChild(hudScale);
  canvasWrap.appendChild(hud);

  const legend = el(
    doc,
    'div',
    'wmg-legend',
    '实心亮度=使用次数(log1p) · 空心环=使用次数未知 · 线宽=强度 · 虚线=强度未知',
  );
  canvasWrap.appendChild(legend);

  const tooltip = el(doc, 'div', 'wmg-tooltip wmg-hidden');
  tooltip.setAttribute('data-role', 'tooltip');
  const tooltipTitle = el(doc, 'div', 'wmg-tooltip-title');
  const tooltipBody = el(doc, 'div');
  tooltip.appendChild(tooltipTitle);
  tooltip.appendChild(tooltipBody);
  canvasWrap.appendChild(tooltip);
  stage.appendChild(canvasWrap);

  const timelineBox = el(doc, 'div', 'wmg-timeline');
  const timelineHead = el(doc, 'div', 'wmg-timeline-head');
  const timelineTitle = el(doc, 'span', 'wmg-timeline-title', '新增时间轴（按创建时间）');
  const timelineReadout = el(doc, 'span', 'wmg-timeline-readout', '全部时间');
  const playBtn = el(doc, 'button', '', '播放新增');
  playBtn.type = 'button';
  playBtn.setAttribute('data-role', 'timeline-play');
  const timelineResetBtn = el(doc, 'button', '', '全部');
  timelineResetBtn.type = 'button';
  timelineResetBtn.setAttribute('data-role', 'timeline-reset');
  timelineHead.appendChild(timelineTitle);
  timelineHead.appendChild(timelineReadout);
  timelineHead.appendChild(playBtn);
  timelineHead.appendChild(timelineResetBtn);
  timelineBox.appendChild(timelineHead);

  const timelineBars = el(doc, 'div', 'wmg-timeline-bars');
  timelineBars.setAttribute('aria-hidden', 'true');
  timelineBox.appendChild(timelineBars);

  const timelineSlider = el(doc, 'input', 'wmg-timeline-slider');
  timelineSlider.type = 'range';
  timelineSlider.min = '0';
  timelineSlider.max = '0';
  timelineSlider.value = '0';
  timelineSlider.setAttribute('aria-label', '按创建时间筛选新增节点');
  timelineSlider.setAttribute('data-role', 'timeline-slider');
  timelineBox.appendChild(timelineSlider);

  const timelineNote = el(doc, 'div', 'wmg-timeline-note', TIMELINE_NOTE);
  timelineNote.setAttribute('data-role', 'timeline-note');
  timelineBox.appendChild(timelineNote);
  stage.appendChild(timelineBox);

  // 右栏：只读详情
  const detailPanel = el(doc, 'div', 'wmg-detail');
  detailPanel.setAttribute('role', 'region');
  detailPanel.setAttribute('aria-label', '记忆节点只读详情');
  detailPanel.setAttribute('data-role', 'detail-panel');

  body.appendChild(sidebar);
  body.appendChild(stage);
  body.appendChild(detailPanel);
  root.appendChild(body);

  // 挂载到容器
  container.textContent = '';
  container.appendChild(root);

  // ── 核心状态 ──
  const filterState = createInitialFilterState();
  let graph = normalizeSnapshot(snapshot);
  let layout = computeGalaxyLayout(graph);
  let spatial = buildSpatialIndex(graph, layout);
  let timelineData = buildTimelineBuckets(graph, 24);
  let filtered = applyFilters(graph, filterState);
  let focus = null;
  let timelineStepIndex = 0;

  const renderer = createGalaxyCanvasRenderer(canvas, {
    onStats(stats) {
      hudMode.textContent = stats.modeLabel;
      hudCounts.textContent = stats.mode === 'cluster'
        ? `聚簇 ${stats.clusterCount} · 视口 ${stats.inViewportNodes} · 边 ${stats.drawnEdges}`
        : `视口 ${stats.inViewportNodes} · 边 ${stats.drawnEdges}`;
      hudScale.textContent = `${Math.round(stats.scale * 100)}%`;
    },
  });

  function setMobilePane(pane) {
    root.setAttribute('data-mobile-pane', pane);
    for (const [key, btn] of tabButtons.entries()) {
      btn.setAttribute('aria-pressed', key === pane ? 'true' : 'false');
    }
    if (pane === 'map') {
      syncCanvasSize();
      renderer.requestRender();
    }
  }

  function syncCanvasSize() {
    const rect = typeof canvasWrap.getBoundingClientRect === 'function'
      ? canvasWrap.getBoundingClientRect()
      : null;
    const w = rect && rect.width > 0 ? rect.width : (canvasWrap.clientWidth || 720);
    const h = rect && rect.height > 0 ? rect.height : (canvasWrap.clientHeight || 420);
    renderer.setSize(w, h, win.devicePixelRatio || 1);
  }

  function updateLayoutAttribute() {
    const mode = resolveLayoutMode(getContainerWidth(container));
    root.setAttribute('data-layout', mode);
    syncCanvasSize();
  }

  function rebuildKindButtons() {
    kindGroup.textContent = '';
    const kindsToShow = VALID_KINDS.slice();
    if (graph.kindsPresent.includes('unknown')) {
      kindsToShow.push('unknown');
    }
    for (const kind of kindsToShow) {
      const meta = getKindMeta(kind);
      const btn = el(doc, 'button', 'wmg-kind-chip');
      btn.type = 'button';
      btn.setAttribute('data-kind', kind);
      btn.setAttribute('aria-pressed', filterState.kinds.has(kind) ? 'true' : 'false');
      const dot = el(doc, 'span', 'wmg-dot');
      dot.style.backgroundColor = meta.color;
      btn.appendChild(dot);
      btn.appendChild(el(doc, 'span', '', meta.label));
      listen(btn, 'click', () => {
        if (filterState.kinds.has(kind)) {
          filterState.kinds.delete(kind);
        } else {
          filterState.kinds.add(kind);
        }
        btn.setAttribute('aria-pressed', filterState.kinds.has(kind) ? 'true' : 'false');
        onFilterChanged();
      });
      kindGroup.appendChild(btn);
    }
  }

  function rebuildScopeOptions() {
    scopeSelect.textContent = '';
    const allOpt = el(doc, 'option', '', '全部已授权域');
    allOpt.value = ALL_SCOPES_KEY;
    scopeSelect.appendChild(allOpt);

    for (const s of graph.scopes) {
      const opt = el(doc, 'option', '', s);
      opt.value = s;
      scopeSelect.appendChild(opt);
    }
    if (graph.hasUnknownScope) {
      const uOpt = el(doc, 'option', '', UNKNOWN_TEXT);
      uOpt.value = UNKNOWN_SCOPE_KEY;
      scopeSelect.appendChild(uOpt);
    }

    const validValues = new Set([ALL_SCOPES_KEY, ...graph.scopes]);
    if (graph.hasUnknownScope) validValues.add(UNKNOWN_SCOPE_KEY);
    if (!validValues.has(filterState.scope)) {
      filterState.scope = ALL_SCOPES_KEY;
    }
    scopeSelect.value = filterState.scope;
  }

  function rebuildTimelineUI() {
    timelineBars.textContent = '';
    const buckets = timelineData.buckets;
    const count = buckets.length;

    if (count === 0) {
      timelineSlider.min = '0';
      timelineSlider.max = '0';
      timelineSlider.value = '0';
      timelineSlider.disabled = true;
      playBtn.disabled = true;
      timelineResetBtn.disabled = true;
      timelineReadout.textContent = timelineData.unknownCount > 0
        ? `无已知创建时间（${timelineData.unknownCount} 项未知）`
        : '无时间数据';
      return;
    }

    timelineSlider.disabled = false;
    playBtn.disabled = false;
    timelineResetBtn.disabled = false;
    timelineSlider.min = '0';
    timelineSlider.max = String(count);
    if (filterState.timelineMaxAt === null) {
      timelineStepIndex = count;
    } else {
      let matched = count;
      for (let i = 0; i < count; i += 1) {
        if (buckets[i].endAt >= filterState.timelineMaxAt) {
          matched = i + 1;
          break;
        }
      }
      timelineStepIndex = matched;
    }
    timelineSlider.value = String(timelineStepIndex);

    for (let i = 0; i < count; i += 1) {
      const b = buckets[i];
      const bar = el(doc, 'div', 'wmg-timeline-bar');
      const pct = timelineData.maxBucketAdded > 0
        ? Math.max(12, Math.round((b.added / timelineData.maxBucketAdded) * 100))
        : 12;
      bar.style.height = `${pct}%`;
      if (i < timelineStepIndex) bar.classList.add('is-active');
      timelineBars.appendChild(bar);
    }

    updateTimelineReadout();
  }

  function updateTimelineReadout() {
    const buckets = timelineData.buckets;
    const count = buckets.length;
    if (count === 0) return;

    const bars = timelineBars.children;
    for (let i = 0; i < bars.length; i += 1) {
      if (i < timelineStepIndex) bars[i].classList.add('is-active');
      else bars[i].classList.remove('is-active');
    }

    if (filterState.timelineMaxAt === null) {
      const suffix = timelineData.unknownCount > 0 ? `（含时间未知 ${timelineData.unknownCount}）` : '';
      timelineReadout.textContent = `全部时间 · 已知 ${timelineData.knownCount} 项${suffix}`;
    } else {
      const idx = Math.max(0, Math.min(count - 1, timelineStepIndex - 1));
      const b = buckets[idx];
      timelineReadout.textContent = `截至 ${formatTimestamp(filterState.timelineMaxAt)} · 累计新增 ${b.cumulative}`;
    }
  }

  function updateHeaderAndBanner() {
    asOfEl.textContent = `截至 ${formatTimestamp(graph.asOf)}`;
    countBadge.textContent = `${filtered.visibleIndices.length}/${graph.nodes.length} 节点 · ${filtered.visibleEdgeIndices.length}/${graph.edges.length} 边`;

    const messages = summarizeDiagnostics(graph);
    if (messages.length > 0) {
      diagBadge.classList.remove('wmg-hidden');
      diagBadge.textContent = `数据提示 ${messages.length}`;
      banner.classList.remove('wmg-hidden');
      const isBad = graph.diagnostics.versionStatus !== 'ok' || graph.diagnostics.invalidPayload;
      banner.classList.toggle('wmg-banner-bad', isBad);
      diagBadge.classList.toggle('wmg-badge-bad', isBad);
      diagBadge.classList.toggle('wmg-badge-warn', !isBad);
      banner.textContent = messages.join('；');
    } else {
      diagBadge.classList.add('wmg-hidden');
      banner.classList.add('wmg-hidden');
      banner.textContent = '';
    }
  }

  function renderList() {
    const visible = filtered.visibleIndices;
    const total = visible.length;
    listSummary.textContent = `列表 ${total} 项`;
    listbox.setAttribute('aria-activedescendant', '');
    listSlice.textContent = '';

    if (total === 0) {
      listSpacer.style.height = 'auto';
      listSlice.style.transform = 'translateY(0px)';
      const empty = el(
        doc,
        'div',
        'wmg-detail-empty',
        graph.nodes.length === 0 ? '快照无记忆节点。' : '当前筛选条件下无匹配节点。',
      );
      empty.style.margin = '10px';
      listSlice.appendChild(empty);
      return;
    }

    listSpacer.style.height = `${total * LIST_ITEM_HEIGHT}px`;
    const viewportHeight = listbox.clientHeight || 0;
    const scrollTop = listbox.scrollTop || 0;

    let start = 0;
    let end = Math.min(total, DEFAULT_VIRTUAL_ROWS);
    if (viewportHeight > 0) {
      start = Math.max(0, Math.floor(scrollTop / LIST_ITEM_HEIGHT) - LIST_OVERSCAN);
      end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / LIST_ITEM_HEIGHT) + LIST_OVERSCAN);
    }

    // 若键盘激活项在当前渲染窗外，调整切片确保可访问
    if (filterState.activeListIndex >= 0 && filterState.activeListIndex < total) {
      if (filterState.activeListIndex < start) {
        start = Math.max(0, filterState.activeListIndex - 2);
        end = Math.min(total, start + DEFAULT_VIRTUAL_ROWS);
      } else if (filterState.activeListIndex >= end) {
        end = Math.min(total, filterState.activeListIndex + 3);
        start = Math.max(0, end - DEFAULT_VIRTUAL_ROWS);
      }
    }

    listSlice.style.transform = `translateY(${start * LIST_ITEM_HEIGHT}px)`;

    for (let listIdx = start; listIdx < end; listIdx += 1) {
      const node = graph.nodes[visible[listIdx]];
      const meta = getKindMeta(node.kind);
      const isSelected = filterState.selectedId === node.id;
      const isActive = filterState.activeListIndex === listIdx;

      const row = el(doc, 'div', 'wmg-list-item');
      row.id = `wmg-opt-${listIdx}`;
      row.setAttribute('role', 'option');
      row.setAttribute('data-node-id', node.id);
      row.setAttribute('data-list-index', String(listIdx));
      row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isSelected) row.classList.add('is-selected');
      if (isActive) {
        row.classList.add('is-active');
        listbox.setAttribute('aria-activedescendant', row.id);
      }

      const top = el(doc, 'div', 'wmg-list-item-top');
      const dot = el(doc, 'span', 'wmg-dot');
      dot.style.backgroundColor = meta.color;
      const label = el(doc, 'span', 'wmg-list-label', node.label ?? UNKNOWN_TEXT);
      const hits = el(doc, 'span', 'wmg-badge', `用 ${formatCount(node.hitsUsed)}`);
      top.appendChild(dot);
      top.appendChild(label);
      top.appendChild(hits);

      const sub = el(
        doc,
        'div',
        'wmg-list-sub',
        `${meta.label} · ${node.scope ?? UNKNOWN_TEXT} · ${node.id}`,
      );
      row.appendChild(top);
      row.appendChild(sub);

      listen(row, 'click', () => {
        filterState.activeListIndex = listIdx;
        selectNode(node.id, true);
      });
      listSlice.appendChild(row);
    }
  }

  function addKvRow(parent, key, value) {
    const row = el(doc, 'div', 'wmg-kv-row');
    row.appendChild(el(doc, 'span', 'wmg-kv-key', key));
    row.appendChild(el(doc, 'span', 'wmg-kv-val', value));
    parent.appendChild(row);
  }

  function renderDetail() {
    detailPanel.textContent = '';

    if (!focus) {
      const msg = graph.nodes.length === 0
        ? '当前快照为空，未加载任何演示数据。请由主线鉴权后注入 version: 1 快照。'
        : filtered.visibleIndices.length === 0
          ? '当前筛选条件下没有可见节点，详情已清空。'
          : '点击星图中的节点，或在左侧列表中用键盘 ↑↓ 与 Enter 选择节点以查看详情和直接关联。';
      const empty = el(doc, 'div', 'wmg-detail-empty', msg);
      empty.setAttribute('data-role', 'detail-empty');
      detailPanel.appendChild(empty);
      return;
    }

    const node = focus.node;
    const meta = getKindMeta(node.kind);

    const heading = el(doc, 'h3', 'wmg-detail-title', node.label ?? UNKNOWN_TEXT);
    heading.setAttribute('data-role', 'detail-title');
    detailPanel.appendChild(heading);

    const tags = el(doc, 'div', 'wmg-detail-tags');
    const kindBadge = el(doc, 'span', 'wmg-badge', meta.label);
    kindBadge.style.borderColor = meta.color;
    tags.appendChild(kindBadge);
    tags.appendChild(el(doc, 'span', 'wmg-badge', `域：${node.scope ?? UNKNOWN_TEXT}`));
    tags.appendChild(el(doc, 'span', 'wmg-badge', `ID：${node.id}`));
    detailPanel.appendChild(tags);

    const statsGrid = el(doc, 'div', 'wmg-stats-grid');
    [
      ['使用次数', formatCount(node.hitsUsed)],
      ['注入次数', formatCount(node.hitsInjected)],
      ['检索次数', formatCount(node.hitsRetrieved)],
    ].forEach(([label, val]) => {
      const box = el(doc, 'div', 'wmg-stat-box');
      box.appendChild(el(doc, 'div', 'wmg-stat-label', label));
      box.appendChild(el(doc, 'div', 'wmg-stat-value', val));
      statsGrid.appendChild(box);
    });
    detailPanel.appendChild(statsGrid);

    const kv = el(doc, 'div', 'wmg-kv');
    addKvRow(kv, '来源标签', node.sourceLabel ?? UNKNOWN_TEXT);
    addKvRow(kv, '创建时间', formatTimestamp(node.createdAt));
    addKvRow(kv, '最近使用', formatTimestamp(node.lastUsedAt));
    addKvRow(
      kv,
      '对数亮度',
      node.brightness.known ? `${Math.round(node.brightness.value * 100)}%（log1p 当前统计）` : UNKNOWN_TEXT,
    );
    addKvRow(kv, '可见直接关联', `${focus.relations.length} 条`);
    detailPanel.appendChild(kv);

    detailPanel.appendChild(el(doc, 'div', 'wmg-section-title', '摘要（纯文本只读）'));
    const summaryBox = el(doc, 'div', 'wmg-summary-box', node.summary ?? UNKNOWN_TEXT);
    summaryBox.setAttribute('data-role', 'detail-summary');
    detailPanel.appendChild(summaryBox);

    detailPanel.appendChild(el(doc, 'div', 'wmg-section-title', `直接关联邻居（${focus.relations.length}）`));
    if (focus.relations.length === 0) {
      detailPanel.appendChild(el(doc, 'div', 'wmg-detail-empty', '当前可见范围内无直接关联边。'));
      return;
    }

    const nList = el(doc, 'div', 'wmg-neighbor-list');
    const limit = Math.min(focus.relations.length, MAX_RENDERED_NEIGHBORS);
    for (let i = 0; i < limit; i += 1) {
      const rel = focus.relations[i];
      const nMeta = getKindMeta(rel.neighbor.kind);
      const btn = el(doc, 'button', 'wmg-neighbor-btn');
      btn.type = 'button';
      btn.setAttribute('data-neighbor-id', rel.neighbor.id);

      const top = el(doc, 'div', 'wmg-neighbor-btn-top');
      const dot = el(doc, 'span', 'wmg-dot');
      dot.style.backgroundColor = nMeta.color;
      top.appendChild(dot);
      top.appendChild(el(doc, 'span', 'wmg-neighbor-name', rel.neighbor.label ?? UNKNOWN_TEXT));
      top.appendChild(el(doc, 'span', 'wmg-badge', rel.direction === 'out' ? '出边' : '入边'));

      const metaLine = el(
        doc,
        'div',
        'wmg-neighbor-meta',
        `类型：${rel.kind ?? UNKNOWN_TEXT} · 强度：${formatStrength(rel.strength)} · ${rel.neighbor.id}`,
      );
      btn.appendChild(top);
      btn.appendChild(metaLine);
      listen(btn, 'click', () => {
        selectNode(rel.neighbor.id, true);
      });
      nList.appendChild(btn);
    }
    if (focus.relations.length > limit) {
      nList.appendChild(el(doc, 'div', 'wmg-header-meta', `其余 ${focus.relations.length - limit} 条关联已折叠`));
    }
    detailPanel.appendChild(nList);
  }

  function pushScene() {
    renderer.setScene({
      graph,
      layout,
      spatial,
      filtered,
      focus,
      hoveredId: filterState.hoveredId,
      lodMode: filterState.lodMode,
    });
  }

  function refreshView() {
    focus = getSelectionFocus(graph, filtered.visibleIdSet, filterState.selectedId);
    updateHeaderAndBanner();
    renderList();
    renderDetail();
    pushScene();
  }

  function onFilterChanged() {
    stopTimelinePlay();
    // 筛选变更后统一清空详情与选中，避免残留旧上下文
    clearSelectionState(filterState);
    filterState.hoveredId = null;
    hideTooltip();
    filtered = applyFilters(graph, filterState);
    refreshView();
  }

  function selectNode(nodeId, shouldFocusCamera = false) {
    if (!nodeId || !filtered.visibleIdSet.has(nodeId)) {
      filterState.selectedId = null;
      filterState.activeListIndex = -1;
      refreshView();
      return;
    }

    filterState.selectedId = nodeId;
    const node = graph.nodeById.get(nodeId);
    const listPos = filtered.visibleIndices.indexOf(node.index);
    if (listPos >= 0) {
      filterState.activeListIndex = listPos;
      if (listbox.clientHeight > 0) {
        const top = listPos * LIST_ITEM_HEIGHT;
        const bottom = top + LIST_ITEM_HEIGHT;
        if (top < listbox.scrollTop) {
          listbox.scrollTop = top;
        } else if (bottom > listbox.scrollTop + listbox.clientHeight) {
          listbox.scrollTop = bottom - listbox.clientHeight;
        }
      }
    }

    if (shouldFocusCamera && node) {
      renderer.focusWorldPoint(layout.xs[node.index], layout.ys[node.index], 1.35);
    }
    refreshView();
  }

  function showTooltip(node, clientX, clientY) {
    const wrapRect = typeof canvasWrap.getBoundingClientRect === 'function'
      ? canvasWrap.getBoundingClientRect()
      : { left: 0, top: 0, width: 640, height: 400 };
    const x = clientX - wrapRect.left;
    const y = clientY - wrapRect.top;
    const left = Math.max(8, Math.min((wrapRect.width || 640) - 248, x + 14));
    const top = Math.max(8, Math.min((wrapRect.height || 400) - 86, y + 14));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
    tooltipTitle.textContent = node.label ?? UNKNOWN_TEXT;
    const meta = getKindMeta(node.kind);
    tooltipBody.textContent = `${meta.label} · ${node.scope ?? UNKNOWN_TEXT} · 使用 ${formatCount(node.hitsUsed)} · 关联 ${graph.degree[node.index] || 0}`;
    tooltip.classList.remove('wmg-hidden');
  }

  function hideTooltip() {
    tooltip.classList.add('wmg-hidden');
  }

  // ── 事件绑定 ──
  for (const [pane, btn] of tabButtons.entries()) {
    listen(btn, 'click', () => setMobilePane(pane));
  }

  listen(lodSelect, 'change', () => {
    filterState.lodMode = lodSelect.value;
    pushScene();
  });

  listen(zoomInBtn, 'click', () => renderer.zoomAt(1.32));
  listen(zoomOutBtn, 'click', () => renderer.zoomAt(1 / 1.32));
  listen(fitBtn, 'click', () => renderer.fitBounds(layout.bounds));

  listen(searchInput, 'input', () => {
    filterState.search = searchInput.value;
    onFilterChanged();
  });

  listen(scopeSelect, 'change', () => {
    filterState.scope = scopeSelect.value;
    onFilterChanged();
  });

  listen(dateFromInput, 'change', () => {
    filterState.dateFrom = dateFromInput.value;
    onFilterChanged();
  });

  listen(dateToInput, 'change', () => {
    filterState.dateTo = dateToInput.value;
    onFilterChanged();
  });

  listen(unknownDateCheck, 'change', () => {
    filterState.includeUnknownDate = Boolean(unknownDateCheck.checked);
    onFilterChanged();
  });

  listen(resetFilterBtn, 'click', () => {
    stopTimelinePlay();
    filterState.search = '';
    filterState.kinds = new Set([...VALID_KINDS, 'unknown']);
    filterState.scope = ALL_SCOPES_KEY;
    filterState.dateFrom = '';
    filterState.dateTo = '';
    filterState.includeUnknownDate = false;
    filterState.timelineMaxAt = null;
    searchInput.value = '';
    dateFromInput.value = '';
    dateToInput.value = '';
    unknownDateCheck.checked = false;
    scopeSelect.value = ALL_SCOPES_KEY;
    rebuildKindButtons();
    rebuildTimelineUI();
    onFilterChanged();
  });

  listen(listbox, 'scroll', () => {
    renderList();
  });

  listen(listbox, 'keydown', (ev) => {
    const total = filtered.visibleIndices.length;
    const key = ev.key;
    if (
      key === 'ArrowDown'
      || key === 'ArrowUp'
      || key === 'Home'
      || key === 'End'
      || key === 'PageDown'
      || key === 'PageUp'
    ) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (total === 0) return;
      const pageSize = Math.max(1, Math.floor((listbox.clientHeight || 300) / LIST_ITEM_HEIGHT));
      const next = getNextListIndex(filterState.activeListIndex, key, total, pageSize);
      filterState.activeListIndex = next;
      const node = graph.nodes[filtered.visibleIndices[next]];
      if (listbox.clientHeight > 0) {
        const top = next * LIST_ITEM_HEIGHT;
        const bottom = top + LIST_ITEM_HEIGHT;
        if (top < listbox.scrollTop) listbox.scrollTop = top;
        else if (bottom > listbox.scrollTop + listbox.clientHeight) listbox.scrollTop = bottom - listbox.clientHeight;
      }
      selectNode(node.id, true);
    } else if (key === 'Enter' || key === ' ') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (total === 0) return;
      const idx = filterState.activeListIndex >= 0 ? filterState.activeListIndex : 0;
      const node = graph.nodes[filtered.visibleIndices[idx]];
      if (node) selectNode(node.id, true);
    } else if (key === 'Escape') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      clearSelectionState(filterState);
      refreshView();
    }
  });

  // ── 时间轴控制 ──
  function applyTimelineStep(stepValue, fromPlay = false) {
    const count = timelineData.buckets.length;
    if (count === 0) return;
    const step = Math.max(0, Math.min(count, Math.round(stepValue)));
    timelineStepIndex = step;
    if (step === count) {
      filterState.timelineMaxAt = null;
    } else if (step === 0) {
      filterState.timelineMaxAt = timelineData.minAt - 1;
    } else {
      filterState.timelineMaxAt = timelineData.buckets[step - 1].endAt;
    }
    timelineSlider.value = String(step);
    updateTimelineReadout();
    if (!fromPlay) stopTimelinePlay();
    clearSelectionState(filterState);
    filtered = applyFilters(graph, filterState);
    refreshView();
  }

  listen(timelineSlider, 'input', () => {
    applyTimelineStep(Number(timelineSlider.value), false);
  });

  listen(timelineResetBtn, 'click', () => {
    applyTimelineStep(timelineData.buckets.length, false);
  });

  listen(playBtn, 'click', () => {
    if (timelineTimer !== null) {
      stopTimelinePlay();
      return;
    }
    const count = timelineData.buckets.length;
    if (count === 0) return;
    if (timelineStepIndex >= count) {
      timelineStepIndex = 0;
    }
    playBtn.textContent = '暂停';
    timelineTimer = setInterval(() => {
      if (destroyed) {
        stopTimelinePlay();
        return;
      }
      const next = timelineStepIndex + 1;
      if (next > count) {
        stopTimelinePlay();
        return;
      }
      applyTimelineStep(next, true);
      if (next >= count) {
        stopTimelinePlay();
      }
    }, TIMELINE_STEP_MS);
  });

  // ── 画布指针与键盘交互 ──
  const activePointers = new Map();
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let lastPinchDist = null;

  function getCanvasLocalPoint(ev) {
    const rect = typeof canvas.getBoundingClientRect === 'function'
      ? canvas.getBoundingClientRect()
      : { left: 0, top: 0 };
    return {
      x: (ev.clientX ?? 0) - rect.left,
      y: (ev.clientY ?? 0) - rect.top,
    };
  }

  function pickNodeAtScreen(sx, sy) {
    const world = renderer.screenToWorld(sx, sy);
    const scale = renderer.getTransform().scale;
    const hitRadiusWorld = Math.max(8, 12) / scale;
    const selectedIndex = focus ? focus.node.index : -1;
    return hitTestPoint(
      spatial,
      layout,
      graph,
      world.x,
      world.y,
      hitRadiusWorld,
      filtered.visibleMask,
      selectedIndex,
    );
  }

  listen(canvas, 'pointerdown', (ev) => {
    if (typeof canvas.setPointerCapture === 'function' && ev.pointerId !== undefined) {
      try { canvas.setPointerCapture(ev.pointerId); } catch {}
    }
    const pt = getCanvasLocalPoint(ev);
    activePointers.set(ev.pointerId ?? 'mouse', pt);
    if (activePointers.size === 1) {
      dragMoved = false;
      dragStartX = pt.x;
      dragStartY = pt.y;
      canvas.classList.add('is-dragging');
    } else if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    }
  });

  listen(canvas, 'pointermove', (ev) => {
    const pt = getCanvasLocalPoint(ev);
    const pid = ev.pointerId ?? 'mouse';

    if (activePointers.has(pid)) {
      const prevPt = activePointers.get(pid);
      activePointers.set(pid, pt);
      if (activePointers.size === 2) {
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (lastPinchDist && dist > 1) {
          const midX = (pts[0].x + pts[1].x) * 0.5;
          const midY = (pts[0].y + pts[1].y) * 0.5;
          renderer.zoomAt(dist / lastPinchDist, midX, midY);
        }
        lastPinchDist = dist;
        dragMoved = true;
        hideTooltip();
        return;
      }
      const dx = pt.x - prevPt.x;
      const dy = pt.y - prevPt.y;
      if (Math.hypot(pt.x - dragStartX, pt.y - dragStartY) > 4) {
        dragMoved = true;
      }
      if (dragMoved) {
        renderer.panBy(dx, dy);
        hideTooltip();
      }
      return;
    }

    const idx = pickNodeAtScreen(pt.x, pt.y);
    if (idx >= 0) {
      const node = graph.nodes[idx];
      if (filterState.hoveredId !== node.id) {
        filterState.hoveredId = node.id;
        pushScene();
      }
      showTooltip(node, ev.clientX ?? pt.x, ev.clientY ?? pt.y);
    } else {
      if (filterState.hoveredId !== null) {
        filterState.hoveredId = null;
        pushScene();
      }
      hideTooltip();
    }
  });

  function onPointerFinish(ev) {
    const pid = ev.pointerId ?? 'mouse';
    const pt = getCanvasLocalPoint(ev);
    const wasSingle = activePointers.size === 1 && activePointers.has(pid);
    activePointers.delete(pid);
    if (activePointers.size < 2) lastPinchDist = null;
    if (activePointers.size === 0) canvas.classList.remove('is-dragging');

    if (wasSingle && !dragMoved && ev.type === 'pointerup') {
      const idx = pickNodeAtScreen(pt.x, pt.y);
      if (idx >= 0) {
        selectNode(graph.nodes[idx].id, false);
      } else {
        clearSelectionState(filterState);
        refreshView();
      }
    }
  }

  listen(canvas, 'pointerup', onPointerFinish);
  listen(canvas, 'pointercancel', onPointerFinish);
  listen(canvas, 'pointerleave', () => {
    if (filterState.hoveredId !== null) {
      filterState.hoveredId = null;
      pushScene();
    }
    hideTooltip();
  });

  listen(canvas, 'dblclick', (ev) => {
    const pt = getCanvasLocalPoint(ev);
    const idx = pickNodeAtScreen(pt.x, pt.y);
    if (idx >= 0) {
      selectNode(graph.nodes[idx].id, true);
    } else {
      renderer.zoomAt(1.5, pt.x, pt.y);
    }
  });

  listen(canvas, 'wheel', (ev) => {
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    const pt = getCanvasLocalPoint(ev);
    const delta = ev.deltaY || 0;
    const factor = delta < 0 ? 1.15 : 1 / 1.15;
    renderer.zoomAt(factor, pt.x, pt.y);
  }, { passive: false });

  listen(canvas, 'keydown', (ev) => {
    const key = ev.key;
    if (key === '+' || key === '=') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      renderer.zoomAt(1.25);
    } else if (key === '-' || key === '_') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      renderer.zoomAt(1 / 1.25);
    } else if (key === '0') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      renderer.fitBounds(layout.bounds);
    } else if (key === 'ArrowLeft') {
      renderer.panBy(48, 0);
    } else if (key === 'ArrowRight') {
      renderer.panBy(-48, 0);
    } else if (key === 'ArrowUp') {
      renderer.panBy(0, 48);
    } else if (key === 'ArrowDown') {
      renderer.panBy(0, -48);
    } else if (key === 'Escape') {
      clearSelectionState(filterState);
      refreshView();
    }
  });

  // ── 响应式尺寸观察 ──
  let resizeObserver = null;
  if (typeof win.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(() => {
      if (destroyed) return;
      updateLayoutAttribute();
    });
    resizeObserver.observe(container);
  } else {
    listen(win, 'resize', () => {
      if (destroyed) return;
      updateLayoutAttribute();
    });
  }

  // 初次渲染
  rebuildKindButtons();
  rebuildScopeOptions();
  rebuildTimelineUI();
  syncCanvasSize();
  renderer.fitBounds(layout.bounds);
  refreshView();

  // ── 对外控制器 ──
  const controller = {
    update(nextSnapshot) {
      if (destroyed) return;
      stopTimelinePlay();
      graph = normalizeSnapshot(nextSnapshot);
      layout = computeGalaxyLayout(graph);
      spatial = buildSpatialIndex(graph, layout);
      timelineData = buildTimelineBuckets(graph, 24);
      rebuildKindButtons();
      rebuildScopeOptions();
      rebuildTimelineUI();
      filtered = applyFilters(graph, filterState);
      const reconciled = reconcileSelectionAfterFilter(filterState.selectedId, filtered.visibleIdSet);
      filterState.selectedId = reconciled.selectedId;
      if (reconciled.cleared) {
        filterState.activeListIndex = -1;
      }
      filterState.hoveredId = null;
      hideTooltip();
      renderer.fitBounds(layout.bounds);
      refreshView();
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopTimelinePlay();
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      while (listeners.length > 0) {
        const unbind = listeners.pop();
        unbind();
      }
      renderer.destroy();
      activePointers.clear();
      if (root.parentNode) {
        root.parentNode.removeChild(root);
      }
      if (mountedControllers.get(container) === controller) {
        mountedControllers.delete(container);
      }
    },
  };

  mountedControllers.set(container, controller);
  return controller;
}
