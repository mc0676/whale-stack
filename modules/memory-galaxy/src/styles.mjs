/**
 * 所有 CSS 选择器严格限定在 .wmg-root 作用域下，不污染宿主样式。
 * 继承鲸栈深色色板，禁止 @media/@keyframes（响应式由 data-layout 驱动）。
 */
export const SCOPED_CSS = `
.wmg-root {
  --wmg-bg: #080f1a;
  --wmg-panel: #0e1927;
  --wmg-card: #142233;
  --wmg-input: #152436;
  --wmg-line: #203247;
  --wmg-line-strong: #314b66;
  --wmg-text: #eaf2fb;
  --wmg-sub: #9cb4cc;
  --wmg-accent: #66dece;
  --wmg-accent-bg: #14363c;
  --wmg-daily: #7cc4ff;
  --wmg-loop: #ffb86b;
  --wmg-warn: #f6ba66;
  --wmg-warn-bg: rgba(246, 186, 102, 0.12);
  --wmg-bad: #ffab8c;
  --wmg-bad-bg: rgba(255, 171, 140, 0.12);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 460px;
  max-height: 100%;
  background: var(--wmg-bg);
  color: var(--wmg-text);
  color-scheme: dark;
  font: 13px/1.45 system-ui, "Microsoft YaHei", sans-serif;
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
  padding: 4px 8px;
  min-width: 0;
  max-width: 100%;
}
.wmg-root button, .wmg-root select {
  cursor: pointer;
}
.wmg-root button:hover, .wmg-root select:hover {
  border-color: #4aa3a0;
  background: var(--wmg-accent-bg);
  color: var(--wmg-accent);
}
.wmg-root button:focus-visible, .wmg-root input:focus-visible, .wmg-root select:focus-visible, .wmg-root [tabindex]:focus-visible {
  outline: 2px solid var(--wmg-accent);
  outline-offset: 1px;
}
.wmg-root button:disabled {
  opacity: 0.42;
  cursor: default;
}
.wmg-root .wmg-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 6px 10px;
  background: #0c1522;
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--wmg-accent);
  letter-spacing: 0.4px;
  margin: 0;
}
.wmg-root .wmg-title.is-standalone-hidden {
  display: none;
}
.wmg-root .wmg-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: #18293c;
  color: #c6daf0;
  border: 1px solid var(--wmg-line-strong);
  white-space: nowrap;
}
.wmg-root .wmg-badge-warn {
  background: var(--wmg-warn-bg);
  color: var(--wmg-warn);
  border-color: rgba(246, 186, 102, 0.36);
}
.wmg-root .wmg-badge-bad {
  background: var(--wmg-bad-bg);
  color: var(--wmg-bad);
  border-color: rgba(255, 171, 140, 0.42);
}
.wmg-root .wmg-badge-ro {
  background: var(--wmg-accent-bg);
  color: var(--wmg-accent);
  border-color: rgba(102, 222, 206, 0.4);
}
.wmg-root .wmg-badge-used {
  background: rgba(255, 240, 176, 0.16);
  color: #ffe8a3;
  border-color: rgba(255, 224, 130, 0.45);
}
.wmg-root .wmg-badge-daily {
  background: rgba(124, 196, 255, 0.15);
  color: #9dd4ff;
  border-color: rgba(124, 196, 255, 0.4);
}
.wmg-root .wmg-badge-loop {
  background: rgba(255, 184, 107, 0.15);
  color: #ffd099;
  border-color: rgba(255, 184, 107, 0.42);
}
.wmg-root .wmg-header-meta {
  font-size: 11.5px;
  color: var(--wmg-sub);
  white-space: nowrap;
}
.wmg-root .wmg-header-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  flex-wrap: wrap;
}
.wmg-root .wmg-scope-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 5px 10px;
  background: #0b1420;
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-cat-btn {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  background: #132131;
  border: 1px solid var(--wmg-line);
  color: #b7cce0;
  white-space: nowrap;
}
.wmg-root .wmg-cat-btn[aria-pressed="true"] {
  background: var(--wmg-accent-bg);
  border-color: var(--wmg-accent);
  color: var(--wmg-accent);
  font-weight: 600;
}
.wmg-root .wmg-daily-status {
  margin-left: auto;
  font-size: 11px;
  color: #a9c0d8;
  white-space: nowrap;
}
.wmg-root .wmg-daily-status.is-unavailable {
  color: #f6c77a;
}
.wmg-root .wmg-banner {
  padding: 4px 10px;
  font-size: 11.5px;
  background: var(--wmg-warn-bg);
  color: var(--wmg-warn);
  border-bottom: 1px solid rgba(246, 186, 102, 0.28);
  flex: none;
}
.wmg-root .wmg-banner-bad {
  background: var(--wmg-bad-bg);
  color: var(--wmg-bad);
  border-bottom-color: rgba(255, 171, 140, 0.34);
}
.wmg-root .wmg-mobile-tabs {
  display: none;
  gap: 5px;
  padding: 5px 8px;
  background: #0c1522;
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-mobile-tabs button {
  flex: 1;
  padding: 5px 6px;
  font-size: 12px;
}
.wmg-root .wmg-mobile-tabs button[aria-pressed="true"] {
  background: var(--wmg-accent-bg);
  border-color: var(--wmg-accent);
  color: var(--wmg-accent);
  font-weight: 600;
}
.wmg-root .wmg-body {
  display: grid;
  grid-template-columns: 276px minmax(0, 1fr) 312px;
  flex: 1 1 0;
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
  padding: 10px 11px;
  overflow-y: auto;
}
.wmg-root .wmg-filters {
  padding: 8px;
  border-bottom: 1px solid var(--wmg-line);
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: none;
}
.wmg-root .wmg-search-row {
  display: flex;
  gap: 4px;
  align-items: center;
}
.wmg-root .wmg-search-row input {
  flex: 1;
  min-width: 0;
}
.wmg-root .wmg-clear-btn {
  padding: 4px 7px;
  font-size: 12px;
  color: var(--wmg-sub);
  flex: none;
}
.wmg-root .wmg-adv-filters {
  border: 1px solid var(--wmg-line);
  border-radius: 6px;
  padding: 4px 7px;
  background: #0c1623;
}
.wmg-root .wmg-adv-filters summary {
  cursor: pointer;
  font-size: 11.5px;
  color: #a9c4e0;
  font-weight: 600;
  padding: 2px 0;
}
.wmg-root .wmg-adv-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
}
.wmg-root .wmg-kind-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.wmg-root .wmg-kind-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 11px;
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
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}
.wmg-root .wmg-filter-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
.wmg-root .wmg-field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-field-full {
  grid-column: 1 / -1;
}
.wmg-root .wmg-date-presets {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.wmg-root .wmg-date-presets button {
  padding: 2px 6px;
  font-size: 11px;
}
.wmg-root .wmg-check-row {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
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
  padding: 5px 10px;
  font-size: 11px;
  color: var(--wmg-sub);
  border-bottom: 1px solid var(--wmg-line);
  flex: none;
}
.wmg-root .wmg-listbox {
  flex: 1 1 0;
  min-height: 0;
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
  padding: 5px 9px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  border-bottom: 1px solid rgba(32, 50, 71, 0.6);
  cursor: pointer;
  user-select: none;
}
.wmg-root .wmg-list-item:hover {
  background: #162638;
}
.wmg-root .wmg-list-item.is-active {
  background: #193142;
  box-shadow: inset 2px 0 0 #82b8ff;
}
.wmg-root .wmg-list-item.is-selected {
  background: var(--wmg-accent-bg);
  box-shadow: inset 3px 0 0 var(--wmg-accent);
}
.wmg-root .wmg-list-item-top {
  display: flex;
  align-items: center;
  gap: 5px;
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
  background: #060c15;
}
.wmg-root .wmg-canvas-wrap {
  flex: 1 1 0;
  min-height: 220px;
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
  left: 8px;
  top: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  pointer-events: none;
}
.wmg-root .wmg-hud-pill {
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(8, 15, 26, 0.82);
  border: 1px solid rgba(49, 75, 102, 0.78);
  font-size: 11px;
  color: #cde0f2;
}
.wmg-root .wmg-legend {
  flex: none;
  padding: 4px 10px;
  background: #0a1320;
  border-top: 1px solid var(--wmg-line);
  font-size: 11px;
  color: #a4bcd4;
  line-height: 1.35;
}
.wmg-root .wmg-tooltip {
  position: absolute;
  max-width: 240px;
  padding: 6px 9px;
  border-radius: 7px;
  background: rgba(12, 21, 34, 0.96);
  border: 1px solid var(--wmg-line-strong);
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--wmg-text);
  pointer-events: none;
  z-index: 4;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
}
.wmg-root .wmg-tooltip-title {
  font-weight: 600;
  color: var(--wmg-accent);
  overflow-wrap: anywhere;
}
.wmg-root .wmg-timeline {
  flex: none;
  padding: 6px 10px 7px;
  background: #0c1522;
  border-top: 1px solid var(--wmg-line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wmg-root .wmg-timeline-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.wmg-root .wmg-timeline-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--wmg-text);
}
.wmg-root .wmg-timeline-readout {
  font-size: 11px;
  color: var(--wmg-accent);
}
.wmg-root .wmg-timeline-controls {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
}
.wmg-root .wmg-timeline-controls button {
  padding: 2px 7px;
  font-size: 11px;
}
.wmg-root .wmg-timeline-note {
  font-size: 10.5px;
  color: #ecc078;
  background: rgba(246, 186, 102, 0.09);
  border: 1px solid rgba(246, 186, 102, 0.22);
  border-radius: 5px;
  padding: 2px 7px;
  line-height: 1.35;
}
.wmg-root .wmg-timeline-bars {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 22px;
  padding: 1px 0;
}
.wmg-root .wmg-timeline-bar {
  flex: 1;
  min-width: 2px;
  background: #2b4561;
  border-radius: 2px 2px 0 0;
  cursor: pointer;
}
.wmg-root .wmg-timeline-bar:hover {
  background: #4e80a8;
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
  height: 16px;
}
.wmg-root .wmg-timeline-fold summary {
  cursor: pointer;
  font-size: 11px;
  color: #a9c4e0;
  font-weight: 600;
}
.wmg-root .wmg-detail-head-mobile {
  display: none;
  justify-content: flex-end;
  margin-bottom: 6px;
}
.wmg-root .wmg-detail-empty {
  color: var(--wmg-sub);
  font-size: 12px;
  padding: 10px 12px;
  border: 1px dashed var(--wmg-line-strong);
  border-radius: 8px;
  background: rgba(20, 34, 51, 0.55);
  line-height: 1.55;
}
.wmg-root .wmg-overview-card {
  margin-top: 8px;
  padding: 10px;
  border-radius: 8px;
  background: var(--wmg-card);
  border: 1px solid var(--wmg-line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wmg-root .wmg-overview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.wmg-root .wmg-chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.wmg-root .wmg-chip-list button {
  padding: 3px 7px;
  font-size: 11.5px;
  border-radius: 999px;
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
  margin-bottom: 8px;
}
.wmg-root .wmg-stats-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  margin: 8px 0;
}
.wmg-root .wmg-stat-box {
  background: var(--wmg-card);
  border: 1px solid var(--wmg-line);
  border-radius: 7px;
  padding: 6px 8px;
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
  margin-top: 1px;
  overflow-wrap: anywhere;
}
.wmg-root .wmg-kv {
  margin: 6px 0;
  border-top: 1px solid var(--wmg-line);
  padding-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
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
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: #dceaf7;
  margin: 4px 0 8px;
}
.wmg-root .wmg-section-title {
  font-size: 12px;
  font-weight: 600;
  color: #a4c6eb;
  margin: 8px 0 5px;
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
  padding: 2px 7px;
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
  gap: 5px;
  flex-wrap: wrap;
}
.wmg-root .wmg-toggle-btn {
  padding: 3px 7px;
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
  color: #c2d7ec;
  background: rgba(124, 196, 255, 0.1);
  border: 1px solid rgba(124, 196, 255, 0.28);
  border-radius: 6px;
  padding: 5px 8px;
  margin: 5px 0;
}
.wmg-root .wmg-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin: 5px 0 6px;
}
.wmg-root .wmg-detail-actions button {
  font-size: 11.5px;
  padding: 3px 8px;
}
.wmg-root .wmg-hop-summary {
  font-size: 11.5px;
  color: #b4cbe0;
  background: #0c1522;
  border: 1px solid var(--wmg-line);
  border-radius: 6px;
  padding: 6px 8px;
  margin: 5px 0;
  line-height: 1.45;
}
.wmg-root .wmg-stage-box {
  margin-top: 2px;
  padding: 4px 7px;
  border-radius: 6px;
  background: #101b29;
  border: 1px solid var(--wmg-line);
  font-size: 11px;
  color: #cbd9e8;
}
.wmg-root .wmg-stage-box summary {
  cursor: pointer;
  color: #a4c6eb;
  font-weight: 600;
}
.wmg-root .wmg-stage-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  margin-top: 5px;
}
.wmg-root .wmg-stage-card {
  background: #0b141f;
  border: 1px solid var(--wmg-line);
  border-radius: 6px;
  padding: 5px 7px;
  font-size: 11px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.wmg-root .wmg-stage-delta {
  grid-column: 1 / -1;
  font-size: 10.5px;
  color: var(--wmg-accent);
}
.wmg-root .wmg-stage-unavailable {
  font-size: 11px;
  color: var(--wmg-sub);
}
.wmg-root .wmg-mobile-selbar {
  display: none;
  flex: none;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  background: #132836;
  border-top: 1px solid rgba(102, 222, 206, 0.42);
  color: var(--wmg-text);
  font-size: 12px;
  flex-wrap: wrap;
}
.wmg-root .wmg-mobile-selbar-title {
  flex: 1;
  min-width: 90px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--wmg-accent);
}
.wmg-root[data-layout="tablet"] .wmg-body {
  grid-template-columns: 244px minmax(0, 1fr);
}
.wmg-root[data-layout="tablet"] .wmg-detail {
  grid-column: 1 / -1;
  border-left: 0;
  border-top: 1px solid var(--wmg-line);
  max-height: 220px;
}
.wmg-root[data-layout="mobile"] {
  border-radius: 0;
  border-left: 0;
  border-right: 0;
}
.wmg-root[data-layout="mobile"] .wmg-header {
  padding: 5px 8px;
  gap: 4px 6px;
}
.wmg-root[data-layout="mobile"] .wmg-header-actions {
  margin-left: 0;
  width: 100%;
  flex-wrap: wrap;
}
.wmg-root[data-layout="mobile"] .wmg-header-actions select {
  min-width: 88px;
  flex: 1 1 88px;
}
.wmg-root[data-layout="mobile"] .wmg-scope-bar {
  padding: 3px 8px;
  gap: 4px;
}
.wmg-root[data-layout="mobile"] .wmg-cat-btn {
  padding: 2px 6px;
  font-size: 11px;
}
.wmg-root[data-layout="mobile"] .wmg-daily-status {
  margin-left: 0;
  width: 100%;
  white-space: normal;
}
.wmg-root[data-layout="mobile"] .wmg-mobile-tabs {
  display: flex;
}
.wmg-root[data-layout="mobile"] .wmg-body {
  display: flex;
  flex-direction: column;
}
.wmg-root[data-layout="mobile"] .wmg-sidebar,
.wmg-root[data-layout="mobile"] .wmg-stage,
.wmg-root[data-layout="mobile"] .wmg-detail {
  flex: 1 1 0;
  min-height: 0;
  border: 0;
  max-width: 100%;
}
.wmg-root[data-layout="mobile"] .wmg-detail-head-mobile {
  display: flex;
}
.wmg-root[data-layout="mobile"] button,
.wmg-root[data-layout="mobile"] select,
.wmg-root[data-layout="mobile"] input {
  min-height: 32px;
}
.wmg-root[data-layout="mobile"] .wmg-stage-grid {
  grid-template-columns: 1fr;
}
.wmg-root[data-layout="mobile"] .wmg-mobile-selbar:not(.wmg-hidden) {
  display: flex;
}
.wmg-root[data-layout="mobile"] .wmg-timeline {
  padding: 4px 8px 5px;
  gap: 3px;
}
.wmg-root[data-layout="mobile"] .wmg-timeline-note {
  font-size: 10px;
  padding: 2px 6px;
}
.wmg-root[data-layout="mobile"] .wmg-canvas-wrap {
  min-height: 260px;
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
