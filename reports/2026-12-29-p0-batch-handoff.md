# 鲸栈 4×P0 批次本地开发与离线验收交接报告

- **日期**：2026-12-29
- **基准提交**：`7a8c65c`（工作区保留全部既有未提交改动：`memory/*`、`qa/wake-audit/*`、`qa/memory-audit/*` 及前序 window-sync / mood / day-full / fatigue 改动）
- **交付边界**：仅完成本地代码实现、离线测试、服务器内只读脱敏模拟与交接文档；**未部署、未修改正式服务器或正式数据库、未调用付费模型、未发送真实 QQ/B站消息、未提交或推送 Git、未引入任何新的 DSH 内部补丁**。

---

## 1. 改动文件清单（本批 4 个 P0）

### 修改文件
| 文件 | 归属 | 改动摘要 |
|---|---|---|
| `bridge/src/bridge.mjs` | P0-1 / P0-2 / P0-3 / P0-4 | 拆分 `cleaned` 为 `boundaryCleaned`/`introspectStripped`/`thinkFiltered`/`atAdjusted`/`atThrottled` 与独立计数器，移除审计日志中的敏感原文 `text` 切片；`/turn-context` 支持 B站 `syntheticAnchor` 唯一 `traceId` 与按需扩展跨窗口预算（最高 8 KiB，总上下文上限 12 KiB）；`/channel/inbound` 校验并记录 `sessionId`；`/channel/outbound` 支持确定性去重键、显式 `sessionId` 跨身份 fail-closed、重启恢复与幂等重试；挂载 `PrivateWindowController` 定时巡检、`post_turn` 调度、`pre_inbound` 触发、`sendSyntheticPrivateNew` 及 `✅ 已开启新会话` 回执确认 |
| `bridge/src/control.mjs` | P0-2 | 新增 `whale_active_turns` 持久化表与 `saveActiveTurn`/`getActiveTurn`；新增 `resolveOutboundAttribution`（严格 6 级顺序、无猜测、支持 B站分段回复与重启恢复，保持非 B站 300s `outgoing()` TTL 不变） |
| `bridge/src/config.mjs` | P0-3 / P0-4 | 新增 `storage.windowSync`（`enabled: true`, `baseBudgetBytes: 2000`, `maxBudgetBytes: 8192`, `maxContextBytes: 12288`, `digestReserveBytes: 1200`, `clockSkewGraceSec: 5`）与 `behavior.privateWindow`（默认 `25K/30m`, `40K/10m`, `60K/post_turn`，支持 `enabled` 与 `mode: 'off' | 'observe' | 'active'`） |
| `bridge/src/queue.mjs` | P0-3 | 新增 `InboundQueue.hasPending(chatId)`，供私聊换窗前防合并态打断检查 |
| `bridge/src/window-sync.mjs` | P0-2 / P0-4 | 支持 `syntheticAnchor`（不隐藏锚点历史用户消息、不覆写历史 `whale_window_turns`）；新增 `clockSkewGraceSec`（默认 5s）容忍时钟微偏；`stats` 新增 `unseenBytesTotal` |
| `bridge/src/conversation-day.mjs` | P0-2 / P0-4 | 透传 `windowSync.maxBudgetBytes`/`clockSkewGraceSec` 与 `syntheticAnchor`（`syntheticAnchor` 不将历史锚点 `current.seq` 写入 `whale_seen`） |
| `bridge/src/http-routes.mjs` | P0-3 | `/status` 附带 `privateWindow` 状态；新增 `GET /private-window` 观测接口 |
| `tools/bili/plugin/scheduler.js` | P0-2 | `dmTick()` 上报 `/channel/inbound` 时附带 `sessionId: sid` |

