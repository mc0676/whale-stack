# 第五轮结果 · 跨窗口记忆缺口与重试（feature/r5-memory）

## 提交范围与允许文件
基线：`5505762babf433f8ceb763f35a3a1304708d69c6`（起点标签 `local/r5-start`）。仅修改任务卡允许路径：

- `bridge/src/window-sync.mjs`
- `bridge/src/conversation-day.mjs`
- `bridge/src/day-digest.mjs`
- `bridge/test/r5-memory-gap-recovery.test.mjs`
- `bridge/test/r5-memory-boundaries.test.mjs`
- `qa/r5-memory/repro-compare.mjs`
- `qa/r5-memory/baseline-metrics.json`
- `qa/r5-memory/after-metrics.json`
- `collab/round5/results/memory.md`

未修改 `bridge/src/bridge.mjs`、`bridge/src/config.mjs`、既有测试、公共文档或任何生产数据库；未新增 SQLite 表或修改表结构；保持默认预算 `todayMaxBytes=2000`、`contextMaxBytes=4800`、`windowSync.enabled=false`、`DEFAULT_WINDOW_SYNC_MAX_BYTES=8192` 不变。

## 根因核实与修复摘要
1. **压缩覆盖未读下限 / 复活建窗前旧历史**：`window-sync.mjs` 的 `ack()` 原先在 `isFirstAck || p.compacted` 时重写 `created_seq`，且 `prepare()` 仅在 `return_window`/`continue_window` 过滤 `floorSeq`。修复为仅 `isFirstAck` 建立首次窗口历史边界（`new_window`），`compacted_window` 同时尊重既有 `floorSeq` 且永不覆盖 `created_seq`。
2. **跨代已见优先级倒置**：`generation > 0` 时通过 `EXISTS` 计算 `seen_prev_gen`，排序优先 `neverSeen DESC`，避免压缩后重塞前代已读消息而挤掉从未读过的缺口。
3. **持续新增导致旧缺口饿死**：`return_window`/`continue_window`/`compacted_window` 在预算溢出时保留最新完整问答优先，并引入公平调度：
   - **单槽（无法同时装下 `newest` 与 `oldestWaitingGap`）**：若上一有效确认轮仅同步了较新消息，下一轮提升最旧可装下的未读缺口（重启后从现有 `whale_window_seen`/`whale_window_turns` 恢复判断）；未确认轮次不推进公平状态。
   - **多槽**：首槽保持最新完整问答，其余槽位交替/FIFO 排空最旧未读缺口。
   - 判定条件采用 `newest.unseenBytes + oldestWaitingGap.unseenBytes <= budget`，防止小碎片消息破坏单槽公平。
4. **超大单组饿死小组与无限重复提示**：
   - `maxNoticeBytes` 预留导致可装下的小组放不下时，回退到全 `cap` 选组，防止超大单组的提示预算饿死小组。
   - 针对超出当前 `cap` 且已成功发出并确认过提示的超大组，按 `(bot, identity, sid, generation)` + 签名（仅含 `chatId`、序号区间和字节数，无原文）抑制同/更低 `cap` 下的重复提示与节选回退；未确认重试、预算扩容、压缩换代或撤回会清除抑制。
5. **原子确认、直接引用兜底与撤回防护**：
   - `window-sync.mjs` `ack()` 在存在 `messages` 与 `whale_revoked` 表时，跳过 `stage`→`ack` 之间被撤回的 `seq`（不对精简测试库做硬依赖）；`revokeSeq()` 同步清理 `oversizedNotified` 与 `lastPrepared`。
   - `conversation-day.mjs` `stage()` 将 `sync && excerpt` 视为不可确认；同一 `exchangeId` 若有任一 `seq` 缺失/被截断则整组不标已读；当调用方传入未更新的 `windowInfo` 时通过 `windowSync.peekPreparedQuoteSeq()` 兜底 `directQuoteSeq`，仍严格保留 `quoteClipped`/`quoteMissing` 保护。
   - `day-digest.mjs` `refreshChat()` 排除已撤回消息、未确认机器人回复，并用 `sanitizeSyncText()` 清理 `<内省>`/`<think>`/`<tool_result>` 等私有块；`selectForTurn()` 新增可选参数 `allowUpdatedOwnSummary = false`（默认关闭，兼容既有行为）。

## 修复前后对比（`qa/r5-memory/repro-compare.mjs`）
运行方式：修复前生成 `qa/r5-memory/baseline-metrics.json`，修复后生成 `qa/r5-memory/after-metrics.json`。所有样本均为抽象标量（序号、UTF-8 字节数、模拟确认），不含真实对话或原生段。

