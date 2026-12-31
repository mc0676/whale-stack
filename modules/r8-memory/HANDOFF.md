# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），提供：
- `analyzeMemoryDeepening()`、`analyzeReviewed(rows, asOf)`、`createReviewedLedger(options)`、`selectMemorySuggestions(input)` / `toTrustedScope(scope)`、`runImpressionForgettingCycle(options)`、`adaptLegacyMemoryRecords()` / `compareBridgePolicies()`。

## 1. 可复现性能基线与优化对照

环境（无标识机器信息）：`Node v24.16.0`、`win32 x64`、`12 vCPU`、PRNG 种子 `0x20270101`（隔离基准脚本：[benchmark.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/bench/benchmark.mjs)，不进入生产入口）。

| 场景 | 基线 p50 / p95 (ms) | 优化后 p50 / p95 (ms) | 正确性摘要 (SHA-256 前12位) |
|---|---:|---:|---|
| `engine_5k_mem_5k_ev`（5千记忆+5千证据/撤回风暴） | 63.43 / 71.58 | **43.76 / 49.38** | `38c11db8db20`（完全一致） |
| `engine_20k_mem_5k_ev`（2万记忆+5千证据） | 338.93 / 338.93 | **109.03 / 109.03** | `1e9c9be7d68f`（完全一致，3.1x） |
| `engine_skewed_single_topic_5k_ev`（严重偏斜单一主题） | 26.35 / 28.17 | **12.59 / 16.33** | `c43bd33fa9a3`（完全一致，2.1x） |
| `selector_5k_cjk_quotes_8k_budget`（5千长中文引用/8K） | 10.99 / 15.04 | **11.36 / 12.23** | `168631aa6428`（完全一致） |
| `selector` 大预算 2,000 条全选（单测实测） | 1307.07 | **15.95** | 字节数完全一致（82x） |
| `ledger_restart_vs_full_consistency_2k`（重启增量 vs 全量） | 26.01 / 34.20 | 26.66 / 27.91 | `a861b92fea62`（完全一致） |

### 已做优化与未优化原因
- **已做有证据优化**：
  1. [engine.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/engine.mjs)：将 `memories × activeEvidence` 的 `O(M·E)` 扫描改为按 `targetMemoryId` / `supersedesMemoryId` / `(subjectId, topicKey)` 建 `Map` 索引 `O(1)` 查找；将 `byType` 与 `byPartition` 的多次 `.filter()` 合并为单趟 `O(S)` 聚合。
  2. [selector.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/selector.mjs)：将预算装入循环内 `O(N²)` 的 `JSON.stringify([...selected, item])` 替换为 `O(1)` 精确增量字节累加（`2 + sum(itemBytes) + (n - 1)`）；将 `query` 的 `Set` 与小写关键词构建移出候选循环。
- **未优化项及原因**：
  - `createReviewedLedger` 的 `SHA-256` 值哈希与有序快照序列化未替换为非加密哈希，以保证零原文存储与抗碰撞安全性（2k 行重启对照仅 ~27ms，非瓶颈）。
  - 确定性排序（`sort`）保留完整比较键，确保乱序与随机排列下输出完全一致。

## 2. 离线测试结果

- `node --test modules/r8-memory/test/*.test.mjs`：**55/55 通过**（0 失败，0 跳过；含 [perf_convergence.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/test/perf_convergence.test.mjs) 规模、偏斜主题、长闲置冷热查询与重启一致性测试）。

## 3. 未覆盖项与剩余风险

- 尚未在真实集成仓中与真实 SQLite 及上下文注入管线联跑，当前仅在独立工作区完成抽象夹具与基准验证。
- `compareBridgePolicies` 与 `runImpressionForgettingCycle` 为离线演练/对照辅助，主线接线时仍需结合真实样本与线上监控指标复核。
