# Whale Platform Core Protocol Schema (`whale-platform/1.1`)

`modules/platform-core/protocol.mjs` 定义鲸栈跨平台桥接的统一协议层（**Event / Resource / Capability / Action / ActionResult**），面向多平台（B 站、QQ、Discord、Web、桌面嵌入视图等）及跨平台嵌入式内容，同时与 `v1.0` 基线 `createRegistry` / `createHost` / `createBiliAdapter` 保持完全向后兼容。

---

## 1. 设计不变量（Invariants）

1. **纯数据与深冻结**：所有协议构造器都执行防御性浅/深拷贝并递归 `Object.freeze`，调用方后续修改输入对象不会污染已校验载荷；修改返回值在严格模式下必抛异常。
2. **封闭字段白名单与防 TOCTOU**：`fields()` 仅接受标准纯对象（`Object.getPrototypeOf(value) === Object.prototype`，严格拒绝 `Object.create(null)`、数组、类实例等非标准原型对象），同时拒绝 Symbol 键、getter/setter 访问器、原型污染键（`__proto__` / `constructor` / `prototype`）与未声明字段。
3. **无权柄载荷（Zero Authority in Payloads）**：入站事件、嵌入内容、资源句柄与动作参数**严禁**携带权限声明（`owner`、`isOwner`、`admin`、`role`、`scope`、`trusted`）、路由目标（`target`、`chatId`、`conversationId`、`sessionId`、`replyTo`）或原始凭据/外链（`token`、`cookie`、`apiKey`、`url`）。权限始终由本地可信策略层根据可信配置计算。
4. **资源即不透明句柄（Opaque Capability Handles）**：`Resource` 只描述 `(platform, kind, id)` 及可选结构关系，不携带 URL 或凭据，由各平台注入的本地 `service` 解析，阻断 SSRF 与跨会话越权。
5. **版本严格失效关闭（Fail-Closed）**：主版本号 `version` 仅接受 `SUPPORTED_VERSIONS`（当前为 `[1]`）；`resource` / `event` / `capability` / `actionResult` 遇到不支持主版本时抛出 `unsupported_version`，`action()` 保持 `v1.0` 基线兼容在版本或名称不匹配时统一抛出 `invalid_action`。

---

## 2. 基础原语与限额

| 原语 | 规则 | 失败码 |
|---|---|---|
| `token(v)` | `string`，匹配 `/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/`（1–128 字符） | `invalid_id` |
| `name(v)` | `string`，匹配 `/^[a-z][a-z0-9_-]{0,31}$/`（1–32 字符，**不含 `:` 与大写**） | `invalid_name` |
| `label(v)` | `string`，长度 `<= 120`，无 C0/DEL/C1 控制字符与 BiDi 欺骗符（`\u202a-\u202e`、`\u2066-\u2069`），且为合法 UTF-16（`isWellFormed()`） | `invalid_label` |
| `check(ok, code)` | 断言辅助，失败抛出带 `.code` 属性的 `Error` | `code`（默认 `invalid`） |
| `fields(obj, keys)` | 标准纯对象（`Object.prototype`）+ 无访问器 + 无 Symbol 键 + 所有键属于 `keys` | `invalid_fields` |

### 协议限额（`LIMITS`）

- 标识符：`maxIdLength = 128`，`maxNameLength = 32`，`maxLabelLength = 120`
- 文本：`maxTextLength = 65536`（事件段），`maxActionTextLength = 8192`（动作参数，去空白非空，禁止 NUL 与孤立代理项）
- 分段与嵌套：`maxSegments = 64`（单层），`maxTotalSegments = 128`（整棵事件树），`maxEmbedDepth = 3`
- 能力声明：`maxScenes = 16`，`maxPlatforms = 16`，`maxParams = 32`，`maxRefKinds = 8`
- 序列化字节上限：`maxResourceBytes = 1024`，`maxArgsBytes = 16384`，`maxEventBytes = 65536`，`maxResultBytes = 65536`

---

## 3. 核心数据模型

### 3.1 `resource(input)` — 统一资源句柄

```json
{
  "version": 1,
  "platform": "bili",
  "id": "res-video-1",
  "kind": "video",
  "label": "Sample Video",
  "parentId": "folder-1",
  "revision": "rev-2"
}
```