### 新增文件
| 文件 | 归属 | 说明 |
|---|---|---|
| `bridge/src/private-window.mjs` | P0-3 | 主人私聊动态自动换窗策略、在途安全守卫与控制器（独立于 `group-window.mjs` 与 `/internal/group-window`） |
| `tools/bili/lib/bridge-outbound.mjs` | P0-2 | B站 CLI 幂等出站上报助手（基于 `msgKey`/`dedupKey` 确定性 `messageId`、透传 `sessionId`/`traceId`、瞬态失败重试） |
| `bridge/test/outbound-cleanup.test.mjs` | P0-1 | 5 项测试：真实标签泄漏、`<think>` 过滤、`@` 调整/限流、组合场景、纯 `<think>`/独白拦截与脱敏断言 |
| `bridge/test/bili-attribution.test.mjs` | P0-2 | 3 项测试：B站主动回合唯一 `traceId` + 分段回复 + 幂等重试 + 跨渠道共享 + 隔离 + 非法 `sessionId` fail-closed + 超时不猜 + 重启恢复不改历史空行 + `reportBiliOutbound` 重试去重 |
| `bridge/test/private-window.test.mjs` | P0-3 | 4 项测试：四档阈值边界、全部在途守卫、`observe` 模式与群聊零影响、端到端模拟 WS 发送 `/new` 并吞掉回执 |
| `bridge/test/window-sync-p0-4.test.mjs` | P0-4 | 3 项测试：`PROD_DEFAULT` / `LEGACY_1946B` / `EXPERIMENT_4K` 三套配置严格分离的 A→B→A（1/3/5 轮 + 重负载 10 组）指标矩阵、跨 04:00 日切/长消息/分段/撤回/压缩/失败重试/预算耗尽保 `open_loops`/跨渠道/隐私隔离、时钟偏移 2s 容错 |

> **未改动确认**：`bridge/src/group-window.mjs`、`/internal/group-window`、`dsh-onebot-qq` 补丁、正式服务器均未改动。

---

## 2. 离线测试命令与真实结果

```powershell
# 套件 1：主测试 + 回归 + 模块（含本次全部 4 组新增测试）
node --test bridge/test/*.test.mjs qa/regression/test/*.test.mjs modules/*/test/*.test.mjs
# 结果：tests 267 | pass 263 | fail 0 | skipped 4（均为 [server-sample-required]）| duration 4.35s

# 套件 2：唤醒与记忆审计
node --test qa/wake-audit/test/*.test.mjs qa/memory-audit/test/*.test.mjs
# 结果：tests 27 | pass 27 | fail 0 | skipped 0

# 套件 3：B站插件
node --test tools/bili/test/*.test.mjs
# 结果：tests 14 | pass 14 | fail 0 | skipped 0
```

合计：**304 pass / 0 fail / 4 skipped**（相对本批前基线 248 + 27 = 275，新增 15 项 P0 专项测试 + 既有 14 项 `tools/bili` 全部通过）。

> 过程中回归测试 `qa/regression/test/04-isolation-and-expiry.test.mjs` 捕获一处回归：将 `control.mjs` 中非 B站 `outgoing()` TTL 从 `300s` 误放宽到 `600s`。已收敛为 `isBili ? 600000 : 300000`，回归测试恢复通过。

---

## 3. 核心指标（配置严格分离，不混用）

### 3.1 P0-4 离线 A→B→A 切换指标（`bridge/test/window-sync-p0-4.test.mjs`）

**常规切换（每 1 / 3 / 5 轮切换，单组问答较短）**

| 配置 | 切换频率 | 完整问答覆盖率 | 遗漏数 | 重复注入数 | 连续轮额外字节 | 同步轮均额外 Token（估） | `budgetMode` |
|---|---:|---:|---:|---:|---:|---:|---|
| `PROD_DEFAULT`（8 KiB 按需 / 上限 12 KiB） | 1 | 100% (1/1) | 0 | 0 | 0 | 137 | `expanded` |
| `PROD_DEFAULT` | 3 | 100% (3/3) | 0 | 0 | 0 | 365 | `expanded` |
| `PROD_DEFAULT` | 5 | 100% (5/5) | 0 | 0 | 0 | 596 | `expanded` |
| `LEGACY_1946B`（旧默认 2000B / 4800B） | 1 / 3 / 5 | 100% | 0 | 0 | 0 | 137 / 365 / 596 | `legacy_base` |
| `EXPERIMENT_4K`（实验 4096B / 8192B） | 1 / 3 / 5 | 100% | 0 | 0 | 0 | 137 / 365 / 596 | `expanded` |

