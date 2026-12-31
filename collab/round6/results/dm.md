# 第六轮交接 · B 站私信（`feature/r6-dm`）

工作区：`code/whale-r6-dm` · 分支：`feature/r6-dm` · 基线：`1098892`。

## 允许写入范围核对

仅修改/新增任务卡允许路径，未改动冻结文件（`modules/bili-adapter/index.mjs`、`modules/platform-core/*`、`bridge/*`、`tools/*` 及既有测试）：

- `modules/bili-adapter/dm/constants.mjs`（新增）：枚举错误码 `DM_CODES`、工具名 `DM_TOOL_NAMES`、会话/发件人/MID/标签校验与会话 ID 规范化（`bili:owner` / `bili:peer:<mid>`）。
- `modules/bili-adapter/dm/store.mjs`（新增）：统一持久化存储契约，提供 `createMemoryDmStore()` 与基于 Node 内置 `node:sqlite` 的 `createSqliteDmStore(dbOrPath)`（跨重启保存游标、入站去重、入站绑定、回合绑定、幂等投递与回执、会话轮换状态及本地历史）。
- `modules/bili-adapter/dm/service.mjs`（新增）：离线可替换服务接口 `createMockDmService()`（显式标记 `transportKind: 'mock'`）、停发服务 `createDisabledDmService()`（`transportKind: 'disabled'`）以及严格的发送/核对回执归一化（零网络、零 shell、零凭据访问）。
- `modules/bili-adapter/dm/inbound.mjs`（新增）：原始 B 站私信规范化、自发回声拦截（`SELF_MESSAGE_IGNORED`）、主人声称失配 fail-closed（`OWNER_MISMATCH`）、嵌入资源抽取（如 BV 视频引用）、canonical `platform-core` v1 `event` 构建（含超长文本安全截断与 64KB 协议上限保护）、以及对齐 QQ `InboundQueue` 的连发合并器 `DmInboundCoalescer`（按 `(conversationId, senderMid)` 隔离合并、撤回缓冲抵消、绝不串人）。
- `modules/bili-adapter/dm/outbound.mjs`（新增）：对齐 QQ 的最终可见正文净化器 `sanitizeDmSegments`（剥离跨分段/嵌套/未闭合 `<内省>` 与全角 `＜内省＞`、`<think>`/`<thinking>`、`<user_message>` 边界泄漏、占位 `...` 与撤回墓碑，保留完整 B 站链接与正常换行，支持注入桥现有净化函数）与宿主事件收集器 `createTurnOutputCollector`（按 `(step, segmentIndex, eventSeq, arrivalIndex)` 重排、事件去重、过滤工具前旁白与 `interrupted`/`aborted`/`error`/`blocked` 回合）。
- `modules/bili-adapter/dm/engine.mjs`（新增）：核心引擎 `createBiliDmEngine`，串联入站接收与批处理（`receiveInbound` / `receiveInboundBatch`）、按会话独立窗口与轮换（`ensureSession` / `rotateSession` / `validateSession`，拒绝子代理与过期旧窗口 `SESSION_STALE`）、不可变回合绑定（`bindTurn`，拦截主动/冷启动与默认关闭非主人自动发 `PEER_AUTO_SEND_DISABLED`）、跨重启幂等自动投递（`deliverTurnReply`，`unknown`/崩溃态先核对禁止盲目重发、手动外发互斥 `PARALLEL_MANUAL_SEND_BLOCKED`、停发开关 `AUTO_SEND_DISABLED`）、单调不可降级回执确认（`confirmReceipt`）、启动对账（`reconcilePending`）、仅输出枚举与计数的日志/状态，以及供 `createBiliAdapter` 注入的严格会话隔离只读视图 `createPluginService()`。
- `modules/bili-adapter/dm/index.mjs`（新增）：导出冻结入口要求的 `install({ register, service })` 及全部模块公开 API。
- `modules/bili-adapter/dm/README.md`（新增）：模块结构、插件工具契约与停发/对账说明。
- `modules/bili-adapter/dm/test/plugin-boundary.test.mjs`（新增）：结合冻结 `createBiliAdapter` + `platform-core` + `platform-v1/host` 的插件边界、按需打开、资源引用隔离、策略复核、服务缺失 fail-closed 与销毁中止测试。
- `modules/bili-adapter/dm/test/dm-engine.test.mjs`（新增）：覆盖 14 字零工具自动投递、链接换行保留、乱序与工具后答复、连发合并与去重、跨人隔离、换窗/过期/子代理/冷启动拦截、净化边界、SQLite 跨重启幂等与对账、并发在途去重、停发模式、日志脱敏与静态安全审计的离线端到端测试。
- `collab/round6/results/dm.md`（新增）：本交接文档。

