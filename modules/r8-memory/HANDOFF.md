# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库或权重修改），基于带来源的独立证据输出记忆巩固、衰减、纠错与人物印象建议，严格区分事实（`fact`）与推测（`speculation`），并强制执行跨域隔离与显式记忆保护。

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出
├── constants.mjs           # 冻结枚举（建议类型、认知状态、证据来源、诊断码、默认策略）
├── validate.mjs            # 抽象数据契约校验（sourceDomain/eventId/timestamp/permissionScope）
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── test/
│   ├── engine.test.mjs     # 契约校验、只读不改写、召回/重注入剔除、去重、显式保护、事实/推测区分
│   └── scenarios.test.mjs  # 过时信息、撤回、跨域隔离、人物印象场景测试
├── TASK.md
└── HANDOFF.md
```

## 2. 输入与输出约定

- **输入**：`analyzeMemoryDeepening({ memories, evidence, asOf, policy })`
  - 每条 `evidence` 必须具备抽象来源契约：`sourceDomain`（来源域）、`eventId`（事件标识）、`timestamp`（时间）、`permissionScope`（许可范围）；缺失则以 `invalid_provenance` 拒绝。
  - 可选字段：`kind`（`observation|statement|correction|retraction|recall|reinjection`）、`originType`（`primary|recall|reinjection|memory_echo|derived`）、`isRecall`/`isReinjection`、`originEventId`/`echoOfEventId`、`subjectId`、`topicKey`/`impressionTrait`、`value`、`epistemicHint`、`explicitRemember`、`retractsEventId`/`retractedEventIds`、`supersedesMemoryId`/`supersedesEventId`、`targetMemoryId`、`validUntil`。
  - `memories` 为只读快照（含 `memoryId`、来源域/许可范围、`topicKey`、`value`、`explicitRemember`、`createdAt`/`lastVerifiedAt`、`validUntil`、`evidenceEventIds`）。
- **输出**：`{ asOf, policy, suggestions, diagnostics, summary }`
  - 所有建议均标记 `advisoryOnly: true, mutatesFormalMemory: false`，绝不写正式记忆或修改权重。
  - `suggestions` 四类：`consolidation`（巩固）、`decay`（衰减）、`correction`（纠错/过时/撤回）、`person_impression`（人物印象），均附带 `epistemicStatus: 'fact' | 'speculation'`。
  - 保护与隔离规则：`explicitRemember` 条目免于常规时间衰减且非显式冲突需人工复核；召回/重注入/同源回声不计入独立证据、不重置衰减时钟；不同 `(sourceDomain, permissionScope)` 分区严格隔离，跨区引用与跨区撤回一律拦截进 `diagnostics.isolationViolations`。

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**10/10 通过**（0 失败，0 跳过）

## 4. 未覆盖项

- 未接入真实 `memory/` 持久化存储、`bridge/` 运行时或真实 QQ/B 站历史事件流（需在 Codex 联合验收及后续集成阶段验证）。
- 未覆盖跨会话抽象心境继承与语义级文本冲突消解（当前基于结构化 `topicKey` 与 `value` 判定）。
