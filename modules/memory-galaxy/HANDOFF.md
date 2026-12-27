# 只读记忆星图（`modules/memory-galaxy/`）交接文档

当前分支：`feature/r2-galaxy-timeline`（基线 `a477a92`）。本模块严格遵循 `collab/round2/README.md` 与 `collab/round2/galaxy.md`：原生 ESM、零外部依赖、零网络请求/CDN/遥测、零持久化、不修改全局对象、纯只读、样式作用域限定在 `.wmg-root` 内、全部外部文本通过 `textContent` 渲染。

## 第二轮核心改动摘要

1. **生产形态小图可读性（3–89 条记录 / `hitsUsed` 全零）**
   - `src/layout.mjs`：极小图（`n <= 6`，含 3 节点）采用均衡星座环分布，间距充足；单域小图（`7 <= n <= 120`）将匿名无日期成员排布在内环，普通记录按关联枢纽与类型分布于外环，执行 24 轮轻量松弛。
   - `src/canvas-renderer.mjs`：小图提升星点半径（`4.2px–9.2px`）与基线透明度（`>= 0.78`），全零图清晰可见；未知值继续保持空心暗环；匿名无日期成员叠加细虚线外环；小图默认缩放下直接启用防重叠标签，选中一跳边数量 `<= 14` 时显示边类型标签。
2. **双指标切换（严禁将连接数量称为亲密度）**
   - 顶栏支持 `按真实使用次数`（`hitsUsed`）与 `按连接数量`（`degree`，仅表示当前可见有效关联边数，不代表亲密度）切换。
   - 当快照中已知 `hitsUsed` 全为 `0` 时，显示提示横幅引导切换按连接数量查看结构，且全部记录保持可见。
3. **人物查找与一跳关系探索**
   - 左栏新增 `仅看人物` 开关、排序下拉（默认 / 连接数量 / 真实使用次数 / 入库时间）、`快速定位人物` 下拉（仅列当前快照已有标签与编号，不复制无依据个人信息）。
   - 详情区新增一跳关系摘要、`聚焦一跳关系` 按钮（调用 `renderer.fitIndices` 舒适框选）、`返回上一节点` 内存历史按钮（筛选、`update`、`destroy` 时清空）。
4. **入库时间轴回放、匿名成员动态显隐与阶段对比**
   - 时间统一为 Unix 毫秒、区间左闭右开 `[start, end)`、展示北京时间（UTC+8）。
   - 常驻提示：`按现有记录回看（按当前版本入库时间）；不含历史版本，不模拟已删除记忆、历史关系强度或历史使用热度。节点亮度与使用次数来自当前统计。`
   - 启用时间轴或日期筛选时，匿名无日期成员仅按“已出现的有日期邻居”动态决定是否展示；实时计算新增记录、首次现身成员、新增有效边。
   - 仅当当前可见有日期记录 `>= 6` 条、跨 `>= 2` 个北京自然日且拆分后两端均非空时开放“阶段对比（前期 vs 近期）”；否则明确说明不可用原因，绝不编造对比值。
   - 跨快照 `update()` 时，匿名无日期成员编号绝不合并或保留选中态（`reconcileSelectionAfterUpdate`）。
5. **390px 移动端与触控增强**
   - 触控指针（`pointerType === 'touch'`）命中半径提升至 `22 / scale`；新增移动端画布底部选中快捷浮条（`查看详情` / `聚焦一跳` / `清除`）；标签页支持左右方向键切换。
   - 保持 `qa/dashboard-smoke.cjs` 所需全部选择器与精确文本不变（`.wmg-root`、`星图` / `节点列表` / `节点详情`、`input[aria-label="搜索记忆节点"]`、`重置`、`button[aria-label="放大星图"]`、`canvas`）。

## 目录结构

| 文件 | 职责 |
|---|---|
| `index.mjs` | 对外入口，导出 `mount(container, snapshot, options)` 及纯函数 |
| `src/constants.mjs` | 版本、配色、北京时间左闭右开辅助、真实使用/连接度 `log1p` 亮度映射 |
| `src/data.mjs` | `normalizeSnapshot`：校验、去重、断边/自环过滤、匿名成员识别与全零统计 |
| `src/layout.mjs` | 确定性星域布局 + 极小图/单域小图/大图三档策略 |
| `src/spatial.mjs` | 均匀网格空间索引、视口裁剪、局部命中检测、聚簇聚合 |
| `src/state.mjs` | 筛选、匿名成员动态显隐、左闭右开时间轴分桶、阶段对比、跨快照隔离 |
| `src/canvas-renderer.mjs` | Canvas 2D 按需绘制、双指标渲染、一跳框选 `fitIndices` |
| `src/styles.mjs` | 限定于 `.wmg-root` 的深色主题与 `1440px` / `390px` 响应式样式 |
| `src/ui.mjs` | 主 UI 组装、人物查找、指标切换、时间轴、阶段对比、移动端快捷浮条、清理 |
| `src/synthetic.mjs` | 抽象合成数据（新增 `generateGroupZeroHitsDataset` 与 `generateThreeNodeDataset`） |
| `demo.html` / `preview.mjs` | 手动预览页与仅监听 `127.0.0.1` 的预览服务（显式标注演示数据） |
| `bench/layout-bench.mjs` | 5,000 节点 / 10,000 边离线计算基准 |
| `bench/browser-smoke.mjs` | 零依赖真实无头 Edge/Chrome 冒烟（Node 24 内置 CDP） |
| `test/*.test.mjs` | 首轮 4 个测试文件（15 项）+ 二轮 `round2-timeline-readability.test.mjs`（6 项） |

