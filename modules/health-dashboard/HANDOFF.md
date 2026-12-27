# 运行健康、费用与工具统计模块 · 交接说明 (`modules/health-dashboard/`)

本模块为 `feature/health-dashboard` 分支的独立前端组件，零第三方依赖、零外部网络请求、原生 ESM 实现，在一套组件内切换 **运行健康 / 费用统计 / 工具统计** 三个页签。

## 1. 目录结构

```text
modules/health-dashboard/
├── index.mjs              # 对外入口：导出 mount(container, snapshot)、analyzeSnapshot、DEFAULT_SLOW_TOOL_MS
├── analytics.mjs          # 纯数据归一化、覆盖缺口合并、回合分类、请求去重计费与工具统计
├── time.mjs               # 北京时间 (UTC+8) 确定性日期/时长/金额/比例格式化（无宿主时区依赖）
├── styles.mjs             # 全量限定在 .whd-root 作用域内的深色主题与移动端响应式 CSS
├── render.mjs             # 纯 DOM/SVG 渲染层（仅使用 createElement / createElementNS / textContent）
├── fixtures.mjs           # 仅用于离线预览与单测的匿名统计夹具（index.mjs 不引用）
├── demo.html              # 手动离线预览页（明确标记演示数据，无外链/CDN）
├── test/
│   ├── analytics.test.mjs # 数据口径、边界与异常单测
│   └── dom.test.mjs       # 挂载/更新/销毁、重复挂载、XSS 防护、隐私剥离、CSS 作用域与 demo 校验
└── HANDOFF.md             # 本文档
```

## 2. 启动与测试命令

在工作区根目录 `code/whale-health-dashboard` 执行：

```powershell
# 运行全部离线测试（Node 24 内置 node:test）
node --test modules/health-dashboard/test/*.test.mjs

# 离线浏览器手动预览 demo.html（任意本地静态服务器，无外网请求）
npx --no-install serve modules/health-dashboard
# 或使用 Python 标准库：
python -m http.server 8765 -d modules/health-dashboard
# 然后访问 http://127.0.0.1:8765/demo.html
```

## 3. 输入契约与单位

入口：`mount(container, snapshot)` -> `{ update(nextSnapshot), destroy() }`。组件不自行发起请求，数据由主线鉴权后注入。

```js
{
  version: 1,                  // 必须为数字 1；不匹配时仅展示错误提示，不用演示数据兜底
  from: 1766763000000,         // 统计窗口起点（Unix 毫秒）
  to: 1766806200000,           // 统计窗口终点（Unix 毫秒）
  coverage: [{ from, to }],    // 实际有记录的时间区间（Unix 毫秒）；省略时显示“覆盖范围未知”
  services: [{ name, state, checkedAt }],
  turns: [{
    id,                        // 匿名回合 ID
    channel,                   // 匿名渠道标识
    at,                        // 开始时间（Unix 毫秒）
    endedAt,                   // 结束时间（Unix 毫秒或 null）
    status,                    // 原始状态（中英文兼容，见下方分类规则）
    replyCount,                // 非负整数；缺项为 null（触发待核）
    requests: [{
      id,                      // 请求唯一 ID（按此去重）
      model,                   // 模型名
      state,                   // 请求状态
      input,                   // 输入 token（已包含 cached，绝不与 cached 相加）
      cached,                  // 缓存命中 token（null 表示未知）
      output,                  // 输出 token（null 表示未知）
      microCny,                // 费用（百万分之一元；null=未知不估算；0=已知零费用）
      startedAt,               // 开始时间（Unix 毫秒）
      finishedAt,              // 结束时间（Unix 毫秒或 null）
    }],
  }],
  tools: [{
    id,                        // 调用唯一 ID（按此去重）
    turnId,                    // 所属匿名回合 ID
    name,                      // 工具名称
    state,                     // 调用状态
    startedAt,                 // 开始时间（Unix 毫秒）
    finishedAt,                // 结束时间（Unix 毫秒或 null）
    retryOf,                   // 重试来源调用 ID（非空即计为重试）
  }],
}
```

## 4. 关键业务口径与安全约束

- **健康页分类互斥且不混淆故障与静默**：
  - `abnormal_no_reply`（异常未回复）：唯一计入故障数/故障率的分类（分母为 `总回合 - 缺关联待核`）。
  - `active_silence`（主动沉默）与 `timeout_silence`（超时静默）：单列显示为非故障，严禁计入故障。
  - `cancelled`（已取消，含 `已被后续消息接替`）、`unfinished`（未结束，缺 `endedAt` 时不混入已完成延迟）、`replied`（正常回复）。
  - `pending_audit`（缺关联待核）：包含 `结束 · 未关联出站`、`replied` 但 `replyCount=0` 且无失败请求、未知状态、缺少 `replyCount`；孤立工具（`turnId` 不在 `turns`）同时在“待核与缺关联清单”单列。
  - 延迟阈值：已完成且非负时长单独统计 `>60s`、`60–120s`、`>120s`；未结束回合按窗口终点 `to` 单列“持续超 60/120s”。
  - 数据覆盖缺口：裁剪到 `[from, to]` 并合并重叠区间后展示补集缺口与 SVG 时间轴；负区间（`to < from`）剔除并显式告警。
