# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 公开接口与跨模块 `ttlClass` 边界

- **现有导出零新增**：`analyzeMemoryDeepening`、`analyzeReviewed`、`createReviewedLedger`、`selectMemorySuggestions`、`toTrustedScope`、`adaptLegacyMemoryRecords`、`compareBridgePolicies`、`runImpressionForgettingCycle` 等 25 项导出保持不变。
- **`ttlClass` 跨模块衔接规范**（[reviewed.mjs](reviewed.mjs)、[ledger.mjs](ledger.mjs)、[selector.mjs](selector.mjs)）：
  - 滤网输出的可信短期标记须置于 `row.event.ttlClass`（仅允许 `'long_term'` 或 `'short_term'`，未提供时保持原有 shape 默认 `'long_term'`）。
  - 错误置于 `row.ttlClass` 顶层时显式拒绝（`misplaced_ttlClass_on_row`），不悄悄升级为永久事实。
  - 未知枚举（非 `'long_term'`/`'short_term'`）及冲突标记（如 `row.ttlClass !== row.event.ttlClass` 或 `ttlClass === 'long_term' && ephemeral === true`）一律显式拒绝（`invalid_ttlClass` / `conflicting_ttlClass`），快照恢复同步 fail-closed 校验。
  - 短期证据过期仅淘汰自身，不删除同主题/同分区长期事实；重启快照、旧记录、选择器、增量账本与全量 `analyzeReviewed` 时效完全一致。

## 2. 离线可观测性验收 ([observability_check.mjs](bench/observability_check.mjs))

- **运行方式**：`node modules/r8-memory/bench/observability_check.mjs`（纯离线抽象夹具，`simulatedOnly: true, realUsage: false`，输出严格 `<= 4KB` 脱敏 JSON 摘要，样本不足返回 `status: 'insufficient_data'` 与 `'unknown'`，不误报正常或 `0`）。
- **主线可用指标**：`overConsolidation`、`evidenceMissing`、`criticalDetailOmissionRate`、`crossDomainLeaks`（恒为 `0`）、`retractionIntegrityFailures`、`conflictCount`、`selectorUsedBytes`。
- **待补指标**：真实线上召回命中率与注入前后回答质量对照（需 `bridge/` 与监控面板上报）、真实 SQLite 持久化层读取延迟与实际堆内存峰值。

## 3. 离线验收结果

- `node --test modules/r8-memory/test/*.test.mjs`：**67/67 通过**（0 失败，0 跳过；含 [ttl_boundary.test.mjs](test/ttl_boundary.test.mjs) 修复前 `4 !== 0` 失败复现与修复后通过验证）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 局限与回退方案

- **局限**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；全部验收基于抽象夹具。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
