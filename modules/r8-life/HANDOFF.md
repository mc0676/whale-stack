# R8 自主生活模块 · 交接说明 (`modules/r8-life/`)

独立离线 Node 24 ESM 模块（零外部依赖、无后台定时器、不执行发送、不联网、不读真实数据），只产出只读/建议型决策，不直接执行外部工具或发送消息。

## 0. 主线接入与禁用速览（上线决策审计）

### 接线输入与断链默认结果
下游接入 `createLifeAdapter` 时，需分别从**记忆**取 `interests`、从**当前平台**取行为许可（`allowStudy`/`allowPrivateShare`/`trustedSubject` 与 `domain`/`scopeId`/`subjectId`）、从**用户侧**取中断信号（`activeChannels`/`manualPaused`/`globalLurk`/`dnd`）和最新预算（`budgetContract`）。任一断链的默认结果如下：

| 断链情形 | 实际默认结果 | 预留与副作用 |
| --- | --- | --- |
| 默认灰度开关 `enabled: false` | `action: 'idle'`, `reason: 'feature_disabled'`, `nextWakeAt: null` | `reserved: 0`, `willExecute: false` |
| 记忆断链 / 空数组 `interests: []` | 清空旧 `evidence` 缓存，`action: 'idle'`（不复活旧缓存） | `reserved: 0`, `willExecute: false` |
| 记忆过期（`> interestMaxAgeMs`）或冲突/撤回 | `idle`（`interest_expired`/`evidence_conflict`）或取消在途提议 | 立即释放预留至 `0` |
| 平台未授权（`allowStudy: false, allowPrivateShare: false`） | `idle`（`permission_denied`），绝不升权或分享 | `reserved: 0`, `willExecute: false` |
| 预算耗尽（`autonomous.micro_cny: 0`） | `defer`（`budget_exhausted`）, `nextWakeAt: null` | `reserved: 0`, 不触碰 `chatReserve` |
| 开启 `requireFreshInterests: true` 但确认未传 `interests` | 取消提议（`fresh_upstream_evidence_required`） | 立即释放预留至 `0` |
| 用户互动中 / 手动暂停 / 全局潜水 / DND | `respond_user` / `idle`（`manual_paused`/`global_lurk`）/ `rest`（`dnd_quiet_window`） | 取消/打断待确认提议，释放预留 |

### 责任边界与安全隔离（调用方承诺 vs 模块内复核）
- **边界区分**：`allowedEffects: ['read']` + `willExecute: false` + `executeSend: false` 仅表示**抽象只读建议**，绝非执行权限；物理平台（`domain.kind` + `domainId`）、会话窗口（`sessionId`）与隐私域（`scopeId` + `subjectId`）以完整五元组碰撞隔离键绑定，互不串扰。
- **仅由调用方承诺**：`allowStudy`/`allowPrivateShare`/`trustedSubject` 布尔值、`activeChannels` 互动状态、`budgetContract` 余额与 `energy` 数值真实性。
- **模块内再次硬校验**：`assertAbstractId`（拒绝邮箱/URI/密钥前缀/控制符/空白/`>128` 字符且不回显原值）、`>= 2` 独立 `eventIds`、`conflict`/`retracted` 拒绝、`session_switched`（完整五元组）、`cost_changed`、三层预算与 $O(1)$ 预留上限、`authorized: true`、互动/低精力/DND/已解决反馈与时区化勿扰。
- **模块保证 / 主线须提供 / 自然流量待验**：
  - 模块保证：零定时器、零外发/收费、跨重启状态一致、$O(1)$ 预留不泄漏、一键禁用即作废在途提议。
  - 主线须提供：真实预算账本扣费（`confirm` 后调用 `settle`/`fail`）、`nextWakeAt` 宿主打点唤醒、`requireFreshInterests: true` 凭证传入与真实执行闸门。
  - 自然流量待验：线上真实模型耗时分布、真实账本对账延迟与真实多平台并发密度下的命中率。

