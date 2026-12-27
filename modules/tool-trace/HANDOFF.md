# 工具执行记录模块 · 交接说明 (`modules/tool-trace/`)

本模块为 `feature/r2-tool-trace` 分支的独立 Node 24 ESM 模块（零外部依赖、无后台定时器、无全局原型修改、不直接写库、不自动注册），用于为 `modules/health-dashboard/` 的工具统计提供真实、脱敏的调用元数据，绝不从工具目录、历史文本、消息长度或请求数量猜测调用行为。

## 1. 文件结构

```text
modules/tool-trace/
├── index.mjs           # 对外统一导出
├── constants.mjs       # 固定枚举、默认上限与可选白名单 KNOWN_WHALE_TOOLS
├── sanitize.mjs        # 匿名 ID 校验、工具名白名单过滤、固定枚举错误分类、不可观测流检测
├── trace.mjs           # createToolTrace({ emit, now, allowedNames, maxPending, timeoutMs, maxCompletedIds, onEmitError })
├── wrapper.mjs         # wrapToolCall(trace, fn, { name, turnId, getContext, onUnobservable })
├── test/
│   ├── trace.test.mjs   # 生命周期、错误脱敏、并发乱序、取消/超时、上限、匿名哨兵、与 health-dashboard 联调
│   └── wrapper.test.mjs # 同步/异步语义保真、不重试、AbortSignal、流/生成器不消费、错误隔离与零原型污染
└── HANDOFF.md          # 本文档
```

## 2. 接口契约与脱敏规则

### `createToolTrace({ emit, now, allowedNames, maxPending, timeoutMs, maxCompletedIds, onEmitError })`

返回 `{ start, finish, cancelTurn, sweep, close, stats, wrap }`：
- **`start(meta)`**：仅读取 `{ id, turnId, name, retryOf, startedAt }`（绝不展开 `meta`）。
  - `id`：合法匿名 ID 保留；缺失或不安全时生成 `anon-call-<n>` 哨兵。
  - `turnId`：合法匿名 ID 保留；缺失或不安全（含纯数字账号、`group:`/`private:`/`onebot-` 等前缀）置为 `null`。
  - `name`：必须在 `allowedNames` 白名单内（默认空集合，fail-closed），否则统一记为 `unknown_tool`。
  - `retryOf`：仅在显式提供合法匿名 ID 且不等于自身 `id` 时保留；**绝不按同回合同名猜测重试**。
  - 容量保护：到达 `maxPending` 时先执行一次 `sweep()`，仍满则丢弃并计入 `stats().dropped`。
- **`finish(meta)`**：仅读取 `{ id, state, errorKind, error, finishedAt }`。
  - 仅发一次冻结 7 字段记录：`Object.freeze({ id, turnId, name, state, startedAt, finishedAt, retryOf })`。
  - 重复 `finish` 或未知 `id` 不发射、不抛错，计入相应计数器。
  - `error` 仅读取 `err?.name` 与 `err?.code` 映射到固定枚举（`cancelled` / `timeout` / `blocked` / `error`），**严禁读取或透传 `err.message` / `err.stack` / 参数 / 返回值**。
- **`cancelTurn(turnId)`**：仅取消对应合法匿名 `turnId` 的 pending 调用，`turnId` 为空或不合法时直接返回 `0`，避免跨会话误取消。
- **`sweep()`**：按左闭右开 `[startedAt, now)` 回收 `now - startedAt >= timeoutMs` 的 pending 调用，发射 `state: 'timeout'` 且 `finishedAt: null`（无真实结束时间不编造）。
- **`close()`**：幂等回收剩余 pending 为 `cancelled` / `finishedAt: null`，清空内部集合并拒绝后续调用。
- **`emit` 故障隔离**：同步抛错、异步 reject、永不 resolve 的 Promise 均不会中断或阻塞业务调用；错误仅以固定枚举 `'emit_threw'` / `'emit_rejected'` 通知 `onEmitError`。

