# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），提供：
- 批处理记忆深化：`analyzeMemoryDeepening()`
- 联合验收无状态接口：`analyzeReviewed(rows, asOf)`
- 增量可撤回账本：`createReviewedLedger(options)`
- 离线记忆建议选择器：`selectMemorySuggestions(input)`

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（含 selectMemorySuggestions / SELECTOR_CATEGORIES / OMISSION_REASONS）
├── constants.mjs           # 冻结枚举
├── validate.mjs            # 抽象数据契约校验与无碰撞 JSON 分区键
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、单调淘汰水位线与有界快照
├── selector.mjs            # selectMemorySuggestions() UTF-8 字节预算记忆建议选择器
├── bench/
│   └── benchmark.mjs       # 高负载离线性能基准（5k / 10k / 30k 行）
├── test/
│   ├── engine.test.mjs
│   ├── scenarios.test.mjs
│   ├── rework.test.mjs
│   ├── reviewed.test.mjs
│   ├── ledger.test.mjs
│   ├── ledger_rework.test.mjs
│   └── selector.test.mjs   # UTF-8 字节上限、完整引用、防高频水话淹没、A->B->A/跨日/同名/2K-4K-8K 对照与反例回归
├── TASK.md
└── HANDOFF.md
```

## 2. 记忆建议选择器 (`selectMemorySuggestions`) 约定

- **输入**：`{ asOf, trustedScope: { sourceDomain, permissionScope }, query: { topicKeys, subjectIds, keywords }, byteBudget, maxChatterItems, retractedEventIds, candidates }`。
- **边界与分类**：严格限定在 `trustedScope` 且已验证的候选内；区分 `fact`、`speculation`、`explicit_remember`、`open_todo`、`corrected`；已撤回（含 `retracted: true` 或命中 `retractedEventIds`）、非当前域、未验证/纯召回、未来及过期条目一律拦截。
- **排序、去重与引用完整**：
  - 优先当前问题直接相关的近期核心细节，高频水话（`isChatter` 或高频非命中项）受惩罚与 `maxChatterItems` 上限约束，不得淹没核心细节。
  - 同 `(subjectId, topicKey)` 存在 `corrected` 时自动淘汰同/更早时间戳的旧 `fact`/`speculation`；按 `(category, subjectId, topicKey, value)` 去重。
  - 严格按 UTF-8 字节上限（`Buffer.byteLength`）装入，引用 `quote` 保持完整、绝不截断；超出预算或其他原因均在 `omitted` 中以 `OMISSION_REASONS` 可追溯记录。
- **输出与统计**：`{ asOf, byteBudget, usedBytes, trustedScope, selected, omitted, stats, advisoryOnly: true, mutatesInjection: false, mutatesWeights: false }`，其中 `stats` 包含 `coverageRate`、`omissionReasons`、`duplicateRate`、`crossDomainBlocked`、`crossDomainLeaked`（恒为 `0`）、`retractedBlocked`、`chatterSuppressed`。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**40/40 通过**（0 失败，0 跳过；含 `selector.test.mjs` 5 项测试：多字节 UTF-8 上限与引用完整、防 60 条水话淹没、撤回/跨域/未来拦截、`A→B→A`/跨日/主人与群同名/`2K/4K/8K` 对照，以及零预算/纠错覆盖旧事实/引用事件撤回/冻结输入反例回归）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未与真实桥/宿主持久化层及上下文注入管线在集成仓联跑，当前仅在独立工作区完成抽象夹具离线验证。
- 相关性匹配当前基于 `topicKeys`、`subjectIds` 与大小写不敏感子串 `keywords`，未包含向量/语义相似度排序。
- 若单条带长引用的建议本身序列化后即超过 `byteBudget`，当前按完整引用原则整条省略（`byte_budget_exceeded`），不做摘要改写。
