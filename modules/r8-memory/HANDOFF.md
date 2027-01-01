# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），提供：
- `analyzeMemoryDeepening()`、`analyzeReviewed(rows, asOf)`、`createReviewedLedger(options)`、`selectMemorySuggestions(input)` / `toTrustedScope(scope)`、`runImpressionForgettingCycle(options)`、`adaptLegacyMemoryRecords()` / `compareBridgePolicies()`。

## 1. 独立真值表验收与缺陷修复 ([truth_table.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/test/truth_table.test.mjs))

- **独立真值表与变异体校验**：手工编写不调用被测逻辑的独立真值表，并用故意错误的变异体副本验证断言可有效检出缺陷。
- **本轮发现并修复的缺陷**（[selector.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/selector.mjs)）：
  1. **纠错链 `A→B→C`**：此前 `selector.mjs` 仅淘汰旧 `fact`/`speculation`，未淘汰更早时间戳的旧 `corrected`（`B`），导致 `B` 与 `C` 误触发 `conflict_withheld`。现已修复为仅保留最新 `latestCorrTs` 的纠错，旧 `corrected` 记 `outdated` 淘汰。
  2. **不同人同 ID 隔离**：此前 `selector.mjs` 的 `byId` 仅按 `id` 分组，导致同一作用域内不同 `subjectId` 共享相同 `id` 时误判冲突。现已改为按 `[subjectId, id]` 分组，不同人的同句或同 ID 互不混同。
- **已验证覆盖结论**：
  - 纠错链 `A→B→C`、多条独立证据只撤一条、显式遗忘与 `explicitRemember` 冲突（标记 `review_retracted_protected_memory` 人工复核）、重复回放、撤回旧版本不影响新版本、增量恢复与从头计算一致。
  - 人物印象、标题（`topicKey`）、详情（`value`）、`interests`、派生引用（`quote`）与 `diagnostics`/快照中均无已撤回内容残留。

## 2. 可复现性能基线与优化对照

环境（无标识机器信息）：`Node v24.16.0`、`win32 x64`、`12 vCPU`、PRNG 种子 `0x20270101`（[benchmark.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/bench/benchmark.mjs)）。

| 场景 | 基线 p50 / p95 (ms) | 优化后 p50 / p95 (ms) | 正确性摘要 (SHA-256 前12位) |
|---|---:|---:|---|
| `engine_5k_mem_5k_ev` | 63.43 / 71.58 | **43.76 / 49.38** | `38c11db8db20` |
| `engine_20k_mem_5k_ev` | 338.93 / 338.93 | **109.03 / 109.03** | `1e9c9be7d68f`（3.1x） |
| `engine_skewed_single_topic_5k_ev` | 26.35 / 28.17 | **12.59 / 16.33** | `c43bd33fa9a3`（2.1x） |
| `selector_5k_cjk_quotes_8k_budget` | 10.99 / 15.04 | **11.36 / 12.23** | `168631aa6428` |
| `selector` 大预算 2,000 条全选 | 1307.07 | **15.95** | 字节数完全一致（82x） |
| `ledger_restart_vs_full_consistency_2k` | 26.01 / 34.20 | 26.66 / 27.91 | `a861b92fea62` |

## 3. 离线测试结果

- `node --test modules/r8-memory/test/*.test.mjs`：**58/58 通过**（0 失败，0 跳过）。

## 4. 未覆盖项与剩余风险

- 尚未在真实集成仓中与真实 SQLite 及上下文注入管线联跑，当前仅在独立工作区完成抽象夹具与独立真值表验证。
- 若不同人/实体在同一作用域内以**完全相同 `subjectId` + 相同 `id`** 写入不同值，仍按保守原则触发 `conflict_withheld`。
