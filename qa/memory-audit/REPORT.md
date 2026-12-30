# 鲸栈记忆全链路离线审计报告（`qa/memory-audit` · 第三轮 C）

- 日期：2026-12-30
- 基线分支：`feature/r3-memory`（起点 `0e730f99c8339ff56fd05fb70164f20624f3de48`）
- 变更边界：仅修改 `qa/memory-audit/`（不改 `data/`）与 `collab/round3/results/C.md`；零生产代码、数据库结构或权重修改。
- 合规边界：未连接服务器、未发消息、未调用付费模型、未构造聊天原文或 QQ 原生消息段；仅使用仓库既有脱敏聚合基线、抽象结构化夹具与隔离临时 SQLite 库。

---

## 1. 数据口径区分声明

| 模式 | 数据性质 | 适用场景 | 禁忌 |
|---|---|---|---|
| `--mode recorded` | **历史文档脱敏统计基线**（2026-12-21 ～ 2026-12-27） | 复核既往里程碑与快照差分 | 非实时线上状态，不可替代当前拉取 |
| `--mode fixture` | **离线抽象夹具**（`m1..m12`、`group_a/b` 等占位） | 验证漏斗、检测器与切片逻辑 | 非线上真实数据，严禁当作生产告警 |
| `--mode sqlite` | **本地/服务器内只读 SQLite 脱敏实测** | 真实库私有巡检与跨日差分 | 真实 DB 严禁离服；仅输出白名单聚合 |

---

## 2. 仓库当前表定义与字段能力矩阵（共 52 项）

基于 `memory/`、`bridge/src/` 当前源码核对（详见 [capabilities.mjs](lib/capabilities.mjs)）：原始计数 **42 项** / 可推导 **3 项** / 不可观测 **4 项** / 待补字段 **3 项**。

### 2.1 核心核对表（按库分类）

| 库 | 表/结构 | 关键脱敏字段 | 阶段 | 能力分类 | 核对结论 |
|---|---|---|---|---|---|
| `memory.db` | `memories` | `id,kind,importance,created_at,origin_chat,origin_seq,privacy,retired,is_active,superseded_by` | 整理/索引 | 原始计数 | 绝不读 `content`/`context`；缺列置 `null`（未知） |
| `memory.db` | `memories` | `hits_retrieved,hits_injected,hits_used,weight,last_recalled_at` | 使用 | 原始计数 | 累计值，不可当本日增量；支持跨快照差分与重置检测 |
| `memory.db` | `edges`/`entities`/`aliases`/`memory_mentions` | 边关系与 `COUNT(*)`、`match_type` 聚合 | 索引 | 原始计数 | 绝不读 `memory_mentions.user_id` |
| `memory.db` | `whale_scoped` | `legacy,scope(匿名),seq` | 索引/授权 | 原始计数 | 已核对与 `memories.origin_chat`/`origin_seq` 一致性（`scoped_auth_mismatch`） |
| `memory.db` | `whale_quote` / `whale_quote_signal` | `scope(匿名),mid(哈希),seq,stamp,legacy,fingerprint` / `reason` 聚合 | 索引 | 原始计数 | 绝不读 `author`/`occurrence` |
| `memory.db` | `whale_revision` / `whale_batch` / `whale_history` | 头版本 `isHead` 与 `evidence` 结构元数据；变更行无快照 | 整理 | 原始计数 | 绝不读 `payload` 正文、`qq`/`who`、`prior`/`current` |
| `memory.db` | `whale_life` / `whale_repeat` / `whale_privacy_terms` | 生命周期阶段；`COUNT(*)` | 整理/索引 | 原始计数 | `whale_privacy_terms` 仅计数，绝不读 `term` |
| `memory.db` | `whale_read_stats` / `whale_read_receipt` / `whale_read_confirmed` / `whale_tool_usage` | `ref`（按 `m_`/`v_` 哈希分类）、`returned`/`used`、到期标量、单轮字节/次数预算 | 使用/检索 | 原始计数 | 绝不读 `token`/`session_hash`/`turn_hash`；无日/域维度 |
| `memory.db` | `memories` 索引 | `whale_active_origin` | 索引 | 原始计数 | 已探测索引存在性（`scoped_search.py` 可选索引） |
| `gateway.db` | `messages` / `whale_evidence` / `whale_revoked` | `COUNT(*)`、时间窗、哈希键 `domain\|mid` | 收录/索引 | 原始计数 | 绝不读 `raw_text`/`text_summary`/`nick`/`author`/`user_id` |
| `gateway.db` | `memory_recalls` | `ts,chat_id(匿名),length(text)>0` | 检索 | 原始计数 | 仅命中落库；标记 `onlyHitsLogged=true`，防止假 100% 命中率 |
| `gateway.db` | `console_turns` | `at,chat(匿名),recallSkip(白名单),sections.recall(非空)` | 检索 | 原始计数 | 仅近 24h，绝不读 `body`；未知原因归 `other_unclassified_skip` |
| `gateway.db` | `day_digests` / `day_digest_seen` / `open_loops` / `whale_participation` / `whale_seen` / `whale_window_*` | 标量状态与 `COUNT(*)` | 注入/使用 | 原始计数 | 独立为「当日回顾」通道，绝不读 `summary`/`public_summary`/`label`/`topic` |
| `formation.db` | `formation_queue` / `formation_start` / `formation_intake` / `formation_claim` / `formation_review` / `local_job` | 状态分桶、`mid(哈希)`、失败计数 | 收录/整理 | 原始计数 | 新增识别 `oversize` 与 `local_job` 失败计数 |
| `legacy_background.db` | `legacy_background` | `scope(匿名),state,stamp,json_array_length(evidence)` | 索引（备选） | 原始计数 | 可选 `--background-db`，绝不读 `result` 或 `evidence` 内容 |