## 插件契约与 QQ 体验对齐

1. **严格遵守 `modules/bili-adapter/index.mjs` 边界（`dm: { scenes: ['dm'], effects: ['read'] }`）**：
   - `install({ register, service })` 仅注册 4 个只读、无路由参数的工具：`bili.dm_recent`（空参数入口，按约定调用 `service.recent`）、`bili.dm_history`、`bili.dm_status`、`bili.dm_receipt`（前缀 `bili.dm_`，场景 `['dm']`，effect `'read'`）。
   - 不向模型暴露任何发送/命令行工具；模型回复私信与 QQ 一致，只需正常输出可见文本（0 工具调用即可自动送达）。
   - `bili.dm_status` 通过 `ctx.remember` 注册当前会话的 `kind: 'receipt'` 资源引用，`bili.dm_receipt` 仅接受当前回合记住的 `ref`，从协议层杜绝跨人查询回执。
   - 公开导出兼容入口 `normalizeInbound` 与 `createReplyRouter`（支持独立创建或包装现有 `createBiliDmEngine`），保持自动投递、身份校验、篡改拦截与跨重启去重。
2. **体验对齐 QQ**：
   - 同发件人短时连发自动按时间/序号合并；不同发件人、主人与非主人严格分会话独立轮换，绝不串人。
   - 复用同等 `<内省>` 静音退场、`<think>` 与边界清理规则；正常 B 站视频链接与换行完整保留。
   - 仅在回执确认（`confirmed`）后触发一次 `hooks.onConfirmed` 写入记忆/历史；`unknown` 先核对再决定，禁止盲目重发；`confirmed` 终态不可被迟到 `failed` 回执降级。

## 第一轮联合验收返工修复记录

对照 `reports/第六轮九分支联合验收-20261231.md` 第 3 项（`dm · 00c80d3`）完成全部修复：

1. **补齐 `bili.dm_recent` 空参数入口**：注册 `DM_TOOL_NAMES.RECENT = 'bili.dm_recent'`（`params: {}`，`effect: 'read'`，`scenes: ['dm']`），按约定调用 `service.recent({ conversationId, senderId, turnId, scene, signal })`，同时在 `engine.createPluginService()` 与 `createMockDmService()` / `createDisabledDmService()` 中实现 `recent`；放宽对通用测试夹具 `conversation.kind` 的过度约束（改为校验 `ctx.source.platform === 'bili' && ctx.scene === 'dm'`），确保使用普通模拟服务直接加载、打开并空参数执行 `bili.dm_recent` 真实可调用。
2. **补齐 `normalizeInbound` 与 `createReplyRouter` 兼容导出**：在 `inbound.mjs` / `engine.mjs` / `index.mjs` 导出并覆盖可调用测试，验证单条与同人连发归并、混人/自发回声/主人失配 fail-closed、按 `turnId` 自动路由回复、重复路由去重、篡改 `targetMid` 拒绝（`BINDING_MISMATCH`）与未绑定回合拒绝（`BINDING_NOT_FOUND`）。
3. **清理末尾空行与格式检查**：清理 `dm-engine.test.mjs` 及全目录多余空行，通过 `git diff --check 1098892`。

## 离线测试命令与结果

1. 新增 DM 插件与引擎测试 + 冻结协议测试：
   ```text
   node --test modules/bili-adapter/dm/test/plugin-boundary.test.mjs modules/bili-adapter/dm/test/dm-engine.test.mjs modules/platform-core/test/protocol.test.mjs
   ```
   结果：**20/20 pass, 0 fail**（`dm-engine.test.mjs` 10/10、`plugin-boundary.test.mjs` 4/4、`protocol.test.mjs` 6/6）。

2. 既有 B 站传输层离线测试回归：
   ```text
   node --test tools/bili/test/r5-bili-dm-transport.test.mjs
   ```
   结果：**5/5 pass, 0 fail**。

3. 空白与格式检查：
   ```text
   git diff --check 1098892
   ```
   结果：退出码 `0`（无尾随空白或末尾多余空行）。

> 注：本工作区未安装 `bridge/node_modules`（缺少 `ws` 包），故未运行依赖 `ws` 的 `bridge/test/r5-bili-native-dm.test.mjs`；本模块 `modules/bili-adapter/dm/` 仅使用 Node.js 内置模块与 `modules/platform-core`，零第三方依赖。

