# R8 自主生活模块 · 交接说明 (`modules/r8-life/`)

独立离线 Node 24 ESM 模块（零外部依赖、无后台定时器、不执行发送、不联网、不读真实数据），用于接收兴趣、精力、未完事项、当前交互、冷却和预算，输出下一步行动建议。

## 1. 文件结构

```text
modules/r8-life/
├── TASK.md                  # 任务卡
├── index.mjs                # 统一对外导出
├── constants.mjs            # 冻结枚举（LIFE_ACTIONS, TASK_STATUSES, PERMISSION_SCOPES, REASON_CODES, DEFAULTS）
├── validate.mjs                # 抽象数据约定校验（sourceDomain, eventId, timestamp, permissionScope）
├── reviewed.mjs                # 三模块联合验收离线接口：validateReviewedEvent() 与 planReviewed()
├── session.mjs                 # createReviewedSession() 跨轮会话状态机（有效期、冷却、去重、预留、撤权、快照）
├── lifecycle.mjs               # createShadowLifecycle() 统一生命周期入口（执行前复核、三层预算）与 7 天影子演练
├── state.mjs                   # 纯内存状态、兴趣衰减、去重表、冷却表与 JSON 快照导出/恢复
├── planner.mjs                 # createLifePlanner() 决策引擎（打断恢复、预算门控、兴趣变化、只出建议）
├── test/
│   ├── life.test.mjs           # 核心单测（无计划、用户优先、打断恢复、去重、预算耗尽、兴趣变化、冷却/权限/校验）
│   ├── replay.test.mjs         # 离线全生命周期回放（学习 -> 打断 -> 快照重启 -> 恢复 -> 预算耗尽 -> 休息 -> 分享建议）
│   ├── reviewed.test.mjs       # 三模块联合验收契约单测（公共事件校验、完整域/许可/预算/独立事件门槛、防拼接碰撞）
│   ├── session.test.mjs        # 会话并发、乱序、跨天边界、重启与故障回放单测
│   ├── session-fuzz.test.mjs   # 篡改快照原子拒绝、内存上限、过期不重复扣款及随机状态机重启对比测试
│   └── lifecycle.test.mjs      # 撤回证据/切换会话/三层预算失效取消预留、反例与 7 天影子演练测试
└── HANDOFF.md                  # 本文档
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
- `createShadowLifecycle({ context, budget, sessionOptions })` & `runShadowSimulation({ startMs, days })`：统一离线生命周期入口，支持直接接收记忆模块导出的 `interests`（`step(now, { interests })` / `setReviewedInterests(interests)`）并兼容 `ingestEvent`；派生缓存严格有界（`maxEvidenceTopics`、`maxEventsPerTopic`、`maxLatestInterests`）且仅保存 SHA-256 摘要，不存正文。在 `reverifyAndConfirm()` 阶段使用最新整组证据（过期/撤回/不同 `value` 冲突均取消预留）、当前权限、当前会话、成本一致性及三层预算（单次、整轮、累计）复核，任一失效即取消预留并释放预算；7 天可控时钟演练输出无隐私统计并验证无反复建议、无预算挤占、无饥饿。

输出（`decide(now)`）：
- 动作枚举 `LIFE_ACTIONS`：`respond_user` | `rest` | `defer` | `continue_study` | `suggest_private_share` | `idle`
- 所有决策固定携带 `sideEffects: false`、`executeSend: false`、`backgroundTaskStarted: false`。
- 优先级：正在交流的用户（打断当前自主任务保存为 `interrupted`） > 低精力休息（`rest`） > 恢复被打断任务（`resumed: true`） > 队列任务 > 高兴趣私下分享建议 / 自主学习 > 约束延后（`defer`） > 允许无计划（`idle`, `hasPlan: false, plan: null`）。

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell，仅离线抽象夹具）。
- `node --test modules/r8-life/test/*.test.mjs`：35/35 通过（0 失败，0 跳过）
  - 覆盖：上述全部核心/契约/会话/并发/模糊测试，以及直接接入 `interests`、同主题不同 `value` 冲突拦截（不存正文）、二次确认幂等、同时多建议、成本变更、预算缩减、来源/会话切换、撤回重放、有界缓存与 7 天可控时钟影子演练。

## 4. 未覆盖项与剩余风险

- **未覆盖项**：尚未接入真实主线调度器、真实预算账本（`contracts/budget.example.json` 运行时实例）或真实发送确认流；未在真实服务器环境联调（由 Codex 负责联合验收）。
- **剩余风险**：
  - 真实时钟源若跨进程发生 NTP 回拨且低于快照 `lastDecisionAt`，模块会 fail-closed 返回 `idle`（`stale_time_ignored`），需外层调度器决定是否重置时钟基线。
  - 若外部调用方对同一 `taskId` 跨不同 `sourceDomain` 复用相同 `taskId`，仍会被视为同任务去重；建议调用方保持 `taskId` 全局唯一或带域前缀。
- **回退方式**：仅新增/修改 `modules/r8-life/`，无全局副作用；直接回退本提交即可。
