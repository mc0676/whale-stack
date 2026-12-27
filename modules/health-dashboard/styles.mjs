export const SCOPED_CSS = `
.whd-root {
  --whd-bg: #0e131b;
  --whd-panel: #161f2b;
  --whd-panel-2: #121a25;
  --whd-surface: #1b2635;
  --whd-line: #253142;
  --whd-line-strong: #33455d;
  --whd-text: #e4e9f2;
  --whd-sub: #96a7bd;
  --whd-teal: #66dece;
  --whd-blue: #82b8ff;
  --whd-gold: #f6ba66;
  --whd-coral: #ff8e72;
  --whd-purple: #b79eff;
  color-scheme: dark;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  width: 100%;
  padding: 14px;
  background: var(--whd-bg);
  color: var(--whd-text);
  font: 13.5px/1.55 system-ui, "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  font-variant-numeric: tabular-nums;
}
.whd-root *, .whd-root *::before, .whd-root *::after {
  box-sizing: border-box;
}
.whd-root .whd-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 12px 14px;
  background: var(--whd-panel);
  border: 1px solid var(--whd-line);
  border-radius: 10px;
}
.whd-root .whd-title-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.whd-root .whd-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--whd-text);
  letter-spacing: 0.3px;
}
.whd-root .whd-meta {
  font-size: 12px;
  color: var(--whd-sub);
  overflow-wrap: anywhere;
}
.whd-root .whd-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.whd-root .whd-tab {
  appearance: none;
  border: 1px solid var(--whd-line-strong);
  background: var(--whd-panel-2);
  color: var(--whd-sub);
  border-radius: 8px;
  padding: 7px 14px;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  min-height: 34px;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}
.whd-root .whd-tab:hover {
  color: var(--whd-text);
  border-color: #46787a;
  background: #172b33;
}
.whd-root .whd-tab[aria-selected="true"] {
  color: var(--whd-teal);
  border-color: #448b8a;
  background: #183238;
  font-weight: 600;
}
.whd-root .whd-tab:focus-visible,
.whd-root .whd-btn:focus-visible,
.whd-root .whd-pill-btn:focus-visible,
.whd-root .whd-select:focus-visible {
  outline: 2px solid var(--whd-teal);
  outline-offset: 2px;
}
.whd-root .whd-banner {
  padding: 10px 13px;
  border-radius: 9px;
  border: 1px solid #493822;
  background: #231b12;
  color: var(--whd-gold);
  font-size: 12.5px;
  line-height: 1.5;
}
.whd-root .whd-banner-error {
  border-color: #5b322b;
  background: #281716;
  color: var(--whd-coral);
}
.whd-root .whd-banner-info {
  border-color: #294158;
  background: #142230;
  color: #b7d7fb;
}
.whd-root .whd-card {
  background: var(--whd-panel);
  border: 1px solid var(--whd-line);
  border-radius: 10px;
  padding: 13px 14px;
  min-width: 0;
}
.whd-root .whd-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.whd-root .whd-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--whd-text);
  display: flex;
  align-items: center;
  gap: 7px;
}
.whd-root .whd-card-title::before {
  content: "";
  width: 3px;
  height: 14px;
  border-radius: 2px;
  background: var(--whd-teal);
  flex: none;
}
.whd-root .whd-card-sub {
  font-size: 12px;
  color: var(--whd-sub);
}
.whd-root .whd-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.whd-root .whd-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 9px;
}
.whd-root .whd-kpi {
  background: var(--whd-panel);
  border: 1px solid var(--whd-line);
  border-radius: 9px;
  padding: 10px 12px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.whd-root .whd-kpi-label {
  font-size: 12px;
  color: var(--whd-sub);
}
.whd-root .whd-kpi-val {
  font-size: 19px;
  font-weight: 650;
  line-height: 1.25;
  color: var(--whd-text);
  overflow-wrap: anywhere;
}
.whd-root .whd-kpi-note {
  font-size: 11.5px;
  color: var(--whd-sub);
}
.whd-root .whd-tone-teal { color: var(--whd-teal); }
.whd-root .whd-tone-blue { color: var(--whd-blue); }
.whd-root .whd-tone-gold { color: var(--whd-gold); }
.whd-root .whd-tone-coral { color: var(--whd-coral); }
.whd-root .whd-tone-purple { color: var(--whd-purple); }
.whd-root .whd-tone-muted { color: var(--whd-sub); }
.whd-root .whd-service-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
  gap: 8px;
}
.whd-root .whd-service-item {
  background: var(--whd-panel-2);
  border: 1px solid var(--whd-line);
  border-radius: 8px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.whd-root .whd-service-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.whd-root .whd-service-name {
  font-weight: 600;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.whd-root .whd-split-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.whd-root .whd-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  border: 1px solid var(--whd-line-strong);
  background: var(--whd-surface);
  color: var(--whd-text);
}
.whd-root .whd-badge-teal { color: var(--whd-teal); border-color: #2f6c6a; background: #142c30; }
.whd-root .whd-badge-blue { color: var(--whd-blue); border-color: #31537a; background: #142334; }
.whd-root .whd-badge-gold { color: var(--whd-gold); border-color: #6d5027; background: #261e13; }
.whd-root .whd-badge-coral { color: var(--whd-coral); border-color: #713c31; background: #2b1815; }
.whd-root .whd-badge-purple { color: var(--whd-purple); border-color: #4f4178; background: #201a32; }
.whd-root .whd-badge-muted { color: var(--whd-sub); border-color: var(--whd-line); background: #17212e; }
.whd-root .whd-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  margin-bottom: 10px;
}
.whd-root .whd-pill-btn,
.whd-root .whd-btn {
  appearance: none;
  border: 1px solid var(--whd-line-strong);
  background: var(--whd-panel-2);
  color: var(--whd-sub);
  border-radius: 7px;
  padding: 5px 10px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  min-height: 30px;
}
.whd-root .whd-pill-btn:hover,
.whd-root .whd-btn:hover {
  color: var(--whd-text);
  border-color: #46787a;
  background: #172b33;
}
.whd-root .whd-pill-btn.whd-active {
  color: var(--whd-teal);
  border-color: #448b8a;
  background: #183238;
  font-weight: 600;
}
.whd-root .whd-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.whd-root .whd-select {
  appearance: auto;
  border: 1px solid var(--whd-line-strong);
  background: var(--whd-panel-2);
  color: var(--whd-text);
  border-radius: 7px;
  padding: 5px 9px;
  font: inherit;
  font-size: 12px;
  min-height: 30px;
  max-width: 100%;
}
.whd-root .whd-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--whd-line);
  border-radius: 8px;
  background: var(--whd-panel-2);
}
.whd-root .whd-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.whd-root .whd-table th,
.whd-root .whd-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--whd-line);
  vertical-align: top;
}
.whd-root .whd-table th {
  position: sticky;
  top: 0;
  background: #182332;
  color: #a9bfd6;
  font-weight: 500;
  white-space: nowrap;
}
.whd-root .whd-table tr:last-child td {
  border-bottom: 0;
}
.whd-root .whd-table tbody tr:hover td {
  background: #162535;
}
.whd-root .whd-table tr.whd-row-clickable {
  cursor: pointer;
}
.whd-root .whd-table tr.whd-row-selected td {
  background: #183238;
}
.whd-root .whd-num {
  text-align: right;
  white-space: nowrap;
}
.whd-root .whd-mono {
  font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
  font-size: 12px;
}
.whd-root .whd-svg-box {
  width: 100%;
  overflow-x: auto;
}
.whd-root .whd-svg {
  display: block;
  width: 100%;
  height: auto;
}
.whd-root .whd-gap-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 9px;
}
.whd-root .whd-gap-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  padding: 6px 9px;
  border-radius: 7px;
  background: #241917;
  border: 1px solid #4e3129;
  font-size: 12px;
  color: #ffd0c2;
}
.whd-root .whd-empty {
  padding: 18px 12px;
  text-align: center;
  color: var(--whd-sub);
  font-size: 12.5px;
  border: 1px dashed var(--whd-line-strong);
  border-radius: 8px;
  background: var(--whd-panel-2);
}
.whd-root .whd-pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 9px;
  font-size: 12px;
  color: var(--whd-sub);
}
.whd-root .whd-pager-btns {
  display: flex;
  align-items: center;
  gap: 6px;
}
.whd-root .whd-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--whd-sub);
}
.whd-root .whd-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.whd-root .whd-dot {
  width: 9px;
  height: 9px;
  border-radius: 3px;
  flex: none;
}
.whd-root .whd-audit-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.whd-root .whd-audit-row {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--whd-panel-2);
  border: 1px solid var(--whd-line);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  font-size: 12px;
}
.whd-root .whd-turn-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 280px;
}
.whd-root .whd-chip {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 5px;
  background: #1c2a3b;
  border: 1px solid var(--whd-line-strong);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px;
  color: #c7d9ec;
}
.whd-root .whd-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
@media (max-width: 760px) {
  .whd-root {
    padding: 10px;
    gap: 10px;
  }
  .whd-root .whd-header {
    padding: 10px;
  }
  .whd-root .whd-tabs {
    width: 100%;
  }
  .whd-root .whd-tab {
    flex: 1 1 0;
    min-height: 38px;
    padding: 7px 8px;
    text-align: center;
  }
  .whd-root .whd-split-grid {
    grid-template-columns: 1fr;
  }
  .whd-root .whd-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .whd-root .whd-kpi-val {
    font-size: 16px;
  }
  .whd-root .whd-pill-btn,
  .whd-root .whd-btn,
  .whd-root .whd-select {
    min-height: 36px;
  }
  .whd-root .whd-service-grid {
    grid-template-columns: 1fr;
  }
}
`;
