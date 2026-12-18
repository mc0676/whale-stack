# whale-gateway

**OneBot v11** 协议生态通用增强网关（桥）：站在协议实现端（SnowLuma / NapCat / Lagrange / LLOneBot）和下游 Bot（`dsh-onebot-qq` / NoneBot / Koishi / AstrBot）之间，将入站控制、增量上下文、群状态机、复读、防探测、日志审计全部收口在网关层，使下游 Bot 插件保持**原版零修改**。

架构与设计细节见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

---

## 核心特性

- **标准 OneBot v11 透传**：上下游 WebSocket 只传标准 OneBot v11 帧，不修改原版 Bot 插件源码，升级零冲突。
- **内置 SQLite（`node:sqlite` WAL）上下文与游标**：自动记录白名单群与私聊的洁净文本，按群维护增量游标，只推未读增量上下文与特殊标注，大幅压缩重复 Token。
- **HTTP 直读旁路**：同端口提供 `/bridge/turn-context`、`/bridge/turn-ack`、`/bridge/history`、`/bridge/export`、`/bridge/status`、`/bridge/logs`，供外部插件或记忆归纳脚本按需直读。
- **完整入站预处理**：群白名单、`(chatId, message_id)` 去重、唤醒词/屏蔽号/昵称模式屏蔽、引用与合并转发展开、`[头衔]昵称(QQ)` 格式统一、主人 3 分钟群聊活跃门控注意力机制、3 人复读阈值、防探测诱饵、连发防抖按人拆分合并，以及 `潜水/巡游/漂流/鲸栈游/换气/声呐` 持久化状态机。
- **跨渠道当日记忆、情绪与内嵌工作台**：`ConversationDay` 共享主人 QQ 私聊与 B 站私信的当日记忆（04:00 滚动清零并隔离群/陌生人），内置量化情绪状态机（`mood.mjs`）并在同端口 `/bridge/console` 提供工作台面板（对话列表、情绪曲线、模型路由、注入详情与回合诊断）。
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

支持环境变量覆盖：`WHALE_GATEWAY_CONFIG`、`WG_UPSTREAM_URL`、`WG_UPSTREAM_TOKEN`、`WG_DOWNSTREAM_LISTEN`、`WG_DOWNSTREAM_TOKEN`、`WG_BOT_QQ`、`WG_ADMIN_USERS`。
