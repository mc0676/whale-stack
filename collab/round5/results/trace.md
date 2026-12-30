# 第五轮交接：工具追踪与消息出口核对（B · `feature/r5-trace`）

- 基线：`5505762babf433f8ceb763f35a3a1304708d69c6`（标签 `local/r5-start`）
- 分支：`feature/r5-trace`（工作区 `code/whale-r5-trace`）
- 零网络、零付费、零正式库写入、零外部消息发送。

## 1. 提交范围（仅允许路径）

- 修改：
  - `modules/tool-trace/constants.mjs`：保留 `KNOWN_WHALE_TOOLS`，新增 `KNOWN_QQ_TOOLS`、`KNOWN_HOST_TOOLS`、`UNOBSERVABLE_TOOL_SOURCES`；扩充去重后的 `OBSERVED_NAMES`（解决 `qq_send_image`、`qq_*`、`b_read`/`b_grep`、`ask_user_question` 被折叠成 `unknown_tool` 的问题）。
  - `modules/tool-trace/sanitize.mjs`：扩展 `classifyError` 枚举码（`ETIME`/`ESOCKETTIMEDOUT`/`ERR_TIMEOUT` → `timeout`、`ERR_ACCESS_DENIED` → `blocked`、`ERR_ABORTED`/`ECANCELED` → `cancelled`），仍严格只读 `err.name` / `err.code`。
  - `modules/tool-trace/trace.mjs`：增加 `clockSkewFinishes` 计数；`finish` 遇到 `finishedAt < startedAt` 时置 `finishedAt: null`，杜绝负耗时。
  - `modules/tool-trace/wrapper.mjs`：Promise / thenable **resolve 后**也执行 `detectUnobservableReturn(value)`，异步返回流/生成器同样诚实记为 `unobservable`（`finishedAt: null`），不消费流、不改变原始 Promise 引用（`===`）。
  - `modules/tool-trace/index.mjs`：统一导出新增模块与常量。
  - `bridge/src/health-observer.mjs`：
    1. 允许 `cancelled` 且 `finishedAt === null` 入库（对应 `trace.close()` 回收）。
    2. 校验并匿名持久化显式 `retryOf`（UUID 格式、拒绝自引用、未传保持 `null`，绝不猜重试）。
    3. `control.recent` 淘汰后回查 `hh_turns` 接纳迟到工具报告与 `checks`（不存在的 `traceId` 仍返回 `false`）。
    4. 收紧 `readChecks` SQL：`count(CASE WHEN c.flags>0 AND s.id IS NOT NULL THEN 1 END) AS matched`。
- 新增：
  - `modules/tool-trace/audit.mjs`：`auditToolEvents` 与 `auditToolSnapshot`（纯只读标量核对，绝不按目录数推断调用数、绝不按同回合同名猜测重试）。
  - `bridge/src/delivery-audit-classifier.mjs`：内存瞬态风险分类器 `classifyOutboundRisk`（只返回枚举与布尔标志，绝不返回原文/片段/偏移/哈希）。
  - `bridge/src/delivery-audit.mjs`：11 条出口路径盘点 `OUTBOUND_PATHS`、内存核对器 `auditDeliveryRecords`、只读 SQLite 核对器 `auditSqliteReadOnly`。
  - `qa/r5-trace/fixtures/abstract-scenario.mjs`：抽象标量事件流与临时库夹具（零 QQ 原生段、零用户对白）。
  - `qa/r5-trace/run-audit.mjs`：只读 CLI（`--mode offline|events|sqlite`，默认 Markdown < 5 KB）。
  - `qa/r5-trace/SERVER-RUNBOOK.md`：给 Codex 的服务器只读核对运行说明。
  - `bridge/test/r5-trace-tool-audit.test.mjs`、`bridge/test/r5-trace-delivery-audit.test.mjs`：R5 专项离线回归测试。
  - `collab/round5/results/trace.md`：本交接文档。
- 未触碰任何 A/C/D/E 文件、公共路由、适配器、配置、依赖清单或既有测试断言；未新增任何正式表。

## 2. 工具追踪口径、完整率与盲区