**重负载切换（B 窗口连续 10 组长问答后切回 A）**

| 配置 | 完整问答覆盖率 | 遗漏消息数（按组） | 实占字节 / 预算上限 | `budgetMode` |
|---|---:|---:|---:|---|
| `LEGACY_1946B` | **20% (2/10)** | 16 | 1593 / 1946 B | `legacy_base` |
| `EXPERIMENT_4K` | **50% (5/10)** | 10 | 3828 / 4042 B | `expanded` |
| `PROD_DEFAULT` | **100% (10/10)** | 0 | 7454 / 8138 B | `expanded` |

### 3.2 正式服务器只读脱敏模拟（零写入、零原文输出）

- 当前线上配置核验：`todayMaxBytes=2000`、`contextMaxBytes=4800`、`has_windowSync_cfg=False`、`has_privateWindow_cfg=False`。
- P0-2 线上现状核验：`whale_window_turns` 中 `bili:owner` 的 `assistant` 记录共 **2** 条，缺少 `source_sid` 或 `turn_id` 的为 **2** 条（按规范禁止猜测补全，保持原状）。

**P0-4 近 7 日主人私聊完整问答拟合对比（共 8 个逻辑日，151 组完整问答）**

| 配置 | 7 日累计覆盖 | 遗漏组数 | 日均同步字节 | 达到 100% 的天数 |
|---|---:|---:|---:|---:|
| `LEGACY_1946B`（1946 B） | 32 / 151 (**21.2%**) | 119 | 1706 B | 1 / 8 |
| `EXPERIMENT_4K`（4042 B） | 56 / 151 (**37.1%**) | 95 | 2894 B | 4 / 8 |
| `PROD_DEFAULT_8K`（8138 B） | 75 / 151 (**49.7%**) | 76 | 4243 B | 5 / 8 |

> 注：高活跃日 `day=20816` 单日 68 组完整问答（55,811 B），8 KiB 预算覆盖最近 10 组完整问答（8,033 B），较旧基线 1 组（1,829 B）提升 10 倍，其余较早历史由 `open_loops`、摘要与 `whale_recent_chat` 兜底。

**P0-3 主人私聊动态换窗 Token 节省模拟（77 条 `console_turns`，71 轮有计费）**

- 基准 `base_in`：`9,644` tokens
- 原方案累计输入：`2,756,689` tokens（峰值 `78,177`）
- 新策略模拟累计输入（含每次换窗 +1,600 增量 Token 估算）：`1,783,887` tokens（峰值 `49,397`）
- 预计节省：**`972,802` tokens（`-35.3%`）**
- 触发次数：**2 次**（turn 24：`med_25k_30m`，pre_ctx `25,996`，空闲 `77.5 min`；turn 63：`high_40k_10m`，pre_ctx `49,397`，空闲 `20.7 min`）

---

## 4. 未覆盖项（待线上/后续补齐）

