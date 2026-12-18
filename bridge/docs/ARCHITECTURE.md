# whale-gateway 架构与迁移方案

> 定位：面向 **OneBot v11** 生态的通用增强网关（桥），与下游 Bot 框架（`dsh-onebot-qq` / NoneBot / Koishi / AstrBot）彻底解耦；同时为 DeepSeek Harness（DSH）生态提供标准 HTTP 旁路接口，实现零修改原版插件、上下文增量直读、记忆归纳联动、全链路日志与高容错运行。

---

## 一、生态定位与职责边界

```
QQ 协议端 (SnowLuma / NapCat / Lagrange)
        │  标准 OneBot v11 WS
        ▼
  whale-gateway（开源通用桥）
   ├─ 入站预处理：白名单 / 去重 / 屏蔽 / 状态机 / 复读 / 防探测 / 触发 / 连发合并
   ├─ 持久化库 (node:sqlite WAL)：全量洁净消息、游标、群态、回合标注
   ├─ 出站拦截：过滤桥自身 echo、拦截泄露边界 (<user_message>)
   └─ 本地 HTTP API：turn-context / history / export / status / logs
        │  标准 OneBot v11 WS（仅放行需响应事件，不夹带私有 WS 字段）
        ▼
  下游 Bot（以原版 dsh-onebot-qq 为例，零源码修改）
        │
        └─ DSH 侧读桥插件（agent/pre-step Hook）
             └─ HTTP GET /bridge/turn-context → 注入 <user_message> 之外的增量上下文与标注
```

### 核心设计原则
1. **标准协议隔离**：桥与上下游 WS 之间只传输标准 OneBot v11 数据帧，不强塞私有 WS 字段，保证下游插件任意升级都不会破坏兼容性。
2. **单层单一控制点**：入站触发、白名单、唤醒词、连发合并全部收口在桥；下游 `dsh-onebot-qq` 保持零修改，并在配置中关闭对应重复开关，杜绝双重触发和双重注入。
3. **直读旁路 + Fail-Open**：模型每回合通过轻量插件在 `agent/pre-step` 查询桥 HTTP 接口（短超时），桥不可达时静默放行，不阻塞主对话链路。
4. **配置泛化**：所有个人/实例参数（`botQQ`、`adminUsers`、`groups`、唤醒词表、昵称屏蔽规则、指令前缀与动词别名、诱饵策略、日志保留天数、账本路径适配器）全部外置至 `config.json`。

---

## 二、功能迁移与权限划分

### 1. 迁入 `whale-gateway` 的能力（完全脱离 DSH 运行）

| 模块 | 逻辑说明 | 配置/持久化 |
|---|---|---|
| 群准入与防回环 | 群白名单放行、私聊按配置放行、强制忽略 `botQQ` 自身消息 | `behavior.groups` / `botQQ` |
| `(chatId, messageId)` 去重 | 有界 LRU 滑窗，拦截协议端重连重放 | `dedupWindowSeconds` / `dedupMaxEntries` |
| 屏蔽词与屏蔽号 | 命中 `wakeSkipUserIds` 或 `wakeSkipNickPatterns` 时正常落库、不触发唤醒 | `trigger.wakeSkip*` |
| 群回复状态机 | `潜水`（仅落库与口令）/ `巡游`（全开）/ `漂流`（关关键词）/ `鲸栈游`（切换随机插话） | SQLite `group_state` 持久化（重启不丢） |
| 网关直回口令 | prefix + 动词（支持私聊全局下发、支持动词后带尾词、非管理员固定提示）；`声呐` 聚合上下游健康度与只读账本 | `commands` + `adapters.tokenUsage` |
| `换气`（重置会话） | 桥先回执提示、将本群增量游标重置到最近窗口，再改写为标准 `/new` 透传下游 | `commands` |
| 触发判定 | `@bot`、`@all`、引用核验（带 LRU 缓存的 `get_msg` 或直接 `replyCountsAsMention`）、关键词包含匹配、指定管理 ID 文本唤醒、`randomPoke`（可配概率与冷却） | `trigger.*` |
| 群复读机 | 纯短文本、30s 内不同成员连发、15s 冷却、10min 同句屏蔽、`潜水` 状态禁复读；桥直接调上游回复并记入上下文表 | `repeatEcho.*` |
| 防炸鱼诱饵 | 非管理员在群内发送 `/` 或 `#` 开头命令且未 `@` 时触发冷却保护：支持 `gateway_reply`（0 Token 固定/随机反问）、`silent` 或 `rewrite`（安全文本交模型） | `probeBait.*` |
| 入站连发合并 | 仅唤醒消息启动/延长倒计时（如 8s / +3s / 15s / 30s）；普通群消息不启动计时但可搭车；flush 时按发送者拆分合并，斜杠命令直通 | `inboundQueue.*` |
| 出站兜底清洗 | 下游发往上游的文本在桥层再扫一次残留 `<user_message>` 边界泄露 | `outbound.stripBoundaryLeakage` |