### `wrapToolCall(trace, fn, { name, turnId, getContext, onUnobservable })`

- 普通函数包装，完整保留 `this`、参数、返回值引用与原始 Promise 实例（`===`）。
- 同步抛错或异步拒绝原样抛出，**绝不重试原调用**。
- 若返回 Node 流（`.pipe`）、Web 流（`.getReader`）、异步可迭代（`Symbol.asyncIterator`）或同步生成器，**立即判定为 `unobservable`（`finishedAt: null`）并原样返回，绝不消费或锁定流**，同时可选通知 `onUnobservable({ id, name, kind })`。
- 若 `getContext` 提供了 `AbortSignal`，取消时记录 `cancelled` 并在 settle 后清理监听器。

## 3. 与 `modules/health-dashboard/analytics.mjs` 状态映射核对

已直接核对 [analytics.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r2-tool-trace/modules/health-dashboard/analytics.mjs) 的 `TOOL_*_STATES`：

| `tool-trace` 输出 `state` | `health-dashboard` 识别结果 | `finishedAt` | 说明 |
|---|---|---|---|
| `'ok'` | `success`（成功） | 结束 Unix ms | 正常完成 |
| `'error'` | `failed`（失败） | 结束 Unix ms | 常规同步抛错/异步拒绝 |
| `'timeout'` | `failed`（失败） | 结束 ms 或 `null`（`sweep` 超时） | `TimeoutError` / `ETIMEDOUT` 或 `sweep()` |
| `'blocked'` | `failed`（失败） | 结束 Unix ms | `EACCES` / `EPERM` / `ERR_BLOCKED` |
| `'cancelled'` | `cancelled`（已取消） | 结束 ms 或 `null`（`close`） | `AbortError` / `ABORT_ERR` / `cancelTurn` / `close` |
| `'unobservable'` | `unknown`（未知） | 固定 `null` | 流/生成器，不误判成功或失败，不污染 P50/P95 |

已通过端到端单测直接导入 `analyzeSnapshot` 验证（含调用数、失败、取消、重试、慢调用、P50/P95 与 `unobservable`）。

## 4. 主线接入示例

以下为显式接入示意（本分支未修改任何桥代码）：

```js
import { createToolTrace, wrapToolCall, KNOWN_WHALE_TOOLS } from './modules/tool-trace/index.mjs';

const toolTrace = createToolTrace({
  allowedNames: KNOWN_WHALE_TOOLS,
  maxPending: 256,
  timeoutMs: 60_000,
  emit(record) {
    // 异步上报到主线采集器（需确保 turnId 已映射为匿名 ID）
    // 切勿在这里抛错或阻塞主流程
    collector.enqueueToolEvent(record);
  },
});

// 包装具体工具的 execute 函数
const wrappedExecute = wrapToolCall(toolTrace, originalExecute, {
  name: 'whale_memory',
  getContext: (_args, _self) => ({
    id: anonymousCallId(),          // 由主线生成的稳定匿名 ID
    turnId: anonymousTurnId(),      // 对应的匿名回合 ID（绝不传 chatId/QQ 号）
    signal: currentAbortSignal(),
  }),
});

// 回合结束/取消或进程退出时显式调用：
// toolTrace.cancelTurn(anonymousTurnId);
// toolTrace.sweep();   // 可按需在既有周期任务中显式触发
// toolTrace.close();   // 在 plugin dispose 中调用
```

## 5. 真实公开调用入口、未覆盖工具与统计盲区

> **重要声明：当前模块与仓库公开入口均未实现“工具调用全覆盖”。严禁对外宣称已全覆盖。**

