# Round 5 记忆星图整页重设计交接报告（`feature/r5-galaxy`）

工作区：`code/whale-r5-galaxy`，分支：`feature/r5-galaxy`，基线：`local/r5-start`（代码基线 `5505762babf433f8ceb763f35a3a1304708d69c6`）。

## 1. 提交范围与文件清单

严格限定在 `collab/round5/galaxy.md` 允许写入范围内（`node collab/round5/check.cjs` 校验 `outside 0`）：

- `modules/memory-galaxy/index.mjs`（新增语义常量导出，保持原有 `mount/update/destroy` 与纯函数契约 100% 兼容）
- `modules/memory-galaxy/src/constants.mjs`（新增 `NODE_CATEGORIES`、`CATEGORY_META`、`getCategoryMeta`）
- `modules/memory-galaxy/src/data.mjs`（新增 `category`、`toolReads`/`toolUsed` 解析、`usageState` 与 `graph.overview`）
- `modules/memory-galaxy/src/state.mjs`（新增 `category`/`usedOnly` 筛选、`getSelectionFocus` 的人物/记忆邻居与已用邻居统计）
- `modules/memory-galaxy/src/synthetic.mjs`（新增 `generateRealisticGroupDataset` 匿名多域群夹具）
- `modules/memory-galaxy/src/layout.mjs`（新增 `shouldUseGroupHubLayout` / `resolveGroupHubLayout` 单群多域人物枢纽与回顾/未完分区布局，保留极小图星座环与大图多星域网格松弛）
- `modules/memory-galaxy/src/canvas-renderer.mjs`（重绘深空微星尘背景、按角色区分形状、强化实际用过节点白核光晕层次、新增聚簇点击下钻 `pickClusterAtScreen`、未手动移动视角时随尺寸自动 `fitBounds`、防选点与边标签重叠）
- `modules/memory-galaxy/src/styles.mjs`（全作用域 `.wmg-root` 紧凑深色样式，无 `@media`/`@keyframes`，全面优化桌面 1440px 与移动 390px 布局）
- `modules/memory-galaxy/src/ui.mjs`（独立页去重标题、语义快捷视图条与当日记录诚实状态、搜索清空回退、人物下拉脏检查与 150 项上限保护、右侧本群速览卡、漏斗与主动查询核验行、柱状时间轴直点与单步控制、移动端快捷条脱离 `.wmg-stage`、详情收起按钮、`update()` 清空旧时间轴截断）
- `bridge/src/galaxy.html`（重构为 `100dvh` 弹性全屏容器、新增 `hashchange` 切群支持、失败区分 401/403 与重试按钮、无群禁用保护）
- `bridge/src/operator-client.mjs`（保留 `health`/`guide` 逻辑与 403 文案不变；`clear()` 加 `try/finally`；强化 `galaxy` 切群立即清空、乱序 `abort` 双重校验、失败不回显旧数据及重试按钮；兼容无 `count/total` 快照显示）
- `qa/r5-galaxy/r5-galaxy.test.mjs`（新增 5 项回归测试）
- `qa/r5-galaxy/verify-browser.mjs`（零依赖 Edge CDP 离线真浏览器改前/改后验收脚本，带 CSP 与外链拦截）
- `collab/round5/results/galaxy.md`（本交接报告）

> 本地通过 `npm --prefix bridge run build:panels` 构建并验证了被 git 忽略的 `bridge/src/operator-panels.bundle.js`（209.1kb），**未提交 bundle**，也未在仓库内放置任何截图/数据库/日志。

## 2. 改前复现问题与问题矩阵（区分已复现与潜在风险）

