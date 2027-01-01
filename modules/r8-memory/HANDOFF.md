# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无 `node_modules`、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 最小运行时必要文件

仅需以下 9 个 ESM 文件即可在任意目录（含中文空格路径）独立加载运行，无需携带 `test/`、`bench/`、`TASK.md` 或 `HANDOFF.md`：

```text
modules/r8-memory/
├── index.mjs       # 统一对外导出（25 项）
├── constants.mjs   # 冻结枚举与默认策略
├── validate.mjs    # 抽象契约校验、严格时间戳解析与无碰撞分区键
├── engine.mjs      # analyzeMemoryDeepening() 批处理建议引擎
├── reviewed.mjs    # analyzeReviewed() / validateReviewedRow() 联合验收接口
├── ledger.mjs      # createReviewedLedger() 增量账本与有界快照
├── selector.mjs    # selectMemorySuggestions() UTF-8 字节预算选择器
├── adapter.mjs     # adaptLegacyMemoryRecords() / compareBridgePolicies() 只读适配
└── lifecycle.mjs   # runImpressionForgettingCycle() 30 天闭环演练
```

## 2. 严格时间解析与兼容性说明

- **`parseTimestamp(value)`**（[validate.mjs](validate.mjs)）：
  - 仅接受非负安全整数毫秒，或严格 ISO-8601 带显式时区字符串（`YYYY-MM-DDTHH:mm:ss(.sss)?(Z|[+-]HH:MM)`）。
  - 精确校验闰年与每月天数（拒绝 `2027-02-30`、平年 `02-29`）、小时/分/秒与偏移范围、毫秒位数（<=3 位），完全不调用依赖宿主 `TZ` 的 `Date.parse`。
  - 拒绝无时区/纯日期字符串（如 `"2027-01-01T12:00:00"`、`"2027-01-01"`），避免跨时区产生最多 13 小时歧义；`validUntil` 非法时显式拒绝，不静默清空也不替换为当前时间。
  - **旧格式兼容风险**：若上游存在无时区历史时间字符串，需在接入层显式补全唯一时区偏移（如 `+08:00` 或 `Z`）后再传入，否则按非法时间拦截。

## 3. 离线验收结果

- `node --test modules/r8-memory/test/*.test.mjs`：**72/72 通过**（0 失败，0 跳过；含 [timestamp_strict.test.mjs](test/timestamp_strict.test.mjs) 严格日历/闰年/偏移/溢出及全入口拒错验证，以及 [packaging_compat.test.mjs](test/packaging_compat.test.mjs) 三时区/中文空格路径/跨进程重启验证）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 未覆盖项与回退方案

- **未覆盖项**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；全部验收基于抽象夹具。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
