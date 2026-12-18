# 迁移与优化映射表（分节补全）

## 目录与摘要
1. **桥接层映射（`whale-gateway`）**：原 `dsh-onebot-qq` 补丁逐项迁入桥的位置、接口与开关对照。
2. **DSH 读桥联动**：`dsh-onebot-qq` 原版配置、读桥插件与 Prompt 收口映射。
3. **全局视野瘦身**：`inventory.mjs` 与 `scan-map.mjs` 去重与产物精简方案。
4. **记忆系统联动与瘦身**：`scan.py` / `learn-expressions.mjs` 改读桥、`recall` 去 API 化与星图降频。
5. **灰度验证与回退**：`--dry` 旁听验证、切流步骤、清单登记与旁路回退。

---

## 第 1 节 · 桥接层映射（`whale-gateway`）

| 原补丁位置（`dsh-onebot-qq`） | 迁移后位置（`whale-gateway`） | 行为与配置对应 |
|---|---|---|
| `inbound.js:152-166` 群/私聊准入 | `src/bridge.mjs`（策略门） | `behavior.groups` / `privatePolicy` / `allowPrivateUsers`，非目标群直接 `audit` 丢弃 |
| `inbound.js:146,522` 防自回环与 `(chatId, mid)` 去重 | `src/bridge.mjs` (`isDuplicate`) + `src/storage.mjs` | 忽略 `botQQ`；LRU 滑窗（`dedupWindowSeconds`）+ SQLite 唯一索引双保险 |
| `inbound.js:171-211` 群复读机 + 10 分钟屏蔽 | `src/filters.mjs` (`RepeatDetector`) + `src/bridge.mjs` | 纯短文本 30s 双人触发、15s 冷却、10m 同句屏蔽、潜水禁复读；桥直回上游并记入库 |
| `inbound.js:215-269` / `cq.js:123` `@`·引用·唤醒词包含·鱼鲸屏蔽 | `src/filters.mjs` (`evaluateTrigger`) | `trigger.*`（支持 `includes`/`startsWith`、`wakeSkipUserIds`、`wakeSkipNickPatterns`、可选 `get_msg` 引用校验） |
| `inbound.js:271-275` 管理员含指定 QQ 唤醒 | `src/filters.mjs` (`evaluateTrigger`) | `trigger.adminMentionIds` 数字边界正则匹配，漂流/潜水关闭时不触发 |
| `inbound.js:24-49,301-313` 随机插话（3% / 5min） | `src/bridge.mjs` + `src/filters.mjs` | `trigger.randomPoke.{enabled,rate,cooldownMs}`，标注 `random_poke` 供下游读桥注入 |
| `inbound.js:276-300` 炸鱼诱饵 | `src/filters.mjs` (`checkProbeBait`) + `src/bridge.mjs` | `probeBait.mode` 支持 `gateway_reply`（0 Token 固定反问）/ `drop` / `rewrite` |
| `inbound-queue.js:28-186` + `bridge.js:437` 连发合并 | `src/queue.mjs` (`InboundQueue`) | 仅触发消息推倒计时（`8s/+3s/15s/30s`），flush 按发送者拆批合并，管理员 `/` 命令直通 |
| `commands.js:36,136-147,217-340` `鲸` 口令与 `声呐` | `src/filters.mjs` (`parseCommand`) + `src/bridge.mjs` | 认 `鲸 潜水卧槽` 与别名，支持私聊全局下发；`声呐` 查上下游与 `tokenUsageDir`；`换气` 重置游标并转 `/new` |
| `bridge.js:105-107,297,954-997` + `registry.js:35` 群开关持久化 | `src/storage.mjs` (`group_state`) | SQLite WAL 持久化（全局默认 + 单群覆盖 + 增量游标分离），重启不丢状态 |
| `inbound.js:442-473` 每次群触发拉 20 条历史 | `src/storage.mjs` (`getTurnContext`) + HTTP `/bridge/*` | 全量洁净入库 + 按群游标增量直读（仅推未读 `limit` 条），无插话额外 Token=0 |
| `outbound.js:236-275,314-318` 边界泄露兜底 | `src/filters.mjs` (`stripBoundaryLeakage`) + `src/bridge.mjs` | `behavior.outbound.stripBoundaryLeakage` 清洗下游出站文本中的 `<user_message>` 残留 |
| 新增基础设施（原分散或缺失） | `src/logger.mjs` + `src/bridge.mjs` | `gateway-*.log` + `audit-*.jsonl` 双轨日志、`wg:` echo 隔离、主从下游、心跳看门狗与断线缓冲 |