### 2. DSH 下游配置对齐（`cordis.patch.yml` / 插件侧）

- `dsh-onebot-qq`（保持原版，不做任何代码修改）：
  - `requireMention: false`（准入与唤醒全权由桥过滤后放行）
  - `wakeNamesAdmin: []`、`wakeNamesMember: []`
  - `replyCountsAsMention: false`、`atAllCountsAsMention: false`
  - `inboxQueueEnabled: false`（关闭内置连发合并，避免二次延迟）
  - 保留给原版插件的宿主能力：会话生命周期、`/new /compact /model /stop /plan /permission /session /silent /ocr /goal`、媒体下载压缩/STT/GIF 分帧、t2i 长文卡片、`qq_*` 工具、`ask_user_question`、成员工具权限分档。
- DSH 读桥插件（挂载于自定义插件 `dsh-whale-memory` 或独立 `dsh-bridge-context`）：
  - 在 `agent/pre-step` 中解析当前 `sessionId`（如 `onebot-group-<gid>`）及最近 `<user_message mid="...">`；
  - 请求桥 `GET /bridge/turn-context?chatId=...&mid=...`，将**增量上下文**与**特殊标注**作为独立 `runtime-context` 消息注入（位于 `<user_message>` 之外，不污染图记忆召回词，不修改 System Prompt 以保护 KV 缓存）；
  - 将原改动中属于提示词层面的规范（如 `[随机插话·未@我]` 行为规则、`bili-card` 调用口径、查梗顺序）收口到 `persona-card.md` 或读桥插件的静态 Prompt 段。
- 原插件中无法仅靠外部网关实现的纯内部渲染能力：
  - `t2i` 深色主题/背景图、字体墨迹阈值调优、`gif-sheet` 长动图多组四格拆分（在 `dsh-onebot-qq` 保持现有版本不覆盖时继续生效；若未来升级回纯上游原版，需等上游合并或单独通过宿主层扩展实现）。

---

## 三、上下文落库、标注与直读机制（省 Token 核心）

### 1. SQLite 数据模型（`data/gateway.db`，Node 内置 `node:sqlite`，WAL 模式）

1. **`messages`（群/私聊洁净流水表）**：
   - `seq INTEGER PRIMARY KEY AUTOINCREMENT`
   - `chat_type TEXT` (`group` | `private`)
   - `chat_id TEXT`、`user_id TEXT`、`nick TEXT`（单行净化，防名片注入）
   - `is_admin INTEGER`、`is_bot INTEGER`、`triggered INTEGER`
   - `message_id TEXT`、`ts INTEGER`、`text_summary TEXT`（媒体简化为 `[图片]`/`[语音]`/`[回复@xxx]`，超长截断）
   - 唯一索引 `UNIQUE(chat_id, message_id)`（兼容协议重放去重）
   - 定时修剪：按群保留最近 N 条（默认 1000 条）或 M 天内记录
2. **`group_state`（群运行态与游标表）**：
   - `chat_id TEXT PRIMARY KEY`
   - `mode_json TEXT`（`{ at, keyword, random }`）
   - `last_injected_seq INTEGER`（最近一次已被下游对话消费的 `seq`）
   - `updated_at INTEGER`
3. **`turn_annotations`（回合特殊标注暂存表）**：
   - `(chat_id, message_id)` → `{ flags: string[], triggerReason, baitNotice?, mergedCount, expiresAt }`
   - 由桥在放行触发消息时写入，供模型回合直读后即时消费（带 TTL 自动过期清理）。