## 离线验证证据表

> 以下全部使用 `transportKind: 'mock'` 或 `'disabled'` 与抽象标量完成，**不等同于真实 B 站线上发送**。

| 场景 | 传输 | 发送次数 | 回执状态 | 记忆回调次数 | 关键断言 |
| --- | --- | ---: | --- | ---: | --- |
| 14 字 0 工具主人私信 | mock | 1 | confirmed | 1 | 自动投递到 `ownerMid`，零工具调用 |
| 完整链接 + 换行 + 乱序 + 工具后答复 | mock | 1 | confirmed | - | 过滤工具前旁白与重复事件，保留 `?p=2` 与段落换行 |
| 连发合并 + 撤回抵消 + 重复入站 | mock | 0（仅入站） | - | - | 同人合并、跨人隔离、自发回声/主人失配 fail-closed |
| 并发跨人（主人 + Peer A + Peer B） | mock | 3（各 1） | confirmed | - | 严格命中各自 `targetMid` 与独立 `sessionId` |
| 非主人默认关闭 / 冷启动 / 子代理 / 旧窗口 / TTL 过期 | mock | 0 | rejected/disabled | 0 | 全部 fail-closed 拦截 |
| 纯 `<内省>` / 纯 `<think>` / `...` / 撤回墓碑 | mock | 0 | suppressed | 0 | 静默抑制，`<内省>` 内容仅走 `onIntrospect` |
| 超时 `unknown` → 立即核对命中 | mock | 1 | confirmed | 1 | `reconciled: true`，不重发 |
| 超时 `unknown` → 核对未命中 → 重复调用 | mock | 1 | unknown | 0 | 再次触发 `sendCount: 0`，禁止盲目重发 |
| 迟到 `confirmed` 回执晋升 + 迟到 `failed` 尝试降级 | mock | 1 | confirmed | 1 | 晋升后终态单调不可降级 |
| SQLite 跨进程重启（重复入站 + 重复投递 + `reconcilePending`） | mock | 0（重启后） | confirmed | 1（对账晋升） | 幂等键、游标与历史跨重启保留 |
| 并发在途重复触发 + 外部手动发送互斥 | mock | 1 / 0 | in_flight / blocked | 1 / 0 | 无双发，`PARALLEL_MANUAL_SEND_BLOCKED` |
| 停发模式（`autoSend: false` / `createDisabledDmService`） | disabled | 0 | stopped | 0 | `AUTO_SEND_DISABLED`，无手发命令提示 |

## 未覆盖项与合入待办

1. **真实 B 站线上收发未验证**：本轮严格离线开发，未读取凭据或调用真实 B 站接口。上线合入时由外部宿主把 `tools/bili/lib/dm-transport.mjs#createBiliWebImTransport`（或新平台传输层）注入 `createBiliDmEngine({ service })`，严禁将 `mock` 结果视为真实送达。
2. **宿主与桥侧接线**：本任务卡只允许写 `modules/bili-adapter/dm/`，未改动 `bridge/` 或 `tools/bili/`。合并阶段由 Codex 负责将 `createBiliDmEngine` / `install` 接入新的 `platform-v1` 宿主和桥侧跨渠道记忆（`hooks.onConfirmed` 接 `conversationDay.note` + `markSeen`，`hooks.sanitizers` 可直接注入桥的 `cleanOutboundMessage` / `stripIntrospect` / `sanitizeOutboundLeak`）。
3. **跨组接口对接说明**：
   - **与 `core` / `registry` 组**：`install({ register, service })` 仅依赖冻结的 `modules/bili-adapter/index.mjs`、`modules/platform-core/index.mjs` 与 `protocol.mjs`。若 `core` / `registry` 扩展了 `event` 或 `resource` 字段（且保持向后兼容 v1），`inbound.mjs` / `index.mjs` 无需改公开签名即可复用。
   - **与 `browse` 组**：`bili.dm_history` 与入站事件会自动把 DM 中出现的 `BV...` 抽成 `platform: 'bili', kind: 'video', id: 'video:BV...'` 的 `resource` 并注册到回合 `refs`，方便后续跨场景或同场景扩展对接。
   - **与 `qa` 组**：可直接导入 `modules/bili-adapter/dm/index.mjs` 的 `install`、`createBiliDmEngine`、`createMockDmService`、`createDisabledDmService`、`createSqliteDmStore`，与冻结 `createBiliAdapter` 联调离线全链路。
