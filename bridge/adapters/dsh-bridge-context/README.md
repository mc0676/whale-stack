# dsh-bridge-context

DSH / Cordis 生态的 `whale-gateway` 读桥插件。让用户在不修改原版 `dsh-onebot-qq` 源码的情况下获得：

- 群聊增量上下文直读（仅取游标后未读记录，插入在 `<user_message>` 之前，不混入当前提问者）
- 桥标注特殊状态注入（`[随机插话·未@我]`、`[桥标注·防探测]` 等，经 `systemPrompt.context` 进入 `<system-reminder>`，不破坏 KV 缓存）
- 短超时 Fail-Open（桥不可用时静默降级，不阻塞正常回复）

## 挂载方式（`cordis.patch.yml`）

1. 在 `dsh-onebot` 配置中关闭重复开关：
   ```yaml
   url: ws://127.0.0.1:3010/onebot/v11/ws
   requireMention: false
   wakeNamesAdmin: []
   wakeNamesMember: []
   replyCountsAsMention: false
   atAllCountsAsMention: false
   inboxQueueEnabled: false
   ```
2. 在对应预设或顶层插件列表挂载本目录：
   ```yaml
   - id: bridge-context
     name: /path/to/whale-gateway/adapters/dsh-bridge-context/index.js
     config:
       bridgeUrl: http://127.0.0.1:3010/bridge
       timeoutMs: 350
       limit: 15
   ```
