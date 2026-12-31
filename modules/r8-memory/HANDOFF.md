# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库、不改实际注入与权重），提供：
- 批处理记忆深化：`analyzeMemoryDeepening()`
- 联合验收无状态接口：`analyzeReviewed(rows, asOf)`
- 增量可撤回账本：`createReviewedLedger(options)`
- 离线记忆建议选择器：`selectMemorySuggestions(input)` / `toTrustedScope(scope)`
- 人物印象与自然遗忘 30 天闭环：`runImpressionForgettingCycle(options)`
- 只读公共契约适配与策略对照：`adaptLegacyMemoryRecords()` / `compareBridgePolicies()`

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（新增 ADAPTER_ROLES / adaptLegacyMemoryRecords / compareBridgePolicies）
├── constants.mjs           # 冻结枚举
├── validate.mjs            # 抽象数据契约校验与无碰撞 JSON 分区键
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、单调淘汰水位线与有界快照
├── selector.mjs            # selectMemorySuggestions() / toTrustedScope() 记忆建议选择器
├── lifecycle.mjs           # runImpressionForgettingCycle() 30 天闭环复用校验
├── adapter.mjs             # 只读公共契约适配与当前/拟议策略量化对照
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
│   ├── lifecycle.test.mjs
│   └── adapter.test.mjs    # 角色严格区分、无来源/撤回/群私混合/不可映射身份保守降级、昵称禁用与策略对照
├── TASK.md
└── HANDOFF.md
```

## 2. 公共记忆契约对齐与只读适配 (`adapter.mjs`)

- **角色严格区分 (`ADAPTER_ROLES`)**：仅 `ingestion`、`user_confirmation`、`user_counter_evidence` 具备独立证据权重；`retrieval`、`injection`（`systemPrompt.context`）、`token_hit`（`track_mentions`）、`bridge_relay`、`model_restatement`、`tool_query` 一律不计为新独立证据。
- **保守降级与零补全**：存量无来源（缺 `source`/`origin_chat`/`origin_seq`/`timestamp`）、`revoked`/`retired=1`/`is_active=0`、群私混合（`source` 与 `origin_chat` 冲突或群内 `privacy=1`/`is_private=true`）、以及无可靠平台 `authorId`/`qq`（严禁用 `nickname` 判身份）均保守降级或拦截，绝不推测补旧证据。

## 3. 主线接线差距及最小回退方案

- **接线差距**：
  1. 现有 `memory/PROMPTS.md` 第 6 节 `formatRecall` 直接按 `ctx.systemPrompt.context({ name: 'whale:memory-recall', order: 905 })` 注入，尚未接入 `selectMemorySuggestions()` 的 UTF-8 字节预算、防高频水话与引用完整校验。
  2. 现有 `memory/tools/verified_evidence.py` 与 `scoped_search.py` 运行在 Python/SQLite 侧，主线接入时需通过只读 JSON 导出/IPC 将 `whale_quote`、`whale_revoked` 与 `authorId` 映射喂给 R8，而不直接在 JS 侧写 SQLite。
  3. 跨端同人（`private:<qq>` / `group:<id>` / `bili:<id>`）需由桥/宿主适配器提供可信身份映射，禁止以昵称合表。
- **最小回退方案**：
  - 本模块完全独立于 `modules/r8-memory/`，未修改 `bridge/`、`memory/` 或 `contracts/`。主线若启用后出现异常，只需关闭开关（停止调用 `selectMemorySuggestions` / `adaptLegacyMemoryRecords`）并回退至原有 `formatRecall` 路径，或直接移除 `modules/r8-memory/` 引用即可零副作用回退。

## 4. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**52/52 通过**（0 失败，0 跳过；含 `adapter.test.mjs` 4 项适配与策略对照测试：拟议策略隐私泄露=0、重复率低于基线、回溯 `traceability` 完整）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 5. 未覆盖项与剩余风险

- 尚未与真实 SQLite (`memory_graph.py` / `verified_evidence.py`) 及 `bridge/` 运行时联调，当前仅基于公开契约抽象夹具完成离线验证。
- `source` 前缀目前按 `chat:<origin_chat>` 与 `group:`/`private:` 规则校验，若存在历史异构前缀（如 `onebot-private-<qq>`）需在接线映射层显式白名单转换，默认按 `mixed_group_private_blocked` 保守拦截。
