import {
  ALL_SCOPES_KEY,
  UNKNOWN_SCOPE_KEY,
  UNKNOWN_TEXT,
  VALID_KINDS,
  formatCount,
  formatStrength,
  formatTimestamp,
  getKindMeta,
  toDateKey,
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
  computeBaseVisibleMask,
  computeStageComparison,
  createInitialFilterState,
  getNextListIndex,
  getSelectionFocus,
  reconcileSelectionAfterUpdate,
} from './state.mjs';
import { SCOPED_CSS } from './styles.mjs';

const LIST_ITEM_HEIGHT = 50;
const LIST_OVERSCAN = 6;
const DEFAULT_VIRTUAL_ROWS = 40;
const TIMELINE_STEP_MS = 180;
const MAX_RENDERED_NEIGHBORS = 120;
const MAX_SELECTION_HISTORY = 24;

const LEGEND_BY_METRIC = {
  hitsUsed: '实心亮度=真实使用次数(log1p) · 空心环=次数未知 · 虚线外环=匿名无日期成员 · 虚线边=强度未知',
  degree: '实心亮度=当前可见连接数量(log1p，非亲密度) · 虚线外环=匿名无日期成员 · 虚线边=强度未知',
};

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

function formatSigned(num) {
  return num > 0 ? `+${num}` : String(num);
}

/**
 * 挂载只读记忆星图到指定容器。
 * - 不发起网络请求、不使用演示数据兜底、不持久化私有数据。
 * - 全部来自 snapshot 的文本均通过 textContent 渲染。
 * - 重复挂载同一容器会自动销毁前一个实例。
 * - 兼容 mount(container, snapshot) 两参调用；可选 options.now 用于注入确定性时钟。
 */
