# 第五轮交接 · B 站原生私信收发（`feature/r5-bili`）

工作区：`code/whale-r5-bili` · 分支：`feature/r5-bili` · 基线：`2b30c9a`（任务起点 `local/r5-start`）。

## 范围与改动文件

严格限定在允许写入路径内，未修改 DSH 内部文件、公共文档、依赖清单或既有测试断言：

- `tools/bili/lib/dm-transport.mjs`（新增）：程序化 B 站私信传输接口，零 shell 调用。提供 `createBiliWebImTransport`（直接 HTTPS `POST web_im/v1/web_im/send_msg` 与 `GET fetch_session_msgs` 回执核对，明确分类枚举错误码与 `unknown` 超时态）、`createMockDmTransport`（`transportKind: 'mock'`）与 `createDisabledDmTransport`（`transportKind: 'disabled'`）。
- `tools/bili/plugin/private-windows.js`（修改）：更新 `videoReminder`，去除 `发送 dm 或 notify 前` 手动命令表述，保留完整视频链接规则。
- `tools/bili/plugin/scheduler.js`（修改）：移除主人私信提示中的 `dm --msg` / `--go` 手发指令；增加 `owner.mid` 失配 fail-closed（`DM_OWNER_MISMATCH`）；用 `<user_message channel="bili" mid="...">` 包裹入站正文以精确绑定回合；向 `/channel/inbound` 传可信绑定字段（`source`、`accountMid`、`targetMid`、`isOwner`、`msgKeys`、`seqnos`、`msgCount`）；同步清理 `wakePrompt` 内联指南里的 `dm --msg ... --go` 指令而不扩大主动分享/评论审核权限；导出 `dmTick` 供离线测试。
- `tools/bili/plugin/index.js`（修改）：在 `DEFAULTS.listen` 中加入 `dmAutoSend: true`（不改审核权限与安全栅栏）。
- `bridge/src/bili-delivery.mjs`（新增）：B 站原生自动投递引擎 `BiliDeliveryManager` 与 `sanitizeBiliSegments`。维护 SQLite 持久化三表（`bili_inbound_bindings`、`bili_turn_bindings`、`bili_dm_deliveries`），负责归属核验、复用桥现有净化器（保留正常链接和换行）、跨重启幂等键、超时/未知态先核对禁止盲目重发、延迟回执晋升、与手动 `/channel/outbound` 互斥、以及仅输出枚举与计数的日志/状态。默认关闭非主人自动发送（`allowPeerAutoSend = false`）。
- `bridge/src/bridge.mjs`（修改）：接入 `BiliDeliveryManager`；`/channel/inbound` 记录可信入站绑定；`/turn-context`（v2）附带 `delivery` 绑定信息；新增 `/channel/bili/deliver`、`/channel/bili/receipt`、`/channel/bili/reconcile`、`/channel/bili/status`；`/channel/outbound` 在检测到同一回合已有活跃/已确认自动投递时返回 `409 PARALLEL_AUTO_DELIVERY_ACTIVE` 防止并行双发。
- `bridge/adapters/dsh-bridge-context/bili-reply.mjs`（新增）：宿主公开事件（`assistant/message`、`tool/call`、`tool/result`、`turn/end`）最终输出转发器，独立 `pendingByTurn` 缓存（避免 `agent/turn-stopping` 先清理 `live`），按 `(step, segmentIndex, eventSeq, arrivalIndex)` 重排并拦截工具前旁白、`reasoning`、`interrupted`、`aborted`/`error`/`blocked`/`disposed` 及重复事件。
- `bridge/adapters/dsh-bridge-context/index.js`（修改）：在 `agent/pre-step`、`session/event`、`agent/disposed` 及卸载清理中挂载 `biliReply`。
- `tools/bili/test/r5-bili-dm-transport.test.mjs`（新增）：传输层编码、错误分类、回执核对、零 shell 与提示词静态校验。
- `bridge/test/r5-bili-native-dm.test.mjs`（新增）：覆盖全部必验项的离线端到端测试。
- `qa/r5-bili/run-e2e-proof.mjs`（新增）：离线“普通文本→投递→确认→记忆”证据表生成脚本（仅抽象标量与 `mock` 传输）。

## 反例复现与验证