### 2.2 不可观测与待补字段（诚实边界）

- **不可观测**：语义相关性（禁止读正文）；`memory_recalls` >24h 的跳过原因/零命中/逐条记忆 ID 关联；`whale_read_stats` 按日/按匿名域历史切片；`memory-view.mjs` 进程内临时视图。
- **待补字段（仅建议，本轮未改生产）**：见 [INTEGRATION.md](INTEGRATION.md) 第 3 节。

---

## 3. 历史脱敏基线复核（`--mode recorded`，2026-12-21 ～ 2026-12-27）

数据来自 [recorded-baseline.json](data/recorded-baseline.json)（只读，未修改）：

| 维度 | 数值 | 说明 |
|---|---|---|
| 历史整理过期（12-21） | 1757 条 | `formation_queue` 历史 `expired`，不补跑 |
| 活跃记忆曾经召回（12-25 → 12-26） | 497 → 499（+2） | 第二批上线后 21h（累计快照差分） |
| 活跃记忆注入覆盖（12-26） | 11/499（2.2%） | 共 14 次注入事件 |
| 注入→使用转化（按条 / 按次） | 18.2% / 14.3% | 2 条 / 2 次使用 |
| `weight` 均 / 最大 | 0.9993 / 1 | 未自动抬权 |
| `<system-reminder>` 污染 | 54 → 0 | 已清零 |
| P0 证据恢复率（12-27） | 449/483（93.0%） | 34 条证据不足继续隐藏 |

---

## 4. 离线抽象夹具全链路评估（`--mode fixture --compare-by all`）

### 4.1 6 阶段完整漏斗（数据源、分母与时间窗）

| 阶段 | 关键指标 | 转化/覆盖 | 口径/时间窗 |
|---|---|---|---|
| 收录（Intake） | 队列 6；记忆总 12（活跃 11，停用/取代 1） | 收录→提交 33.3% | 全量快照（队列按 `stamp` 可切片） |
| 整理（Curation） | `committed=2 / excluded=1 / expired=1 / oversize=0 / backlog=2`；活跃版本 4 | 整理良率 50.0% | 分母：`committed + excluded + expired` |
| 索引（Indexing） | 可索引 8；有 `about` 边 5；无边 3；`scoped=1 / evidence=2 / revoked=1` | 边覆盖率 62.5% | 全量快照（`evidence`/`messages` 近 14 天窗） |
| 检索（Retrieval） | 自动：累计召回 20（8 条），事件 13（命中 6 / 零命中 5 / 主动跳过 2 / 降级 2）；工具：尝试 8（ok 2 / empty 5 / err 1） | — | 累计 `hits_*` + 事件流全量 |
| 注入（Injection） | 自动注入累计 17（7 条）；工具返回 9；当日回顾 0 | 自动召回→注入 85.0% | 累计 `hits_*` / `whale_read_stats`；`day_digests` 近 3 日 |
| 使用（Usage） | 自动使用累计 6（活跃 5 条）；工具使用 2；`weight` 变更 0 条 | 自动注入→使用 35.3%；工具返回→使用 22.2% | 累计（需 `--prev-snapshot` 差分得周期增量） |

### 4.2 三通道分口与六态分列