- **必填**：`version` (`1`)、`platform` (`name`)、`id` (`token`)、`kind` (`name`，如 `video` / `comment` / `dynamic` / `message` / `image` / `audio` / `article` / `folder` / `live` / `thread` / `file`)
- **可选**：`label`（默认 `""`）、`parentId`（`token`，同平台父级结构引用，未传时省略）、`revision`（`token`，并发版本标记，未传时省略）
- **兼容性**：未传 `parentId` / `revision` 时，输出字段与 `v1.0` 基线完全一致（`{ version, platform, id, kind, label }`）。

### 3.2 `event(input)` — 统一入站事件

```json
{
  "version": 1,
  "schemaMinor": 1,
  "platform": "qq",
  "id": "evt-1",
  "type": "message.received",
  "at": 1735600000000,
  "conversation": { "id": "grp-1", "kind": "group", "label": "Group", "parentId": "org-1" },
  "sender": { "id": "qq-actor-1", "label": "Alice" },
  "content": [
    { "type": "mention", "id": "qq-actor-2", "label": "Bob" },
    { "type": "text", "text": "check this" },
    { "type": "embed", "kind": "card", "platform": "bili", "title": "Video", "resource": { "version": 1, "platform": "bili", "id": "v1", "kind": "video", "label": "" } }
  ],
  "replyTo": "evt-0",
  "threadId": "thr-1"
}
```

- **`EVENT_TYPES`**：
  - `v1.0` 核心类型：`message.received`（要求 `content.length > 0`）、`message.recalled`、`content.available`、`session.started`
  - `v1.1` 扩展类型：`message.updated`（要求 `content.length > 0`）、`interaction.received`、`session.ended`、`embed.updated`
- **`at`**：正安全整数 Unix 毫秒时间戳（`invalid_time`）。
- **`conversation`**：必填 `{ id: token, kind: name }`；可选展示字段 `label` 与父级容器 `parentId`（未传时省略）。
- **`sender`**：必填 `{ id: token }`，可选 `label`（默认 `""`），仅用于展示，绝不承载权限。
- **可选关联**：`replyTo`（`token`）、`threadId`（`token`）、`schemaMinor`（非负安全整数）。

#### 内容分段（`content[]`）

1. **`text`**：`{ type: 'text', text }`（`<= 65536` 字符，不含 `\u0000`，合法 UTF-16）
2. **`mention`**：`{ type: 'mention', id: token, label?: label }`
3. **`resource`**：`{ type: 'resource', resource: Resource }`（保留 `resource.platform` 独立于外层 `event.platform`）
4. **`embed`**：嵌入式内容块（见第 4 节）

### 3.3 `capability(input)` — 统一能力声明

```json
{
  "name": "bili.browse_search",
  "description": "Search videos",
  "effect": "read",
  "scenes": ["browse", "watch"],
  "params": { "query": "text", "page": "int", "folder": "ref" },
  "platforms": ["bili"],
  "optionalParams": ["page"],
  "refKinds": { "folder": ["folder", "collection"] },
  "idempotent": true
}
```

- **必填**：
  - `name`：`<namespace>.<tool>`（`/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,47}$/`）
  - `description`：`label`
  - `effect`：`read | save | reply | publish | delete`
  - `scenes`：1–16 个不重复 `name`
  - `params`：最多 32 个标量或句柄参数，值域 `text | int | bool | ref`；参数名**不区分大小写**禁止命中 `RESERVED_PARAMS`（路由、身份、权限、凭据、原型键）
- **可选（未传时省略，保持 `v1.0` 五键输出一致）**：
  - `version`（`1`）
  - `platforms`（1–16 个不重复平台 `name`）
  - `refKinds`（仅可约束 `params` 中类型为 `ref` 的参数，映射到 1–8 个允许的 `resource.kind`）
  - `optionalParams`（允许调用时省略的**标量**参数名列表；`ref` 参数不可省略，以保证与冻结 `createRegistry` 的回合绑定语义一致）
  - `idempotent` / `deprecated`（布尔值）

### 3.4 `action(input, def)` — 统一动作调用