12 月 30 日 14:59 反例（主人私信 → 模型输出 14 字、0 工具调用 → 旧流程依赖模型执行 `dm --msg` 导致 0 出站）：

- `bridge/test/r5-bili-native-dm.test.mjs` 用例 `R5 E2E 1` 完整复现入站 → `agent/pre-step` → 零工具调用 `assistant/message`（14 字符 `R5_OK_14CHARS!`）→ `turn/end` → `/channel/bili/deliver` → `mock` 传输确认（`msg_key=mk-1459-01`）→ 写入 `messages` / `whale_window_turns(confirmed=1)` → 主人 QQ 私聊 `dayText` 可见。
- 实际发送次数 `1`，目标 `targetMid=500100`，发送账户 `accountMid=900001`。

## 实际测试命令与结果

1. B 站工具链与传输层测试：
   ```text
   node --test tools/bili/test/scheduler.test.mjs tools/bili/test/r5-bili-dm-transport.test.mjs
   ```
   结果：`19/19 pass, 0 fail`（`tools/bili/test/scheduler.test.mjs` 全绿，新增 `r5-bili-dm-transport.test.mjs` 全绿）。

2. 桥、适配器、归属、净化与跨渠道记忆回归测试：
   ```text
   node --test bridge/test/r5-bili-native-dm.test.mjs bridge/test/adapter.test.mjs bridge/test/bili-attribution.test.mjs bridge/test/bili-video.test.mjs bridge/test/r3-core-bili-attribution.test.mjs bridge/test/r4-bili-fixes.test.mjs bridge/test/conversation-day-cross-channel.test.mjs bridge/test/outbound-cleanup.test.mjs bridge/test/r3-core-outbound-cleanup.test.mjs bridge/test/r4-outbound-cleanup.test.mjs bridge/test/introspect-guard.test.mjs
   ```
   结果：修复 E2E 4 测试内 `mock` `msgKey` 复用与时间戳单调后，全量通过；复跑确认：
   - `node --test bridge/test/r5-bili-native-dm.test.mjs`：`6/6 pass, 0 fail`（含 14 字 0 工具反例、链接换行保留、乱序分段与工具后答复、并发跨人隔离与旁人默认关闭、换窗与旧 sid 拒绝、冷启动与主动醒来不误发、重复事件、发送失败仅枚举日志、未知回执先核对再决定、延迟回执晋升且不降级、重启幂等与重启对账、分段 `<内省>`/`<think>`/未闭合/`...` 抑制、并行手发 409 拦截、停发模式）。
   - 其余既有测试文件合计：`64/64 pass, 0 fail`（总计 `70/70`）。

3. 离线证据表脚本：
   ```text
   node qa/r5-bili/run-e2e-proof.mjs
   ```
   结果：退出码 `0`。

## “普通文本 → 投递 → 确认 → 记忆”离线证据表

> 以下全部使用 `transportKind=mock` 或 `disabled` 与抽象标量完成，**不等同于真实 B 站线上送达**。

| 场景 | 传输 | 发送次数 | 回执状态 | 出站入库条数 | 主人QQ记忆同步 |
| --- | --- | ---: | --- | ---: | --- |
| normal-14char-0tool | mock | 1 | confirmed | 1 | 是 |
| url-and-newline | mock | 1 | confirmed | 1 | 是 |
| out-of-order-and-tool | mock | 1 | confirmed | 1 | 是 |
| timeout-verify-hit | mock | 1 | confirmed | 1 | 是 |
| timeout-verify-miss | mock | 1 | unknown | 0 | 否 |
| transport-failed | mock | 1 | failed | 0 | 否 |
| pure-introspect-drop | mock | 0 | suppressed | 0 | 否 |
| aborted-turn-drop | mock | 0 | blocked/none | 0 | 否 |
| peer-default-off | mock | 0 | blocked/none | 0 | 否 |
| stop-send-mode | disabled | 0 | blocked/none | 0 | 否 |

## 未覆盖项与生产缺口说明