### 最短离线验收、实跑示例、禁用回退与失败判据
- **最短离线验收**：`node --test modules/r8-life/test/*.test.mjs`（预期 `74/74` 通过，0 失败，0 跳过）。
- **已实跑最小接入与一键禁用示例**：
```bash
node --input-type=module -e "import { createLifeAdapter } from './modules/r8-life/index.mjs'; const dom = { kind: 'private_chat', domainId: 'bili', sessionId: 'bili-dm-1' }; const ctx = { domain: dom, scopeId: 'bili-ro', subjectId: 'bili-sub-1', allowStudy: true, allowPrivateShare: false, trustedSubject: false, studyCostMicroCny: 200 }; const a = createLifeAdapter({ enabled: false, timezoneOffsetMinutes: 480, dnd: { enabled: true, startHour: 23, endHour: 7 }, context: ctx, budgetContract: { autonomous: { micro_cny: 2000 }, chatReserve: { micro_cny: 1000 }, perRequestMaxMicroCny: 500 } }); const off = a.evaluate({ now: 1800000000000, interests: [] }); a.setEnabled(true); const prop = a.evaluate({ now: 1800000000100, interests: [{ domain: dom, scopeId: 'bili-ro', subjectId: 'bili-sub-1', topicKey: 't-1', timestamp: 1800000000050, eventIds: ['e1', 'e2'] }] }); a.setEnabled(false); a.setManualPaused(true, { now: 1800000000200 }); console.log(JSON.stringify({ off: off.reason, prop: prop.status, effects: prop.allowedEffects, exec: prop.willExecute, reservedAfterRollback: a.getReservedMicroCny() }));"
```
- **禁用与一键回退**：调用 `adapter.setEnabled(false)` + `adapter.setManualPaused(true, { now })`，立即作废全部 `pending` 提议并释放预留至 `0`。
- **失败判据**：任一单测失败、出现 `willExecute !== false` 或 `executeSend !== false`、回退后 `getReservedMicroCny() !== 0`、或异常/快照中出现未脱敏敏感标识，即判定不可上线。

## 1. 文件结构

```text
modules/r8-life/
├── TASK.md                  # 任务卡
├── index.mjs                # 统一对外导出
├── constants.mjs            # 冻结枚举（LIFE_ACTIONS, TASK_STATUSES, PERMISSION_SCOPES, REASON_CODES, DEFAULTS）
├── validate.mjs                # 抽象数据约定校验（sourceDomain, eventId, timestamp, permissionScope）
├── reviewed.mjs                # 三模块联合验收离线接口：validateReviewedEvent() 与 planReviewed()
├── session.mjs                 # createReviewedSession() 跨轮会话状态机（有效期、冷却、去重、预留、撤权、快照）
├── lifecycle.mjs               # createShadowLifecycle() 统一生命周期入口（长期兴趣衰减、反馈、私聊分享门控、执行前复核）与 7 天演练
├── longterm-sim.mjs            # runLongTermSimulation() 30 天虚拟时钟多主体跨日断电回放
├── adapter.mjs                 # createLifeAdapter() 无副作用适配层（默认关闭灰度、nextWakeAt、预算/DND/暂停适配）与 dry-run
├── state.mjs                   # 纯内存状态、兴趣衰减、去重表、冷却表与 JSON 快照导出/恢复
├── planner.mjs                 # createLifePlanner() 决策引擎（打断恢复、预算门控、兴趣变化、只出建议）
├── test/
│   ├── life.test.mjs           # 核心单测（无计划、用户优先、打断恢复、去重、预算耗尽、兴趣变化、冷却/权限/校验）
│   ├── replay.test.mjs         # 离线全生命周期回放（学习 -> 打断 -> 快照重启 -> 恢复 -> 预算耗尽 -> 休息 -> 分享建议）
│   ├── reviewed.test.mjs       # 三模块联合验收契约单测（公共事件校验、完整域/许可/预算/独立事件门槛、防拼接碰撞）
│   ├── session.test.mjs        # 会话并发、乱序、跨天边界、重启与故障回放单测
│   ├── session-fuzz.test.mjs   # 篡改快照原子拒绝、内存上限、过期不重复扣款及随机状态机重启对比测试
│   ├── lifecycle.test.mjs      # 撤回证据/切换会话/三层预算失效取消预留、反例与 7 天影子演练测试
│   ├── longterm.test.mjs       # 长期兴趣衰减、用户反馈/新证据重开、私聊分享门控与精力/分区隔离测试
│   ├── property.test.mjs       # 30 天断电回放与独立基准模型/性质测试（时钟跳变、缓存有界、不变量）
│   ├── adapter.test.mjs        # 工程可用性适配层测试（默认关闭、DND 时区边界、nextWakeAt、暂停撤权、并发、dry-run）
│   ├── perf-regression.test.mjs # 1k/5k 多域尾项不截断、seq 溢出、超载策略与无活动零定时器回归
│   ├── oracle.test.mjs         # 独立真值表、故意错误变异对照、O(1) 预留不变量与多域公平性测试
│   ├── reverify-gates.test.mjs # 确认前窗口门控矩阵（互动中、低精力、夜间静默、已解决、DND、私聊分享）
│   ├── observability.test.mjs  # 离线可观测性、故障注入归因、<4KB 脱敏摘要与数据不足拦截验收
│   ├── upstream-contract.test.mjs # 上游 30 日边界、空数组清旧缓存、新鲜凭证要求与异常降级测试
│   ├── packaging.test.mjs      # 最小打包、中文空格路径、跨进程重启、TZ/DST 对照与旧快照拒绝测试
│   ├── reliability-90d.test.mjs # 90 天虚拟时钟多会话、超时/撤权/终止清理、极端时间戳与 seq 边界测试
│   ├── privacy-sentinel.test.mjs # 隐私哨兵回归（拦截邮箱/密钥/控制符/空白/超长 ID，兼容中文/UUID/复合标识）
│   └── r7-bili-rollout.test.mjs # R7/B 站只读灰度开关、全约束防误分享/抢占与一键回退不恢复测试
└── HANDOFF.md                  # 本文档

最小运行打包必需文件（10 个纯 ESM 文件，零外部依赖、零 `node_modules`）：
`index.mjs`、`constants.mjs`、`validate.mjs`、`state.mjs`、`planner.mjs`、`reviewed.mjs`、`session.mjs`、`lifecycle.mjs`、`longterm-sim.mjs`、`adapter.mjs`。
```

