# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库或权重修改），基于带来源的独立证据输出记忆巩固、衰减、纠错与人物印象建议，严格区分事实（`fact`）与推测（`speculation`），并强制执行 `asOf` 时间边界、输入顺序无关性、跨域隔离与显式记忆保护。

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出
├── constants.mjs           # 冻结枚举（建议类型、认知状态、证据来源、诊断码、默认策略）
├── validate.mjs            # 抽象数据契约校验（sourceDomain/eventId/timestamp/permissionScope）
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── test/
│   ├── engine.test.mjs     # 契约校验、只读不改写、召回/重注入剔除、去重、显式保护、事实/推测区分
│   ├── scenarios.test.mjs  # 过时信息、撤回、跨域隔离、人物印象场景测试
│   └── rework.test.mjs     # 未来时间穿越、乱序/重复输入顺序无关、不同主体同键、部分撤回降级、跨域计数
├── TASK.md
└── HANDOFF.md
```

## 2. 输入与输出约定

- **输入**：`analyzeMemoryDeepening({ memories, evidence, asOf, policy })`
  - 每条 `evidence` 必须具备抽象来源契约：`sourceDomain`（来源域）、`eventId`（事件标识）、`timestamp`（时间）、`permissionScope`（许可范围）；缺失则以 `invalid_provenance` 拒绝。
  - **时间边界**：`timestamp > asOf` 的未来证据（含撤回与纠错）及 `createdAt > asOf` / `lastVerifiedAt > asOf` 的未来记忆快照一律隔离至 `diagnostics.futureEvents` / `futureMemories`，严禁时间穿越。
  - **确定性与顺序无关**：输入记忆与证据在预处理阶段按分区、主/回声优先级、时间与标识确定性排序，乱序、回声先于主事件、重复事件均输出一致结果。
- **输出**：`{ asOf, policy, suggestions, diagnostics, summary }`
  - 所有建议均标记 `advisoryOnly: true, mutatesFormalMemory: false`，绝不写正式记忆或修改权重。
  - `suggestions` 四类：`consolidation`、`decay`、`correction`、`person_impression`，均附带 `epistemicStatus: 'fact' | 'speculation'`。
  - **保护、部分撤回与隔离**：`explicitRemember` 条目免于常规时间衰减且非显式冲突需人工复核；支撑 `fact` 记忆/印象的证据部分撤回导致低于独立阈值时，自动建议 `downgrade_after_partial_retraction` 降级为 `speculation`；不同 `(sourceDomain, permissionScope)` 与不同 `subjectId` 严格隔离，跨区/跨主体目标引用一律拦截，`summary.byPartition` 独立计数。

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**16/16 通过**（0 失败，0 跳过）

## 4. 未覆盖项与剩余风险

- 未接入真实 `memory/` 持久化存储、`bridge/` 运行时或真实 QQ/B 站历史事件流（需在 Codex 联合验收及后续集成阶段验证）。
- 当前冲突与同键合并基于结构化 `topicKey`、`subjectId` 与 `value` 精确比对，未包含自然语言语义等价/矛盾识别，也未包含跨会话抽象心境继承。
- 同分区同 `eventId` 若携带不同载荷，当前按确定性排序取首条并记 `duplicate_event`，尚未在诊断中单独区分“同 ID 异载荷冲突”。
