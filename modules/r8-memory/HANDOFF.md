# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 公开接口与模块职责

- **批处理建议引擎**（[engine.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/engine.mjs)）：`analyzeMemoryDeepening({ memories, evidence, asOf, policy })` — 输出 `consolidation`、`decay`（`recommendedEffect: 'lower_priority'`）、`correction`、`person_impression` 建议。
- **联合验收无状态入口**（[reviewed.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/reviewed.mjs)）：`analyzeReviewed(rows, asOf, options)`、`validateReviewedEvent`、`isReviewedEventExpired`、`REVIEWED_DOMAIN_KINDS`。
- **增量可撤回账本**（[ledger.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/ledger.mjs)）：`createReviewedLedger({ snapshot, policy, limits })` — 仅存 SHA-256 `valueHash` 与元数据，支持撤回墓碑、单调淘汰水位线防复活、保守冲突暂扣、原子快照恢复及过期清理。
- **UTF-8 预算建议选择器**（[selector.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/selector.mjs)）：`selectMemorySuggestions(input)`、`toTrustedScope(scope)`、`SELECTOR_CATEGORIES`、`OMISSION_REASONS`。
- **公开契约只读适配与闭环演练**（[adapter.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/adapter.mjs)、[lifecycle.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/lifecycle.mjs)）：`adaptLegacyMemoryRecords()`、`compareBridgePolicies()`、`runImpressionForgettingCycle()`。

## 2. 长期事实 vs 短期行动证据有效期统一（同策略同输入一致）

- **根因与修复**：此前 `DEFAULT_LEDGER_POLICY.factStaleAfterMs` 默认 30 天导致 `createReviewedLedger` 误淘汰长期事实的早期支撑证据，与 `analyzeReviewed` 在 30/31/60/365 天结果不一致。现统一为 `isReviewedEventExpired(ev, asOf, policy)`：
  1. **长期事实（默认 `ttlClass: 'long_term'`）**：默认 `factStaleAfterMs: null`（不因时间自动过期），`createReviewedLedger` 与 `analyzeReviewed` 在 30/31/60/365 天完全一致；若调用方显式配置有限 `factStaleAfterMs`，两入口按同一策略同步生效。
  2. **短期/可行动证据（`ttlClass: 'short_term'` / `ephemeral: true` 或 `validUntil`）**：统一按 `shortTermTtlMs`（默认 30 天）或 `asOf > validUntil` 过期淘汰，过期后补充新证据可正常再巩固。
  3. **受保护事实（`explicitRemember` / `importantExperience`）**：无论默认或收紧 `factStaleAfterMs`，均不受时间自动遗忘（除非显式撤回或超过 `validUntil`）。

## 3. 离线验收与性能基线

- `node --test modules/r8-memory/test/*.test.mjs`：**62/62 通过**（0 失败，0 跳过；含 [expiry_parity.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-memory/modules/r8-memory/test/expiry_parity.test.mjs) 30/31/60/365 天复现、短期过期+新证据、重启、策略变更与受保护事实校验）。
- `node modules/r8-memory/bench/benchmark.mjs`：`engine_20k_mem_5k_ev` p50 `98.08 ms`，`engine_5k_mem_5k_ev` p50 `42.92 ms`，`selector_5k_cjk_quotes_8k_budget` p50 `10.37 ms`，`ledger_restart_vs_full_consistency_2k` p50 `24.89 ms`。

## 4. 局限与回退方案

- **局限**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；`createReviewedLedger` 与 `analyzeReviewed` 若传入不同 `policy`（如显式配置有限 `factStaleAfterMs`）会产生声明内的策略差异。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