## 2. 输入输出与抽象数据约定

跨模块事件/兴趣/任务统一校验抽象信封字段，不依赖其他新分支，不接触真实聊天原文或昵称：
- `sourceDomain`：来源域（非空字符串，如 `'study-queue'`、`'chat-session'`、`'memory'`）
- `eventId`：事件标识（非空字符串）
- `timestamp`：Unix 毫秒时间戳（非负整数）
- `permissionScope`：许可范围（`none` / `local_only` / `study_allowed` / `private_share_allowed` / `autonomous_all`）

主要输入接口（`createLifePlanner()`）：
- `setEnergy({ current, max, updatedAt })`
- `setBudget({ autonomousRemainingMicroCny, chatReserveMicroCny, exhausted, updatedAt })`
- `setInteraction({ active, sourceDomain, eventId, timestamp, permissionScope, sessionKey })`
- `recordInterest({ topicId, score, shareWorthy, targetDomain, sourceDomain, eventId, timestamp, permissionScope })`
- `enqueueTask({ taskId, kind, topicId, priority, energyCost, budgetCostMicroCny, dedupeKey, sourceDomain, eventId, timestamp, permissionScope })`
- `setCooldown({ key, until, reason })` / `completeTask(taskId, { now, progress })`
- `exportSnapshot()` / `hydrateSnapshot(snapshot)`

联合验收接口（`index.mjs` 导出，保留全部旧入口）：
- `validateReviewedEvent(e)`：校验 `e = { version: 1, eventId, timestamp (>0), domain: { kind: 'group_chat' | 'private_chat', domainId, sessionId }, scopeId, subjectId, topicKey, value }`，拒绝非法或缺字段。
- `planReviewed(interests, context)`：复用 `createLifePlanner()`，仅在 `allowStudy === true`、完整域（`kind` + `domainId` + `sessionId`）与 `scopeId`/`subjectId` 精确匹配、`eventIds` 含至少 2 条独立事件、`timestamp <= now` 且预算足够时才建议 `continue_study`；其余拒绝/延后且绝不分享（不输出 `suggest_private_share`），返回含 `action` 且明确 `willExecute: false`、`executeSend: false`、`sideEffects: false`。内部键采用 `JSON.stringify([...])` 避免分隔符拼接碰撞。
- `createReviewedSession({ interestMaxAgeMs, cooldownMs, proposalTtlMs, dedupeWindowMs, snapshot })`：复用 `planReviewed()`，按 `(domain, scopeId, subjectId)` 隔离状态，提供 `propose` / `confirm` / `settle` / `fail` / `cancel` / `sweepExpired` / `interrupt` / `revoke` / `exportSnapshot` / `hydrateSnapshot`。
  - **确认前后预算责任**：
    - **确认前（`propose` 阶段）**：由 `createReviewedSession` 负责本地预算预留（`reservedMicroCny` 从 `remainingMicroCny` 扣减，防止并发提议超卖）；超时、取消、失败、用户打断或撤权时由 `createReviewedSession` 自动释放预留。
