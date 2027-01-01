# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 公开接口与本轮修复

- **现有导出零新增**：`analyzeMemoryDeepening`、`analyzeReviewed`、`createReviewedLedger`、`selectMemorySuggestions`、`toTrustedScope`、`adaptLegacyMemoryRecords`、`compareBridgePolicies`、`runImpressionForgettingCycle` 等 25 项导出保持不变。
- **本轮缺陷修复**（[selector.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/selector.mjs)）：补齐 `ttlClass === 'short_term'` / `ephemeral: true` 的 `shortTermTtlMs`（默认 30 天）过期校验，确保显式 `short_term` 的一年前证据在 `analyzeReviewed`、`createReviewedLedger` 与 `selectMemorySuggestions` 三处均不会为当下行动背书。

## 2. 离线可观测性验收 ([observability_check.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/bench/observability_check.mjs))

- **运行方式**：`node modules/r8-memory/bench/observability_check.mjs`（纯离线抽象夹具，`simulatedOnly: true, realUsage: false`，输出严格 `<= 4KB` 脱敏 JSON 摘要，样本不足返回 `status: 'insufficient_data'` 与 `'unknown'`，不误报正常或 `0`）。
- **主线可用指标**：
  - `overConsolidation`（`short_term` 过期误巩固检查）
  - `evidenceMissing`（`diagnostics.rejectedEvidence` 来源缺失统计）
  - `criticalDetailOmissionRate`（`1 - selector.stats.coverageRate` 新窗关键细节遗漏率）
  - `crossDomainLeaks`（`selector.stats.crossDomainLeaked` 跨域泄露计数，恒为 `0`）
  - `retractionIntegrityFailures`（撤回墓碑过期+重启+重放复活检测）
  - `conflictCount` 与 `selectorUsedBytes`（冲突与字节预算开销）
- **待补指标（需主线联调后接入）**：
  - 真实线上召回命中率与注入前后回答质量对照（需 `bridge/src/control.mjs` 与监控面板上报）。
  - 真实 SQLite 持久化层读取延迟与 `VACUUM`/备份周期下的实际堆内存峰值。

## 3. 离线验收结果

- `node --test modules/r8-memory/test/*.test.mjs`：**65/65 通过**（0 失败，0 跳过；含 [observability.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/test/observability.test.mjs) 1 年前 `short_term` 拦截、`unknown` vs `0` 区分及 5 类故障注入验证）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（输出 296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 局限与回退方案

- **局限**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；`observability_check.mjs` 仅基于抽象夹具与故障注入验证。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