1. **服务器侧 B站 CLI 脚本未在本仓库内**：`/root/.dsh/plugins/dsh-bili-whale/tools/commands/dm.mjs` 与 `dm-reply.mjs` 仅存在于服务器目录，尚未接入新建的 `tools/bili/lib/bridge-outbound.mjs`（上线时需同步接入以传递确定性 `msgKey`、`sessionId`/`traceId` 与失败重试）。
2. **真实 DSH 宿主 `/new` 合成注入联调未做**：离线测试已验证 Mock WebSocket 下的 `/new` 投递与 `✅ 已开启新会话` 回执吞掉，但真实 `dsh-onebot-qq` 收到网关合成 `/new` 时是否完全与人类发 `/new` 等价（如 `chatTailsEnabled`、权限清理、会话创建竞态），建议先以 `privateWindow.mode: "observe"` 上线观测 24h 后再切 `active`。
3. **4 项 `[server-sample-required]` QQ 原生事件测试**（引用、合并转发、图片/表情包、视频/文件）仍按规范跳过，待服务器脱敏样本验收。
4. **既有 `MONOLOGUE_LEAK_RES` 轻微匹配盲区（本批未擅自改正则）**：实测 `'我不太确定 123456 是谁，先查一下记录'` 因正则 `(?:不太|有点)?(?:不确定|...)` 消费了 `不太` 导致剩余 `确定` 无法匹配，建议 Codex 审计决定是否单独开 PR 修复。
5. **P0-4 端到端真实大模型行为评测**：本批未调用付费模型，需在线上观测切换窗口后模型引用细节的真实准确性。

---

## 5. 潜在风险与缓解

| 风险 | 影响 | 缓解 / 监控 |
|---|---|---|
| `privateWindow` 误触发打断正在进行的多步骤任务 | 中 | 默认检查 `hasActiveTurn` / `active_tool_or_trace` / `trackedOutbound` / `inbound_merging` / `offline_buffered` / `cooldown` / `postTurnSettleMs`；支持 `mode: 'observe'` 灰度观测与 `enabled: false` 一键关闭 |
| `pre_inbound` 触发 `/new` 与紧随其后的用户消息之间存在时序竞态 | 中 | 已设 `preInboundWaitMs: 600` 等待 `✅ 已开启新会话` 回执后再转发；超时尚未收到则 fail-open 继续转发，不丢消息 |
| `windowSync` 按需扩展到 8 KiB 后单轮提示词变长 | 低 | 正常连续轮次 `budgetMode='idle'` 保持 0 字节扩展；仅在切窗/压缩/跨渠道存在未读问答时扩展，硬上限 `maxContextBytes: 12288`；预留 `digestReserveBytes: 1200` 保证 `open_loops` 不饿死 |
| B站 `whale_active_turns` 重启窗口内跨回合误关联 | 低 | 仅允许 `ended_at === 0 && <= 10 min` 或 `ended_at > 0 && <= 60 s`；显式传入非法或跨身份 `sessionId` 一律 fail-closed 置空归属 |
| 历史 2 条 `bili:owner` 空归属记录 | 无 | 按规范不猜测补全，持续受隔离规则保护 |

---

## 6. 回滚方案（部署后如遇异常）

- **快速降级（无需回滚代码）**：
  - P0-3：在 `config.json` 设 `behavior.privateWindow.mode = "observe"` 或 `enabled = false` 后重启网关即可关闭自动换窗。
  - P0-4：在 `config.json` 设 `storage.windowSync.enabled = false` 即刻退回 `LEGACY_1946B`（`todayMaxBytes=2000`, `contextMaxBytes=4800`）。
- **代码回滚**：保留既有未提交工作区，部署前按惯例备份 `/root/whale-gateway/` 与 `/root/.dsh/plugins/` 到 `/root/whale-backups/`；如需整批撤回，还原备份并重启 `whale-gateway`。数据库新增 `whale_active_turns` 表为向后兼容增量表，旧代码可直接忽略。
- **审计核查点**：
  - `GET /bridge/status` 核对 `counters.outboundBoundaryCleaned` / `outboundThinkFiltered` / `outboundAtAdjusted` / `outboundLeakDropped` 与 `privateWindow`。
  - `GET /bridge/private-window` 核对 `recentDecisions` 与 `blockedByReason`。
  - 日志检查确认不再出现将 `<think>`/`@` 误报为 `<user_message>` 泄漏的情况，且无敏感原文输出。

---

## 7. Codex 独立复核返修（2026-12-30 · v2）

按 [四项P0独立复核-20261230.md](../../../reports/四项P0独立复核-20261230.md) 逐项返修。**未修改 `bridge/src/queue.mjs`（仅保留前序 `mergedMessageIds` + `hasPending` 7 行改动）与 `bridge/src/wake-pipeline.mjs`，未进入其他四个 R3 工作区，未改动线上脚本或数据库，未调用付费接口，未部署或推送。**