- `createShadowLifecycle({ context, budget, sessionOptions })` & `runShadowSimulation({ startMs, days })` & `runLongTermSimulation({ startMs, days })`：
  - **`setReviewedInterests(interests)` 与 `step(now)` 语义一致性**：调用 `setReviewedInterests(interests)` 或 `step(now, { interests })` 会清空旧 `evidence` 缓存并保存最新脱敏快照（明确区分 `interests: []` 空数组与 `undefined` 未提供更新，消费 `[]` 后旧缓存绝不复活）；随后无参 `step(now)` 基于该快照决策；若改用 `ingestEvent`/`retractEvent` 则切回事件流模式。
  - **长期兴趣与动作边界**：支持 `interestHalfLifeMs` 指数衰减与 `minInterestScore` 阈值；`markTopicFeedback({ ..., kind: 'resolved' | 'not_interested', now })` 停止旧主题，仅在反馈之后收到 $\ge 2$ 条独立新 `eventIds` 时才重新考虑；`energy <= lowEnergyThreshold` 或夜间静默触发 `rest`；互动信号严格按 `(domain, scopeId, subjectId)` 分区隔离，绝不跨私聊泄漏；`suggest_private_share` 仅在 `domain.kind === 'private_chat'` 且 `allowPrivateShare === true && trustedSubject === true` 时建议且受冷却防重（绝不在 `group_chat` 或未授权/不可信私聊触发）。
  - **执行前复核**：`reverifyAndConfirm(id, { now, authorized, interests, requireFreshInterests })` 支持通过 `requireFreshInterests: true` 强制要求新鲜上游凭证（缺 `interests` 即取消预留并返回 `fresh_upstream_evidence_required`，兼容旧调用）；同步复核互动、低精力、夜间静默/DND、已解决反馈、撤权/冷却、最新整组证据、当前权限、会话、成本一致性及三层预算。

输出（`decide(now)`）：
- 动作枚举 `LIFE_ACTIONS`：`respond_user` | `rest` | `defer` | `continue_study` | `suggest_private_share` | `idle`
- 所有决策固定携带 `sideEffects: false`、`executeSend: false`、`backgroundTaskStarted: false`。
- 优先级：正在交流的用户（打断当前自主任务保存为 `interrupted`） > 低精力休息（`rest`） > 恢复被打断任务（`resumed: true`） > 队列任务 > 高兴趣私下分享建议 / 自主学习 > 约束延后（`defer`） > 允许无计划（`idle`, `hasPlan: false, plan: null`）。

## 3. 工程接入差距表与默认关闭灰度设计

### 接入差距表
| 现有公开契约 | 现有口径 | 接入差距 | `r8-life` 适配层处理（`adapter.mjs`） |
| --- | --- | --- | --- |
| 预算（`contracts/budget.example.json`） | `autonomous.micro_cny`、`chatReserve.micro_cny` | 缺单次上限与在途预留持有 | `adaptBudgetContract()` 映射为三层预算，预留从 `autonomous.micro_cny` 扣除，不触碰 `chatReserve`；耗尽返回 `defer` + `nextWakeAt: null` |
| B 站只读浏览（`modules/bili-adapter/index.mjs`） | `createBiliAdapter` 仅回合内 `effect: 'read'` 工具执行 | 无离线抽象阅读建议与 `nextWakeAt` | 仅输出 `kind: 'abstract_read_suggestion'`、`allowedEffects: ['read']`、`willExecute: false`，不调用真实工具 |
| 活动信号与勿扰/提醒（`social` / `private-windows`） | 主人私聊活跃、`UTC+8` 跨日、轮询式提醒 | 缺统一 `globalLurk`、时区化 `dnd`、手动暂停与事件驱动 `nextWakeAt` | `createLifeAdapter` 统一响应 `globalLurk`、`dnd`（支持任意 `timezoneOffsetMinutes`）、`manualPaused`/`revoke`（立即作废排队与在途提议并释放预留），无活动返回 `nextWakeAt: null` |

