# 只读记忆星图（`modules/memory-galaxy/`）交接文档

本模块位于独立开发分支 `feature/memory-galaxy`（基线 `6467993`），严格遵守 `collab/README.md` 与 `collab/memory.md`：原生 ESM、零外部依赖、零网络请求/CDN/遥测、零持久化、纯只读、样式作用域限定在 `.wmg-root` 内、全部外部文本通过 `textContent` 渲染。

## 目录结构

| 文件 | 职责 |
|---|---|
| `index.mjs` | 对外入口，导出 `mount(container, snapshot)` 与常用只读常量/纯函数 |
| `src/constants.mjs` | 版本、类型配色、UTC+8 时间格式化与日边界解析、`log1p` 亮度与边宽映射 |
| `src/data.mjs` | `normalizeSnapshot`：快照校验、重复 ID 去重、断边/自环过滤、诊断统计、邻接索引 |
| `src/layout.mjs` | 确定性 FNV-1a 星域布局 + `Float32Array` 网格密度斥力/弹簧松弛（$O(N + E)$） |
| `src/spatial.mjs` | 均匀网格空间索引、视口裁剪、局部命中测试、屏幕网格聚簇聚合 |
| `src/state.mjs` | 搜索/类型/来源域/UTC+8 日期/时间轴筛选、直接邻居聚焦、键盘导航边界 |
| `src/canvas-renderer.mjs` | Canvas 2D 按需绘制（`requestAnimationFrame` 合并）、聚合/分层/明细视图切换 |
| `src/styles.mjs` | 限定于 `.wmg-root` 的深色主题与桌面/平板/移动端响应式样式 |
| `src/ui.mjs` | 完整 UI 组装、虚拟滚动列表、Pointer 拖拽/滚轮/捏合、时间轴、只读详情与清理 |
| `src/synthetic.mjs` | 抽象编号合成数据与异常/脚本注入边界样本（仅用于测试、基准与手动预览） |
| `bench/layout-bench.mjs` | 5,000 节点 / 10,000 边真实离线布局基准（不报告伪造 FPS） |
| `test/*.test.mjs` | Node 24 内置 `node:test` 离线测试套件（含轻量无依赖 DOM/Canvas 模拟器） |
| `demo.html` / `preview.mjs` | 手动预览页与仅监听 `127.0.0.1` 的本地静态预览服务（显式标注演示数据） |

## 启动命令

```powershell
# 运行全部离线单元测试（Node 24）
node --test modules/memory-galaxy/test/*.test.mjs

# 运行 5000 节点 / 10000 边布局性能基准
node modules/memory-galaxy/bench/layout-bench.mjs

# 启动仅绑定本机回环地址的手动预览页（显式标注演示数据）
node modules/memory-galaxy/preview.mjs
# 浏览器打开 http://127.0.0.1:4177/demo.html
```

## 输入快照契约与字段单位

入口：`mount(container, snapshot)` -> 返回 `{ update(nextSnapshot), destroy() }`。组件不发起任何请求，不读取 `localStorage`/`indexedDB`/`cookie`，缺项显示 `未知`，绝不回退演示数据。

```json
{
  "version": 1,
  "asOf": 1798365600000,
  "nodes": [
    {
      "id": "M-0001",
      "kind": "knowledge",
      "label": "抽象节点 #0001",
      "scope": "scope-01",
      "createdAt": 1798000000000,
      "lastUsedAt": 1798300000000,
      "hitsRetrieved": 24,
      "hitsInjected": 10,
      "hitsUsed": 4,
      "summary": "纯文本摘要",
      "sourceLabel": "source-01"
    }
  ],
  "edges": [
    { "from": "M-0001", "to": "M-0002", "kind": "related", "strength": 0.72 }
  ]
}
```

| 字段 | 类型与单位 | 缺失/非法处理 |
|---|---|---|
| `version` | 数字 `1` | 缺失或非 `1` 时显示红色诊断横幅，不崩溃 |
| `asOf` | Unix 毫秒（非负有限数），按 UTC+8 显示 | 显示 `未知` |
| `node.id` | 非空字符串 | 跳过并计入 `diagnostics.invalidNodeIds`；重复 ID 保留首条并计入 `duplicateNodeIds` |
| `node.kind` | `person` / `event` / `place` / `preference` / `knowledge` | 归为 `unknown`（显示 `未知`） |
| `node.scope` | 已授权的匿名域标签字符串 | 归为 `__unknown__`（显示 `未知`） |
| `node.createdAt` / `lastUsedAt` | Unix 毫秒（`0` 为合法时间戳） | 显示 `未知` |
| `node.hitsRetrieved` / `hitsInjected` / `hitsUsed` | 非负有限数（`0` 为合法零值） | 显示 `未知`；`hitsUsed === null` 渲染为空心暗环，`0` 渲染为小暗实心星 |
| `node.label` / `summary` / `sourceLabel` | 字符串 | 空串或非字符串显示 `未知`；非空原文仅通过 `textContent` 输出 |
| `edge.from` / `to` | 已存在的节点 `id` | 任一端点缺失或自环均过滤并计入诊断，绝不推断新边 |
| `edge.strength` | `0` 至 `1` 数值 | 越界截断至 `[0, 1]` 并计入诊断；缺失/非有限存 `null` 并以细虚线绘制 |
| `edge.kind` | 字符串 | 显示 `未知` |