### 7.1 返修明细

1. **阻断 #1 已修复：默认 `observe`，非法值 fail-closed 为 `off`**
   - [private-window.mjs](../bridge/src/private-window.mjs)：`DEFAULT_PRIVATE_WINDOW_CONFIG.mode` 改为 `'observe'`；`normalizePrivateWindowConfig` 对缺省/`null`/`''` 返回 `'observe'`，仅允许精确值 `'observe' | 'off' | 'active'`，其余拼写错误/未知类型一律 fail-closed 为 `'off'`；`maybeRotate()` 仅当 `enabled === true && mode === 'active'` 才发送 `/new`。
   - [config.mjs](../bridge/src/config.mjs)：`DEFAULT_CONFIG.behavior.privateWindow.mode` 改为 `'observe'`，且 `normalizeConfig()` 统一经 `normalizePrivateWindowConfig()` 规范化。
   - 反例测试：[private-window.test.mjs](../bridge/test/private-window.test.mjs) 覆盖缺省、拼写错误（`actve`/`ACTIVE`/`auto`/`of`/布尔/数字/对象）、`off`、`enabled:false + active`、`observe` 与显式 `enabled:true + active` 全部 6 组，跨 `timer` / `post_turn` / `pre_inbound` 三入口断言真实 `/new` 发送计数（仅显式启用且 `active` 为 1，其余全为 0）。

2. **阻断 #2 已修复：已知 `traceId` 冲突拒绑（含内存与落库持久化）**
   - [control.mjs](../bridge/src/control.mjs)：新增 `findKnownTrace(traceId)`（依次查 `recent`、`whale_active_turns`、`console_turns`）；`resolveOutboundAttribution` 在 `reqTrace` 已知但 `chat` 或 `sid` 不匹配时立即返回 `{ trace: null, sid: '', conflict: true, reason }`（禁止走显式 `sid` 兜底、禁止猜当前回合）；对未知 `traceId`，若前缀明确属于其他会话仍判 `trace_prefix_mismatch`，仅允许前缀匹配的合法 B站主动回合（未知且无冲突的 `isBili && reqSid`）。
   - [bridge.mjs](../bridge/src/bridge.mjs)：移除原 `/channel/outbound` 中 `explicitTraceObj` 旁路逻辑；冲突或非法 `sessionId` 一律置空 `finalSid`/`trace`，跳过 `markSeen` 与 `control.result`，重试也不改写 `whale_window_turns`，响应附带 `attributionRejected: true, rejectReason`。
   - 反例测试：[bili-attribution.test.mjs](../bridge/test/bili-attribution.test.mjs) 新增函数级冲突单测（只换 `chat`、只换 `sid`、未知主动 vs 错误前缀）以及 HTTP 端到端反例（含重启后持久化冲突），直接断言 `whale_window_turns` 空归属、`whale_window_seen` / `whale_seen` 零写入、`control.recent.replies` 零污染。

3. **默认预算已回调为既有桥接上限 `2000 / 4800`**
   - [config.mjs](../bridge/src/config.mjs)：`storage.windowSync.enabled` 默认改为 **`false`**，并注明 `todayMaxBytes` / `contextMaxBytes` 约束的是**桥接注入上下文字节数**，并非完整模型输入 Token。
   - [bridge.mjs](../bridge/src/bridge.mjs)：改为严格显式 opt-in（`wsCfg.enabled === true`），并支持自定义低上限（`digestReserve` 按 `floor(dayCapacity * 0.4)` 夹紧，防止小预算饿死同步）；`budgetMode` 报告 `'idle' | 'default_base' | 'expanded'`。
   - 反例测试：[window-sync-p0-4.test.mjs](../bridge/test/window-sync-p0-4.test.mjs) 将三套配置明确命名为 `PROD_DEFAULT`（默认 `2000/4800`，`default_base`）、`EXPERIMENT_4K`、`EXPERIMENT_8K`，并新增自定义低上限测试（`1400/1200` 基础、`2600/2200/reserve 400` 显式扩展），验证直接引用优先、`open_loops` 预留保留、整轮桥接实际字节不超上限（`overBudget: false`）以及 `omittedExchanges` 与提示文案精确一致。