### 默认关闭灰度、旧快照迁移策略与应急停止
1. **默认关闭**：`createLifeAdapter({ enabled: false })` 默认关闭；未显式开启时 `evaluate()` 固定返回 `enabled: false, reason: 'feature_disabled', nextWakeAt: null, willExecute: false`。
2. **只读灰度**：开启后仅输出抽象阅读建议（`allowedEffects: ['read']`），`reverifyAndConfirm()` 仍受 `enabled && !manualPaused && !globalLurk` 门控。
3. **最小接入示例（R7/B 站只读灰度，原轮询继续收信）**：
```js
import { createLifeAdapter } from './modules/r8-life/index.mjs';
const adapter = createLifeAdapter({
  enabled: false, // 灰度期默认关闭；一键回退：setEnabled(false) + setManualPaused(true, { now })
  timezoneOffsetMinutes: 480,
  dnd: { enabled: true, startHour: 23, endHour: 7 },
  context: { domain: { kind: 'private_chat', domainId: 'bili', sessionId: 'bili-dm-1' }, scopeId: 'bili-ro', subjectId: 'bili-sub-1', allowStudy: true, allowPrivateShare: false, trustedSubject: false, studyCostMicroCny: 200 },
  budgetContract: { autonomous: { micro_cny: 2000 }, chatReserve: { micro_cny: 1000 }, perRequestMaxMicroCny: 500 },
});
// 仅产出 allowedEffects: ['read'], willExecute: false 的抽象建议；真实收信与 bili.browse_* 工具执行仍由原轮询与宿主适配器负责
```
4. **旧版本快照迁移/拒绝**：当前仅支持 `version === 1`；`version !== 1` 或损坏/篡改快照一律 fail-closed 抛 `TypeError` 并原子保护现有状态，不自动降级迁移，由外层重建空白会话。
5. **应急停止**：调用 `adapter.setEnabled(false)` 或 `adapter.setManualPaused(true, { now })`（及 `adapter.revoke(...)`）立即作废全部 `pending` 提议并释放预留至 `0`。

## 4. 离线验收结果与可复跑数据

环境：Node `v24.16.0`（离线抽象夹具）。
- 全量测试：`node --test modules/r8-life/test/*.test.mjs` -> **74/74 通过**（0 失败，0 跳过），含 R7/B 站只读灰度开关、全约束防主动分享/抢占与一键回退不自动恢复测试。
- 轻量离线可观测性验收：`node --test modules/r8-life/test/observability.test.mjs` -> **3/3 通过**（输出脱敏摘要 `< 4KB`，零新生产导出）
  - **主线可用指标**：发起/延期/放弃/打断/无需动作/提前确认拒绝/实际确认/重复计数、$O(1)$ 预留与零泄漏校验、失败原因归因（缺授权/用户打断/预算耗尽/证据撤回/撤权）及数据不足拦截（`insufficient_data`）。
  - **待补指标**：真实线上模型耗时分位、真实外部工具执行成功率及真实账本结算对账延迟（需合入主线观测面板后采集）。
  - 独立真值表（8 项规范用例）+ 故意错误变异对照证明断言有效 + 多会话并发/同时间戳不同序号/完成回执重放/撤权与冷却并发/损坏快照原子拒绝 + 每步校验 $O(1)$ 预留计数严格等于暴力求和 + 随机重启/取消/时间跳变零空转与多域公平性。
  - 修复真值表检出的缺陷：`createShadowLifecycle` 对过期兴趣统一交由 `session.propose` 报告 `interest_expired`，避免误报 `no_plan_idle`。
- 性能基线与优化对照（环境：Node `v24.16.0`、`x64`、`win32`、12 CPUs，预热 3 轮、正式 20 轮）：

