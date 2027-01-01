# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 公开接口与模块职责

- **批处理建议引擎**（[engine.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/engine.mjs)）：`analyzeMemoryDeepening({ memories, evidence, asOf, policy })` — 输出 `consolidation`、`decay`（含 `recommendedEffect: 'lower_priority'`）、`correction`、`person_impression` 建议（附 `epistemicStatus: 'fact' | 'speculation'`、`provenance`、`uncertainty`、`validUntil`）。
- **联合验收无状态入口**（[reviewed.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/reviewed.mjs)）：`analyzeReviewed(rows, asOf)`、`validateReviewedEvent`、`REVIEWED_DOMAIN_KINDS` — 仅 `decision === 'pass'` 进入分析，附加无正文 `interests` 数组。
- **增量可撤回账本**（[ledger.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/ledger.mjs)）：`createReviewedLedger({ snapshot, policy, limits })` — 仅存 SHA-256 `valueHash` 与元数据，支持撤回墓碑、单调淘汰水位线防复活、保守冲突暂扣、原子快照恢复及过期清理。
- **UTF-8 预算建议选择器**（[selector.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/selector.mjs)）：`selectMemorySuggestions(input)`、`toTrustedScope(scope)`、`SELECTOR_CATEGORIES`、`OMISSION_REASONS` — 先按可信域与撤回过滤，防高频水话淹没、保持引用完整、按 `[subjectId, id]` 隔离不同人同 ID，并阻止旧字符串 `sourceDomain` 伪造新版三元组域。
- **公开契约只读适配与闭环演练**（[adapter.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/adapter.mjs)、[lifecycle.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/lifecycle.mjs)）：`adaptLegacyMemoryRecords()`、`compareBridgePolicies()`、`runImpressionForgettingCycle()`。

## 2. 本轮减负收敛与边界审计

- **共享校验收敛**：将分散在 `engine.mjs`、`reviewed.mjs`、`ledger.mjs`、`selector.mjs`、`adapter.mjs` 的重复工具（`isNonEmptyString`、`compareStrings`、`valuesEqual`、`validateDomainTriplet`、`ALLOWED_REVIEWED_DOMAIN_KINDS`）统一收敛至 [validate.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/validate.mjs)，保持 25 项公开导出零变更。
- **多套策略边界审计**：
  - **时间判定**：`reviewed.mjs` 与 `ledger.mjs` 强制正整数毫秒 `timestamp`；`engine.mjs` / `selector.mjs` / `adapter.mjs` 兼容旧版非负毫秒及 ISO 字符串。
  - **旧字符串入口防绕过**：`selector.mjs` 显式校验 `candScope.isTriplet === (trusted.domain !== null)`，阻止旧版字符串 `sourceDomain`（如伪造序列化三元组）绕过新版 `domain` 三元组校验。
  - **脱敏与零原文**：`interests`、`ledger.snapshot()`、`omitted`、`diagnostics` 与 `adapter` 降级记录均不回显正文。
- **未删减保留项**：保留 `adapter.mjs` 与 `lifecycle.mjs` 及其导出以维持向后兼容与离线策略对照能力；保留 `ledger` 的 SHA-256 哈希与确定性排序以保证零原文与顺序无关性。

## 3. 离线验收与性能基线

环境：`Node v24.16.0`、`win32 x64`、`12 vCPU`、种子 `0x20270101`。

- `node --test modules/r8-memory/test/*.test.mjs`：**60/60 通过**（0 失败，0 跳过；含 [convergence_audit.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/test/convergence_audit.test.mjs) 导出快照与防绕过校验）。
- `node modules/r8-memory/bench/benchmark.mjs`（全部 SHA-256 摘要与收敛前完全一致）：
  - `engine_5k_mem_5k_ev`：p50 `42.92 ms` / p95 `44.20 ms`（`38c11db8db20`）
  - `engine_20k_mem_5k_ev`：p50 `98.08 ms` / p95 `98.08 ms`（`1e9c9be7d68f`）
  - `engine_skewed_single_topic_5k_ev`：p50 `8.88 ms` / p95 `11.05 ms`（`c43bd33fa9a3`）
  - `selector_5k_cjk_quotes_8k_budget`：p50 `10.37 ms` / p95 `12.84 ms`（`168631aa6428`）
  - `ledger_restart_vs_full_consistency_2k`：p50 `24.89 ms` / p95 `28.90 ms`（`a861b92fea62`）

## 4. 局限与回退方案

- **局限**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时，全部验收基于抽象夹具；若发生墓碑/分区容量淘汰，单调水位线会保守拒绝 `<= cutoffTs` 的迟到历史补录。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
