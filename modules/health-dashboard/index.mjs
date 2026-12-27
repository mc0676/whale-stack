import {
  analyzeSnapshot,
  DEFAULT_SLOW_TOOL_MS,
} from './analytics.mjs';
import { SCOPED_CSS } from './styles.mjs';
import { renderDashboard } from './render.mjs';

const ACTIVE_MOUNTS = new WeakMap();
const TAB_ORDER = ['health', 'cost', 'tools'];

function closestAttr(node, attr, boundary) {
  let cur = node;
  while (cur && cur !== boundary) {
    if (typeof cur.getAttribute === 'function') {
      const val = cur.getAttribute(attr);
      if (val !== null && val !== undefined) return { el: cur, value: val };
    }
    cur = cur.parentNode;
  }
  return null;
}

export function mount(container, snapshot) {
  if (!container || typeof container !== 'object' || typeof container.appendChild !== 'function') {
    throw new TypeError('mount(container, snapshot): container must be a valid DOM element');
  }

  const existing = ACTIVE_MOUNTS.get(container);
  if (existing) {
    existing.destroy();
  }

  const doc = container.ownerDocument ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('mount(container, snapshot): document context is unavailable');
  }

  const styleEl = doc.createElement('style');
  styleEl.setAttribute('data-whd-style', '1');
  styleEl.textContent = SCOPED_CSS;

  const rootEl = doc.createElement('div');
  rootEl.setAttribute('class', 'whd-root');
  rootEl.setAttribute('data-whd-root', '1');

  container.appendChild(styleEl);
  container.appendChild(rootEl);

  const state = {
    activeTab: 'health',
    healthCategory: 'all',
    healthChannel: 'all',
    healthPage: 1,
    costDay: 'all',
    costChannel: 'all',
    costModel: 'all',
    costPage: 1,
    showRequests: false,
    slowThresholdMs: DEFAULT_SLOW_TOOL_MS,
    toolFilter: 'all',
    selectedTool: 'all',
    toolPage: 1,
  };

  let destroyed = false;
  let currentSnapshot = snapshot;
  let currentData = analyzeSnapshot(currentSnapshot, { slowThresholdMs: state.slowThresholdMs });

  const render = () => {
    if (destroyed) return;
    renderDashboard(rootEl, doc, currentData, state);
  };

  const onClick = (ev) => {
    if (destroyed) return;
    const target = ev?.target;
    if (!target) return;

    const tabMatch = closestAttr(target, 'data-whd-tab', rootEl);
    if (tabMatch && TAB_ORDER.includes(tabMatch.value)) {
      if (state.activeTab !== tabMatch.value) {
        state.activeTab = tabMatch.value;
        render();
      }
      return;
    }

    const healthCat = closestAttr(target, 'data-whd-health-cat', rootEl);
    if (healthCat) {
      state.healthCategory = healthCat.value;
      state.healthPage = 1;
      render();
      return;
    }

    const toolFilter = closestAttr(target, 'data-whd-tool-filter', rootEl);
    if (toolFilter) {
      state.toolFilter = toolFilter.value;
      state.toolPage = 1;
      render();
      return;
    }

    const selectTool = closestAttr(target, 'data-whd-select-tool', rootEl);
    if (selectTool) {
      state.selectedTool = selectTool.value;
      state.toolPage = 1;
      render();
      return;
    }

    const toggle = closestAttr(target, 'data-whd-toggle', rootEl);
    if (toggle && toggle.value === 'showRequests') {
      state.showRequests = !state.showRequests;
      render();
      return;
    }

    const pageMatch = closestAttr(target, 'data-whd-page-target', rootEl);
    if (pageMatch) {
      const nextPage = Number(pageMatch.el.getAttribute('data-whd-page-val'));
      if (Number.isInteger(nextPage) && nextPage >= 1) {
        if (pageMatch.value === 'health') state.healthPage = nextPage;
        else if (pageMatch.value === 'cost') state.costPage = nextPage;
        else if (pageMatch.value === 'tool') state.toolPage = nextPage;
        render();
      }
    }
  };

  const onChange = (ev) => {
    if (destroyed) return;
    const target = ev?.target;
    if (!target || typeof target.getAttribute !== 'function') return;
    const key = target.getAttribute('data-whd-filter');
    if (!key) return;
    const val = String(target.value ?? '');

    if (key === 'healthChannel') {
      state.healthChannel = val;
      state.healthPage = 1;
    } else if (key === 'costDay') {
      state.costDay = val;
      state.costPage = 1;
    } else if (key === 'costChannel') {
      state.costChannel = val;
      state.costPage = 1;
    } else if (key === 'costModel') {
      state.costModel = val;
      state.costPage = 1;
    } else if (key === 'slowThresholdMs') {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed > 0) {
        state.slowThresholdMs = parsed;
        currentData = analyzeSnapshot(currentSnapshot, { slowThresholdMs: state.slowThresholdMs });
        state.toolPage = 1;
      }
    } else {
      return;
    }
    render();
  };

  const onKeyDown = (ev) => {
    if (destroyed) return;
    if (ev?.key !== 'ArrowLeft' && ev?.key !== 'ArrowRight') return;
    const tabMatch = closestAttr(ev.target, 'data-whd-tab', rootEl);
    if (!tabMatch) return;
    const idx = TAB_ORDER.indexOf(tabMatch.value);
    if (idx === -1) return;
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    const nextIdx = ev.key === 'ArrowRight'
      ? (idx + 1) % TAB_ORDER.length
      : (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    state.activeTab = TAB_ORDER[nextIdx];
    render();
    const focusBtn = typeof rootEl.querySelector === 'function'
      ? rootEl.querySelector(`[data-whd-tab="${state.activeTab}"]`)
      : null;
    if (focusBtn && typeof focusBtn.focus === 'function') focusBtn.focus();
  };

  rootEl.addEventListener('click', onClick);
  rootEl.addEventListener('change', onChange);
  rootEl.addEventListener('keydown', onKeyDown);

  render();

  const handle = {
    update(nextSnapshot) {
      if (destroyed) return;
      currentSnapshot = nextSnapshot;
      currentData = analyzeSnapshot(currentSnapshot, { slowThresholdMs: state.slowThresholdMs });

      if (state.healthChannel !== 'all' && !currentData.health.channels.includes(state.healthChannel)) {
        state.healthChannel = 'all';
        state.healthPage = 1;
      }
      if (state.costDay !== 'all' && !currentData.cost.days.includes(state.costDay)) {
        state.costDay = 'all';
        state.costPage = 1;
      }
      if (state.costChannel !== 'all' && !currentData.cost.channels.includes(state.costChannel)) {
        state.costChannel = 'all';
        state.costPage = 1;
      }
      if (state.costModel !== 'all' && !currentData.cost.models.includes(state.costModel)) {
        state.costModel = 'all';
        state.costPage = 1;
      }
      if (state.selectedTool !== 'all' && !currentData.tools.toolNames.includes(state.selectedTool)) {
        state.selectedTool = 'all';
        state.toolPage = 1;
      }

      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      rootEl.removeEventListener('click', onClick);
      rootEl.removeEventListener('change', onChange);
      rootEl.removeEventListener('keydown', onKeyDown);
      if (styleEl.parentNode === container) container.removeChild(styleEl);
      if (rootEl.parentNode === container) container.removeChild(rootEl);
      if (ACTIVE_MOUNTS.get(container) === handle) {
        ACTIVE_MOUNTS.delete(container);
      }
    },
  };

  ACTIVE_MOUNTS.set(container, handle);
  return handle;
}

export { analyzeSnapshot, DEFAULT_SLOW_TOOL_MS };
