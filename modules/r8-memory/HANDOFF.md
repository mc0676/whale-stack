# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库或权重修改），提供：
- 原有批处理分析：`analyzeMemoryDeepening()`
- 联合验收无状态接口：`analyzeReviewed(rows, asOf)`
- 增量可撤回账本：`createReviewedLedger(options)`

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（analyzeMemoryDeepening / analyzeReviewed / createReviewedLedger 等）
├── constants.mjs           # 冻结枚举（建议类型、认知状态、证据来源、诊断码、默认策略）
├── validate.mjs            # 抽象数据契约校验与无碰撞 JSON 分区键
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层与公共契约校验
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、冲突保守处理与有界快照
├── bench/
│   └── benchmark.mjs       # 高负载离线性能基准（5k / 10k / 30k 行）
├── test/
│   ├── engine.test.mjs     # 契约校验、只读不改写、召回/重注入剔除、去重、显式保护、事实/推测区分
│   ├── scenarios.test.mjs  # 过时信息、撤回、跨域隔离、人物印象场景测试
│   ├── rework.test.mjs     # 未来时间穿越、乱序/重复输入顺序无关、不同主体同键、部分撤回降级、跨域计数
│   ├── reviewed.test.mjs   # 公共契约、非 pass 零留痕、防拼接碰撞、interests 无正文输出、高负载测试
│   └── ledger.test.mjs     # 增量与全量一致性、撤回防重放复活、冲突保守处理、有界快照与遗忘过期
├── TASK.md
└── HANDOFF.md
```

## 2. 增量账本 (`createReviewedLedger`) 约定

- **方法**：`ingest(rows, asOf)`、`retract(retractions, asOf)`、`prune(asOf)`、`getInterests(asOf)`、`snapshot()`、`restore(snapshot)`。
- **最少信息与零原文**：账本与快照仅保存 `eventId`、`timestamp`、SHA-256 `valueHash` 与 `(domain, scopeId, subjectId, topicKey)` 元数据，**不存原始聊天与 `value` 原文**；非 `pass` 决策零留痕。
- **撤回与防复活**：同分区 `retract()` 写入 `tombstones` 墓碑并移除失效证据，剩余独立证据不足阈值时不再导出对应 `interests`；已撤回 `eventId` 再次 `ingest` 时触发 `retracted_replay_blocked` 阻止复活。
- **冲突保守处理**：同分区同 `topicKey` 出现不同 `valueHash` 时标记为冲突（`conservative_conflict_withheld`），立即从 `interests` 撤下，仅当冲突证据被显式撤回且剩余证据一致时才恢复导出。
- **有界快照与遗忘/过期策略**：
  - 默认上限：`maxPartitions=1000`、`maxTopicsPerPartition=200`、`maxEventsPerTopic=50`、`maxTombstonesPerPartition=500`（按最旧活动时间确定性淘汰）。
  - 遗忘/过期：`factStaleAfterMs`（默认 30 天）清理过期事件不再导出兴趣；`tombstoneTtlMs`（默认 90 天）控制墓碑保留期。
  - 恢复校验：`createReviewedLedger({ snapshot })` / `restore()` 强校验版本、域/主体元信息与 SHA-256 哈希格式，异常快照 fail-closed 抛错。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**30/30 通过**（0 失败，0 跳过；含 `createReviewedLedger` 10,000 行高负载单测 `157.43 ms`）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未与真实桥/宿主持久化层（如 SQLite）及上游滤网模块在集成仓联合运行，当前仅在独立工作区完成抽象契约离线验证。
- 账本墓碑受 `maxTombstonesPerPartition` 与 `tombstoneTtlMs` 有界限制；若极端高频撤回导致墓碑被淘汰或超过 90 天保留期，极早期被撤回事件重放将不再被墓碑拦截。
- `domain.kind` 当前仅开放 `group_chat` / `private_chat`，扩展新域类型需同步放行校验枚举。