4. **服务器专有 `dm.mjs` / `dm-reply.mjs` 独立接线清单（未改动线上脚本）**
   - `dm.mjs`（发送成功 `r.code === 0` 处，替代原裸 `fetch`）：
     - 引入 `reportBiliOutbound`（[bridge-outbound.mjs](../tools/bili/lib/bridge-outbound.mjs)）
     - 必传字段：`chatId: 'bili:owner'`、`text: IMAGE ? '[图片]' : MSG`、`botId: String(meInfo.mid || '')`、`msgKey: String(r.data?.msg_key || '')`、`ts: Math.floor(Date.now() / 1000)`
     - 可选透传：`sessionId: process.env.WHALE_SESSION_ID || ''`、`traceId: process.env.WHALE_TRACE_ID || ''`、`replyTo`
     - 确认点：失败时允许按相同 `msgKey` 重试；无 `msgKey` 时依赖 30s 桶哈希 `bili-auto-*` 去重；未确认送达前严禁声称已送达。
   - `dm-reply.mjs`（发送成功 `j.code === 0` 处，替代原裸 `fetch`）：
     - 必传字段：`chatId: 'bili:peer:' + TO`、`text: MSG`、`botId: String(nav.data.mid || '')`、`msgKey: String(j.data?.msg_key || '')`、`ts: Math.floor(Date.now() / 1000)`
     - 可选透传：`sessionId`、`traceId`（必须是 `bili:peer:<TO>` 匹配会话，网关侧会 fail-closed 拦截任何跨身份冲突）
   - 离线模拟传输已覆盖：[bili-attribution.test.mjs](../bridge/test/bili-attribution.test.mjs) 通过 `reportBiliOutbound` 直连本地 `WhaleBridge`，验证主人 `bili:owner` 与访客 `bili:peer:777` 接线、确定性 `msgKey` 重试去重与隐私隔离。

### 7.2 可复现只读模拟脚本与三类分离结果

- 脚本：[qa/p0-sim/simulate-window-metrics.mjs](../qa/p0-sim/simulate-window-metrics.mjs)（单测：[simulate-window-metrics.test.mjs](../qa/p0-sim/test/simulate-window-metrics.test.mjs)）
- 运行方式（服务器只读，零写入、零原文与 QQ 号输出）：
  ```bash
  node --input-type=module - /root/whale-gateway/data/gateway.db /root/whale-gateway/config.json < qa/p0-sim/simulate-window-metrics.mjs
  ```
- 字段对照：`messages(seq, chat_id, is_bot, ts, raw_text)`、`turn_injections(ts, chat_id, session_id)`、`console_turns(trace, chat, at, body.requests[]{input, cached, cacheWrite, output, microCny, state})`。
- 实测样本规模（近 7 日只读）：`messages=340`、`consoleTurns=77`（有效计费 `71` 轮 / `108` 次请求）、真实观测切窗 `29` 次。

**A. 按天装箱拟合（冷启动全天容量上界，不等同于真实切换回放）**

| 预算配置 | 覆盖 / 总数 | 遗漏 | 覆盖率 | 日均字节 |
|---|---:|---:|---:|---:|
| `PROD_DEFAULT_1946B` | 32 / 151 | 119 | 21.2% | 1706 B |
| `EXPERIMENT_4K` | 56 / 151 | 95 | 37.1% | 2894 B |
| `EXPERIMENT_8K` | 75 / 151 | 76 | 49.7% | 4243 B |

**B. 真实观测换窗未读组回放（基于 `turn_injections.session_id` 的 29 次真实切窗）**