1. **真实 B 站 `web_im/v1/web_im/send_msg` 线上发送未验证**：本轮严格离线执行，未访问线上凭据、真实 Cookie、真实账号或正式服务器；`createBiliWebImTransport` 已按标准 Web IM 表单接口实现并经 mock `fetchImpl` 覆盖表单编码、鉴权错误、限流、超时与回执查询。
2. **线上完整 `dm.mjs` / `dm-reply.mjs` 不在仓库中**：仓库内无线上 `dm.mjs` / `dm-reply.mjs` 源码；后续在正式环境接入时，应先停用任何让模型手跑 `dm.mjs` 的外部提示词/playbook（例如 `~/.dsh/bili-playbook.md` 中若存在旧条目），确保不与自动投递并行。
3. **非主人（`bili:peer:<mid>`）自动回复默认关闭**：需显式配置 `allowPeerAutoSend: true` 或 `WHALE_BILI_ALLOW_PEER_AUTO_SEND=1` 才会启用；即便启用也保持与主人、QQ 群、QQ 私聊严格隔离。
4. **独立主动分享与评论审核权限未扩大**：未更改评论待审批准接口与主动分享权限。
5. **DSH 宿主实机事件顺序**：离线适配器测试基于 `assistant/message`（含 `step`/`segmentIndex`/`seq`/`interrupted`）、`tool/call`、`tool/result`、`turn/end`（与本地 `deepseek-harness/packages/core/agent-loop` 源码核对一致）；实际部署后仍需以自然私信回合观察 `GET /bridge/channel/bili/status` 计数值与回执晋升情况。

## 撤回到停发模式的步骤

无需修改代码或回滚数据库即可立即停发（停发期间不提示鱼手发）：

1. **网关侧立即停发（首选，零改代码）**：
   - 在网关环境配置中设置 `WHALE_BILI_AUTO_SEND=off`，或在网关 `config.json` 中设置 `behavior.biliDelivery.autoSend: false`，重启网关。
   - 核验 `GET /bridge/channel/bili/status` 返回 `mode: "stopped"`，`/turn-context` 返回 `delivery.enabled: false, mode: "stopped", reason: "AUTO_SEND_DISABLED"`。
2. **插件提示词侧同步标记停发**：
   - 在 `~/.dsh/bili-whale.config.json` 设置 `listen.dmAutoSend: false`，提示词将不再声称“自动投递”，而是明确当前为停发模式（仅保留会话记录，不提示手发）。
3. **如需彻底下线本轮改动**：
   - 在 `feature/r5-bili` 分支执行 `git revert <本分支提交号>`；新增 SQLite 表（`bili_inbound_bindings`、`bili_turn_bindings`、`bili_dm_deliveries`）为纯增量，不影响旧代码读取原有 `messages`、`whale_window_turns` 与 `console_turns`。
4. **停发期间遗留 `unknown` 行处理**：
   - 恢复发送前先执行 `POST /bridge/channel/bili/reconcile` 只读核对历史 `unknown` 行，确认未盲目重发。

## 需要 Codex 接入与合测的事项

1. **与分支 B（`feature/r5-trace`）核对**：`biliDeliveryHooks().recordConfirmed` 与 `recordFailed` 均携带 `traceId`、`chatId` 与唯一 `messageId`（`bili-<msgKey>` 或 `bili-auto-<hash>`），并通过 `control.result` 写入 `replies` 与状态；合测时请核对出站追踪与 `bili_dm_deliveries` 一一对应且无未关联出站。
2. **与分支 C（`feature/r5-memory`）核对**：仅当回执确认（`confirmed`）后才调用 `conversationDay.note(..., true, { ownerQQs, sid, traceId })` 与 `markSeen`；`failed` / `unknown` 均不写入确认记忆，延迟回执通过 `/channel/bili/receipt` 晋升后补写记忆。请合测跨窗口与 QQ 主人私聊可见性及旁人零泄漏。
3. **正式环境部署前检查**：
   - 确认 `~/.dsh/bili-whale.config.json` 中 `self.mid`（机器人账号）与 `owner.mid`（主人账号）已正确填写且非空。
   - 核查服务器 `~/.dsh/bili-playbook.md`（不在本仓库内）中是否仍残留 `dm --msg` / `--go` 回复指引，若有须同步移除。
   - 建议先以 `WHALE_BILI_AUTO_SEND=off` 灰度验证入站绑定与 `delivery` 结构，再切换开启自动投递并观察首个自然回合。
