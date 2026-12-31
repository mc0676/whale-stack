# 第六轮交接 · B 站公开互动（`feature/r6-social`）

工作区：`code/whale-r6-social` · 分支：`feature/r6-social` · 基线：`1098892`。

## 范围与改动文件

严格限定在任务卡允许路径内，未修改冻结的 `modules/bili-adapter/index.mjs`、`modules/platform-core/`、既有测试、QQ/OneBot、正式配置或其他工作区：

- `modules/bili-adapter/social/owner-feedback.mjs`（新增）：统一主人身份判断（`normalizeActorId`、`isOwnerActor`、`classifyActor`）、跨渠道互动反馈追踪器（`createFeedbackTracker`）与纯函数活动评估器（`evaluateActivity`）。
- `modules/bili-adapter/social/policy.mjs`（新增）：统一限额、热度门槛、冷却去重、风控熔断（`12015 / 12051 / 10031`）及公开禁发闸门（`createSocialPolicy`）。
- `modules/bili-adapter/social/moderation.mjs`（新增）：统一公开互动审核草稿队列（`createModerationQueue`：`pending -> approved -> published | rejected`），强制仅主人可批准、单次消费防重发、幂等去重与有界容量淘汰。
- `modules/bili-adapter/social/service.mjs`（新增）：统一离线社交服务层（`createSocialService`、`resolveSocialService`），聚合通知、评论、动态、公开分享预检/草稿、审核队列、状态查询与严格受控发布/删除；所有外部读写均经外部注入 `transport` 回调，零网络、零 shell、零磁盘凭据读取。
- `modules/bili-adapter/social/index.mjs`（新增）：导出共享插件入口 `install({ register, service })` 与核心工厂函数，按 `modules/bili-adapter/index.mjs` 约定注册 `bili.social_*` 工具（`scenes: ['social']`、`effect ∈ {read, publish, delete}`）。
- `modules/bili-adapter/social/test/social.test.mjs`（新增）：离线单元测试与 `createBiliAdapter` 联调测试。
- `collab/round6/results/social.md`（新增）：本交接文档。

## 原有复杂逻辑的简化

| 原有分散实现 | 本轮简化结果 |
| --- | --- |
| `scheduler.js` 中 `silenceLines()` 扫描 5 类文件（`feedback.json`、`onebot-*.zstd` mtime、`dm-await-state.json`、`quota.json`、`silence-seen.json`）并拼接提示词让模型自愈 `quota react --note` | 收敛为单一纯内存确定性状态机 `createFeedbackTracker`：跨渠道（QQ、B 站私信、评论、@、动态）强信号重置沉默计时与恢复检测；点赞等弱信号仅记作辅证；非主人信号一律不改写主人反馈。 |
| 评论监听/私信/直播各自做 `mid` 字符串对比，易信任非权威标签或空值 | 统一为 `isOwnerActor` / `classifyActor`，拒绝空值与控制字符，未配置 `ownerId` 时 fail-closed 返回 `false`。 |
| `index.js` + `scheduler.js` 通过 `execFile(bili.mjs reply-draft ...)`、`pending-replies.json`、`replied.json` 和提示词分支管理审核与去重 | 收敛为 `createModerationQueue` + `createSocialPolicy`：草稿去重、仅主人可批准（防模型/旁人自审）、发布中并发锁（`draft_publish_in_flight`）、非主人 30 天同人冷却、失败不扣额度。 |
| `quota.json` 混记评论与分享，存在 `Number(0) || 3` 把 0 配额误改回 3、公开分享热度与沉默分档分散在提示词与脚本中 | 收敛为 `createSocialPolicy.evaluateShare` 单一判定入口，预览工具与发布流程共享同一套逻辑；`0` 配额严格为 0；默认 `quotas = null` 且 `publicSendEnabled = false` 双重 fail-closed 禁发。 |

## 工具清单（`scenes: ['social']`）

| 工具名 | `effect` | 参数 | 说明 |
| --- | --- | --- | --- |
| `bili.social_notifications` | `read` | `{}` | 空参数读取通知，优先调用 `service.notifications`（兼容回退 `service.listNotifications`），按统一主人判断标注 `authorRole`/`replyPolicy`、自动将主人通知计入反馈并 `remember` 资源引用 |
| `bili.social_notifications_filter` | `read` | `kind: text`, `limit: int`, `unreadOnly: bool` | 保留高级通知筛选能力，复用同一 `service.notifications` / `service.listNotifications` 后端 |
| `bili.social_comments` | `read` | `subject: ref`, `limit: int` | 读取视频/动态评论并标注主人/自身/他人身份与回复策略 |
| `bili.social_dynamics` | `read` | `limit: int`, `includeSelf: bool` | 读取动态列表并标注主人/自身身份 |
| `bili.social_share_preview` | `read` | `subject: ref`, `reason: text` | 仅预检公开分享资格（热度门槛、7 天同目标冷却、沉默分档、额度、公开禁发状态），零发送 |
| `bili.social_feedback_status` | `read` | `{}` | 读取统一主人反馈分档、额度配置、风控状态与待审核数量 |
| `bili.social_review_queue` | `read` | `status: text`, `limit: int` | 查看待审核/已批准/已拒绝/已发布草稿并 `remember` 草稿引用 |
| `bili.social_reply_comment` | `publish` | `comment: ref`, `body: text`, `draftOnly: bool` | 评论回复；非主人或 `draftOnly=true` 进审核队列，主人直回路径仍受公开禁发与额度闸门拦截 |
| `bili.social_publish_dynamic` | `publish` | `body: text`, `draftOnly: bool` | 动态草稿入审核队列，需主人批准后再经 `bili.social_publish_draft` 或宿主执行 |
| `bili.social_share_public` | `publish` | `subject: ref`, `body: text`, `reason: text`, `draftOnly: bool` | 公开分享草稿，先经统一 `evaluateShare` 预检再入审核队列 |
| `bili.social_publish_draft` | `publish` | `draft: ref` | 发布已获主人批准的草稿（并发防重发、严格校验公开额度与发送总开关） |
| `bili.social_delete_item` | `delete` | `item: ref`, `reason: text` | 取消本地待审核草稿并记录拒绝反馈，或删除自身已发布评论/动态（校验 `self` 归属与公开写闸门） |