| 预算配置 | 覆盖 / 未读总数 | 遗漏 | 覆盖率 | 单次切窗均字节 |
|---|---:|---:|---:|---:|
| `PROD_DEFAULT_1946B` | 36 / 77 | 41 | 46.8% | 436 B |
| `EXPERIMENT_4K` | 53 / 77 | 24 | 68.8% | 732 B |
| `EXPERIMENT_8K` | 68 / 77 | 9 | 88.3% | 969 B |

**B'. P0-3 模拟换窗点未读组回放（2 次模拟换窗：turn 24 与 turn 63）**

| 预算配置 | 覆盖 / 未读总数 | 遗漏 | 覆盖率 | 单次切窗均字节 |
|---|---:|---:|---:|---:|
| `PROD_DEFAULT_1946B` | 2 / 36 | 34 | 5.6% | 965 B |
| `EXPERIMENT_4K` | 5 / 36 | 31 | 13.9% | 1995 B |
| `EXPERIMENT_8K` | 7 / 36 | 29 | 19.4% | 4061 B |

**C. 多请求 / 缓存 / 重试实测与换窗成本敏感性（采用实际未读增量 Token，替代原固定 1600）**
- 实测（非估算）：`71` 轮共 `108` 次请求；多请求工具回合 `12` 轮（`16.9%`）；错误/重试请求 `2` 次；首步输入累计 `2,756,689` vs 全请求输入累计 **`3,937,016`**（多请求步骤增加 +42.8%）；观测缓存命中率 **`67.15%`**（`2,643,835 / 3,937,016`）；`measuredMicroCny = null`（**网关未记录供应商单价，不能声称已证实具体现金节省金额**）。
- 模拟换窗增量：turn 24（`med_25k_30m`，空闲 `77.5m`）实际增量 **`3,619` tok / `7,961` B**（覆盖 16/24）；turn 63（`high_40k_10m`，空闲 `20.7m`）实际增量 **`3,692` tok / `8,122` B**（覆盖 7/36）。
- 模型估算：首步输入 `2,756,689 → 1,879,364`（**`-31.8%`**，低于旧粗估 35.3%）；全请求输入 `3,937,016 → 2,729,041`（**`-30.7%`**）；峰值 `78,177 → 51,416`。
- 缓存折价 × 缓存写入倍率敏感性矩阵（按观测命中率 `67.15%`，切窗回合按前缀缓存失效计全量写入）：

| `cacheDiscount` | `cacheWriteMult` | 原有效计费单位 | 模拟有效计费单位 | 估算降幅 |
|---:|---:|---:|---:|---:|
| 0.1 | 1.0 | 1,557,679 | 1,069,867 | 31.3% |
| 0.1 | 1.25 | 1,881,006 | 1,293,281 | 31.2% |
| 0.25 | 1.0 | 1,954,235 | 1,334,187 | 31.7% |
| 0.25 | 1.25 | 2,277,562 | 1,557,601 | 31.6% |
| 1.0 | 1.0 | 3,937,016 | 2,655,786 | 32.5% |
| 1.0 | 1.25 | 4,260,343 | 2,879,200 | 32.4% |

### 7.3 返修后统一离线测试结果

```powershell
node --test bridge/test/*.test.mjs qa/regression/test/*.test.mjs modules/*/test/*.test.mjs qa/wake-audit/test/*.test.mjs qa/memory-audit/test/*.test.mjs tools/bili/test/*.test.mjs qa/p0-sim/test/*.test.mjs
# 结果：tests 315 | pass 311 | fail 0 | skipped 4（均为 [server-sample-required]）| duration 4.49s
```

`git diff --stat -- bridge/src/queue.mjs bridge/src/wake-pipeline.mjs` 确认 `queue.mjs` 仅保留前序 `mergedMessageIds` + `hasPending` 7 行改动，`wake-pipeline.mjs` 零改动。

> 提示：上文 §1–§6 为首轮交接记录，涉及默认值与模拟估算口径请以本 §7（v2 返修）为准。
