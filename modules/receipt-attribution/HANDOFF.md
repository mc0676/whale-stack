# 消息回执归属模块 · 交接说明 (`modules/receipt-attribution/`)

独立平台无关的 Node 24 ESM 模块（零外部依赖、无后台定时器、不改发送与重试、不写库、不保存原文/昵称/原生事件），用于解决迟到回执（含回合结束约 9 秒后登记）、乱序、重复、重启、下一轮已开始与跨平台/跨账号误关联问题。

## 1. 文件结构

```text
modules/receipt-attribution/
├── index.mjs                  # 统一对外导出
├── constants.mjs              # 冻结枚举（回合状态、回执状态、归属结果、证据级别、原因码、异常标记、默认上限）
├── validate.mjs               # 严格标量校验、scope 归一化、legacy chatId 与 platform-core 适配辅助
├── snapshot.mjs               # 跨重启纯标量 JSON 快照序列化与反序列化校验
├── matcher.mjs                # createReceiptAttributor() 证据优先级匹配引擎与乱序对账状态机
├── simulator.mjs              # runOfflineSimulation() 离线标量时间线与模拟传输复现器
├── test/
│   ├── attribution.test.mjs   # 核心单测（证据分级、下一轮已开始、乱序、重复、冲突、重启、多平台隔离、边界与隐私）
│   └── replay.test.mjs        # 9 秒迟到离线复现、乱序多段回复、platform-core 与 delivery-audit 联调验证
└── HANDOFF.md                 # 本文档
```

## 2. 证据优先级与待核（`needs_review`）口径

不通过盲目拉长无依据的时间窗（维持窄默认 `fallbackGraceMs = 3000ms`）掩盖关联缺失，按强到弱核对：

1. **显式冲突先拦截（fail-closed → `conflict`）**：`dispatchId`/`idempotencyKey`/`turnId`/`sessionId`/scope 任一矛盾，或未知 `turnId` 携带外会话前缀，或重复回执指向不同 `turnId`/元数据，一律拒绝且不改动已有状态。
2. **强关联依据（不受 3 秒窗、重启与下一轮启动限制）**：
   - `explicit_turn_and_dispatch`：同时具备一致的 `turnId` 与 `dispatchId`/`idempotencyKey`。
   - `explicit_dispatch`：由持久化派发记录（如 `echo`/`action.id`/`idempotencyKey`）直接绑定原回合。
   - `explicit_turn`：显式 `turnId` 且同 scope/session。
   - `explicit_reply_to`：显式 `replyToEventId` 唯一命中同 scope 回合（**优先于当前运行中回合**，避免被下一轮抢占）；多回合共用锚点时须由 `sessionId` 或 `dispatchedAt` 唯一消歧，否则 `needs_review`。
3. **会话级依据**：显式 `sessionId` 下，优先用 `dispatchedAt` 区间精确落点；否则仅在无未确认前序回合/未完成派发的单活跃回合，或该会话无新回合且唯一候选（`sessionPostEndMaxMs` 内）时归属；同会话下一轮已开始且无明确区分依据 → `needs_review`。
4. **仅会话级兜底（无任何显式依据）**：仅限同进程周期（跨重启默认 `restart_barrier_without_explicit_evidence` → `needs_review`）、无并发/无未确认前序回合竞争、且在窄宽限窗内（默认 3 秒）。超过宽限窗（如 +9 秒）且无显式依据 → `needs_review`（`insufficient_evidence_after_turn_end`），附候选 `turnId` 供人工核查，不强行写入确认。
5. **乱序与幂等**：
   - 回执早于回合/派发到达时暂存有界 `pendingReview`，对应回合/派发到达后自动或经 `reconcile()` 对账；不把无显式锚点的待核回执误配给后续新回合。
   - 状态单调：`pending/unknown < failed < confirmed`，迟到 `failed`/`unknown` 永不降级 `confirmed`（返回 `duplicate` + `downgradeIgnored: true`）；同派发/同回执由 `unknown`/`failed` 升格为 `confirmed` 时正常更新并记异常标记。
   - 重复回执按 `(scope, receiptId)`、`(scope, messageId)`、`dispatchId`、`idempotencyKey` 幂等去重；不同平台/不同 `accountId` 完全隔离。

## 3. “回合结束约 9 秒后登记未关联”的离线分析与主线接入点

当前仓库（未在本分支修改 `bridge/`）中，3 秒回退窗（`bridge/src/control.mjs` `recentEnded <= 3000`）并非唯一潜在原因：
- 派发映射 `trackedOutbound` 仅内存存储且 FIFO 上限 300，重启或超时易丢失 `echo → trace`。
- `resolveOutboundAttribution` 将“当前运行中回合”排在 `replyTo` 之前，下一轮开始后会抢占迟到回执。
- `whale_active_turns` 每会话仅保留 1 行且仅 `bili:` 路径读取，`turnTrace` 仅内存保存（上限 128）。
- 缺乏 `needs_review` 状态，证据不足时只能空归属或误归属；部分旁路出口未回报 `control.result()`。

后续主线接入建议（仅示意，本分支未改动主线）：
- 在 `bridge/src/control.mjs` 与 `bridge/src/bridge.mjs` 用 `createReceiptAttributor` 托管回合/派发/回执状态，利用 `parseLegacyChatId()` 兼容既有 `group:`/`private:`/`bili:`，利用 `exportSnapshot()`/`hydrateSnapshot()` 持久化到现有 SQLite 避免重启丢链。
- 未来多平台接入复用 `fromPlatformEvent()` / `fromPlatformAction()` 直接承接 `modules/platform-core` 的 `event()` 与 `action()`；审计视图可通过 `toDeliveryAuditInput()` 喂给 `bridge/src/delivery-audit.mjs` 的 `auditDeliveryRecords()`。

## 4. 离线测试结果

环境：Node `v24.16.0`（Windows PowerShell，仅离线标量与模拟传输）。

- `node --test modules/receipt-attribution/test/*.test.mjs`：16/16 通过（0 失败，0 跳过）
- `node --test modules/receipt-attribution/test/*.test.mjs modules/platform-core/test/*.test.mjs bridge/test/audit-round6.test.mjs`：26/26 通过（0 失败，0 跳过）

## 5. 未验证项与回退

- **未验证项**：未接入真实 `bridge/src/control.mjs` / `bridge.mjs` 与 SQLite 持久化层；未接入真实 QQ/B 站/未来平台运行时或控制台页面展示；真人测试 9 秒迟到的真实线上根因（究竟是发送晚于 `turn/end`、回执晚回传、还是旁路未带关联键）尚未用线上真实事件定位，需在合入接入阶段结合真实轨迹确认。
- **回退方式**：本模块为完全独立目录 `modules/receipt-attribution/`，无全局副作用；直接回退本提交或移除该目录即可。