| 场景 | 基线 p50 / p95 (ms) | 优化后 p50 / p95 (ms) | 说明 |
| --- | --- | --- | --- |
| `planReviewed_1k` | 0.809 / 1.503 | 0.820 / 1.534 | 噪声内持平（保留全量字段严格校验） |
| `planReviewed_5k` | 2.595 / 4.629 | 2.273 / 2.953 | p95 下降约 36% |
| `cold_start_idle` | 0.087 / 0.220 | 0.068 / 0.208 | 零定时器、无空转 |
| `cancel_restart_50` | 2.422 / 4.021 | 1.874 / 3.575 | `getReservedMicroCny` O(1) 增量维护 |
| `burst_interaction_100` | 0.861 / 1.557 | 0.593 / 1.685 | 跳过非匹配域 `JSON.stringify` 键分配 |

- **未优化项与原因**：`validateReviewedInterest` 仍逐项校验输入字段以确保 fail-closed 安全；`exportSnapshot`/`hydrateSnapshot` 仍做标量深拷贝以保证原子恢复与隔离。
- **稳定性与安全收口**：`session.seq` 增加 `Number.MAX_SAFE_INTEGER` 溢出保护；`planReviewed` 与 `createShadowLifecycle` 增加超载抛错（`maxInputInterests: 20000`、`maxLatestInterests: 10000`）替代静默截断；`planner.mjs` 排序增加 `taskId`/`topicId` 稳定决胜键。
- 端到端 dry-run 可复跑命令：
  `node -e "import('./modules/r8-life/index.mjs').then(m => console.log(JSON.stringify(m.runAdapterDryRun(), null, 2)))"`
  - 实测输出：`{ "darkLaunchBlocked": true, "pauseInvalidatedReserved": true, "allSuggestionsReadOnly": true, "allNonExecuting": true, "finalReservedMicroCny": 0 }`
- 30 天多主体跨日断电回放可复跑命令：
  `node -e "import('./modules/r8-life/index.mjs').then(m => console.log(JSON.stringify(m.runLongTermSimulation({ days: 30 }), null, 2)))"`
  - 实测输出（720 ticks，9 次断电重启）：`repeatRate: 0`、`userInterrupts: 60`、`idleOverhead: 0.5153`、`budgetImpact: { initialCumulativeMicroCny: 50000, spentMicroCny: 18000, remainingCumulativeMicroCny: 32000, finalReservedMicroCny: 0 }`、`actionCounts: { respond_user: 60, rest: 210, continue_study: 75, suggest_private_share: 0, defer: 4, idle: 371 }`。

- **分层权威边界（已审计）**：
  - `createLifePlanner()`（[planner.mjs](planner.mjs)）：底层许可/能量/冷却/预算门控，高层无法绕过。
  - `createReviewedSession()`（[session.mjs](session.mjs)）：**唯一预留账本真相源**（$O(1)$ `totalReservedMicroCny` 与 `reservedByPartition` 经暴力求和不变量校验），上层不另设第二套预留计数。
  - `createShadowLifecycle()`（[lifecycle.mjs](lifecycle.mjs)）与 `createLifeAdapter()`（[adapter.mjs](adapter.mjs)）：仅叠加执行前复核、三层预算与默认关闭灰度/时区勿扰，复用 `validate.mjs` 与 `reviewed.mjs` 统一校验与分区键生成。

## 5. 未覆盖项与剩余风险

- **未覆盖项**：尚未接入真实主线调度器、真实预算账本（`contracts/budget.example.json` 运行时实例）或真实发送确认流；未在真实服务器环境联调（由 Codex 负责联合验收）。
- **剩余风险**：
  - 真实时钟源若跨进程发生 NTP 回拨且低于快照 `lastDecisionAt`，模块会 fail-closed 返回 `idle`（`stale_time_ignored`），需外层调度器决定是否重置时钟基线。
  - 若外部调用方对同一 `taskId` 跨不同 `sourceDomain` 复用相同 `taskId`，仍会被视为同任务去重；建议调用方保持 `taskId` 全局唯一或带域前缀。
- **回退方式**：仅新增/修改 `modules/r8-life/`，无全局副作用；直接回退本提交即可。