- **样本规模与覆盖率边界**：已知累计 142 条工具记录、40 个不同回合仅代表样本规模，**不能据此推断覆盖率**。完整率必须以 `hh_tool_checks` 为分母，仅纳入已核对回合（排除 `unchecked`）：
  - `rate = matched / expected`
  - 漏记拆分：`notObservedByListener`（`call_id IS NULL`）与 `observedNotPersisted`（已监听未入 `hh_tools`）
  - 区分 `checkedZeroTools`（工具确实没有调用）与 `unchecked`（未上报核对）
- **重试纪律**：`explicitRetries` 仅统计显式 `retryOf !== null`；`sameTurnSameNameRepeats` 仅作观测参考，明确标注 `notInferredAsRetry: true`。
- **已知无法观测/易漏记来源**（见 `UNOBSERVABLE_TOOL_SOURCES`）：
  1. `host_internal_hooks`：DSH 宿主未公开内部工具执行钩子，仅通过 `session/event` 的 `tool/call` 与 `tool/result` 间接可见。
  2. `nested_subcalls`：`whale_video` 内部 `createVideoReview` 读图等嵌套子调用未单独埋点。
  3. `subagent_child_session`：`b_subagent` 派生子会话工具调用不在主会话 `surface.nodes` 中。
  4. `bridge_direct_upstream`：`sendDirectReply`、`whale-media`、`handleOwnerDm`、`shareVideo` 直连 upstream，不产生工具事件。
  5. `external_subprocess`：`whale_draw` 子进程 `gen-image.mjs` 与 `tools/ops/inventory/inventory.mjs` 直连 OneBot HTTP `:3000`。
  6. `adapter_async_import_race`：`bridge/adapters/dsh-bridge-context/index.js` 异步 import `tool-observer.mjs`，启动早期事件可能早于 observer 就绪。
  7. `surface_scan_cap_20000`：`tool-observer.mjs` `check()` 上限 20000 节点 / 1024 调用，超限静默跳过核对。
  8. `recent_ring_eviction_256`：`control.recent` 上限 256 回合（本分支已在 `health-observer.mjs` 增加 `hh_turns` 回查修复）。

## 3. 消息出口盘点与接入差距（11 条路径）

| 路径 ID | 位置 | 统一净化 | 落 `messages` | 回合归属 | 主要差距 |
|---|---|---|---|---|---|
| `qq_normal_outbound` | `bridge/src/bridge.mjs:1593-1765,2509-2532` | 是 | 是 | 是 | 缺 `echo` 不调 `control.result`；`trackedOutbound` 300 上限淘汰；上游离线丢弃未标记失败；`silent_introspect` 未调 `control.setIntrospect`；净化器未拦堆栈/技术日志 |
| `system_direct_notice_turn` | `bridge/src/control.mjs:266-288` (`skipRecord:true`) | 否 | 否 | 否 | 仅置 `noticeWait`/`noticeEnd`，不落 `messages` |
| `system_direct_command` | `bridge/src/bridge.mjs:2626,2920,2932` (`skipRecord:true`) | 否 | 否 | 否 | 命令/权限/相机回执无记录与归属 |
| `system_direct_recorded` | `bridge/src/bridge.mjs:2687,2785` (`skipRecord:false`) | 否 | 是 | 否 | RepeatEcho/ProbeBait 写入无归属 `is_bot=1` 行；无 `message_id` 仍记 confirmed |
| `bili_channel_outbound` | `bridge/src/bridge.mjs:1021-1145`; `tools/bili/lib/bridge-outbound.mjs` | 否 | 是 | 条件 | 原文未过统一净化；归属冲突仍写未归属行；`#failed-`/`#unconfirmed-` 混入 `messages`；模型 0 工具 0 出站桥无感知（由 A 负责新发送通道） |
| `tool_owner_dm` | `bridge/src/bridge.mjs:3230-3295` | 否 | 否 | 否 | `note` 未过统一净化；无记录与归属 |
| `tool_share_video` | `bridge/src/qq-actions.mjs:7-36` | 否 | 否 | 否 | 无记录与 `control.result` 归属，可能导致回合误判 `结束 · 未关联出站` |
| `tool_draw_subprocess` | `bridge/src/qq-actions.mjs:142` → `tools/vision/gen-image.mjs:128` | 否 | 否 | 否 | 子进程直连 OneBot HTTP `:3000`，完全绕过网关 |
| `media_camera_voice` | `bridge/src/whale-media.mjs:100-206` | 否 | 否 | 否 | `deepseek-flash` LLM 输出直发 QQ 私聊，未过统一净化、未记录 |
| `external_plugin_forward_file` | `bridge/src/bridge.mjs:1593`（仅拦 `send_*_msg`） | 否 | 否 | 否 | `send_*_forward_msg` / `upload_*_file` 透传无审计 |
| `ops_inventory_direct` | `tools/ops/inventory/inventory.mjs:579` | 否 | 否 | 否 | 运维脚本直连 OneBot HTTP `:3000` |