### 可用接入点（仓库内可见的 `tools.register` 入口）
| 位置 | 注册工具 | 备注 |
|---|---|---|
| `bridge/adapters/dsh-bridge-context/index.js` | `whale_recent_chat`、`whale_owner_dm`、`whale_browser`、`whale_share_video`、`whale_qq`、`whale_bili_search`、`whale_draw`、`whale_video` | 可在各工具的 `execute` 外显式套用 `wrapToolCall` |
| `bridge/adapters/dsh-bridge-context/tool-directory.mjs` | `whale_open` | 可直接包装 `execute` |
| `memory/plugin/memory-tool.mjs` | `whale_memory`、`whale_leave` | 可直接包装 `execute` |
| `tools/groups/memewiki/plugin/index.js` | `search_meme_wiki`（及该文件注册的工具） | 需主线单独核对 `execute` 签名与匿名 `turnId` 来源 |
| `tools/ops/forced-map/plugin/index.mjs` | 该插件注册的工具 | 需主线按白名单决定是否纳入 |

### 明确未覆盖的工具
- **DSH 宿主内置工具**：`bash`、`b_shell`、`b_terminal_*`、文件类（`b_read`/`b_write`/`read`/`write`/`edit`/`glob`/`grep` 等）、`x_search`、`read_page`、`b_subagent`、`ask_user_question`、`modlens_read_image`、`run_code` 等。当前未见宿主公开的工具执行拦截钩子，严禁通过读取宿主内部文件或修改全局原型绕过。
- **外部插件工具**：`dsh-onebot-qq` 提供的 `qq_*` 工具（如 `qq_send_text`、`qq_send_image`、`qq_group_history`、`qq_napcat_api` 等），除非上游插件暴露公开钩子或显式接入。

### 已知统计盲区
1. **匿名映射依赖主线**：`tool-trace` 会主动拒绝 `group:` / `private:` / `onebot-` / 纯数字账号等不安全 ID；若主线未提供稳定匿名 `turnId`，相关记录的 `turnId` 将为 `null`（健康页计入孤立/待核）。
2. **模型自发重试不可推断**：若调用方未显式传递 `retryOf`，相同回合内的同名重复调用不会被猜测为重试。
3. **异步流与生成器**：仅记录 `state: 'unobservable', finishedAt: null`，不统计其实际流式结束耗时与中途错误。
4. **嵌套子调用**：例如 `whale_video` 内部调用 `createVideoReview` 读图时，若未单独埋点，仅观测到外层调用。
5. **异常退出与限流**：进程崩溃/强杀会丢失内存中 `pending` 记录；并发超过 `maxPending` 时会丢弃新记录（可经 `stats().dropped` 观测）；`completedIds` 采用有界 FIFO 淘汰，超窗口后的极晚重复 `finish` 会记为 `unknownFinishes`。

## 6. 验证命令与实测结果

环境：Node `v24.16.0`（Windows PowerShell）。

```text
命令：node --test modules/tool-trace/test/*.test.mjs
结果：tests 16 | pass 16 | fail 0 | skipped 0 | duration_ms ~248ms
```

已覆盖：生命周期、注入时钟、固定枚举错误分类与脱敏、并发/乱序/重复开始结束、显式 `retryOf`、`cancelTurn`、`sweep` 左闭右开边界、匿名哨兵与默认空 `allowedNames`、`maxPending`/`maxCompletedIds` 上限、幂等 `close`、throwing/rejecting/hanging `emit` 隔离、与 `health-dashboard/analytics.mjs` 兼容性、包装器同步/异步语义保真与零重试、`AbortSignal` 取消、流/生成器不消费、零原型污染。

## 7. 未测边界与回退办法

- **未测边界**：尚未在真实 DSH 宿主中挂载测试；未验证跨进程/网络异步上报的背压与持久化去重；未测试非标准第三方 `Proxy` 返回值。
- **回退办法**：本模块无全局副作用、无持久化变更。主线接入后如需回退，只需移除对应 `execute` 上的显式 `wrapToolCall` 调用及 `toolTrace.close()`，必要时删除或回滚 `modules/tool-trace/` 目录即可。