| 编号 | 类别 | 改前状态 | 复现路径与证据 | 本轮修复 |
|---|---|---|---|---|
| B1 | **已复现 · 严重** | 独立页高度失控、首屏画布纯黑 | `galaxy.html` 未限制 `100dvh` 且 `.wmg-listbox` 拉高 `.wmg-root` 至 **2784px**（`canvasH: 2506`、`docScrollH: 2929`），桌面 `1440×860` 首屏中心完全在视口外，截图 `before-desktop-1440.png` 呈纯黑空画布 | `galaxy.html` 改为 `100dvh` 弹性布局，`.wmg-body`/`.wmg-listbox` 设 `flex: 1 1 0; min-height: 0`，改后 `docScrollH: 860`、`canvasH: 503` 完整居中 |
| B2 | **已复现 · 严重** | `galaxy.html` 不响应 `hashchange` | 同源切 `#group:1002`/`#group:1005` 时 `init()` 只读一次 hash，页面仍停留在 `group:1001`（见 `before-before-zero-nodaily.png`） | 监听 `window.hashchange` 校验 `^group:[1-9]\d*$` 并自动切群 |
| B3 | **已复现 · 高** | 移动端列表点击后底部快捷条不可见 | `.wmg-mobile-selbar` 放在 `.wmg-stage` 内，切到 `节点列表` 时被 `display: none` 隐藏（`before` 实测 `barVisible: false`） | 将快捷条移到 `.wmg-body` 之外作为 `.wmg-root` 直接子项，改后 `barVisible: true`，并新增详情顶部「返回星图 / 收起详情」 |
| B4 | **已复现 · 高** | 重复标题与顶部信息挤压画布 | `galaxy.html` `<h1>` + `.wmg-title` `<h2>` 双标题叠加冗长说明，390px 首屏浪费巨大高度 | 独立页传入 `embeddedInStandalone: true` 隐藏重复 `<h2>`，精简说明文字与工具栏 |
| B5 | **已复现 · 高** | 真实多域群绕过人物枢纽布局 | 快照同时包含 `长期记忆`/`当天记忆`/`未完事项` 时 `sectorCount > 1`，绕过单域枢纽布局导致人物与记录混杂 | `layout.mjs` 新增 `resolveGroupHubLayout`：内环人物枢纽、外轨长期记忆（已用靠近内轨）、左上 `当日/近期回顾`、右上 `未完事项` 专属分区 |
| B6 | **已复现 · 中** | 缺少当日回顾诚实提示与语义视图切换 | `group:1002`（无 `当天记忆`）界面无“当日记录不可用”提示，也无 `当日回顾/未完事项/长期记忆/实际用过` 快捷筛选 | 新增语义快捷条与 `daily-status` / 右栏速览卡，无当日便签时明确提示不可用且不以今日入库长期记忆冒充当天对话 |
| B7 | **已复现 · 中** | 5000 节点人物下拉性能与无 `count/total` 显示 `?/?` | 每次刷新全量重建上千 `<option>`；快照缺 `count/total` 时显示 `长期 ?/?` | 下拉增加签名脏检查并限制最多 150 项（优先排匿名人物枢纽）；无 `count/total` 时显示 `节点 N` |
| B8 | **已复现 · 中** | 真实浏览器下初版 `el()` 缺 `'span'` 标签名异常 | `verify-browser.mjs --mode=after` 首轮捕获 `InvalidCharacterError`（`ui.mjs` 两处漏传 `'span'`） | 补齐标签名并经真浏览器与单测双重回归通过 |
| B9 | **已复现 · 中** | 390px 移动端 LOD 下拉文字截断与选点边标签重叠 | `after` 首轮截图中 `自动分层` 被挤成 `自`，选点右侧 `关联人物` 边标签略被遮挡 | 为移动下拉设 `min-width: 88px; flex: 1 1 88px`；距选中节点 64px 内跳过边标签绘制 |
| R1 | **潜在风险 · 已加固** | 切群乱序、异常销毁残留、聚簇点击无下钻 | `operator-client.mjs` `clear()` 未加 `try/finally`；`update()` 未重置 `timelineCutoffExclusive` 与 `listbox.scrollTop`；大图聚簇点击未下钻 | 加 `try/finally`、双查 `current !== owner \|\| abort.signal.aborted`、失败提供重试且绝不回显旧数据；`update()` 重置时间轴截断；聚簇气泡点击自动放大下钻 |

## 3. 改前 / 改后截图路径（均在仓库外）