---

## 第 2 节 · DSH 读桥联动（`dsh-onebot-qq` 零修改）

### 2.1 下游 `cordis.patch.yml` 对齐项（`dsh-onebot` 段）

| 配置键 | 原值 | 迁移后值 | 原因（防双重触发/双重排队） |
|---|---|---|---|
| `url` | `ws://127.0.0.1:3001` | `ws://127.0.0.1:3010/onebot/v11/ws` | 流量接入 `whale-gateway` |
| `requireMention` | `true`（默认） | `false` | 准入/随机插话/包含唤醒词已由桥过滤放行 |
| `wakeNamesAdmin` / `wakeNamesMember` | `["鲸", "鲸栈"]` | `[]` | 唤醒词含鱼鲸屏蔽全权交桥处理 |
| `replyCountsAsMention` / `atAllCountsAsMention` | `true` | `false` | 引用/全体触发由桥统一判定 |
| `inboxQueueEnabled` | `true` | `false` | `8s/+3s/15s/30s` 按人合并迁入桥 |

### 2.2 `dsh-bridge-context` 读桥适配器（`adapters/dsh-bridge-context/index.js`）

| 机制 | 实现位置 | 注入通道与防污染原理 |
|---|---|---|
| 会话识别与 `mid` 提取 | `parseChatIdFromSessionId` / `extractMid` | 兼容 `/new` 后带 `-xxxx` 后缀的 `onebot-group-<id>-*`；从 `<user_message mid="...">` 提取精确 `mid` |
| 增量上下文直读（Step 0） | `agent/pre-step` Hook | 仅当 `decision.messages` 含新 `<user_message>` 时请求 `GET /bridge/turn-context?consume=1`（300ms 超时 Fail-Open） |
| 增量流水注入 | 插入在 `<user_message>` 之前 | `source: { kind: 'plugin:dsh-bridge-context' }` 独立消息，**在 `<user_message>` 外部**，不污染记忆召回、不重放重复历史 |
| 回合特殊标注注入 | `scoped.context({ name: 'bridge:turn-annotation' })` | 经 `runtimeContext.project` 进入 `<system-reminder>`（保 System Prompt KV 缓存，随回合刷新不膨胀会话日志） |
| QQ 通道附加规范 | `systemPrompt.section` (`extraGuidance`) | 将随机插话等通道级静态规范外置注入，升级原版不丢失 |

### 2.3 留给原版 `dsh-onebot-qq` 的能力边界
- **无损保留**：会话生命周期、`chat-sessions.json`、`/new /model /stop /steer /plan /permission /session /silent /ocr /goal`、媒体下载压缩/STT、`qq_*` 工具、`ask_user_question`、成员权限分档。
- **内部渲染项说明**：`t2i` 深色主题/背景图、`fonts.js` 墨迹阈值 `300`、`gif-sheet.js` 多组四格拆分属于 `dsh-onebot-qq` 内部绘图管线；不还原现有 `dsh-onebot-qq` 源码则继续保留，还原为纯原版后将随原版默认样式。

---

## 第 3 节 · 全局视野瘦身（`inventory.mjs` 与冗余清理）

### 3.1 下线重复子系统（消除双轨冲突）

