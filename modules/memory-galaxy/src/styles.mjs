/**
 * 所有 CSS 选择器严格限定在 .wmg-root 作用域下，不污染宿主样式。
 * 继承鲸栈深色色板（#090f17 / #101a25 / #161f2b / #233244 / #66dece）。
 */
export const SCOPED_CSS = `
.wmg-root {
  --wmg-bg: #090f17;
  --wmg-panel: #101a25;
  --wmg-card: #152130;
  --wmg-input: #172434;
  --wmg-line: #233244;
  --wmg-line-strong: #314760;
  --wmg-text: #e4ecf5;
  --wmg-sub: #91a6bb;
  --wmg-accent: #66dece;
  --wmg-accent-bg: #15343a;
  --wmg-warn: #f6ba66;
  --wmg-warn-bg: rgba(246, 186, 102, 0.12);
  --wmg-bad: #ffab8c;
  --wmg-bad-bg: rgba(255, 171, 140, 0.12);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 540px;
  background: var(--wmg-bg);
  color: var(--wmg-text);
  color-scheme: dark;
  font: 13px/1.5 system-ui, "Microsoft YaHei", sans-serif;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--wmg-line);
  border-radius: 10px;
  overflow: hidden;
  position: relative;
}
.wmg-root *, .wmg-root *::before, .wmg-root *::after {
  box-sizing: border-box;
}
.wmg-root button, .wmg-root input, .wmg-root select {
  font: inherit;
  color: inherit;
  background: var(--wmg-input);
  border: 1px solid var(--wmg-line-strong);
  border-radius: 6px;
  padding: 5px 8px;
  min-width: 0;
  max-width: 100%;
}
.wmg-root button, .wmg-root select {
  cursor: pointer;
}
.wmg-root button:hover, .wmg-root select:hover {
  border-color: #448b8a;
  background: var(--wmg-accent-bg);
  color: var(--wmg-accent);
}
.wmg-root button:focus-visible, .wmg-root input:focus-visible, .wmg-root select:focus-visible, .wmg-root [tabindex]:focus-visible {
  outline: 2px solid var(--wmg-accent);
  outline-offset: 1px;
}
.wmg-root button:disabled {
  opacity: 0.45;
  cursor: default;
}
.wmg-root .wmg-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  background: #0d1622;
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--wmg-accent);
  letter-spacing: 0.5px;
  margin: 0;
}
.wmg-root .wmg-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: #1b2c3e;
  color: #b7cde2;
  border: 1px solid var(--wmg-line-strong);
  white-space: nowrap;
}
.wmg-root .wmg-badge-warn {
  background: var(--wmg-warn-bg);
  color: var(--wmg-warn);
  border-color: rgba(246, 186, 102, 0.35);
}
.wmg-root .wmg-badge-bad {
  background: var(--wmg-bad-bg);
  color: var(--wmg-bad);
  border-color: rgba(255, 171, 140, 0.4);
}
.wmg-root .wmg-badge-ro {
  background: var(--wmg-accent-bg);
  color: var(--wmg-accent);
  border-color: rgba(102, 222, 206, 0.35);
}
.wmg-root .wmg-header-meta {
  font-size: 12px;
  color: var(--wmg-sub);
  white-space: nowrap;
}
.wmg-root .wmg-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex-wrap: wrap;
}
.wmg-root .wmg-mobile-tabs {
  display: none;
  gap: 6px;
  padding: 6px 10px;
  background: #0d1622;
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-mobile-tabs button {
  flex: 1;
  padding: 6px 8px;
  font-size: 12px;
}
.wmg-root .wmg-mobile-tabs button[aria-pressed="true"] {
  background: var(--wmg-accent-bg);
  border-color: var(--wmg-accent);
  color: var(--wmg-accent);
  font-weight: 600;
}
.wmg-root .wmg-banner {
  padding: 6px 12px;
  font-size: 12px;
  background: var(--wmg-warn-bg);
  color: var(--wmg-warn);
  border-bottom: 1px solid rgba(246, 186, 102, 0.28);
  flex: none;
}
.wmg-root .wmg-banner-bad {
  background: var(--wmg-bad-bg);
  color: var(--wmg-bad);
  border-bottom-color: rgba(255, 171, 140, 0.32);
}
.wmg-root .wmg-body {
  display: grid;
  grid-template-columns: 284px minmax(0, 1fr) 316px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.wmg-root .wmg-sidebar, .wmg-root .wmg-detail {
  background: var(--wmg-panel);
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.wmg-root .wmg-sidebar {
  border-right: 1px solid var(--wmg-line);
}
.wmg-root .wmg-detail {
  border-left: 1px solid var(--wmg-line);
  padding: 12px;
  overflow-y: auto;
}
.wmg-root .wmg-filters {
  padding: 10px;
  border-bottom: 1px solid var(--wmg-line);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: none;
}
.wmg-root .wmg-search-row {
  display: flex;
  gap: 6px;
}
.wmg-root .wmg-search-row input {
  flex: 1;
}
.wmg-root .wmg-kind-group {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.wmg-root .wmg-kind-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  background: #14202f;
  border: 1px solid var(--wmg-line);
  color: var(--wmg-sub);
}
.wmg-root .wmg-kind-chip[aria-pressed="true"] {
  color: var(--wmg-text);
  border-color: var(--wmg-line-strong);
  background: #1a2d40;
}
.wmg-root .wmg-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.wmg-root .wmg-filter-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.wmg-root .wmg-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-field-full {
  grid-column: 1 / -1;
}
.wmg-root .wmg-check-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--wmg-sub);
  cursor: pointer;
}
.wmg-root .wmg-check-row input {
  accent-color: var(--wmg-accent);
  width: auto;
  margin: 0;
}
.wmg-root .wmg-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  font-size: 11.5px;
  color: var(--wmg-sub);
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-listbox {
  flex: 1;
  min-height: 120px;
  overflow-y: auto;
  position: relative;
  padding: 0;
}
.wmg-root .wmg-list-spacer {
  position: relative;
  width: 100%;
}
.wmg-root .wmg-list-slice {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
}
.wmg-root .wmg-list-item {
  height: 50px;
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  border-bottom: 1px solid rgba(35, 50, 68, 0.55);
  cursor: pointer;
  user-select: none;
}
.wmg-root .wmg-list-item:hover {
  background: #162535;
}
.wmg-root .wmg-list-item.is-active {
  background: #193040;
  box-shadow: inset 2px 0 0 #82b8ff;
}
.wmg-root .wmg-list-item.is-selected {
  background: var(--wmg-accent-bg);
  box-shadow: inset 3px 0 0 var(--wmg-accent);
}
.wmg-root .wmg-list-item-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.wmg-root .wmg-list-label {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}
.wmg-root .wmg-list-sub {
  font-size: 11px;
  color: var(--wmg-sub);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.wmg-root .wmg-stage {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: #070c14;
}
.wmg-root .wmg-canvas-wrap {
  flex: 1;
  min-height: 260px;
  position: relative;
  overflow: hidden;
}
.wmg-root .wmg-canvas {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: grab;
}
.wmg-root .wmg-canvas.is-dragging {
  cursor: grabbing;
}
.wmg-root .wmg-hud {
  position: absolute;
  left: 10px;
  top: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  pointer-events: none;
}
.wmg-root .wmg-hud-pill {
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(9, 15, 23, 0.78);
  border: 1px solid rgba(49, 71, 96, 0.72);
  font-size: 11px;
  color: #b7cde2;
}
.wmg-root .wmg-legend {
  position: absolute;
  left: 10px;
  bottom: 10px;
  padding: 4px 8px;
  border-radius: 6px;
  background: rgba(9, 15, 23, 0.78);
  border: 1px solid rgba(49, 71, 96, 0.7);
  font-size: 11px;
  color: var(--wmg-sub);
  pointer-events: none;
  max-width: calc(100% - 20px);
}
.wmg-root .wmg-tooltip {
  position: absolute;
  max-width: 240px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(13, 22, 34, 0.94);
  border: 1px solid var(--wmg-line-strong);
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--wmg-text);
  pointer-events: none;
  z-index: 4;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.wmg-root .wmg-tooltip-title {
  font-weight: 600;
  color: var(--wmg-accent);
  overflow-wrap: anywhere;
}
.wmg-root .wmg-timeline {
  flex: none;
  padding: 8px 12px 10px;
  background: #0d1622;
  border-top: 1px solid var(--wmg-line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wmg-root .wmg-timeline-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.wmg-root .wmg-timeline-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--wmg-text);
}
.wmg-root .wmg-timeline-readout {
  font-size: 11.5px;
  color: var(--wmg-accent);
}
.wmg-root .wmg-timeline-note {
  font-size: 11px;
  color: var(--wmg-warn);
  background: var(--wmg-warn-bg);
  border: 1px solid rgba(246, 186, 102, 0.25);
  border-radius: 5px;
  padding: 3px 8px;
}
.wmg-root .wmg-timeline-bars {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 28px;
  padding: 2px 0;
}
.wmg-root .wmg-timeline-bar {
  flex: 1;
  min-width: 2px;
  background: #2b4561;
  border-radius: 2px 2px 0 0;
}
.wmg-root .wmg-timeline-bar.is-active {
  background: var(--wmg-accent);
}
.wmg-root .wmg-timeline-slider {
  width: 100%;
  accent-color: var(--wmg-accent);
  padding: 0;
  background: transparent;
  border: 0;
}
.wmg-root .wmg-detail-empty {
  color: var(--wmg-sub);
  font-size: 12.5px;
  padding: 14px;
  border: 1px dashed var(--wmg-line-strong);
  border-radius: 8px;
  background: rgba(21, 33, 48, 0.5);
  line-height: 1.6;
}
.wmg-root .wmg-detail-title {
  font-size: 15px;
  font-weight: 700;
  margin: 0 0 6px;
  overflow-wrap: anywhere;
  color: var(--wmg-text);
}
.wmg-root .wmg-detail-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 10px;
}
.wmg-root .wmg-stats-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  margin: 10px 0;
}
.wmg-root .wmg-stat-box {
  background: var(--wmg-card);
  border: 1px solid var(--wmg-line);
  border-radius: 7px;
  padding: 7px 8px;
  min-width: 0;
}
.wmg-root .wmg-stat-label {
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-stat-value {
  font-size: 15px;
  font-weight: 700;
  color: var(--wmg-accent);
  margin-top: 2px;
  overflow-wrap: anywhere;
}
.wmg-root .wmg-kv {
  margin: 8px 0;
  border-top: 1px solid var(--wmg-line);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.wmg-root .wmg-kv-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.wmg-root .wmg-kv-key {
  color: var(--wmg-sub);
  flex: none;
}
.wmg-root .wmg-kv-val {
  text-align: right;
  overflow-wrap: anywhere;
  color: var(--wmg-text);
}
.wmg-root .wmg-summary-box {
  background: #0b141f;
  border: 1px solid var(--wmg-line);
  border-radius: 7px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: #d6e4f2;
  margin: 6px 0 10px;
}
.wmg-root .wmg-section-title {
  font-size: 12px;
  font-weight: 600;
  color: #9ec0e6;
  margin: 10px 0 6px;
}
.wmg-root .wmg-neighbor-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.wmg-root .wmg-neighbor-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--wmg-card);
  border: 1px solid var(--wmg-line);
  gap: 2px;
  width: 100%;
}
.wmg-root .wmg-neighbor-btn-top {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.wmg-root .wmg-neighbor-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wmg-root .wmg-neighbor-meta {
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-hidden {
  display: none !important;
}
.wmg-root .wmg-metric-toggle {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  background: #14202f;
  border: 1px solid var(--wmg-line-strong);
  border-radius: 7px;
}
.wmg-root .wmg-metric-toggle button {
  padding: 3px 8px;
  font-size: 11.5px;
  border: 0;
  background: transparent;
  color: var(--wmg-sub);
  border-radius: 5px;
  white-space: nowrap;
}
.wmg-root .wmg-metric-toggle button[aria-pressed="true"] {
  background: var(--wmg-accent-bg);
  color: var(--wmg-accent);
  font-weight: 600;
}
.wmg-root .wmg-quick-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.wmg-root .wmg-toggle-btn {
  padding: 4px 8px;
  font-size: 11.5px;
  background: #14202f;
  border: 1px solid var(--wmg-line-strong);
  color: var(--wmg-sub);
  white-space: nowrap;
}
.wmg-root .wmg-toggle-btn[aria-pressed="true"] {
  background: var(--wmg-accent-bg);
  border-color: var(--wmg-accent);
  color: var(--wmg-accent);
  font-weight: 600;
}
.wmg-root .wmg-info-note {
  font-size: 11px;
  line-height: 1.45;
  color: #b7cde2;
  background: rgba(130, 184, 255, 0.1);
  border: 1px solid rgba(130, 184, 255, 0.28);
  border-radius: 6px;
  padding: 5px 8px;
  margin: 6px 0;
}
.wmg-root .wmg-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 8px;
}
.wmg-root .wmg-detail-actions button {
  font-size: 12px;
  padding: 4px 8px;
}
.wmg-root .wmg-hop-summary {
  font-size: 11.5px;
  color: var(--wmg-sub);
  background: #0d1622;
  border: 1px solid var(--wmg-line);
  border-radius: 6px;
  padding: 6px 8px;
  margin: 6px 0;
  line-height: 1.5;
}
.wmg-root .wmg-stage-box {
  margin-top: 2px;
  padding: 6px 8px;
  border-radius: 6px;
  background: #101b29;
  border: 1px solid var(--wmg-line);
  font-size: 11.5px;
  color: #cbd9e8;
}
.wmg-root .wmg-stage-box summary {
  cursor: pointer;
  color: #9ec0e6;
  font-weight: 600;
}
.wmg-root .wmg-stage-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  margin-top: 6px;
}
.wmg-root .wmg-stage-card {
  background: #0b141f;
  border: 1px solid var(--wmg-line);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.wmg-root .wmg-stage-delta {
  grid-column: 1 / -1;
  font-size: 11px;
  color: var(--wmg-accent);
}
.wmg-root .wmg-stage-unavailable {
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-mobile-selbar {
  display: none;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: #132531;
  border-top: 1px solid rgba(102, 222, 206, 0.35);
  color: var(--wmg-text);
  font-size: 12px;
  flex-wrap: wrap;
}
.wmg-root .wmg-mobile-selbar-title {
  flex: 1;
  min-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--wmg-accent);
}
.wmg-root[data-layout="tablet"] .wmg-body {
  grid-template-columns: 248px minmax(0, 1fr);
}
.wmg-root[data-layout="tablet"] .wmg-detail {
  grid-column: 1 / -1;
  border-left: 0;
  border-top: 1px solid var(--wmg-line);
  max-height: 220px;
}
.wmg-root[data-layout="mobile"] .wmg-header {
  padding: 6px 8px;
  gap: 6px;
}
.wmg-root[data-layout="mobile"] .wmg-header-actions {
  margin-left: 0;
  width: 100%;
}
.wmg-root[data-layout="mobile"] .wmg-mobile-tabs {
  display: flex;
}
.wmg-root[data-layout="mobile"] .wmg-body {
  display: block;
}
.wmg-root[data-layout="mobile"] .wmg-sidebar,
.wmg-root[data-layout="mobile"] .wmg-stage,
.wmg-root[data-layout="mobile"] .wmg-detail {
  height: 100%;
  border: 0;
  max-width: 100%;
}
.wmg-root[data-layout="mobile"] button,
.wmg-root[data-layout="mobile"] select,
.wmg-root[data-layout="mobile"] input {
  min-height: 34px;
}
.wmg-root[data-layout="mobile"] .wmg-stage-grid {
  grid-template-columns: 1fr;
}
.wmg-root[data-layout="mobile"] .wmg-mobile-selbar:not(.wmg-hidden) {
  display: flex;
}
.wmg-root[data-layout="mobile"] .wmg-timeline {
  padding: 6px 8px 8px;
}
.wmg-root[data-layout="mobile"] .wmg-canvas-wrap {
  min-height: 220px;
}
.wmg-root[data-layout="mobile"][data-mobile-pane="map"] .wmg-sidebar,
.wmg-root[data-layout="mobile"][data-mobile-pane="map"] .wmg-detail {
  display: none;
}
.wmg-root[data-layout="mobile"][data-mobile-pane="list"] .wmg-stage,
.wmg-root[data-layout="mobile"][data-mobile-pane="list"] .wmg-detail {
  display: none;
}
.wmg-root[data-layout="mobile"][data-mobile-pane="detail"] .wmg-sidebar,
.wmg-root[data-layout="mobile"][data-mobile-pane="detail"] .wmg-stage {
  display: none;
}
`;
