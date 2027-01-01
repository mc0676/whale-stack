# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无 `node_modules`、无网络/付费调用、无落库、不改实际注入与权重）。

## 1. 最小运行时必要文件

仅需以下 9 个 ESM 文件即可在任意目录（含中文空格路径）独立加载运行，无需携带 `test/`、`bench/`、`TASK.md` 或 `HANDOFF.md`：

```text
modules/r8-memory/
├── index.mjs       # 统一对外导出（25 项）
├── constants.mjs   # 冻结枚举与默认策略
├── validate.mjs    # 抽象契约校验与无碰撞分区键
├── engine.mjs      # analyzeMemoryDeepening() 批处理建议引擎
├── reviewed.mjs    # analyzeReviewed() / validateReviewedRow() 联合验收接口
├── ledger.mjs      # createReviewedLedger() 增量账本与有界快照
├── selector.mjs    # selectMemorySuggestions() UTF-8 字节预算选择器
├── adapter.mjs     # adaptLegacyMemoryRecords() / compareBridgePolicies() 只读适配
└── lifecycle.mjs   # runImpressionForgettingCycle() 30 天闭环演练
```

## 2. 最小接入示例

```js
import {
  analyzeReviewed,
  createReviewedLedger,
  selectMemorySuggestions,
  toTrustedScope,
} from './index.mjs';

const ledger = createReviewedLedger();
const { interests } = ledger.ingest(reviewedRows, Date.now());
const snap = ledger.snapshot(); // 仅含 SHA-256 哈希与元数据，零原文

const selection = selectMemorySuggestions({
  asOf: Date.now(),
  trustedScope: toTrustedScope({
    domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
    scopeId: 'scope_1',
  }),
  query: { topicKeys: ['pref:tea'] },
  byteBudget: 4096,
  candidates,
});
```

## 3. 离线验收与发版前兼容性结果

- `node --test modules/r8-memory/test/*.test.mjs`：**70/70 通过**（0 失败，0 跳过）。
  - **最小打包与路径兼容**（[packaging_compat.test.mjs](test/packaging_compat.test.mjs)）：仅复制 9 个运行时文件至含中文空格的临时目录，从任意工作目录及清空环境变量启动子进程，验证 25 项导出正常加载、零文件副作用、跨进程快照重启与正常退出。
  - **时区与顺序稳定性**：同一匿名历史在 `UTC`、`Asia/Shanghai`、`America/Los_Angeles` 三个系统时区、UTC+8 日界（`00:00`）/日切（`04:00`）与逆序载入下输出完全一致；不可恢复旧快照 fail-closed 抛错，缺来源旧记录显式降级（`backfilledCount: 0`）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 未覆盖项与回退方案

- **未覆盖项**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；`Date.parse` 若接收**不带时区偏移的本地日期时间字符串**仍依赖宿主时区，调用方应统一传正整数毫秒或带 `Z`/偏移的 ISO 字符串。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