## 4. 运维五分法与泄漏分类规则

- **五分法**：`toolConfirmedNone`（已核对 0 工具回合）、`toolRecordingGap`（漏记/缺结果/仅结果）、`generatedNotDelivered`（`结束 · 未关联出站` / `发送失败` / B 站 0 工具 0 出站 / 非静默丢弃）、`channelConfirmed`（`已回复` 或确认回执）、`systemDirectNotice`（`turnNotice` + `repeat_echo`/`probe_bait` + 固定提示）。注：报告中 `toolRecordingGap = missedTotal + noResult + resultOnly`，因 `noResult` 与 `resultOnly` 可能与 `missedTotal` 交叉重叠，明细以 `toolAudit.completeness` 分项为准。
- **泄漏分类**（仅内存瞬态判定，零原文/零片段/零哈希）：
  - 6 类风险枚举：`introspect_leak`、`think_tag_leak`、`boundary_meta_leak`、`monologue_tool_leak`、`stack_trace_leak`、`tech_log_leak`。
  - **安全固定提示豁免**：精确/严格前缀匹配 `control.mjs`、`bridge.mjs`、`whale-media.mjs` 的已知安全固定错误提示，返回 `safeNotice: true, riskLevel: 'none'`。
  - **技术讨论防误报**：行内反引号单个标签名（如 `` `<think>` ``）及散文提及 `HTTP 500`/`ETIMEDOUT`/`SQLite`/`TypeError`/`console.log`/`retcode` 不触发误报，返回 `techDiscussionExempt: true, riskLevel: 'none'`。

## 5. 复现命令与实测结果

### 5.1 测试命令
```powershell
node --test modules/tool-trace/test/*.test.mjs modules/health-history/test/*.test.mjs modules/health-dashboard/test/*.test.mjs bridge/test/health-observer.test.mjs bridge/test/r5-trace-tool-audit.test.mjs bridge/test/r5-trace-delivery-audit.test.mjs
```
结果：**57/57 通过**（0 失败，耗时 680.42 ms；含既有 `tool-trace` 16、`health-history` 10、`health-dashboard` 17、`health-observer` 1、新增 `r5-trace-tool-audit` 8、`r5-trace-delivery-audit` 5）。

### 5.2 离线 CLI 摘要（均退出码 0，Markdown < 5 KB，零金丝雀泄漏）
- `node qa/r5-trace/run-audit.mjs --mode offline`
  - 五分法：无调用=1，漏记/缺结果/仅结果=6，生成未投递=3，通道已确认=3，系统单独通知=5（主动沉默=2，未核对工具回合=3）
  - 完整率：`66.7% (6/9)`（漏记=3：[监听未见=1, 已监听未入库=2]；缺结果=2；仅结果=1；孤立=0；重复=0）
  - 重试与耗时：显式 `retryOf=1`，同回合同名重复=1（不猜重试）；`valid=4, p50=500ms, p95=5500ms, max=5500ms, slow(>=5000ms)=1`
  - 投递异常：未投递=3，B 站 0 工具 0 出站=1，已发未归属=4，未知回执=1，发送失败=2，归属冲突=1，滞留活跃回合=1
  - 泄漏筛查：筛查=9，命中=5（`introspect_leak=1`、`think_tag_leak=1`、`boundary_meta_leak=1`、`stack_trace_leak=1`、`tech_log_leak=1`），安全固定提示=2，技术讨论豁免=1
  - 出口差距：11 条路径（统一净化=1，未统一净化=10，未落 `messages`=8，未归属回合=10）
