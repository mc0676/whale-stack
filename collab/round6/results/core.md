# 第六轮交接 · P0 统一协议（`feature/r6-core`）

工作区：`code/whale-r6-core` · 分支：`feature/r6-core` · 基线：`1098892`。

## 范围与改动文件

严格限定在任务卡 `collab/round6/core.md` 允许写入的 4 个路径内，未修改 `modules/platform-core/index.mjs`、`modules/platform-core/test/protocol.test.mjs`、`bridge/adapters/platform-v1/host.mjs`、`modules/bili-adapter/index.mjs` 或任何 QQ/旧 OneBot/正式配置：

- `modules/platform-core/protocol.mjs`（修改）：实现 `whale-platform/1.1` 统一事件、动作、动作结果、资源与能力协议；保留原有全部 7 个导出接口（`check`、`fields`、`token`、`resource`、`event`、`capability`、`action`）与既有错误码、基准输出结构完全兼容，并补齐嵌入式内容、跨平台身份边界与版本兼容机制。
- `modules/platform-core/test/schema.test.mjs`（新增）：离线协议单元测试套件，覆盖原语防篡改、资源/事件/能力/动作/动作结果、嵌入式内容与递归护栏、身份边界、版本协商/迁移/降级投影、对抗载荷与冻结 `createRegistry`/`createHost`/`createBiliAdapter` 互操作。
- `modules/platform-core/SCHEMA.md`（新增）：协议规范文档，写明不变量、原语、限额、五类数据模型、嵌入式内容、身份边界、版本兼容与冻结运行时对接说明。
- `collab/round6/results/core.md`（新增）：本交接文档。

## 核心实现摘要

1. **统一协议与安全硬化**：
   - `fields()` 严格保持 `1098892` 基线纯对象校验（仅接受 `Object.getPrototypeOf(value) === Object.prototype`，拒绝 `Object.create(null)`、数组与类实例），同时拒绝 Symbol 键、getter/setter 访问器（防止 TOCTOU 校验绕过）与原型污染键；`label()` 过滤 C0/DEL/C1 控制字符、BiDi 方向欺骗符与孤立代理项；`text` 拒绝 `\u0000` 与孤立代理项；`int` 参数将 `-0` 归一化为 `0`。
   - `resource()` 保留 `v1.0` 五键基线输出，新增可选 `parentId`、`revision` 与字节上限校验（`<= 1024`），持续拒绝 `url` / `token` / `owner` 等非句柄字段。
   - `event()` 在 `v1.0` 四类事件基础上新增 `message.updated`、`interaction.received`、`session.ended`、`embed.updated`，新增可选 `conversation.parentId/label`、`mention.label`、`threadId`、`schemaMinor`。
   - `capability()` / `action()` 保留 `v1.0` 基线输出与错误码兼容（`action()` 错误版本或名称统一报 `invalid_action`），扩展大小写不敏感的路由/身份/权限/凭据保留参数禁用表（`RESERVED_PARAMS`），新增可选 `version`、`platforms`、`refKinds`、`optionalParams`（仅允许标量参数，确保兼容冻结 `createRegistry` 的 `ref` 绑定）、`idempotent`、`deprecated` 及 `action.idempotencyKey`。
   - 新增可选标准回执结构 `actionResult()`（状态 `ok | denied | failed | unknown | suppressed`，支持 `unknown` 不确定回执态与资源冲突检测）。

2. **多平台与嵌入式内容（`embed`）**：
   - 新增 `embed` 分段（`kind`: `quote | forward | repost | card | attachment | widget | snapshot`），支持可选 `platform`（缺省继承外层作用域，显式声明保留跨平台真实提供方）、`id`、`title`、`author`、`resource`、嵌套 `content` 与 `truncated`。
   - 强制最大嵌套深度 `MAX_EMBED_DEPTH = 3`（`embed_too_deep`）、整树总分段 `<= 128`、总字节 `<= 65536`；缺失或非法 `embed.kind`、空 `embed`、非布尔 `truncated`、稀疏数组空洞及未知段类型统一报 `invalid_segment`（兼容 `1098892` 基线），合法 `kind` 的 `embed` 若携带权限/外链字段报 `invalid_fields`。
   - 导出 `walkContent()` 与 `extractResources()` 供注册表/宿主跨嵌套提取去重资源并检测同 key 冲突（`resource_conflict`）。

3. **身份边界**：
   - 导出单射无碰撞平台作用域键：`actorKey(platform, id)`、`conversationKey(evt | platform, kind, id)`、`resourceKey(res)`，以及跨平台判等函数 `sameActor`、`sameConversation`、`sameResource`（忽略展示 `label`）。
   - 导出 `identityBoundary(evt)`，仅从外层事件头提取策略边界并标注 `embeddedPlatforms` 与 `crossPlatform`，杜绝 `embed.author` 或展示昵称冒充外层发言人。
   - 导出 `validateRefBinding(def, boundRefs, { platform })`，校验已绑定资源是否满足 `def.refKinds` 与 `def.platforms`。

