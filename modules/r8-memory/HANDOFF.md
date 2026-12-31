# R8 记忆深化模块 · 交接说明 (`modules/r8-memory/`)

独立离线 Node 24 ESM 建议引擎（零外部依赖、无网络/付费调用、无落库或权重修改），同时提供原有 `analyzeMemoryDeepening()` 入口与三模块联合验收所需的纯离线 `analyzeReviewed(rows, asOf)` 接口。

## 1. 文件结构

```text
modules/r8-memory/
├── index.mjs               # 统一导出（保留旧入口，新增 analyzeReviewed / validateReviewedEvent / REVIEWED_DOMAIN_KINDS）
├── constants.mjs           # 冻结枚举（建议类型、认知状态、证据来源、诊断码、默认策略）
├── validate.mjs            # 抽象数据契约校验与无碰撞 JSON 分区键
├── engine.mjs              # analyzeMemoryDeepening() 纯离线只读建议引擎
├── reviewed.mjs            # analyzeReviewed(rows, asOf) 联合验收适配层与公共契约校验
├── bench/
│   └── benchmark.mjs       # 高负载离线性能基准（5k / 10k / 30k 行）
├── test/
│   ├── engine.test.mjs     # 契约校验、只读不改写、召回/重注入剔除、去重、显式保护、事实/推测区分
│   ├── scenarios.test.mjs  # 过时信息、撤回、跨域隔离、人物印象场景测试
│   ├── rework.test.mjs     # 未来时间穿越、乱序/重复输入顺序无关、不同主体同键、部分撤回降级、跨域计数
│   └── reviewed.test.mjs   # 公共契约、非 pass 零留痕、防拼接碰撞、interests 无正文输出、高负载测试
├── TASK.md
└── HANDOFF.md
```

## 2. 联合验收接口 (`analyzeReviewed(rows, asOf)`)

- **输入**：`rows` 为滤网输出数组，每项 `{ decision, event }`。
  - **仅 `decision === "pass"`** 且通过严格校验的事件作为原始观察进入分析；其余决定（`drop`/`block`/`redact` 等）直接跳过，不在输出、诊断或统计中留痕。
  - **公共事件契约 `e`**：`{ version: 1, eventId, timestamp, domain: { kind, domainId, sessionId }, scopeId, subjectId, topicKey, value }`。`timestamp` 须为正整数毫秒，`domain.kind` 仅支持 `group_chat` / `private_chat`，其余标识及 `value` 须为非空字符串；非法或缺字段记入 `diagnostics.rejectedReviewed`（不回显正文）。
  - **防拼接碰撞与分区隔离**：内部全链路使用 `JSON.stringify([...])` 构造分区与分组键，分区完整包含 `(domain.kind, domain.domainId, domain.sessionId, scopeId, subjectId)`，不扩权、不跨区合并。
- **输出**：原有分析结构 `{ asOf, policy, suggestions, diagnostics, summary }` 另加 `interests` 数组。
  - `interests` **仅对已巩固事实**（`type === 'consolidation' && epistemicStatus === 'fact'`）产生 `{ domain, scopeId, subjectId, topicKey, timestamp, eventIds }`，**不携带正文**（无 `value`/`content`/`text`）。

## 3. 离线验收与性能基准结果

环境：Node `v24.16.0`（Windows PowerShell，仅使用抽象夹具，无真实数据、无联网、无改桥）。

- `node --test modules/r8-memory/test/*.test.mjs`：**23/23 通过**（0 失败，0 跳过）
- `node modules/r8-memory/bench/benchmark.mjs`：
  - 5,000 行：`69.77 ms`（`71,660 rows/s`）
  - 10,000 行：`119.69 ms`（`83,547 rows/s`）
  - 30,000 行：`328.63 ms`（`91,289 rows/s`）

## 4. 未覆盖项与剩余风险

- 尚未与上游滤网模块及下游星系/持久化模块在真实集成仓中联跑，仅通过抽象契约夹具完成离线联测。
- `analyzeReviewed` 当前仅接收无状态事件流（`memories: []`），未覆盖跨批次持久化既有记忆快照与 `interests` 增量去重。
- `domain.kind` 当前按要求仅开放 `group_chat` / `private_chat`，后续扩展新域类型需同步放行枚举。
