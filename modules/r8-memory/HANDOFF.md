# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无 `node_modules`、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 最小运行时必要文件

仅需以下 9 个 ESM 文件即可在任意目录（含中文空格路径）独立加载运行，无需携带 `test/`、`bench/`、`TASK.md` 或 `HANDOFF.md`：

```text
modules/r8-memory/
├── index.mjs       # 统一对外导出（25 项）
├── constants.mjs   # 冻结枚举与默认策略
├── validate.mjs    # 抽象契约校验、严格时间戳解析、安全抽象 ID 脱敏与无碰撞分区键
├── engine.mjs      # analyzeMemoryDeepening() 批处理建议引擎
├── reviewed.mjs    # analyzeReviewed() / validateReviewedRow() 联合验收接口
├── ledger.mjs      # createReviewedLedger() 增量账本与有界快照
├── selector.mjs    # selectMemorySuggestions() UTF-8 字节预算选择器
├── adapter.mjs     # adaptLegacyMemoryRecords() / compareBridgePolicies() 只读适配
└── lifecycle.mjs   # runImpressionForgettingCycle() 30 天闭环演练
```

## 2. 隐私脱敏与诊断收敛 ([privacy_sentinel.test.mjs](test/privacy_sentinel.test.mjs))

- **不可见域、撤回、未验证与非法候选**：`selectMemorySuggestions()` 的 `omitted` 仅输出安全临时编号（`ref: 'cand_' + i`）与 `reason`，绝不回显原始 `id`（如邮箱）、`subjectId`、`topicKey`、`value` 或 `quote`；同类 `engine.mjs`、`ledger.mjs`、`adapter.mjs` 诊断与追溯输出均通过 `safeAbstractId()`（仅放行 `/^[A-Za-z0-9_.:-]{1,64}$/` 安全抽象 ID）脱敏。
- **保留可信合法抽象 ID 兼容性**：常规抽象 ID（如 `c_core_2`、`e1`、`legacy_no_prov`）在域内正常保留，不破坏既有集成与测试契约。

## 3. 离线验收结果

- `node --test modules/r8-memory/test/*.test.mjs`：**74/74 通过**（0 失败，0 跳过；含 [privacy_sentinel.test.mjs](test/privacy_sentinel.test.mjs) 异常邮箱/跨域同名/多语种全 JSON 哨兵验证、[timestamp_strict.test.mjs](test/timestamp_strict.test.mjs) 严格时间解析与 [packaging_compat.test.mjs](test/packaging_compat.test.mjs) 三时区/中文空格路径/跨进程重启验证）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 未覆盖项与回退方案

- **未覆盖项**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；主线接入时若上游传入含特殊字符的域内合法 ID，需在诊断消费侧适配安全 `ref` 编号。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