### 2. 增量直读与游标推进流程

1. **普通群聊流经桥**：只写 `messages` 表，不推给下游（0 下游开销、0 LLM Token）。
2. **触发消息流经桥**：写入 `messages`（`triggered=1`），在 `turn_annotations` 标注特殊状态（如 `随机插话·未@我`、`关键词唤醒`、`含管理员ID唤醒`、`已合并N条连发`、`防探测反问`），通过 WS 推给下游。
3. **DSH `agent/pre-step` 直读桥**：
   - 请求 `GET /bridge/turn-context?chatId=<chatId>&mid=<mid>`；
   - 桥返回：
     - `annotations`：本条特殊标注提示；
     - `deltaMessages`：`seq > last_injected_seq` 且 `< current_seq` 的增量记录（上限默认 15 条；若连续对话中间无他人插话则为空，额外 Token = **0**；刚 `/new` 或换气时回补最近 `bootstrapCount` 条）；
     - `nextSeq`：本轮覆盖到的最新 `seq`。
   - 读桥插件确认拼装注入后，调用 `POST /bridge/turn-ack`（或由桥在收到下游出站回复后自动推进，取二者结合防丢）更新 `last_injected_seq`。
4. **按需回溯历史**：模型需要查更早聊天记录时，直接读 `GET /bridge/history?chatId=...&limit=30&beforeSeq=...`，平时不产生任何 tool-call 往返成本。

---

## 四、记忆系统归纳联动方案

### 1. 现状痛点
- 现有 `scan.py` + `memory_graph.py flush` 每 6 小时解压所有 `onebot-*.zstd` 会话日志：
  1. 只能扫到触发过机器人的回合，漏掉大量未 `@` 机器人的群聊见闻/梗（影响 `FLUSH_SYS` 二档见闻归纳）；
  2. 需要用正则从 `<user_message>` 与前缀格式中剥离发言者归属，极易受上游消息格式变更或历史注入块污染；
  3. 重复解压大体积 `.zstd` 会话文件增加内存与 CPU 峰值。
- 现有 `learn-expressions.mjs` 同样依赖解压群聊 `.zstd` 提取说话习惯。

### 2. 桥联动设计
- **桥提供增量导出接口**：
  - `GET /bridge/export?sinceSeq=<seq>&limit=200&excludeBot=1`
  - 返回结构化洁净记录：`{ seq, ts, chatType, chatId, userId, nick, isAdmin, triggered, text }`，彻底剥离 `<user_message>`、历史注入块和系统提示词。
- **记忆归纳脚本（`scan.py`）改造**：
  - 对 `onebot-*` 流量优先从 `/bridge/export` 按 `bridgeSeq` 增量拉取（`scan-state.json` 持久化游标）；
  - 隐私边界由桥字段硬保障：`chatType === 'private'` 仅接收 `isAdmin === true` 的消息，`chatType === 'group'` 带真实 `nick(userId)` 与 `chatId` 送入 `memory_graph.capture()` 信号筛选与去重队列，再由 `flush()` 批处理抽取实体/三元组；
  - 降级兜底：桥不可达时跳过本轮或回退现有逻辑，保留 `mem_backup / mem_ledger / mem_health` 独立闭环。
- **表达学习脚本（`learn-expressions.mjs`）联动**：
  - 改为直接请求 `/bridge/export` 读取近 N 天非机器人纯文本发言，不再扫描解压 `session.v4.jsonl.zstd`。

---

## 五、完整日志与容错机制

### 1. 双轨日志系统（`logs/`）
1. **运行日志 `logs/gateway-YYYY-MM-DD.log`**：
   - 分级输出（`debug | info | warn | error`），同时输出控制台（供 systemd/journald 采集）与按天滚动日志文件，支持按保留天数自动清理；
   - 覆盖上下游 WS 建连/断开/重连退避、心跳超时、HTTP 请求耗时、SQLite 异常、动作超时、未捕获异常栈。