## 启动与验证命令

```powershell
# 运行全部离线单元测试（首轮 15 项 + 二轮 6 项）
node --test modules/memory-galaxy/test/*.test.mjs

# 复跑 5000 节点 / 10000 边离线布局基准
node modules/memory-galaxy/bench/layout-bench.mjs

# 运行真实无头 Edge/Chrome 冒烟（自动探测本机浏览器，仅回环服务）
node modules/memory-galaxy/bench/browser-smoke.mjs

# 启动仅绑定本机回环地址的手动预览页
node modules/memory-galaxy/preview.mjs
# 浏览器打开 http://127.0.0.1:4177/demo.html
```

## 接入方式与主线代码片段

本模块与主线 `bridge/src/operator-client.mjs` 及 `bridge/src/operator-panels.mjs` 的既有契约完全兼容（`version: 1`、无需新增后端路由）：

```js
// 既有主线引用方式保持兼容：
import { mount } from '../../modules/memory-galaxy/src/ui.mjs';
// 或使用统一入口：
// import { mount } from '../../modules/memory-galaxy/index.mjs';

const instance = mount(container, snapshotV1);
// 可选注入时钟：mount(container, snapshotV1, { now: () => fixedMs });

// 更新快照（匿名成员编号会自动隔离，不会沿用旧快照选中态）
instance.update(nextSnapshotV1);

// 卸载清理全部事件监听、定时器、rAF 与 ResizeObserver
instance.destroy();
```

**主线集成提醒**：
- 本轮未修改 `bridge/`。如果主线部署使用预打包产物 `bridge/src/operator-panels.bundle.js`，合并后需由主线重新构建该 bundle。
- 保持 `operator-panels.mjs` 传入的 `total` 与 `count` 字段即可在顶栏自动显示 `（快照 count/total）`。

## 实测验证结果

### 1. 离线单元测试（Node 24）
- 命令：`node --test modules/memory-galaxy/test/*.test.mjs`
- 结果：**21 / 21 通过，0 失败，耗时 456.80 ms**（含首轮全部 15 项测试 + 第二轮 6 项新增测试）。

### 2. 5,000 节点 / 10,000 边离线布局基准
- 命令：`node modules/memory-galaxy/bench/layout-bench.mjs`（1 次预热 + 5 次实测）
- 环境：`Node v24.16.0 | win32 10.0.19045 (x64) | AMD Ryzen 5 5500 (12 cores) | RAM 63.8 GB`
- 规模：5,000 节点、10,000 有效边、8 星域、6 轮松弛、网格 `46x46`（`cellSize=82.3`）、缩放聚簇数 `157`
- 归一化 (`normalize`)：中位 `13.60 ms`（min `12.09 ms`, max `29.32 ms`）
- 布局计算 (`layout`)：中位 `7.46 ms`（min `5.99 ms`, max `30.15 ms`）
- 空间索引 (`spatial`)：中位 `0.32 ms`（min `0.24 ms`, max `1.20 ms`）
- 全量筛选 (`filter`)：中位 `1.85 ms`（min `0.84 ms`, max `2.53 ms`）
- 聚簇聚合 (`cluster`)：中位 `2.22 ms`（min `2.11 ms`, max `4.76 ms`）
- 内存占用：RSS `146.6 MB` | Heap `52.2 MB`

### 3. 真实无头浏览器冒烟（Edge）
- 命令：`node modules/memory-galaxy/bench/browser-smoke.mjs`
- 结果：
  - `1440x860`：`layout=desktop, overflow=0, canvas=814x491`（非空绘制像素校验通过）
  - `390x860`：`layout=mobile, overflow=0, canvas=364x231`（非空绘制像素校验通过）
  - 交互验证通过：切换 `按连接数量`（含“非亲密度”图例）、人物快速定位选中 `p1` 并显示匿名成员提示、时间轴播放与暂停、全部预设（`three` / `edge` / `empty` / `large` / `groupZero`）零横向溢出、`destroy()` 后 `.wmg-root` 清零、**0 页面异常 / 0 console.error**。

## 未测边界与已知限制

- **未验证真实物理触屏手势**：仅通过代码层放大触控命中半径（`22 / scale`）与无头桌面/窄屏视口验证，未在真机 iOS/Android 上实测双指捏合与惯性滚动。
- **未测量且不报告帧率（FPS）**：以上基准与无头冒烟仅反映 Node 计算耗时与浏览器无报错绘制，不代表高刷或低端移动设备实测帧率。
- **未运行 `qa/dashboard-smoke.cjs`**：当前工作区未安装 `playwright-core`，改为运行零依赖自研 CDP 冒烟 `bench/browser-smoke.mjs`；主线合并前可由维护者复跑 `qa/dashboard-smoke.cjs`。
- **无真实群记忆样本**：未访问生产服务器与真实数据，仅使用抽象合成预设模拟 `3–89` 条记录、`hitsUsed` 全零、`strength: null` 形态。
- **无历史版本快照**：时间轴仅基于现有记录入库时间回看，不包含已删除记忆、历史关系强度或历史使用热度变化。

## 回退办法

本轮全部改动集中在 `modules/memory-galaxy/` 且未修改主线其他目录：
- 整轮回退：在分支中 `git revert <本轮提交号>`，即可回到基线 `a477a92` 的首轮实现。
- 主线若已重新打包 `bridge/src/operator-panels.bundle.js`，回退源码后同步重新构建该 bundle 即可。