| 现网项 | 问题 | 瘦身处理 |
|---|---|---|
| `crontab: 0 * * * * node scan-map.mjs` | 每小时重复全盘扫脚本，与 `inventory.mjs` 并行且含未安装规划项 | 从 crontab 移除该定时任务，脚本移入归档 |
| `map.md` / `map-index.json` | 机器生成的第二份非权威索引，易误导模型 | 移除文件并从 `全图视野-规范.md` 删去引用 |
| `/root/.dsh/plugins/dsh-forced-map` | 依赖 `map.md` 的僵尸插件（当前未在 `cordis.patch.yml` 挂载） | 移入归档目录，保持插件目录整洁 |

### 3.2 `inventory.mjs` 精简映射（保持 `q / sql / check / discover / add / set / rm / stamp` 全命令兼容）

| 模块/产物 | 现状臃肿点 | 优化后做法 |
|---|---|---|
| ASCII 流程图 `flowText` + `wrapDisplay`（L90-117, L416-422） | 每次 `render()` 硬拼 62 列框线图写入 `全图视野.md` | 移除 `flowText`（已有 `q` / `sql "SELECT * FROM v_deps"` 可查依赖） |
| 冗余输出 `全图视野-索引.md` & `inventory-check.json` | 与 `全图视野.md` / `inventory-check.md` 完全重复 | 停止生成这两份重复文件，同步移除 `stale-artifact` 对索引文件的校验 |
| `bak/inventory/` 备份数（L172） | 每次写命令保留 30 份历史真源 | 降为保留最近 **10 份** |
| `check()` 强制 `render()`（L630） | 每天巡检即使真源未改也全量删库重建 `inventory.db` | 仅向 `inventory.db` 追加 `verifications` 核验记录，真源 `mtime` 未变不重建全库与 `全图视野.md` |
| 资产增量登记（切流时执行） | 桥上线后若不登记会触发 `undeclared-unit/port` 告警 | 用 `inventory.mjs add` 登记 `whale-gateway`（`:3010`、`local`、`systemd`）并将清理掉的旧项标为 `removed` 后跑 `check` |

---

## 第 4 节 · 记忆系统联动与瘦身

### 4.1 `dsh-whale-memory` 读桥与召回修复

| 文件/位置 | 现状问题 | 优化后做法 |
|---|---|---|
| `dsh-whale-memory/index.js:97-102` | `recallMessage` 使用 `source.kind='runtime-context'`，在 `dsh-agent-loop` L873 会被替换吞掉 | 改为经 `agent.ctx.systemPrompt.context({ name: 'whale:memory-recall', order: 905 })` 注入 `<system-reminder>` |
| `dsh-whale-memory/index.js:40-41,115-131` | 每步同步 `appendFileSync` 写 `recall-debug.log`（已达 2.8MB+） | 移除热路径同步调试写盘，仅保留 `ctx.logger?.info` 精简日志 |
| `dsh-whale-memory/index.js:58-63` | 提取当前句时需跳过增量上下文消息 | 在 `lastUserText` 跳过列表补充 `m.source?.kind === 'plugin:dsh-bridge-context'` |

### 4.2 记忆归纳（`scan.py` + `memory_graph.py`）与表达学习联动

| 组件 | 现状臃肿与缺陷 | 优化后做法 |
|---|---|---|
| `memory/scan.py` | 每 6h `zstd -dc` 解压全量 `onebot-*.zstd`；漏采未 `@` 机器人的群聊见闻；依赖前缀正则易破 | 改为按 `bridgeSeq` 增量请求 `GET /bridge/export` 拉洁净记录；私聊硬锁定只收 `isAdmin`；群聊带真实 `nick(userId)` 进信号筛选队列 |
| `scripts/learn-expressions.mjs` | 同样暴力解压全量群 `.zstd` 提取说话习惯 | 改为直读 `/bridge/export` 近 N 天非机器人群聊纯文本 |
| `memory_graph.py` (`recall` / `link_query`) | 每次 `recall()` 暗调一次 `deepseek-chat` API（费 Token + 90s 超时风险） | 默认纯本地实体/别名/`ABSTRACT_TOPICS` 匹配（0 API 调用、毫秒级），保留 `--llm-link` 按需启用 |
| `memory_graph.py` (`match_nodes` / `extract`) | 混用 `retired=0` 与 `is_active=1`；偏好分支 L387 漏过滤 `privacy=0` | 统一有效状态过滤条件并补齐 `AND privacy=0` |
| `crontab` `starmap-export.py` | 每 5 分钟全库建图导出一次（288 次/天，空转） | 停掉 5 分钟 cron，改为仅在 `memory_graph.py flush` 有新增/更新后触发一次 |

