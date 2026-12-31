# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），复用统一内核提供：
- 批处理记忆深化：`analyzeMemoryDeepening()`
- 联合验收无状态接口：`analyzeReviewed(rows, asOf)`
- 增量可撤回账本：`createReviewedLedger(options)`
- 离线记忆建议选择器：`selectMemorySuggestions(input)` 与 `toTrustedScope(scope)`
- 人物印象与自然遗忘 30 天闭环校验：`runImpressionForgettingCycle(options)`

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（新增 runImpressionForgettingCycle）
├── constants.mjs           # 冻结枚举（含 self_restatement / emotion_expression / important_experience_protected）
├── validate.mjs            # 抽象数据契约校验（含 relayOfEventId / emotionIntensity / importantExperience）
├── engine.mjs              # analyzeMemoryDeepening()（含人物印象 provenance/uncertainty/validUntil 与降优先级遗忘）
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、单调淘汰水位线与有界快照
├── selector.mjs            # selectMemorySuggestions() / toTrustedScope() 记忆建议选择器
├── lifecycle.mjs           # runImpressionForgettingCycle() 30 天闭环复用校验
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
│   ├── selector_rework.test.mjs
│   └── lifecycle.test.mjs  # 情绪/自我复述/多源转述拦截、重要经历保护、30天闭环与反例回归
├── TASK.md
└── HANDOFF.md
```

## 2. 人物印象与自然遗忘闭环要点

- **人物印象约束**：仅允许带独立来源的证据形成印象建议，输出附带 `provenance`（来源域、许可范围、事件列表与起止时间）、`validUntil` 与 `uncertainty`（不确定性）。自动召回（`recall`）、推测（`speculation`/`derived`）、自我复述（`self_restatement`）与情绪表达/高情绪强度（`isEmotionalExpression` / `emotionIntensity >= 0.7`）均不能单独写成 `fact`，且情绪爆发矛盾既有 `fact` 印象时需人工复核（`requiresReview: true`）。同一事件多来源转述（`relayOfEventId` / `canonicalEventId`）按同源去重，不得重复强化。
- **自然遗忘策略**：`explicitRemember` 与 `importantExperience`（`importance: 'high'`）均受保护不因低频自动遗忘（`protectedFromDecay`）；其余短期记忆仅输出 `decay` 建议并标注 `recommendedEffect: 'lower_priority'`，不写正式库、不改实际权重。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**48/48 通过**（0 失败，0 跳过；含 `lifecycle.test.mjs` 4 项闭环与反例测试：误强化=0、错误遗忘=0、跨域泄露=0、证据完整度=1、30 天闭环耗时 < 20ms）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未接入真实桥/宿主持久化存储与真实历史对话流，30 天闭环与策略对照基于抽象夹具离线运行。
- 情绪表达识别当前依赖上游结构化标注（`isEmotionalExpression` / `emotionIntensity` / `originType`），不包含未标注自然语言的 NLP 情绪分类。
- 同一事件多来源转述去重依赖上游提供一致的 `relayOfEventId` / `canonicalEventId` / `originEventId`。