- `node qa/r5-trace/run-audit.mjs --mode events`
  - 生命周期：`started=10 emitted=10 dropped=0 pending=0`；终态：`ok=5 error=1 timeout=1 cancelled=1 blocked=1 unobservable=1`
  - 完整性异常：`dupStart=1 dupFinish=1 unknownFinish=1 clockSkew=1 outOfOrder=1 unknownTool=1`
  - 重试与耗时：`explicitRetries=1 sameTurnSameNameRepeats=1`；`valid=7 p50=60ms p95=5800ms max=5800ms slow=1`

### 5.3 真库核实说明
真库只读核实仅由 Codex 在授权环境下执行，详见 [SERVER-RUNBOOK.md](../../../qa/r5-trace/SERVER-RUNBOOK.md)。

## 6. 需要 Codex 集成的跨分支接入点（本分支未改）

1. **`bridge/src/http-routes.mjs`（公共路由，如需 HTTP 只读接口）**：可在只读运维路由段挂载 `GET /audit/delivery`（调用 `auditSqliteReadOnly({ gatewayDbPath, healthDbPath, healthKeyPath, auditLogDir, sinceMs, untilMs })`），强制 `isLoopback` 或面板密钥鉴权，且返回前不带任何正文/ID。
2. **`bridge/src/bridge.mjs`（A 文件 / 核心桥）**：
   - `/channel/outbound` 落库前调用统一净化（及本分支 `classifyOutboundRisk` 仅作日志计数），并补齐归属冲突时的 `attribution_rejected` audit 事件。
   - `handleDownstreamAction` 对无 `echo` 发送、upstream 离线丢弃及 `silent_introspect` 补齐 `control.result(..., false)` 与 `control.setIntrospect`。
   - 视需要拦截 `send_*_forward_msg` / `upload_*_file` 或记录元数据。
3. **`bridge/adapters/dsh-bridge-context/index.js` & `tool-observer.mjs`（A 文件）**：
   - 启动阶段改为同步就绪或缓冲早期 `tool/call`，消除 `adapter_async_import_race`。
   - `tool-observer.mjs` 若宿主暴露显式重试关系则透传 `retryOf` UUID 到 `/report/tool`（本分支 `health-observer.mjs` 已兼容）。
4. **`bridge/src/whale-media.mjs` & `bridge/src/qq-actions.mjs`**：
   - `whale-media.mjs` 将 `deepseek-flash` 返回的 `answer` 过统一净化后再发 QQ 私聊。
   - `qq-actions.mjs` 的 `shareVideo` 发送成功后补记 `control.result` 归属。
5. **B → A 合测**：核对 A 分支新 B 站原生出站回执是否消除 `biliZeroToolZeroOutbound`、正确传递 `traceId`/`sessionId`/`confirmed` 且不写入未净化文本。

## 7. 未覆盖项

- 真实服务器 `gateway.db`、`health-history.db` 与 `logs/audit-*.jsonl` 未在本分支运行（交 Codex 按 `SERVER-RUNBOOK.md` 核实）。
- B 站原生发送通道（`dm.mjs`/`dm-reply.mjs`）不在本分支范围内，仅只读已有 `/channel/outbound` 与 `tools/bili/lib/bridge-outbound.mjs` 契约。
- `monologue_tool_leak` 已有单测覆盖，离线综合夹具中未单造该行以保持简洁。
- 宿主内部未公开钩子与 `b_subagent` 子会话工具不在观测范围内。

## 8. 回滚方法

- 仅回滚本分支提交：`git revert <commit>`（不涉及正式表结构变更、配置变更或依赖变动；`health-observer.mjs` 仍完全兼容既有 `hh_turns`/`hh_tools`/`hh_tool_checks` 表结构）。