输出目录：`C:\Users\vomag\.gemini\antigravity\brain\b8fd5cae-1442-466c-9504-b10d7afc6fee\r5-galaxy-shots\`

- 改前：`before-desktop-1440.png`、`before-desktop-detail-1440.png`、`before-mobile-390.png`、`before-mobile-list-390.png`、`before-before-zero-nodaily.png`、`before-before-large-5000.png`
- 改后：`after-desktop-1440.png`、`after-desktop-detail-1440.png`、`after-mobile-390.png`、`after-mobile-list-390.png`、`after-mobile-detail-390.png`、`after-zero-nodaily-1440.png`、`after-tiny-3-1440.png`、`after-empty-1440.png`、`after-large-5000-1440.png`

关键实测指标对比：
- 桌面 `1440×860`：`docScrollH` **2929px → 860px**、`rootH` **2784px → 772px**、`canvasH` **2506px → 503px**、重复 `<h2>` **可见 → 隐藏**、`overflowX: 0`。
- 移动 `390×860`：`headerH` **121px → 73px**、`docScrollH` **2004px → 860px**、`canvasH` **1273px（溢屏）→ 260px（视口内完整居中）**、列表点击快捷条 **`false → true`**、`overflowX: 0`。

## 4. 实际测试命令与结果

1. 构建忽略产物：`npm --prefix bridge run build:panels` → **成功**（`src\operator-panels.bundle.js 209.1kb, 16ms`）。
2. 全量单测与新增回归：
   `node --test modules/memory-galaxy/test/*.test.mjs qa/r5-galaxy/*.test.mjs bridge/test/operator-panels.test.mjs bridge/test/evidence-retention.test.mjs`
   → **33 / 33 通过，0 失败，耗时 508.78 ms**（含原有星图 21 项、新增 R5 回归 5 项、桥面板与证据保留 7 项）。
3. 5,000 节点 / 10,000 边离线基准：
   `node modules/memory-galaxy/bench/layout-bench.mjs`（Node v24.16.0 / Ryzen 5 5500 / 63.8 GB）
   → `normalize` 中位 **13.99 ms**、`layout` 中位 **7.90 ms**、`spatial` 中位 **0.31 ms**、`filter` 中位 **2.16 ms**、`cluster` 中位 **2.60 ms**、RSS **132.1 MB** / Heap **47.5 MB**（较基线 `8.80 ms` 无退化）。
4. 原有真浏览器冒烟：
   `node modules/memory-galaxy/bench/browser-smoke.mjs`
   → `1440×860`（`overflow=0, canvas=826x489`）、`390×860`（`overflow=0, canvas=366x260`）、交互及全部预设通过，**0 page errors**。
5. 完整独立页真浏览器验收（Edge CDP + 本地假接口 + 线上同款 CSP）：
   `node qa/r5-galaxy/verify-browser.mjs --mode=after --out-dir=C:\Users\vomag\.gemini\antigravity\brain\b8fd5cae-1442-466c-9504-b10d7afc6fee\r5-galaxy-shots`
   → **全部 14 项通过**：`desktop-layout-1440`、`mobile-layout-390-and-list-selbar`、`mobile-detail-collapse`、`search-clear-reset-and-smoke-selectors`、`drag-and-zoom`、`zero-hits-and-no-daily-notice`、`tiny-3-nodes`、`empty-snapshot`、`large-5000-10000`、`scope-switch-race`、`failure-no-stale-echo`、`unauthorized-403`、`reload-hashchange-remount-destroy-home`、`csp-no-external-zero-errors`（0 外链、0 非 `group:*` 请求、0 console/page error）。

## 5. 未覆盖项与边界说明

- **未验证真实物理触屏手势**：仅验证无头 Edge 390×860 视口与代码层触控命中半径（`22 / scale`），未在真机 iOS/Android 上实测双指捏合缩放与惯性滚动。
- **未测量且不报告 FPS**：性能数据仅含 Node 离线计算耗时与无报错绘制，不代表高刷或低端移动设备实测帧率。
- **未接入真实生产服务器或真实群数据库**：全程仅使用本地匿名夹具与离线假接口，未验证真实 Nginx `auth_request` / `X-Whale-Panel-Key` 反代链路。
- **未直接运行 `qa/dashboard-smoke.cjs`**：当前环境未安装 `playwright-core`，已由 `qa/r5-galaxy/verify-browser.mjs` 及 `modules/memory-galaxy/bench/browser-smoke.mjs` 等效覆盖全部关键选择器与交互契约；合并前可由维护者复跑 `qa/dashboard-smoke.cjs`。
- **无当日原文对话与历史版本**：后端 `version: 1` 快照不含当日原文对话及已删除记忆/历史热度，前端已如实标注不可用，不作伪造。

## 6. 回滚与需要 Codex 接入的事项

- **回滚**：本轮全部修改位于独立分支 `feature/r5-galaxy` 的允许路径内，执行 `git revert <本轮提交号>` 并重跑 `npm --prefix bridge run build:panels` 即可完整回滚。
- **Codex 集成提示**：
  1. 合并 `feature/r5-galaxy` 后，需在集成环境执行 `npm --prefix bridge run build:panels` 重新生成 `bridge/src/operator-panels.bundle.js`（因 Git 忽略产物不入库）。
  2. 可使用 `playwright-core` 复跑未修改的 `qa/dashboard-smoke.cjs` 做最终共享冒烟确认。
  3. 本轮未更改后端 `bridge/src/operator-panels.mjs` 与接口契约；若未来希望在星图中展示当日原文对话片段或更细粒度的工具证据指纹，需另行立项并确认权限与隐私口径。