- **费用页口径**：
  - 严格按 `request.id` 跨回合去重。
  - 按北京时间（`UTC+8`，显式 `+8h` + `getUTC*`）、渠道、模型分组。
  - `input` 已含 `cached`，**绝不相加**；`cached > input` 标为异常且剔除出缓存比例分母。
  - `microCny: null` 显示 `未知` 且不估算；`microCny: 0` 显示 `¥0.0000`（已知零）；非零小于 `¥0.0001` 时保留 6 位小数避免误显为零；组内混合已计价与缺计价时标注 `*` 与缺计价条数。
- **工具页口径与隐私**：
  - 严格白名单读取 `{ id, turnId, name, state, startedAt, finishedAt, retryOf }`，任何 `args` / `params` / `input` / `output` / `result` 字段一律丢弃不渲染。
  - 缺少 `tools` 数组时显示“未知”，**严禁从任何工具目录数量字段推断调用次数**。
  - 按工具聚合调用、失败、重试、`P50 / P95`（最近秩）、慢调用（默认 5s，可选 3/5/10/30s）及所属匿名回合 ID；负时长与缺 `finishedAt` 不进入分位数计算。
- **安全与生命周期**：
  - 全量使用 `createElement` / `createElementNS` / `textContent`，禁止 `innerHTML`。
  - 所有 CSS 选择器均以 `.whd-root` 开头，含 `@media (max-width: 760px)` 移动断点，所有表格包在 `.whd-table-wrap` 可横向滚动。
  - 重复 `mount` 同一容器时通过 `WeakMap` 自动销毁旧实例；`destroy()` 幂等移除样式、根节点和全部事件监听。

## 5. 主线集成示例

```js
import { mount } from './modules/health-dashboard/index.mjs';

const container = document.getElementById('health-dashboard-slot');
const dashboard = mount(container, snapshotFromAuthedApi);

// 后续刷新（保留当前页签与有效筛选条件）
dashboard.update(nextSnapshotFromAuthedApi);

// 切换视图或关闭弹窗时清理
dashboard.destroy();
```

## 6. 已跑测试结果

环境：Node `v24.16.0`（Windows PowerShell）。

```text
命令：node --test modules/health-dashboard/test/*.test.mjs
结果：tests 17 | pass 17 | fail 0 | skipped 0 | duration_ms ~201ms
```

已覆盖：
- UTC+8 跨日切分（`15:59:59.999Z` -> 前日，`16:00:00.000Z` -> 当日）。
- `microCny` 中 `null`（未知）、`0`（已知零）、微小正值与部分缺计价区分。
- 重复 `request.id`（回合内与跨回合）去重、`input` 不与 `cached` 相加、`cached > input` 异常隔离。
- 覆盖区间合并、缺口补集、负覆盖区间告警。
- 回合分类：`>60s`、`>120s`、未结束、取消/接替、主动沉默与超时静默不计故障、异常未回复计故障、缺关联待核、负时长。
- 工具重试、失败、P50/P95、慢调用、孤立回合、参数原文剥离、无 `tools` 时忽略目录数量。
- `mount` / 点击与键盘切页签 / `update` / 重复挂载 / 幂等 `destroy`、XSS 文本转义、CSS `.whd-root` 作用域与移动断点、`demo.html` 无外链及脚本语法检查。

## 7. 未覆盖项

- 真实浏览器（桌面端与手机端）渲染视觉与触控体验人工验收（需通过 `demo.html` 手动复核）。
- 正式服务器真实脱敏统计样本回放与大数据量（数万条请求/工具）性能压测（当前分页每页 50 条）。
- 主线鉴权 API 拉取链路与 `studio.html` 页签挂载。

## 8. 需要主线补充的字段与接入清单（不动真实计量）

以下基于对本分支源码 `bridge/src/control.mjs`、`bridge/adapters/dsh-bridge-context/request-meter.mjs`、`bridge/src/budget-view.mjs`、`bridge/adapters/dsh-bridge-context/tool-history.mjs` 的只读分析：

| 目标字段 | 当前主线状态 | 建议主线补充 / 适配方式 |
|---|---|---|
| `coverage` | 主线尚未持久化采集覆盖时间窗 | 新增服务启停/采集心跳记录表，导出统计窗内实际有记录的 `[{from, to}]`（缺项时面板已降级为“覆盖范围未知”） |
| `services` | 分散在网关指标、B 站轮询与记忆健康检查中 | 聚合为 `[{name, state, checkedAt}]`（Unix 毫秒） |
| `turns` | `control.mjs` 中 `console_turns` 仅保留最近 256 条 / 24h，字段为 `trace`/`chat`/`replies[]` | 按查询时间窗 `[from, to]` 适配映射为匿名 `id`/`channel`/`replyCount`，严禁输出真实 QQ 号/群号/原文 |
| `requests` | `request-meter.mjs` 上报 `requestId`，`observe` 模式下 `microCny` 为 `null`；`budget-view.mjs` 的 `model_usage` 按 `(day, origin)` 聚合，缺少 `requestId`/`cached`/`model`/`channel` | 从请求级上报记录补齐映射 `requestId -> id`、`cached`、`model`、`microCny`（无计价保持 `null`，切勿估算填 0） |
| `tools` | `tool-history.mjs` 仅做结果字节裁剪，未持久化结构化工具调用事件 | 在适配器/桥新增纯元数据观测钩子，记录 `{id, turnId, name, state, startedAt, finishedAt, retryOf}`，**严禁记录参数或返回值原文** |

## 9. 限制说明

- 未修改 `studio.html`、桥代码、现有测试、依赖锁或共享文档。
- 当前为独立前端模块，主线集成时需注意 `from`/`to` 与时间窗查询范围保持一致；若单次快照包含数万条记录，建议主线先按窗口过滤后再注入。
