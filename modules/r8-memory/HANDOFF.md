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

## 2. 主线剩余预算衔接示例

调用方须先扣除切窗增量与便签预留，再将**剩余字节**传给 `selectMemorySuggestions({ byteBudget })`（绝不分配总预算）：

```js
import { selectMemorySuggestions, toTrustedScope } from './index.mjs';

const remainingMemoryBudget = 12288 - Math.min(windowDeltaBytes, 8192) - 1200; // 例如 2896
const selection = selectMemorySuggestions({
  asOf: Date.now(),
  trustedScope: toTrustedScope({
    domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
    scopeId: 'scope_1',
  }),
  query: { topicKeys: ['topic:release', 'topic:checklist'] },
  byteBudget: Math.max(0, remainingMemoryBudget),
  candidates,
});
```

## 3. 离线验收结果

- `node --test modules/r8-memory/test/*.test.mjs`：**75/75 通过**（0 失败，0 跳过；含 [budget_alignment.test.mjs](test/budget_alignment.test.mjs) 验证 `2896` 剩余字节、3 天同会话引用去重与完整引用保留、中文/换行/JSON 转义精确字节统计、切窗换回与私域零泄露）。
- `node modules/r8-memory/bench/observability_check.mjs`：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。

## 4. 未覆盖项与回退方案

- **未覆盖项**：尚未接入真实集成仓 SQLite（`memory_graph.py` / `verified_evidence.py`）与 `bridge/` 运行时；`byteBudget` 依赖主线调用方准确扣除切窗增量与便签预留。
- **回退方案**：本模块完全隔离于 `modules/r8-memory/`，未改动 `bridge/`、`memory/` 与 `contracts/`；主线接入异常时关闭开关或移除引用即可零副作用回退。