### 4.3 僵尸文件归档与保留边界
- **移入归档（`/root/bak-1129/retired-memory/`）**：未被插件加载的 `whale-memory.md` 及配套 `mem.mjs`、`store.mjs`、`seed-store.mjs`、`check-basuo.mjs`。
- **原样保留**：`persona-card.md`、`memory/tools/{mem_backup.py, mem_ledger.py, mem_health.py}` 每日 04:20 保险链、`dream.mjs` / `retro.mjs` / `impress.mjs` 及对应日记/复盘/印象本。

---

## 第 5 节 · 灰度验证与回退

### 5.1 阶段一：服务端 `--dry` 旁听实测（零影响现网，不重启 `dsh-web`）
1. 本地打包上传 `whale-gateway`（排除 `node_modules` / `data` / `logs`）至服务器 `/root/whale-gateway`，执行 `npm ci --omit=dev`（或 `npm install --omit=dev`）。
2. 按现网群列表与屏蔽号生成 `/root/whale-gateway/config.json`（`chmod 600`，`dryRun: true`）。
3. 挂起 `--dry` 进程直连 `ws://127.0.0.1:3001`：
   - 核对 `logs/gateway-*.log` 与 `logs/audit-*.jsonl`；
   - 访问 `http://127.0.0.1:3010/bridge/status`、`turn-context`、`export` 验证入库、复读判定、`鲸` 口令与增量游标；
   - 确认常驻内存（RSS）稳定在 `< 80 MB`。

### 5.2 阶段二：一次性切流、瘦身与清单对齐（只重启 1 次 `dsh-web`）
1. 将 `/root/whale-gateway/config.json` 的 `dryRun` 改为 `false`，配置 `systemd` 托管（`whale-gateway.service`，`MemoryMax=150M`，`Restart=always`）并启动。
2. 还原干净原版 `dsh-onebot-qq`（已提前备份在 `/root/bak-1129/dsh-onebot-qq-patched.tar.gz`），避免与桥双重注入/触发。
3. 同步更新本地改造后的：
   - `dsh-bridge-context`（挂入 `cordis.patch.yml`）
   - `dsh-whale-memory`（`systemPrompt.context` 注入修复 + 停写 `recall-debug.log`）
   - `memory_graph.py` / `scan.py` / `learn-expressions.mjs` / 精简版 `inventory.mjs`
   - 归档 `scan-map.mjs`、`dsh-forced-map`、`whale-memory.md` 等僵尸文件至 `/root/bak-1129/`，精简 `crontab`。
4. 更新 `cordis.patch.yml`（`url: ws://127.0.0.1:3010/onebot/v11/ws` 并关闭插件重复开关），经用户确认后执行 `systemctl restart dsh-web`。
5. 同轮执行 `node ~/.dsh/inventory.mjs rules` → `add`/`set` 登记 `whale-gateway` 并清理下线项 → `node ~/.dsh/inventory.mjs check` 确认零新增 ERROR。

### 5.3 回退方案（1 分钟旁路恢复）
- **仅旁路网关（最快）**：修改 `cordis.patch.yml` 的 `dsh-onebot.url` 改回 `ws://127.0.0.1:3001` 并恢复 `requireMention: true` / `wakeNames*` / `inboxQueueEnabled: true`，重启 `dsh-web` 即绕开桥直连 SnowLuma。
- **全量回退至 11-29 改前状态**：从 `/root/bak-1129/` 解压恢复 `dsh-onebot-qq-patched.tar.gz`、`dsh-core-snapshot.tar.gz` 与 `crontab.txt`，停止 `whale-gateway.service` 并重启 `dsh-web`。