| 通道 | 尝试 | 命中率 | 零命中/空率 | 降级/错误率 | 交付数 | 使用数 | 使用转化率 | 可观测性 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 自动召回 | 13 | 54.5% | 45.5% | 15.4% | 17 | 6 | 35.3% | `observed`（真实库若仅存命中则降为 `partial_hits_only`） |
| 主动查询 | 8 | 25.0% | 62.5% | 12.5% | 9 | 2 | 22.2% | `observed` |
| 当日回顾 | 1 | N/A | N/A | N/A | `digest=0 / loop=0` | `seen=未知` | N/A | `scalar_only` |

- 六态分列（fixture）：命中 `8` / 自动零命中 `5` / 工具空 `5` / 主动跳过 `2` / 降级与错误 `3` / 未知 `0` / 计数重置 `0` / 缺表 `0` / 缺列 `0`。
- 三通道分属不同计数体系，**严禁相加混算**；累计值不可当作本日增量。

### 4.3 六大风险检测汇总（总计 32 项，高危检测器 5 个，`since=2026-12-25`）

| 检测器 | 严重度 | 检出数 | 新增/强化子类型 |
|---|---|---:|---|
| `consecutive_zero_hits` | `high` | 4 | 增补 `console_turn_zero_streak_24h` / `console_turn_degraded_streak_24h` |
| `isolated_memories` | `medium` | 7 | 新增 `scoped_auth_mismatch`（缺失/停用/域失配/seq 失配） |
| `abnormal_repeat_recall` | `high` | 3 | 新增 `counter_reset_or_inversion`、`tool_turn_budget_exhausted` |
| `expired_evidence` | `high` | 7 | 仅查活跃头版本；新增 `revoked_still_in_quote`、`revoked_still_in_messages`、`dangling_quote_target`、`oversize_formation_queue` |
| `cross_domain_leakage` | `high` | 5 | 新增 `scoped_cross_domain_binding`、`non_group_evidence_or_quote`；强制无逐条关联不宣称命中/零泄漏 |
| `post_dec25_omission` | `high` | 6 | 25 日后未绑定 `scoped`、缺 `about` 边、缺证据、撤回未清理、队列 `expired`/`oversize`/积压、召回未注入 |

---

## 5. 一周真实数据观察指标与验收标准（服务器内只读执行）

> 执行命令模板见 [INTEGRATION.md](INTEGRATION.md)。真实数据库严禁离服。

| 节点 | 操作 | 重点观察指标 | 放行/告警阈值 |
|---|---|---|---|
| **Day 0（基线）** | 运行只读巡检存 `snap-d0.json` | 确认 `capabilities.databases` 均 `open_ro`；记录 `missingTables`/`missingColumns`、`whale_active_origin` 索引状态；留存 `hits_*`/`whale_read_stats` 基线 | 零写入核验 `sha256sum` 一致；输出经脱敏检查零原文/路径 |
| **Day 1（24h）** | 传 `--prev-snapshot snap-d0.json` 存 `snap-d1.json` | `snapshotDiff` 周期增量（`hitsRetrieved`/`hitsInjected`/`hitsUsed`/`toolReturned`/`toolUsed`）；`console_turns` 近 24h 六态分布 | `hasCounterReset=false`；`auto_degraded_streak=0`；`scoped_cross_domain_binding=0` |
| **Day 3（72h）** | 传 `--prev-snapshot snap-d1.json` | `post_dec25_omission` 收敛趋势；`revoked_still_in_quote`/`revoked_still_in_messages`；`formation_queue` `oversize`/积压 | 撤回未清理 = `0`；`dangling_quote_target=0`；`weight` 未异常抬权 |
| **Day 7（满周）** | 传 `--prev-snapshot snap-d0.json` | 一周累计增量、主动工具 `m_`/`v_` 使用转化、孤立记忆占比变化、当日回顾 `day_digests`/`open_loops` 健康度 | 高危跨域/撤回/隐私边界风险 = `0`；形成是否补齐待补观测字段的决策 |

---

## 6. 验证结果与未覆盖项

- 离线单测：`node --test qa/memory-audit/test/*.test.mjs` — `15 pass / 0 fail / 0 skip`（原有 11 项 + 第三轮新增 4 项加固/能力/遗漏/脱敏测试）。
- CLI：`--mode recorded --format md`、`--mode fixture --compare-by all --format md`、`--mode fixture --compare-by all --format json` 均退出码 `0`。
- 未覆盖项：线上真实 `memory.db`/`gateway.db`/`p1-formation.db`/`legacy_background.db` 未拉取（遵守离线边界）；`memory_recalls` >24h 零命中与逐条关联证据缺失需待主线另行评估增补字段。