## 交互与语义约定

- **亮度与时间轴**：节点亮度按 `log1p(hitsUsed) / log1p(maxHitsUsed)` 映射到 `[0.22, 1.0]`。时间轴按 `createdAt` 展示新增分桶，并常驻标注：`时间轴按创建时间展示新增；缺少历史快照，节点亮度与使用次数均来自当前统计。`
- **筛选后详情清空**：搜索、类型、来源域、创建日期范围、时间轴滑块、重置筛选或“含时间未知节点”开关变更时，均清空当前选中状态与详情面板。
- **键盘导航**：列表容器支持 `ArrowDown`、`ArrowUp`、`Home`、`End`、`PageDown`、`PageUp`、`Enter`、`Space`、`Escape`；画布支持方向键平移、`+`/`-` 缩放、`0` 适配视图、`Escape` 取消聚焦。
- **重复挂载与销毁**：同一容器再次调用 `mount()` 会先自动销毁前一个实例；`destroy()` 幂等清理全部事件监听器、`ResizeObserver`、时间轴定时器、`requestAnimationFrame` 与 DOM 节点。

## 实测测试与 5,000 / 10,000 基准结果

### 1. 离线单元测试

命令：`node --test modules/memory-galaxy/test/*.test.mjs`

- 结果：**15 / 15 通过，0 失败，耗时 316.44 ms**。
- 覆盖范围：版本校验、断边/自环/重复 ID 过滤与诊断、合法零值与未知值区分、非法 ID 跳过、亮度与边宽单调性、搜索/类型/来源域/UTC+8 日期范围筛选、时间轴分桶与截断、直接邻居聚焦与筛选后详情清空、列表键盘索引边界、布局确定性、5000 节点 / 10000 边有效性/命中测试/聚簇数量守恒、CSS 作用域校验、空数据无演示兜底、脚本/样式文本安全渲染、只读无网络请求、桌面/移动布局切换、重复挂载与彻底销毁清理。

### 2. 5,000 节点 / 10,000 边离线布局基准

命令：`node modules/memory-galaxy/bench/layout-bench.mjs`（1 次预热 + 5 次实测）

- 环境：`Node v24.16.0 | win32 10.0.19045 (x64) | AMD Ryzen 5 5500 (12 cores) | RAM 63.8 GB`
- 规模：5,000 节点、10,000 有效边、8 星域、6 轮松弛、网格 `46x46`（`cellSize=83.2`）、缩放聚簇数 `150`
- 合成数据生成：`14.76 ms`
- 归一化 (`normalize`)：中位 `13.74 ms`（min `7.79 ms`, max `14.58 ms`）
- 布局计算 (`layout`)：中位 `6.34 ms`（min `5.51 ms`, max `39.89 ms`）
- 空间索引 (`spatial`)：中位 `0.28 ms`（min `0.20 ms`, max `0.93 ms`）
- 全量筛选 (`filter`)：中位 `1.20 ms`（min `0.63 ms`, max `1.96 ms`）
- 聚簇聚合 (`cluster`)：中位 `2.26 ms`（min `1.95 ms`, max `3.53 ms`）
- 内存占用：RSS `120.2 MB` | Heap `51.2 MB`
- 说明：以上均为 Node 离线纯计算耗时，**不包含浏览器真实 Canvas/GPU 绘制，未测量且不报告任何帧率（FPS）**。

## 未覆盖项与已知限制

- 未在真实桌面/移动浏览器中执行端到端视觉截图与手工鼠标/触屏捏合验收（仅通过离线 DOM/Canvas 模拟器验证逻辑与生命周期）。
- 缺乏真实服务器脱敏快照样本，未验证主线后端字段映射（例如 `memory/tools/starmap-export.py` 输出格式仍为旧版 `{nodes:[{x,y,z,bright,w}], links:[...]}`，与本次 `version: 1` 契约不同）。
- 若未来需要历史亮度回放，须由主线提供按时间点的历史使用统计快照；当前组件已明确标注亮度来自当前统计。
- 详情区直接邻居按钮为防超长 DOM 堆积，单次最多展开 120 条关联并折叠提示其余数量。

## 主线接入示例与待接入事项

```js
import { mount } from './modules/memory-galaxy/index.mjs';

const container = document.getElementById('memoryGalaxyRoot');
// 由主线后端鉴权后拉取，仅传入当前主体已授权的匿名域数据
const galaxy = mount(container, authorizedSnapshotV1);

// 刷新快照时调用
galaxy.update(nextAuthorizedSnapshotV1);

// 切换页签或关闭对话框时销毁
galaxy.destroy();
```

需要主线维护者后续完成：
1. 在后端新增鉴权后的 `version: 1` 只读快照导出接口（匿名 `scope` 标签、补充 `hitsRetrieved` / `hitsInjected` / `hitsUsed` / `sourceLabel` / `createdAt` / `lastUsedAt` 及边 `kind` / `strength`），并与隐私边界对齐（禁止下发未授权域或原始聊天敏感标识）。
2. 在 `bridge/src/studio.html` 中新增挂载容器与页签入口，接入 `mount` / `update` / `destroy`，并在静态资源路由下放行 `modules/memory-galaxy/` 的原生 ESM 文件。
3. 在浏览器中实测 `demo.html` 与真实脱敏样本的视觉密度、触控捏合及大图绘制体验。