## 双重防真发与安全不变量

1. **共享适配器边界（冻结）**：通过 `createBiliAdapter({ plugins: { social: install }, services: { social }, policy })` 挂载时，所有 `effect !== 'read'` 工具均被冻结入口自动禁用，仅 `read` 工具可发现和打开。
2. **模块内纵深防御**：即使绕过适配器直接注入 `createRegistry()`，在默认配置下 `quotas = null` 且 `publicSendEnabled = false`，任何 `publishReply` / `publishDynamic` / `publishShare` / 外部 `deleteItem` 传输回调均返回 `blocked`（`public_quota_unset` / `public_send_disabled`），真实发送次数恒为 `0`。
3. **风控熔断**：外部传输返回 `12015` / `12051` / `10031` 或 `RISK_CONTROL` / `RATE_LIMITED` 时立即触发熔断（`risk_circuit_open`），后续所有公开写操作零外发直到显式 `clearRisk()`。
4. **QA / 模拟服务兼容**：`install({ register, service })` 支持传入完整 `createSocialService(...)` 实例、轻量 mock 对象或省略 `service`（缺失方法时返回 `service_unavailable` fail-closed）。

## 离线测试命令与结果

```text
node --test modules/bili-adapter/social/test/social.test.mjs modules/platform-core/test/protocol.test.mjs
```

- `modules/bili-adapter/social/test/social.test.mjs`：`10/10 pass, 0 fail`
  - 覆盖：`createBiliAdapter` 只读边界/场景隔离/资源引用绑定、空参数 `bili.social_notifications` 直调 `service.notifications`（含空结果 `{ items: [] }` 与后续 `ref` 关联）及 `bili.social_notifications_filter` 高级筛选、非法配置属性（如函数型 `quietAfterDays`）拒绝、`evaluateActivity` 纯函数（主人私聊、B 站私信、原有表态与全部排除项：非主人/群聊/自身出站/系统与定时唤醒/撤回/弱信号点赞/无效与未来时间/未配置主人）、统一主人判断与跨渠道反馈分档/恢复、纵深禁发闸门（额度未定与发送关闭）、审核队列（仅主人批准/单次消费/去重/拒绝反馈/容量淘汰）、公开分享策略（0 配额不回退、热度缺失/不足、7 天冷却、沉默缩额与停发）、风控熔断与自删归属校验、并发双发互斥/失败不扣额/UTC+8 跨日清零/通知弱信号去重/AbortSignal 中止保护。
- `modules/platform-core/test/protocol.test.mjs`：`6/6 pass, 0 fail`（既有冻结测试全绿）。
- 空白与离线边界检查：`git diff --check 1098892` 退出码 `0`（已清理 `social.test.mjs` 末尾空行）；`modules/bili-adapter/social/*.mjs` 零 `node:fs`、`node:child_process`、`node:http/https/net`、`fetch(` 或凭据文件引用。

## 第一轮联合验收返工记录

- `bili.social_notifications` 改为支持空参数（`params: {}`），并在 `service.mjs` 中优先调用注入的 `service.notifications`（保留 `this` 绑定并兼容数组或 `{ items: [] }` 返回），同时补齐 `bili.social_notifications_filter` 保留按类型/条数/未读筛选能力。
- 在 `owner-feedback.mjs` 与 `index.mjs` 补齐 `evaluateActivity` 纯函数导出，完整覆盖主人私聊、B 站私信、原有表态（`priorFeedbackAt` 等）及排除项（非主人、群聊、自身/出站、系统/定时唤醒/心跳、撤回、弱信号点赞、非法/未来时间戳、未配置主人）。
- 保留非法配置拒绝校验（并补单测），保持默认禁止公开写入，清理 `social.test.mjs` 末尾空行并通过 `git diff --check`。未修改 `modules/bili-adapter/index.mjs` 或任何其他组路径。

## 未覆盖项与合入说明

1. **公开额度与真实发送仍处于禁用态**：按任务要求公开额度未定、禁止真实发送；本模块不含任何真实 B 站 HTTP/Cookie 传输实现，后续定额并评审回执方案后再由宿主注入真实 `transport` 并按策略开启。
2. **持久化存储未绑定本地文件/SQLite**：当前状态（审核草稿、反馈时间线、每日计数、冷却表）采用纯内存离线实现；如后续接入网关持久化，可在宿主侧通过注入状态快照/回调挂载，不改变工具协议。
3. **跨组接口无冲突**：完全遵守 `modules/bili-adapter/index.mjs` 的 `install({ register, service })`、`bili.social_*` 前缀、`scenes: ['social']` 及 `effect ∈ {read, publish, delete}` 约定；`feature/r6-qa` 可直接以 `import { install, createSocialService } from '../../modules/bili-adapter/social/index.mjs'` 跑离线联调。