| 场景 | 关键指标 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| `compacted_overflow_loss`（E1 seq 2-3, E2 seq 4-5, E3 seq 6-7，各 165B/165B，T1 cap=560 压缩确认，T2 cap=8192） | T1 后 `created_seq` / T1 选入 / T2 补回 / 永久丢失 / 实际字节(T1, T2) | `6` / `["E3"]` / `[]` / `["E1","E2"]` / `514, 0` | `0` / `["E3"]` / `["E1","E2"]` / `[]` / `514, 953`（含同代未见的 `BOOT_A`） |
| `compacted_ancient_resurrection`（ANC1..4 seq 1-8，建窗 cap=560 floor=7，随后压缩 cap=8192） | 压缩选入 / 复活建窗前旧史 / 实际字节 | `["ANC1","ANC2","ANC3","ANC4"]` / `["ANC1","ANC2","ANC3"]` / `1601` | `["ANC4"]` / `[]` / `461` |
| `zero_fit_and_oversized_spam`（HUGE 527B/527B，4 轮 cap=180 确认 + 第 5 轮 cap=8192） | 4 轮提示次数 / 各轮 `dayText` 字节 / 第 5 轮恢复 | `4` / `[138, 138, 138, 138]` / `true` | `1` / `[138, 0, 0, 0]` / `true` |
| `oversized_starves_small`（SMALL 208B/208B + HUGE 707B/707B，cap=500） | 选入 / 小组是否饿死 / 降级原因 / 实际字节 | `[]` / `true` / `no_complete_exchange_fits` / `138` | `["SMALL"]` / `false` / `budget_overflow` / `514` |
| `single_slot_continuous_growth`（cap=560，初始 E1..E3，每轮新增 1 组共 5 轮） | 各轮选入 / 旧缺口补回 / 饿死 / 重复 / 总字节 | `[E3],[E4],[E5],[E6],[E7]` / `[]` / `["E1","E2"]` / `0` / `2570` | `[E3],[E1],[E5],[E2],[E7]` / `["E1","E2"]` / `[]` / `0` / `2570` |
| `multi_slot_continuous_growth`（cap=960，初始 E1..E4，每轮新增 2 组共 4 轮） | 各轮选入 / 旧缺口补回 / 饿死 / 重复 / 总字节 | `[E3,E4],[E5,E6],[E7,E8],[E9,E10]` / `[]` / `["E1","E2"]` / `0` / `3562` | `[E1,E4],[E2,E6],[E3,E8],[E5,E10]` / `["E1","E2"]` / `[]` / `0` / `3562` |
| `new_window_boundary_control`（建窗 cap=560 后 cap=8192） | 首轮选入 / `created_seq` / 次轮排除旧史 | `["ANC4"]` / `7` / `true` | `["ANC4"]` / `7` / `true` |
| `explicit_8k_high_throughput`（显式 8192B A↔B 多轮切换） | 覆盖率 / 重复 / 峰值字节 | `1` / `0` / `1733` | `1` / `0` / `1733` |

## 实测命令与结果
1. 基线与修复后回归（含全部要求复跑套件与新增 R5 用例）：
   ```powershell
   node --test bridge/test/window-sync.test.mjs bridge/test/window-ack-boundary.test.mjs bridge/test/r3-core-window-sync.test.mjs bridge/test/r4-memory-sync.test.mjs bridge/test/r4-memory-isolation.test.mjs bridge/test/day-digest.test.mjs bridge/test/window-sync-p0-4.test.mjs bridge/test/r5-memory-gap-recovery.test.mjs bridge/test/r5-memory-boundaries.test.mjs
   ```
   结果：**45/45 通过，0 失败，0 跳过**（耗时 `2966.06ms`）。
   - 说明：`window-sync-p0-4.test.mjs` 的 `[P0-4 HEAVY]` 日志中 `EXPERIMENT_4K` 为 `covered: 4/10`、`omitted: 10`、`usedBytes: 3828`（修复前为 `5/10`），原因是该既有测试构造 `h-u-i` 与 `h-b-i` 时未共享 `turn_id` 导致按单条交错选取（实际字节与省略条数完全一致，测试断言正常通过）；在真实/共享 `turn_id` 完整问答场景下保持成对原子选入。
2. 范围与空白检查：
   - `node collab/round5/check.cjs`
   - `git diff --check`
   - `git diff --cached --check`

## 无需改表结构的替代持久化方案
当前实现不修改生产 SQLite 结构：单槽公平状态重启后可由既有 `whale_window_seen` + `whale_window_turns` 推导；超大组提示抑制使用有界内存 `Map`（256 窗口上限）。若未来需跨进程重启也保留超大组提示抑制与精确公平计数，建议由 Codex 评估以下增量表方案（本次未建表）：

- `whale_window_notice_state(bot TEXT, identity TEXT, sid TEXT, generation INTEGER, ex_sig TEXT, max_notified_cap INTEGER, updated_at INTEGER, PRIMARY KEY (bot, identity, sid, generation, ex_sig))`：仅存数值签名与上限字节，零原文；按 `generation` 晋升与 `retentionDays` 清理，撤回时按 `scope`+序号范围删除。
- 或在 `whale_window_state` 增加可空列 `last_sync_mode TEXT`（`'newest_only'`/`'included_gap'`）替代启动回查 SQL。

## 未覆盖项
- 进程重启后**超大组提示抑制状态**会重置（最多多提示 1 次，不会丢原文或错标已读）；单槽公平恢复已通过磁盘 SQLite 重启测试。
- 未接入真实宿主压缩流、真实 B 站/QQ 私信自然流量及生产库。
- `bridge.mjs` 传参未直接修改（见下方 Codex 接入项），但 `directQuoteSeq` 兜底已在 `ConversationDay.stage()` 内闭环。

## 需要 Codex 接入的事项（`bridge/src/bridge.mjs` 不在本分支写范围）
1. `bridge/src/bridge.mjs`（约 L719 / L797）：将 `filtered.windowInfo || windowInfo` 传给 `adaptive.stage(...)`，使 `directQuoteSeq` 直接透传，不再依赖 `peekPreparedQuoteSeq()` 内存兜底。
2. `bridge/src/bridge.mjs`（约 L728）：在调用 `this.dayDigest.selectForTurn(...)` 时透传 `allowUpdatedOwnSummary: !fresh && (windowSyncStats?.omittedExchanges > 0)`，允许跨窗预算溢出时复用更新后的本会话摘要作背景提示（仍不标原文已读）。

## 回滚说明
本分支全部改动集中在上述 3 个源码文件、2 个新测试文件、3 个 `qa/r5-memory/` 产物与本交接文档。如需回滚，直接丢弃 `feature/r5-memory` 上相对 `local/r5-start` 的提交即可；无需任何数据库回滚或迁移。