```json
{
  "version": 1,
  "id": "act-1",
  "name": "bili.browse_search",
  "args": { "query": "whale", "folder": "fld-1" },
  "idempotencyKey": "idem-1"
}
```

- 校验 `def` 合法、`input.version === 1` 且 `input.name === def.name`（不匹配统一抛出 `invalid_action`，与 `v1.0` 基线一致）。
- `args` 严格匹配 `def.params` 白名单：非 `optionalParams` 的参数必传（`missing_param`）；`int` 为非负安全整数（`-0` 归一化为 `0`）；`text` 去空白后非空且 `<= 8192` 字符；`ref` 合法 `token`。
- `args` 序列化 `<= 16384` 字节（`args_too_large`）；可选 `idempotencyKey`（`token`）。

### 3.5 `actionResult(input)` — 统一动作结果/回执

```json
{
  "version": 1,
  "actionId": "act-1",
  "platform": "bili",
  "status": "unknown",
  "code": "RECEIPT_TIMEOUT",
  "summary": "Delivery outcome uncertain",
  "content": [],
  "resources": []
}
```

- `status`：`ok | denied | failed | unknown | suppressed`（显式支持 `unknown` 不确定回执态，避免超时误判成功或盲目重发）。
- `resources` 自动按 `resourceKey` 去重；若同 key 资源字段冲突抛出 `resource_conflict`。

---

## 4. 嵌入式内容协议（Embedded Content）

面向跨平台转发卡片（如 QQ 群内分享 B 站视频卡）、消息引用、动态转发、合并转发与内嵌宿主面板（`platform: 'embedded'`）：

```json
{
  "type": "embed",
  "kind": "quote | forward | repost | card | attachment | widget | snapshot",
  "platform": "bili",
  "id": "emb-1",
  "title": "Optional display title",
  "author": { "id": "actor-5", "label": "Author" },
  "resource": { "version": 1, "platform": "bili", "id": "v1", "kind": "video", "label": "" },
  "content": [ "...nested segments..." ],
  "truncated": false
}
```

- **来源继承（Provenance）**：`embed.platform` 缺省时继承外层作用域的 `platform`；显式传入时独立保留真实提供方（如外层 `qq` 事件内嵌 `bili` 卡片，卡片内深层 `quote` 继承 `bili`）。
- **非空与结构约束**：缺失或非法 `kind`、非布尔 `truncated`、空 `embed`（未含非空 `title` / `resource` / 非空 `content` / `truncated: true`）、稀疏数组空洞及未知段类型统一抛出 `invalid_segment`（兼容 `v1.0` 基线）；合法 `kind` 的 `embed` 若携带越权/外链字段则抛出 `invalid_fields`。
- **递归与规模护栏**：最大嵌套深度 `LIMITS.maxEmbedDepth = 3`（超限抛出 `embed_too_deep`），整棵事件树总分段 `<= 128`，总字节 `<= 65536`。
- **权威隔离**：`embed` 与 `embed.author` 均不可携带权限/路由/URL 字段；`embed.author` 仅为非权威引用署名，永不覆盖外层 `event.sender`。
- **遍历与提取**：提供 `walkContent(content, visitor, { platform })` 与 `extractResources(evtOrContent)`，跨嵌套提取去重资源并检测同 key 冲突（`resource_conflict`）。

---

## 5. 身份边界（Identity Boundaries）

1. **展示与身份分离**：`sender.label`、`conversation.label`、`mention.label`、`embed.author.label` 与 `resource.label` 均为不可信展示文本（过滤控制字符与 BiDi 欺骗符），绝不作为鉴权、归属或记忆绑定主键。
2. **平台作用域单射键（Collision-Free Scoped Keys）**：因 `platform` 和 `kind` 均满足 `name` 规则（不含 `:`），以下复合键在数学上单射且跨平台无碰撞：
   - `actorKey(platform, actorId)` → `<platform>:actor:<actorId>`
   - `conversationKey(evt | platform, kind, id)` → `<platform>:<kind>:<id>`
   - `resourceKey(res)` → `<platform>:<kind>:<id>`