4. **版本兼容**：
   - 导出 `isVersionCompatible()`、`negotiateVersion()`，主版本严格 fail-closed（`resource`/`event`/`capability`/`actionResult` 非 `1` 抛 `unsupported_version`，`action` 非 `1` 按 `1098892` 基线抛 `invalid_action`）。
   - 导出 `migrateResource()`、`migrateEvent()`、`migrateAction()`，支持将 `v0`/缺省版本旧载荷安全升级至标准 `v1`（仍拒绝权限字段、外链、歧义双字段与 `v2+`）。
   - 导出 `projectEventV1Core()`，将 `v1.1` 事件（含嵌套 `embed` 与新事件类型/可选字段）确定性投影为严格 `v1.0` 基线子集并提升嵌入资源、守住分段与字节上限。

## 第一轮联合验收返工修复记录

依据 `reports/第六轮九分支联合验收-20261231.md`（针对 `core · 03bd4b7` 的 3 项兼容缺陷与格式项）：

1. **恢复 `action()` 错误版本错误码**：错误 `version`（如 `2`、`0`、非整数）恢复统一抛出 `invalid_action`，与 `1098892` 一致。
2. **恢复非法分段错误码**：稀疏数组空洞、非对象段、未知 `type`、缺失/非法 `embed.kind`、空 `embed` 与非法 `embed.truncated` 统一抛出 `invalid_segment`；保留合法 `kind` 嵌入块上越权/外链字段报 `invalid_fields` 与深度超限报 `embed_too_deep`。
3. **拒绝 `null` 原型外部输入**：`isPlainObject()` 恢复严格校验 `Object.getPrototypeOf(value) === Object.prototype`，拒绝 `Object.create(null)`，同时保留 `__proto__` 原型污染、Symbol 键与 getter/setter 访问器拒绝测试。
4. **文档与格式同步**：更新 `SCHEMA.md` 与 `schema.test.mjs` 回归断言，清理 `schema.test.mjs` 末尾多余空行，确认 `git diff --check 1098892..HEAD` 通过。

## 离线测试命令与结果

执行命令：
```text
node --test modules/platform-core/test/protocol.test.mjs modules/platform-core/test/schema.test.mjs
git diff --check 1098892..HEAD
```

结果：
- `modules/platform-core/test/protocol.test.mjs`（冻结既有测试）：**6/6 pass, 0 fail**
- `modules/platform-core/test/schema.test.mjs`（新增协议与返工回归套件）：**10/10 pass, 0 fail**
- 合计：**16/16 pass, 0 fail**（Node `v24.16.0`，纯本地离线执行，无网络/真实账号/私密数据）；`git diff --check` 退出码 `0`。

## 潜在冲突与跨组合入说明（给 Codex 与并行分支）

1. **与 `feature/r6-registry`（`modules/platform-core/index.mjs`）对接**：
   - 当前冻结基线 `index.mjs` 仅扫描顶层 `seg.type === 'resource'` 且按 `r.id` 索引 `refs`。合入后建议由 `registry` 侧按需调用 `extractResources(source)` 登记嵌套嵌入资源，并在跨平台多源同回合场景考虑以 `resourceKey(r)` 或平台前缀避免不同平台相同本地 `id` 冲突；在未升级前可通过 `projectEventV1Core(evt)` 平滑兼容。
   - 若 `registry` 在 `index.mjs` 中选择二次转发新导出（如 `extractResources`、`identityBoundary`、`validateRefBinding`、`actionResult`、`projectEventV1Core` 等），可直接从 `./protocol.mjs` 重导出，无需改动本文件。
   - `index.mjs` 对 `def.params` 按 `'ref'` 逐项查表，`capability()` 已禁止将 `'ref'` 列入 `optionalParams`，保持零破坏兼容。
2. **与 B 站三组插件（`browse` / `dm` / `social`）对接**：
   - `RESERVED_PARAMS` 已扩展为大小写不敏感的路由/身份/权限/凭据禁用表（如 `target`、`chatId`、`conversationId`、`sessionId`、`replyTo`、`account`、`sender`、`platform`、`owner`、`isOwner`、`token`、`cookie`、`apiKey`、`scope`、`bypass` 等）。若其他分支插件在工具参数名中使用了上述保留字（例如把回复对象命名为 `replyTo` 或 `target`），合并后 `capability()` 会按约定拒绝；请改用语义参数名（如 `parent`、`comment`、`video`、`message` 等）。

## 未覆盖项

1. **真实多平台与 B 站线上载荷样本未接入**：本轮严格离线开发，仅使用抽象脱敏测试夹具，未接触真实 B 站/QQ 线上数据、凭据或服务端运行态。
2. **其余并行分支联调未执行**：`feature/r6-registry`、`feature/r6-browse`、`feature/r6-dm`、`feature/r6-social`、`feature/r6-qa` 处于独立工作区，尚未合入联调，跨分支端到端集成待 Codex 合并审核与 `qa` 套件复跑验证。
3. **跨进程线协议编解码与真实 DSH 宿主挂载**：本模块为纯 ESM 内存协议与校验层，未涉及 WebSocket/HTTP 传输封装或真实 DSH 运行时挂载。