export function mount(container, snapshot, options = {}) {
  if (!container || typeof container !== 'object' || !container.ownerDocument) {
    throw new TypeError('mount(container, snapshot): container 必须是有效的 DOM 元素');
  }

  const prev = mountedControllers.get(container);
  if (prev) {
    prev.destroy();
  }

  const clockNow = typeof options?.now === 'function' ? options.now : () => Date.now();
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const listeners = [];
  let destroyed = false;
  let timelineTimer = null;
  let selectionHistory = [];

  function listen(target, type, handler, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, opts);
    listeners.push(() => {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, handler, opts);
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

  const metricToggle = el(doc, 'div', 'wmg-metric-toggle');
  metricToggle.setAttribute('role', 'group');
  metricToggle.setAttribute('aria-label', '节点大小与亮度指标');
  metricToggle.setAttribute('data-role', 'metric-toggle');
  const metricHitsBtn = el(doc, 'button', '', '按真实使用次数');
  metricHitsBtn.type = 'button';
  metricHitsBtn.setAttribute('data-metric', 'hitsUsed');
  metricHitsBtn.setAttribute('aria-pressed', 'true');
  const metricDegreeBtn = el(doc, 'button', '', '按连接数量');
  metricDegreeBtn.type = 'button';
  metricDegreeBtn.setAttribute('data-metric', 'degree');
  metricDegreeBtn.setAttribute('aria-pressed', 'false');
  metricToggle.appendChild(metricHitsBtn);
  metricToggle.appendChild(metricDegreeBtn);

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

  actions.appendChild(metricToggle);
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

  // ── 诊断与全零使用提示横幅 ──
  const banner = el(doc, 'div', 'wmg-banner wmg-hidden');
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-role', 'diagnostics-banner');
  root.appendChild(banner);

  const zeroHitsBanner = el(doc, 'div', 'wmg-banner wmg-hidden');
  zeroHitsBanner.setAttribute('role', 'note');
  zeroHitsBanner.setAttribute('data-role', 'zero-hits-banner');
  root.appendChild(zeroHitsBanner);

  // ── 移动端三栏切换 ──
  const mobileTabs = el(doc, 'div', 'wmg-mobile-tabs');
  mobileTabs.setAttribute('role', 'tablist');
  mobileTabs.setAttribute('aria-label', '视图切换');
  const tabOrder = ['map', 'list', 'detail'];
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

  // 左栏：筛选 + 人物快速查找 + 虚拟列表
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

  const quickRow = el(doc, 'div', 'wmg-quick-row');
  const personOnlyBtn = el(doc, 'button', 'wmg-toggle-btn', '仅看人物');
  personOnlyBtn.type = 'button';
  personOnlyBtn.setAttribute('aria-pressed', 'false');
  personOnlyBtn.setAttribute('data-role', 'person-only-toggle');

  const sortSelect = el(doc, 'select');
  sortSelect.setAttribute('aria-label', '列表排序方式');
  sortSelect.setAttribute('data-role', 'sort-select');
  [
    ['default', '默认顺序'],
    ['degree', '按连接数量'],
    ['hitsUsed', '按真实使用次数'],
    ['createdAt', '按入库时间'],
  ].forEach(([val, label]) => {
    const opt = el(doc, 'option', '', label);
    opt.value = val;
    sortSelect.appendChild(opt);
  });
  quickRow.appendChild(personOnlyBtn);
  quickRow.appendChild(sortSelect);
  filtersBox.appendChild(quickRow);

  const personPickerLabel = el(doc, 'label', 'wmg-field', '快速定位人物（仅展示当前快照已有标签）');
  const personPicker = el(doc, 'select');
  personPicker.setAttribute('aria-label', '快速定位人物');
  personPicker.setAttribute('data-role', 'person-picker');
  personPickerLabel.appendChild(personPicker);
  filtersBox.appendChild(personPickerLabel);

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
  unknownDateRow.appendChild(el(doc, 'span', '', '日期/时间轴筛选时保留其他无日期记录'));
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

  // 中栏：Canvas 星图 + 移动端选中快捷条 + 时间轴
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

  const legend = el(doc, 'div', 'wmg-legend', LEGEND_BY_METRIC.hitsUsed);
  legend.setAttribute('data-role', 'legend');
  canvasWrap.appendChild(legend);

  const tooltip = el(doc, 'div', 'wmg-tooltip wmg-hidden');
  tooltip.setAttribute('data-role', 'tooltip');
  const tooltipTitle = el(doc, 'div', 'wmg-tooltip-title');
  const tooltipBody = el(doc, 'div');
  tooltip.appendChild(tooltipTitle);
  tooltip.appendChild(tooltipBody);
  canvasWrap.appendChild(tooltip);
  stage.appendChild(canvasWrap);

  // 移动端画布选中快捷条
  const mobileSelBar = el(doc, 'div', 'wmg-mobile-selbar wmg-hidden');
  mobileSelBar.setAttribute('data-role', 'mobile-selection-bar');
  const mobileSelTitle = el(doc, 'span', 'wmg-mobile-selbar-title', '');
  const mobileSelDetailBtn = el(doc, 'button', '', '查看详情');
  mobileSelDetailBtn.type = 'button';
  const mobileSelFocusBtn = el(doc, 'button', '', '聚焦一跳');
  mobileSelFocusBtn.type = 'button';
  const mobileSelClearBtn = el(doc, 'button', '', '清除');
  mobileSelClearBtn.type = 'button';
  mobileSelBar.appendChild(mobileSelTitle);
  mobileSelBar.appendChild(mobileSelDetailBtn);
  mobileSelBar.appendChild(mobileSelFocusBtn);
  mobileSelBar.appendChild(mobileSelClearBtn);
  stage.appendChild(mobileSelBar);

  // 时间轴与阶段对比
  const timelineBox = el(doc, 'div', 'wmg-timeline');
  const timelineHead = el(doc, 'div', 'wmg-timeline-head');
  const timelineTitle = el(doc, 'span', 'wmg-timeline-title', '新增时间轴（入库时间，左闭右开）');
  const timelineReadout = el(doc, 'span', 'wmg-timeline-readout', '全部时间');
  timelineReadout.setAttribute('data-role', 'timeline-readout');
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
  timelineSlider.setAttribute('aria-label', '按版本入库时间回放当前可见记录');
  timelineSlider.setAttribute('data-role', 'timeline-slider');
  timelineBox.appendChild(timelineSlider);

  const timelineNote = el(doc, 'div', 'wmg-timeline-note', TIMELINE_NOTE);
  timelineNote.setAttribute('data-role', 'timeline-note');
  timelineBox.appendChild(timelineNote);

  const stageContainer = el(doc, 'div', 'wmg-stage-box');
  stageContainer.setAttribute('data-role', 'stage-comparison');
  timelineBox.appendChild(stageContainer);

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

  container.textContent = '';
  container.appendChild(root);

  // ── 核心状态 ──
  const filterState = createInitialFilterState();
  let graph = normalizeSnapshot(snapshot);
  let layout = computeGalaxyLayout(graph);
  let spatial = buildSpatialIndex(graph, layout);
  let baseMask = computeBaseVisibleMask(graph, filterState);
  let timelineData = buildTimelineBuckets(graph, 24, baseMask);
  let stageComparison = computeStageComparison(graph, baseMask);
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

  function updateMetricToggleUI() {
    const isDegree = filterState.displayMetric === 'degree';
    metricHitsBtn.setAttribute('aria-pressed', isDegree ? 'false' : 'true');
    metricDegreeBtn.setAttribute('aria-pressed', isDegree ? 'true' : 'false');
    legend.textContent = isDegree ? LEGEND_BY_METRIC.degree : LEGEND_BY_METRIC.hitsUsed;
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
        onFilterChanged(true);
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

  function rebuildPersonControls() {
    const allPeople = [];
    for (let i = 0; i < graph.nodes.length; i += 1) {
      if (graph.nodes[i].kind === 'person') allPeople.push(graph.nodes[i]);
    }
    personOnlyBtn.textContent = `仅看人物 (${allPeople.length})`;
    personOnlyBtn.setAttribute('aria-pressed', filterState.personOnly ? 'true' : 'false');

    personPicker.textContent = '';
    const placeholder = el(doc, 'option', '', allPeople.length > 0 ? '选择人物节点定位…' : '当前无人物节点');
    placeholder.value = '';
    personPicker.appendChild(placeholder);

    const visiblePeople = [];
    for (let i = 0; i < filtered.visibleIndices.length; i += 1) {
      const node = graph.nodes[filtered.visibleIndices[i]];
      if (node.kind === 'person') visiblePeople.push(node);
    }
    visiblePeople.sort((a, b) => {
      const dd = (filtered.visibleDegree[b.index] || 0) - (filtered.visibleDegree[a.index] || 0);
      if (dd !== 0) return dd;
      return a.id.localeCompare(b.id);
    });

    for (const p of visiblePeople) {
      const deg = filtered.visibleDegree[p.index] || 0;
      const opt = el(doc, 'option', '', `${p.label ?? UNKNOWN_TEXT}（${p.id} · 连 ${deg}）`);
      opt.value = p.id;
      personPicker.appendChild(opt);
    }
    personPicker.disabled = visiblePeople.length === 0;
    personPicker.value = focus && focus.node.kind === 'person' ? focus.node.id : '';
  }

  function renderStageComparison() {
    stageContainer.textContent = '';
    if (!stageComparison || !stageComparison.available) {
      const msg = stageComparison?.reason || '当前记录不足以生成阶段对比。';
      const note = el(doc, 'div', 'wmg-stage-unavailable', `阶段对比不可用：${msg}`);
      stageContainer.appendChild(note);
      return;
    }

    const details = el(doc, 'details');
    const summary = el(
      doc,
      'summary',
      '',
      `阶段对比（前期 vs 近期 · ${stageComparison.distinctDays} 天 / ${stageComparison.datedCount} 条）`,
    );
    details.appendChild(summary);

    const grid = el(doc, 'div', 'wmg-stage-grid');
    const c1 = el(doc, 'div', 'wmg-stage-card');
    c1.appendChild(el(doc, 'div', '', `前期 ${stageComparison.stage1.rangeLabel}`));
    c1.appendChild(el(
      doc,
      'div',
      '',
      `记录 ${stageComparison.stage1.nodes} · 现身成员 ${stageComparison.stage1.members} · 有效边 ${stageComparison.stage1.edges}`,
    ));
    const c2 = el(doc, 'div', 'wmg-stage-card');
    c2.appendChild(el(doc, 'div', '', `近期 ${stageComparison.stage2.rangeLabel}`));
    c2.appendChild(el(
      doc,
      'div',
      '',
      `记录 ${stageComparison.stage2.nodes} · 现身成员 ${stageComparison.stage2.members} · 有效边 ${stageComparison.stage2.edges}`,
    ));

    const delta = el(
      doc,
      'div',
      'wmg-stage-delta',
      `变化：记录 ${formatSigned(stageComparison.delta.nodes)} · 成员 ${formatSigned(stageComparison.delta.members)} · 有效边 ${formatSigned(stageComparison.delta.edges)}。${stageComparison.note}`,
    );
    grid.appendChild(c1);
    grid.appendChild(c2);
    grid.appendChild(delta);
    details.appendChild(grid);
    stageContainer.appendChild(details);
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
        ? `无已知入库时间（${timelineData.unknownCount} 项未知）`
        : '无时间数据';
      renderStageComparison();
      return;
    }

    timelineSlider.disabled = false;
    playBtn.disabled = false;
    timelineResetBtn.disabled = false;
    timelineSlider.min = '0';
    timelineSlider.max = String(count);

    if (filterState.timelineCutoffExclusive === null && filterState.timelineMaxAt === null) {
      timelineStepIndex = count;
    } else {
      const target = filterState.timelineCutoffExclusive ?? (filterState.timelineMaxAt + 1);
      let matched = count;
      for (let i = 0; i < count; i += 1) {
        if (buckets[i].endExclusive >= target) {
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
    renderStageComparison();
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

    if (filterState.timelineCutoffExclusive === null && filterState.timelineMaxAt === null) {
      const parts = [`全部时间 · 有日期 ${timelineData.knownCount}`];
      if (timelineData.datelessMemberCount > 0) parts.push(`无日期成员 ${timelineData.datelessMemberCount}`);
      const otherUnknown = timelineData.unknownCount - timelineData.datelessMemberCount;
      if (otherUnknown > 0) parts.push(`其他未知 ${otherUnknown}`);
      timelineReadout.textContent = parts.join(' · ');
    } else if (timelineStepIndex <= 0) {
      const startKey = toDateKey(timelineData.minAt) || formatTimestamp(timelineData.minAt);
      timelineReadout.textContent = `${startKey} 之前（不含当日） · 记录 0 · 有效边 0 · 成员 0`;
    } else {
      const idx = Math.max(0, Math.min(count - 1, timelineStepIndex - 1));
      const b = buckets[idx];
      const endLabel = formatTimestamp(b.endExclusive);
      timelineReadout.textContent =
        `截至 ${endLabel}（不含）· 记录 ${b.cumulative}（+${b.addedNodes}）· 成员 ${b.cumulativeMembers}（+${b.addedMembers}）· 边 ${b.cumulativeEdges}（+${b.addedEdges}）`;
    }
  }

  function updateHeaderAndBanner() {
    asOfEl.textContent = `截至 ${formatTimestamp(graph.asOf)}`;
    const scopeSuffix = graph.total !== null && graph.count !== null ? `（快照 ${graph.count}/${graph.total}）` : '';
    countBadge.textContent = `${filtered.visibleIndices.length}/${graph.nodes.length} 节点 · ${filtered.visibleEdgeIndices.length}/${graph.edges.length} 边${scopeSuffix}`;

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

    if (graph.allHitsUsedZero && filterState.displayMetric === 'hitsUsed') {
      zeroHitsBanner.classList.remove('wmg-hidden');
      zeroHitsBanner.textContent =
        '当前快照已知的真实使用次数（hitsUsed）均为 0，所有记录仍保留可见。可切换“按连接数量”查看关联结构（连接数量不代表亲密度）。';
    } else {
      zeroHitsBanner.classList.add('wmg-hidden');
      zeroHitsBanner.textContent = '';
    }
  }

  function updateMobileSelectionBar() {
    if (!focus) {
      mobileSelBar.classList.add('wmg-hidden');
      mobileSelTitle.textContent = '';
      return;
    }
    mobileSelBar.classList.remove('wmg-hidden');
    const name = focus.node.label ?? UNKNOWN_TEXT;
    mobileSelTitle.textContent = `${name} · 一跳 ${focus.neighborIdSet.size}`;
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
      const metricBadge = filterState.displayMetric === 'degree'
        ? el(doc, 'span', 'wmg-badge', `连 ${filtered.visibleDegree[node.index] || 0}`)
        : el(doc, 'span', 'wmg-badge', `用 ${formatCount(node.hitsUsed)}`);
      top.appendChild(dot);
      top.appendChild(label);
      top.appendChild(metricBadge);

      const degText = filtered.visibleDegree[node.index] || 0;
      const sub = el(
        doc,
        'div',
        'wmg-list-sub',
        `${meta.label} · ${node.scope ?? UNKNOWN_TEXT} · ${node.id} · 连 ${degText}`,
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

  function focusOneHop() {
    if (!focus) return;
    const indices = [focus.node.index, ...focus.neighborIndexSet];
    renderer.fitIndices(indices, layout);
  }

  function renderDetail() {
    detailPanel.textContent = '';

    if (!focus) {
      const msg = graph.nodes.length === 0
        ? '当前快照为空，未加载任何演示数据。请由主线鉴权后注入 version: 1 快照。'
        : filtered.visibleIndices.length === 0
          ? '当前筛选条件下没有可见节点，详情已清空。'
          : '点击星图中的节点，或在左侧列表中用键盘 ↑↓ 与 Enter 选择节点以查看详情和一跳关系。';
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

    if (node.isDatelessMember) {
      const anonNote = el(
        doc,
        'div',
        'wmg-info-note',
        '匿名成员：仅当前快照内有效的匿名编号，无入库日期，不跨快照合并，不含额外个人信息。',
      );
      anonNote.setAttribute('data-role', 'anonymous-member-note');
      detailPanel.appendChild(anonNote);
    }

    const actionRow = el(doc, 'div', 'wmg-detail-actions');
    const hopFocusBtn = el(doc, 'button', '', '聚焦一跳关系');
    hopFocusBtn.type = 'button';
    hopFocusBtn.setAttribute('data-role', 'focus-one-hop');
    listen(hopFocusBtn, 'click', () => {
      if (root.getAttribute('data-layout') === 'mobile') setMobilePane('map');
      focusOneHop();
    });
    actionRow.appendChild(hopFocusBtn);

    if (selectionHistory.length > 0) {
      const backBtn = el(doc, 'button', '', '返回上一节点');
      backBtn.type = 'button';
      backBtn.setAttribute('data-role', 'selection-back');
      listen(backBtn, 'click', () => {
        const prevId = selectionHistory.pop();
        if (prevId && filtered.visibleIdSet.has(prevId)) {
          selectNode(prevId, true, false);
        } else {
          refreshView();
        }
      });
      actionRow.appendChild(backBtn);
    }
    detailPanel.appendChild(actionRow);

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

    const visibleDeg = filtered.visibleDegree[node.index] || 0;
    const kv = el(doc, 'div', 'wmg-kv');
    addKvRow(kv, '连接数量（非亲密度）', `${visibleDeg} 条有效关联边`);
    addKvRow(kv, '来源标签', node.sourceLabel ?? UNKNOWN_TEXT);
    addKvRow(kv, '入库时间（北京）', formatTimestamp(node.createdAt));
    addKvRow(kv, '最近使用（北京）', formatTimestamp(node.lastUsedAt));
    addKvRow(
      kv,
      '真实使用亮度',
      node.brightness.known ? `${Math.round(node.brightness.value * 100)}%（log1p 当前统计）` : UNKNOWN_TEXT,
    );
    detailPanel.appendChild(kv);

    detailPanel.appendChild(el(doc, 'div', 'wmg-section-title', '摘要（纯文本只读）'));
    const summaryBox = el(doc, 'div', 'wmg-summary-box', node.summary ?? UNKNOWN_TEXT);
    summaryBox.setAttribute('data-role', 'detail-summary');
    detailPanel.appendChild(summaryBox);

    const kindSummaryParts = Object.entries(focus.neighborKindCounts).map(
      ([k, cnt]) => `${getKindMeta(k).label} ${cnt}`,
    );
    const hopSummaryText = focus.neighborIdSet.size > 0
      ? `一跳关系摘要：直接邻居 ${focus.neighborIdSet.size} 个（${kindSummaryParts.join(' / ')}），有效关联边 ${focus.relations.length} 条。不推断二跳及间接关系。`
      : '一跳关系摘要：当前可见范围内无直接关联邻居。';
    const hopSummary = el(doc, 'div', 'wmg-hop-summary', hopSummaryText);
    hopSummary.setAttribute('data-role', 'one-hop-summary');
    detailPanel.appendChild(hopSummary);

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
        selectNode(rel.neighbor.id, true, true);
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
      displayMetric: filterState.displayMetric,
    });
  }

  function refreshView() {
    focus = getSelectionFocus(graph, filtered.visibleIdSet, filterState.selectedId);
    updateMetricToggleUI();
    updateHeaderAndBanner();
    rebuildPersonControls();
    renderList();
    renderDetail();
    updateMobileSelectionBar();
    pushScene();
  }

  function recomputeBaseTimeline() {
    baseMask = computeBaseVisibleMask(graph, filterState);
    timelineData = buildTimelineBuckets(graph, 24, baseMask);
    stageComparison = computeStageComparison(graph, baseMask);
    rebuildTimelineUI();
  }

  function onFilterChanged(rebuildTimeline = false) {
    stopTimelinePlay();
    selectionHistory = [];
    clearSelectionState(filterState);
    filterState.hoveredId = null;
    hideTooltip();
    if (rebuildTimeline) {
      filterState.timelineCutoffExclusive = null;
      filterState.timelineMaxAt = null;
      recomputeBaseTimeline();
    }
    filtered = applyFilters(graph, filterState);
    refreshView();
  }

  function selectNode(nodeId, shouldFocusCamera = false, pushHistory = true) {
    if (!nodeId || !filtered.visibleIdSet.has(nodeId)) {
      selectionHistory = [];
      filterState.selectedId = null;
      filterState.activeListIndex = -1;
      refreshView();
      return;
    }

    if (pushHistory && filterState.selectedId && filterState.selectedId !== nodeId) {
      selectionHistory.push(filterState.selectedId);
      if (selectionHistory.length > MAX_SELECTION_HISTORY) {
        selectionHistory.shift();
      }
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
      renderer.focusWorldPoint(layout.xs[node.index], layout.ys[node.index], Math.max(1.05, renderer.getTransform().scale));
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
    const deg = filtered.visibleDegree[node.index] || 0;
    tooltipBody.textContent = `${meta.label} · ${node.scope ?? UNKNOWN_TEXT} · 使用 ${formatCount(node.hitsUsed)} · 连接 ${deg}`;
    tooltip.classList.remove('wmg-hidden');
  }

  function hideTooltip() {
    tooltip.classList.add('wmg-hidden');
  }

  // ── 事件绑定 ──
  for (const [pane, btn] of tabButtons.entries()) {
    listen(btn, 'click', () => setMobilePane(pane));
  }
  listen(mobileTabs, 'keydown', ev => {
    const cur = root.getAttribute('data-mobile-pane') || 'map';
    const idx = tabOrder.indexOf(cur);
    if (ev.key === 'ArrowRight') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      setMobilePane(tabOrder[(idx + 1) % tabOrder.length]);
    } else if (ev.key === 'ArrowLeft') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      setMobilePane(tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length]);
    }
  });

  listen(mobileSelDetailBtn, 'click', () => setMobilePane('detail'));
  listen(mobileSelFocusBtn, 'click', () => focusOneHop());
  listen(mobileSelClearBtn, 'click', () => {
    selectionHistory = [];
    clearSelectionState(filterState);
    refreshView();
  });

  listen(metricHitsBtn, 'click', () => {
    filterState.displayMetric = 'hitsUsed';
    refreshView();
  });
  listen(metricDegreeBtn, 'click', () => {
    filterState.displayMetric = 'degree';
    refreshView();
  });

  listen(lodSelect, 'change', () => {
    filterState.lodMode = lodSelect.value;
    pushScene();
  });

  listen(zoomInBtn, 'click', () => renderer.zoomAt(1.32));
  listen(zoomOutBtn, 'click', () => renderer.zoomAt(1 / 1.32));
  listen(fitBtn, 'click', () => renderer.fitBounds(layout.bounds));

  listen(searchInput, 'input', () => {
    filterState.search = searchInput.value;
    onFilterChanged(true);
  });

  listen(personOnlyBtn, 'click', () => {
    filterState.personOnly = !filterState.personOnly;
    onFilterChanged(true);
  });

  listen(sortSelect, 'change', () => {
    filterState.sortBy = sortSelect.value;
    filtered = applyFilters(graph, filterState);
    if (filterState.selectedId && filtered.visibleIdSet.has(filterState.selectedId)) {
      const node = graph.nodeById.get(filterState.selectedId);
      filterState.activeListIndex = filtered.visibleIndices.indexOf(node.index);
    }
    refreshView();
  });

  listen(personPicker, 'change', () => {
    const id = personPicker.value;
    if (!id) return;
    if (filtered.visibleIdSet.has(id)) {
      selectNode(id, false, true);
      if (root.getAttribute('data-layout') === 'mobile') setMobilePane('map');
      focusOneHop();
    }
  });

  listen(scopeSelect, 'change', () => {
    filterState.scope = scopeSelect.value;
    onFilterChanged(true);
  });

  listen(dateFromInput, 'change', () => {
    filterState.dateFrom = dateFromInput.value;
    onFilterChanged(false);
  });

  listen(dateToInput, 'change', () => {
    filterState.dateTo = dateToInput.value;
    onFilterChanged(false);
  });

  listen(unknownDateCheck, 'change', () => {
    filterState.includeUnknownDate = Boolean(unknownDateCheck.checked);
    onFilterChanged(false);
  });

  listen(resetFilterBtn, 'click', () => {
    stopTimelinePlay();
    filterState.search = '';
    filterState.kinds = new Set([...VALID_KINDS, 'unknown']);
    filterState.scope = ALL_SCOPES_KEY;
    filterState.personOnly = false;
    filterState.sortBy = 'default';
    filterState.dateFrom = '';
    filterState.dateTo = '';
    filterState.includeUnknownDate = false;
    filterState.timelineCutoffExclusive = null;
    filterState.timelineMaxAt = null;
    searchInput.value = '';
    dateFromInput.value = '';
    dateToInput.value = '';
    unknownDateCheck.checked = false;
    sortSelect.value = 'default';
    scopeSelect.value = ALL_SCOPES_KEY;
    rebuildKindButtons();
    recomputeBaseTimeline();
    onFilterChanged(false);
  });

  listen(listbox, 'scroll', () => {
    renderList();
  });

  listen(listbox, 'keydown', ev => {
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
      selectNode(node.id, true, false);
    } else if (key === 'Enter' || key === ' ') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (total === 0) return;
      const idx = filterState.activeListIndex >= 0 ? filterState.activeListIndex : 0;
      const node = graph.nodes[filtered.visibleIndices[idx]];
      if (node) selectNode(node.id, true, true);
    } else if (key === 'Escape') {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      selectionHistory = [];
      clearSelectionState(filterState);
      refreshView();
    }
  });

  // ── 时间轴控制（左闭右开截止） ──
  function applyTimelineStep(stepValue, fromPlay = false) {
    const count = timelineData.buckets.length;
    if (count === 0) return;
    const step = Math.max(0, Math.min(count, Math.round(stepValue)));
    timelineStepIndex = step;
    filterState.timelineMaxAt = null;
    if (step === count) {
      filterState.timelineCutoffExclusive = null;
    } else if (step === 0) {
      filterState.timelineCutoffExclusive = timelineData.buckets[0].startAt;
    } else {
      filterState.timelineCutoffExclusive = timelineData.buckets[step - 1].endExclusive;
    }
    timelineSlider.value = String(step);
    updateTimelineReadout();
    if (!fromPlay) stopTimelinePlay();
    selectionHistory = [];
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

  function pickNodeAtScreen(sx, sy, pointerType = 'mouse') {
    const world = renderer.screenToWorld(sx, sy);
    const scale = renderer.getTransform().scale;
    const basePx = pointerType === 'touch' ? 22 : 12;
    const hitRadiusWorld = basePx / scale;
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

  listen(canvas, 'pointerdown', ev => {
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

  listen(canvas, 'pointermove', ev => {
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
      const dragThreshold = ev.pointerType === 'touch' ? 8 : 4;
      if (Math.hypot(pt.x - dragStartX, pt.y - dragStartY) > dragThreshold) {
        dragMoved = true;
      }
      if (dragMoved) {
        renderer.panBy(dx, dy);
        hideTooltip();
      }
      return;
    }

    const idx = pickNodeAtScreen(pt.x, pt.y, ev.pointerType);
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
      const idx = pickNodeAtScreen(pt.x, pt.y, ev.pointerType);
      if (idx >= 0) {
        selectNode(graph.nodes[idx].id, false, true);
      } else {
        selectionHistory = [];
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

  listen(canvas, 'dblclick', ev => {
    const pt = getCanvasLocalPoint(ev);
    const idx = pickNodeAtScreen(pt.x, pt.y, 'mouse');
    if (idx >= 0) {
      selectNode(graph.nodes[idx].id, false, true);
      focusOneHop();
    } else {
      renderer.zoomAt(1.5, pt.x, pt.y);
    }
  });

  listen(canvas, 'wheel', ev => {
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    const pt = getCanvasLocalPoint(ev);
    const delta = ev.deltaY || 0;
    const factor = delta < 0 ? 1.15 : 1 / 1.15;
    renderer.zoomAt(factor, pt.x, pt.y);
  }, { passive: false });

  listen(canvas, 'keydown', ev => {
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
    } else if (key === 'f' || key === 'F') {
      if (focus) focusOneHop();
    } else if (key === 'ArrowLeft') {
      renderer.panBy(48, 0);
    } else if (key === 'ArrowRight') {
      renderer.panBy(-48, 0);
    } else if (key === 'ArrowUp') {
      renderer.panBy(0, 48);
    } else if (key === 'ArrowDown') {
      renderer.panBy(0, -48);
    } else if (key === 'Escape') {
      selectionHistory = [];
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
  void clockNow;
  rebuildKindButtons();
  rebuildScopeOptions();
  recomputeBaseTimeline();
  syncCanvasSize();
  renderer.fitBounds(layout.bounds);
  refreshView();

  const controller = {
    update(nextSnapshot) {
      if (destroyed) return;
      stopTimelinePlay();
      const prevSelectedNode = filterState.selectedId
        ? graph.nodeById.get(filterState.selectedId) || null
        : null;
      selectionHistory = [];
      graph = normalizeSnapshot(nextSnapshot);
      layout = computeGalaxyLayout(graph);
      spatial = buildSpatialIndex(graph, layout);
      rebuildKindButtons();
      rebuildScopeOptions();
      recomputeBaseTimeline();
      filtered = applyFilters(graph, filterState);
      // 匿名成员编号绝不跨快照合并或保留选中态
      const reconciled = reconcileSelectionAfterUpdate(prevSelectedNode, filtered.visibleIdSet);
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
      selectionHistory = [];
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