3. **跨平台判等**：`sameActor(a, b)`、`sameConversation(a, b)`、`sameResource(a, b)` 均按平台作用域键比对并忽略展示 `label`，输入非法时返回 `false`。
4. **策略边界摘要**：`identityBoundary(evt)` 仅从外层事件头提取 `{ platform, conversationKey, conversationId, conversationKind, senderKey, senderId, embeddedPlatforms, crossPlatform }`，确保策略层永不被嵌套 `embed.author` 或昵称混淆。
5. **引用绑定复核**：`validateRefBinding(def, boundRefs, { platform })` 在动作执行前核验所有 `ref` 参数是否满足 `def.refKinds` 与 `def.platforms`（或调用方指定的 `platform`）边界，不匹配时分别抛出 `wrong_resource_kind` / `wrong_resource_platform`。

---

## 6. 版本兼容策略（Version Compatibility）

1. **版本协商**：
   - `isVersionCompatible(version, supported = [1])`
   - `negotiateVersion(offered, supported = [1])`：选择双方共同支持的最高主版本号，不兼容返回 `null`。
2. **严格主版本边界**：`resource` / `event` / `actionResult` 仅接受 `version === 1`（否则抛 `unsupported_version`）；`capability` 支持省略 `version`（兼容 `v1.0`）或显式 `version: 1`（否则抛 `unsupported_version`）；`action` 仅接受 `version === 1` 且 `name === def.name`（否则按 `v1.0` 基线抛 `invalid_action`）。
3. **旧版迁移（`v0 -> v1`）**：
   - `migrateResource(input)`：将缺省/`0` 版本的 `provider` → `platform`、`title` → `label` 升级为标准 `v1`。
   - `migrateEvent(input)`：将缺省/`0` 版本的 `timestamp` → `at`、`channel` → `conversation`、`user` → `sender`、`text` 简写 → `content`，并递归迁移嵌套 `resource`/`embed`。
   - `migrateAction(input, def)`：将缺省/`0` 版本升级为 `v1` 并按 `def` 校验。
   - **安全不降级**：迁移器仍严格拒绝歧义双字段（如同时传 `at` 和 `timestamp`）、权威/URL 字段以及 `version >= 2`。
4. **向下兼容投影（`v1.x -> v1.0 core`）**：
   - `projectEventV1Core(input)` 将任意 `v1.1` 事件确定性降级为严格的 `v1.0` 基线子集：
     - 扩展事件类型映射：`message.updated -> message.received`，`interaction.received / session.ended / embed.updated -> content.available`；
     - 将 `embed` 展开为带非权威前缀 `[embed:<platform>:<kind>]` 的安全文本段，并把嵌套 `resource` 提升到顶层 `content`（剥离 `parentId`/`revision`）；
     - 剥离 `schemaMinor`、`threadId`、`conversation.parentId/label`、`mention.label`；
     - 严格守住 `<= 64` 分段和 `<= 65536` 字节上限（超限时保留 `[truncated]` 尾部标记）。

---

## 7. 与冻结 `v1.0` 运行时的对接说明

- **与 `modules/platform-core/index.mjs`（`feature/r6-registry` 负责）**：
  - 当前基线 `createRegistry().begin()` 仅自动扫描顶层 `seg.type === 'resource'`，且回合 `refs` 表以 `r.id` 为键。
  - 若上游事件仅在 `embed` 内携带资源且对接尚未升级的 `v1.0` 注册表，可先经 `projectEventV1Core(evt)` 投影提升资源，或由升级后的注册表直接调用 `extractResources(source)` 完成嵌套登记；跨平台事件同回合出现多平台资源时建议按平台区分 `id` 前缀（或由注册表升级为 `resourceKey(r)` 索引）。
  - `capability` 的 `optionalParams` 已禁止包含 `ref` 参数，确保冻结 `index.mjs` 遍历 `def.params` 绑定 `ref` 时永不误触发 `unknown_resource`。
- **与 `modules/bili-adapter/index.mjs`（冻结共享入口）**：
  - B 站三组插件（`browse` / `dm` / `social`）可直接使用 `capability` 的 `platforms: ['bili']`、`optionalParams`、`refKinds` 及 `validateRefBinding` / `actionResult`，无需修改共享入口。