2. **审计日志 `logs/audit-YYYY-MM-DD.jsonl`**：
   - 逐条记录每条入站/出站事件的全链路决策：
     `{ ts, traceId, chatId, msgId, uid, event, action, dropReason, triggerReason, annotations, deltaCount, queueWaitMs, latencyMs }`
   - 排查"为什么没回复/为什么误触/注入了什么上下文"只需按 `msgId` 或 `chatId` grep 或访问 `GET /bridge/logs?type=audit&chatId=...&lines=50`。

### 2. 容错机制清单
1. **自身 `echo` 回包隔离**：桥主动发送的 OneBot API 请求统一携带前缀 `echo: "wg:<uuid>"`，上游返回对应回包在桥内直接消费 Promise，禁止广播到下游。
2. **主从下游隔离**：同一时刻仅允许 1 个 `primary` 下游接收可触发消息与转发上行动作；新 `primary` 接入顶掉僵尸旧连接；额外调试连接需带 `?role=tap` 只读旁听，防止多实例双回复。
3. **心跳看门狗与指数退避重连**：监测 `lastUpstreamFrameAt`（含心跳元事件），超时（默认 45s）主动重建连接；重连退避 `2s → 4s → 8s → 30s` + 随机抖动。
4. **下游断线空窗保护**：`primary` 离线期间，桥保持在线（正常写库、响应群口令与复读）；对期间进来的触发消息做有界短时缓冲（默认最多每群 3 条、TTL 60s），下游恢复后补发，超时可选回一句简短离线提示后丢弃，避免重连后历史消息雪崩。
5. **资源上限与原子性**：SQLite 开启 WAL + 定期修剪；所有内存缓存（`get_msg` 作者缓存、去重表、复读历史）均采用有界 LRU 上限；配置 systemd `MemoryMax=150M`；出事时 `cordis.patch.yml` 将 `url` 从 `3010` 改回 `3001` 即可秒级旁路直连。

---

## 六、现网其他自写功能清单（统筹去留与联动）

| 类别 | 组件 / 位置 | 当前作用 | 与桥的关系 |
|---|---|---|---|
| 群信息同步 | `dsh-whale-groups` + `whale-groups-refresh.mjs` | 每 6h 拉取全群成员写 `whale-groups.md` 供认人 | 独立运行；桥可复用其缓存或只管实时消息 |
| 记忆系统 | `dsh-whale-memory` + `memory_graph.py` + `scan.py` + `starmap-export.py` + `memory/tools/*` | 人格注入、HippoRAG 召回、6h 归纳、星图、账本/备份/体检 | **核心联动**：`dsh-whale-memory` 读桥上下文；`scan.py` 读桥导出流水 |
| 表达学习 | `scripts/learn-expressions.mjs` | 从群聊提炼说话风格写 `expression-notes.md` | **建议联动**：改为直读桥 `/bridge/export` |
| B站生态 | `dsh-bili-whale` + `scripts/bili-card.mjs` | B站自动巡站/夜间生物钟/日记；视频转 QQ 签名卡片 | 独立运行（`bili-card` 直调协议端 HTTP API） |
| 自主空间 | `dsh-whale-qzone` + `qzone.mjs` | 每日时间窗随机唤醒发 QQ 空间 | 独立运行 |
| 辅助思考/记忆工具 | `dream.mjs` / `retro.mjs` / `impress.mjs` / `mem.mjs` / `store.mjs` / `summarize-sessions.mjs` | 做梦写私密日记、复盘与印象本检索、记忆版本管理、操作日志抽取 | 独立工具，保持现状 |
| 定时与全图视野 | `inventory.mjs` + `scripts/whale-schedule.mjs` + `scan-map.mjs` | 资产清单与每日 06:10 体检推送、定时任务看门狗 | 上线后需将桥登记进 `inventory.mjs` |
| 媒体与扩展插件 | `gen-image.mjs` / `draw.mjs` / `prompt-forge.mjs` / `sticker-search.mjs` / `see.mjs` / `tts.mjs` / `vision-router.mjs` / `dsh-memewiki` / `dsh-forced-map` / `dsh-chinese-thinking-mode` / `auth-gateway.mjs` | 生图/看图/配音/梗百科(已禁用)/全图注入(未挂)/思考模式(已禁用)/Web 鉴权 | 与桥解耦，保持原样 |
