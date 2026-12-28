# whale-gateway

**OneBot v11** 协议生态通用增强网关（桥）：站在协议实现端（SnowLuma / NapCat / Lagrange / LLOneBot）和下游 Bot（`dsh-onebot-qq` / NoneBot / Koishi / AstrBot）之间，将入站控制、唤醒门控、增量上下文、群状态机、复读、防探测、日志审计全部收口在网关层，使下游 Bot 插件保持**原版零修改**。

架构与设计细节见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)，部署速查见 [`服务简介.md`](./服务简介.md)。

---

## 核心特性

- **标准 OneBot v11 透传**：上下游 WebSocket 只传标准 OneBot v11 帧，不修改原版 Bot 插件源码，升级零冲突。
- **内置 SQLite（`node:sqlite` WAL）上下文与游标**：自动记录白名单群与私聊的洁净文本，按群维护增量游标，只推未读增量上下文与特殊标注，大幅压缩重复 Token。
- **大小模型分工与辅助模型统一入口（`small-llm.mjs`）**：所有最终可见回复均由核心模型生成；无状态辅助小模型仅用于情绪判定（`mood_judge`）、日摘整理（`day_digest`）与群旁听门控（`wake_gate`），受分项日限、`maxTokens` 封顶及熔断保护，统计可通过 `/bridge/status` 与 `/bridge/wake-stats` 查询。
- **分层唤醒管道（`wake-pipeline.mjs`）**：
  - L1（私聊、`@`、引用本机、指令、管理员 ID 点名）零延迟直通核心模型。
  - L2（正文关键词）直通核心模型，可选异步 `shadow` 旁路评估。
  - L3（旁听）支持旧规则兼容与 Mode A 群短窗合批小模型评分（0–10 无偏评分 + 主人/关注话题 + 情绪/30K 冷却调制），当前线上默认 `shadow: true` 观测。
  - 昵称匹配仅将随机插话概率减半，正文关键词不受昵称拦截。
- **HTTP 旁路与工作台（`http-routes.mjs`）**：同端口提供 `/bridge/turn-context`、`/bridge/turn-ack`、`/bridge/history`、`/bridge/export`、`/bridge/status`、`/bridge/wake-stats`、`/bridge/budget-summary`（兼容 `WHALE_JUDGE_BUDGET_DB`）、`/bridge/logs` 及 `/bridge/console`（工作台与 `/bridge/galaxy` 星图）。`/bridge/model-route` 仅返回显式配置，不再自动切模型。
- **完整入站预处理**：群白名单、`(chatId, message_id)` 去重、配置账号屏蔽、引用与合并转发展开、`[头衔]昵称(QQ)` 格式统一、3 人复读阈值、防探测诱饵、连发防抖按人拆分合并（保留直接点名优先级），以及 `下线/上线/免打扰/插话/重置/状态/全权/收权` 持久化指令。
- **跨渠道当日记忆、情绪与基础工具（`shared-utils.mjs`）**：统一 04:00 CST 逻辑日、00:00 CST 自然日与命令判定；`ConversationDay` 共享主人 QQ 私聊与 B 站私信的当日记忆并隔离群/陌生人；内置量化情绪状态机（`mood.mjs`）。
- **容错与双轨日志**：桥内部 `echo` 隔离、唯一主下游 + 只读 `tap` 旁路、心跳看门狗与指数退避重连、下游断线短时缓冲、出站 `<user_message>` 边界清洗、`logs/gateway-*.log` + `logs/audit-*.jsonl` 按天滚动。

---

## 安装与运行

要求：**Node.js >= 22.5.0**（使用内置 `node:sqlite`，仅依赖 `ws`）。

```bash
npm install
cp config.example.json config.json
npm test       # 运行单元测试与端到端模拟测试
npm run dry    # 只记录日志与落库，不下发下游（旁听验证）
npm start      # 正式运行
```

离线唤醒门控回放评估（默认 `--mock` 零付费）：

```bash
node scripts/replay-wake-gate.mjs --input events.jsonl --mock
```

支持环境变量覆盖：`WHALE_GATEWAY_CONFIG`、`WG_UPSTREAM_URL`、`WG_UPSTREAM_TOKEN`、`WG_DOWNSTREAM_LISTEN`、`WG_DOWNSTREAM_TOKEN`、`WG_BOT_QQ`、`WG_ADMIN_USERS`。
