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
├── ledger.mjs              # createReviewedLedger() 增量更新、撤回墓碑、单调淘汰水位线与有界快照
├── bench/
│   └── benchmark.mjs       # 高负载离线性能基准（5k / 10k / 30k 行）
├── test/
│   ├── engine.test.mjs     # 契约校验、只读不改写、召回/重注入剔除、去重、显式保护、事实/推测区分
│   ├── scenarios.test.mjs  # 过时信息、撤回、跨域隔离、人物印象场景测试
│   ├── rework.test.mjs     # 未来时间穿越、乱序/重复输入顺序无关、不同主体同键、部分撤回降级、跨域计数
│   ├── reviewed.test.mjs   # 公共契约、非 pass 零留痕、防拼接碰撞、interests 无正文输出、高负载测试
│   ├── ledger.test.mjs     # 增量与全量一致性、撤回防重放复活、冲突保守处理、有界快照与遗忘过期
│   └── ledger_rework.test.mjs # 505 撤回防复活复现、1/1/2/1 低容量极限、快照损坏原子恢复、时钟回拨与随机性质测试
├── TASK.md
└── HANDOFF.md
```

## 2. 增量账本 (`createReviewedLedger`) 关键机制

- **方法**：`ingest(rows, asOf)`、`retract(retractions, asOf)`、`prune(asOf)`、`getInterests(asOf)`、`snapshot()`、`restore(snapshot)`。
- **最少信息与零原文**：账本与快照仅保存 `eventId`、`timestamp`、SHA-256 `valueHash` 与 `(domain, scopeId, subjectId, topicKey)` 元数据，**不存原始聊天与 `value` 原文**；非 `pass` 决策零留痕。
- **单调淘汰水位线（防容量淘汰复活）**：
  - 当墓碑因 `maxTombstonesPerPartition` / `tombstoneTtlMs` 淘汰、或主题/分区因容量上限淘汰时，同步推进分区 `cutoffTs` 与全局 `globalCutoffTs` 单调水位线。
  - 任意 `timestamp <= max(globalCutoffTs, partition.cutoffTs)` 的旧事件在 `ingest` 时保守拒绝（记入 `diagnostics.cutoffRejected`），彻底阻止已撤回事实在容量淘汰后重放复活；合法新事件（`timestamp > cutoff`）不受影响。
- **原子快照恢复与时间回拨**：
  - `restore()` 先完整校验 `version`、`globalCutoffTs`、`lastObservedAsOf`、分区 `cutoffTs`、SHA-256 哈希与重复分区，失败则 fail-closed 抛错且不破坏现有内存状态。
  - `prune(asOf)` 与 `ingest` 维护单调 `lastObservedAsOf`，检测到时钟回拨（`asOf < lastObservedAsOf`）时记 `diagnostics.clockRollback = true`，已过期事实不复活。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**35/35 通过**（0 失败，0 跳过；含 505 撤回防复活复现、1/1/2/1 低容量极限、120 步随机性质测试及 10,000 行高负载测试）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未与真实桥/宿主持久化层（如 SQLite）及上游滤网模块在集成仓联合运行，当前仅在独立工作区完成抽象契约离线验证。
- 保守水位线策略在发生墓碑/分区容量淘汰时，会一并拒绝该分区/全局 `<= cutoffTs` 的迟到未撤回历史补录事件（以可观测 `cutoffRejected` 换取零复活安全）。
- `domain.kind` 当前仅开放 `group_chat` / `private_chat`，扩展新域类型需同步放行校验枚举。
