# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），提供：
- 批处理记忆深化：`analyzeMemoryDeepening()`
- 联合验收无状态接口：`analyzeReviewed(rows, asOf)`
- 增量可撤回账本：`createReviewedLedger(options)`
- 离线记忆建议选择器：`selectMemorySuggestions(input)` 与 `toTrustedScope(scope)`

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（含 selectMemorySuggestions / toTrustedScope / SELECTOR_CATEGORIES / OMISSION_REASONS）
├── constants.mjs           # 冻结枚举
├── validate.mjs            # 抽象数据契约校验与无碰撞 JSON 分区键
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、单调淘汰水位线与有界快照
├── selector.mjs            # selectMemorySuggestions() / toTrustedScope() 记忆建议选择器
├── bench/
│   └── benchmark.mjs       # 高负载离线性能基准（5k / 10k / 30k 行）
├── test/
│   ├── engine.test.mjs
│   ├── scenarios.test.mjs
│   ├── rework.test.mjs
│   ├── reviewed.test.mjs
│   ├── ledger.test.mjs
│   ├── ledger_rework.test.mjs
│   ├── selector.test.mjs
│   └── selector_rework.test.mjs # 同ID异值冲突、先域过滤、trustedScope.subjectId 严守、随机排列与超长输入
├── TASK.md
└── HANDOFF.md
```

## 2. 选择器返工加固要点

- **可信域先过滤与新版三元组对齐**：`toTrustedScope()` 与 `selectMemorySuggestions()` 同时支持新版 `{ domain: { kind, domainId, sessionId }, scopeId, subjectId? }`（与 `createReviewedLedger` / `analyzeReviewed` 一致）及旧版 `{ sourceDomain, permissionScope, subjectId? }`。先按撤回与可信域过滤再做冲突/去重，避免异域同 ID 干扰域内事实；`trustedScope.subjectId` 显式指定时严格拦截非该主体候选，`query.subjectIds` 仅影响排序。
- **稳定冲突拦截与顺序无关**：
  - 域内同 `id` 出现不同 `value` 一律以 `conflict_withheld` 暂扣，同 `id` 同 `value` 去重。
  - 同 `(category, subjectId, topicKey)` 出现不同 `value`（含同时间戳冲突）保守暂扣（`conflict_withheld`），`corrected` 淘汰同/更早时间戳旧 `fact`/`speculation`（`outdated`），跨类别（如 `explicit_remember` 与 `open_todo` 同键）不误判冲突。
  - 预处理确定性排序并排序 `omitted`，随机排列输入输出完全一致。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**44/44 通过**（0 失败，0 跳过；含 `selector_rework.test.mjs` 4 项返工回归）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未在真实集成仓中与上下文注入管线及持久化存储联跑，仅在独立工作区完成抽象夹具离线验证。
- 同 `(category, subjectId, topicKey)` 下若存在两份不同时间戳且无 `corrected` 标记的 `fact`，当前仍保守以 `conflict_withheld` 暂扣，需上游通过纠错或撤回解决。
- 单条带长引用的建议若自身序列化后即超出 `byteBudget`，按完整引用原则整条省略（`byte_budget_exceeded`），不做摘要改写。
