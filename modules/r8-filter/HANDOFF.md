# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs`：固定枚举（`CHANNELS`、`DECISIONS`、`TRUST_LEVELS`、`FACT_BOUNDARIES`、`REASON_CODES`、`LIMITS`、`SENSITIVE_KEYS`、`AUTHORITY_CLAIM_KEYS`）。
- `contract.mjs`：抽象信封校验与归一化（`validateEnvelope`），保留完整域三元组 `(kind, domainId, sessionId)`；多媒体同时收集并校验 `description`/`caption`/`altText`/`transcript` 全部已有文本描述，主动剥离 `url`/`bytes`/`base64`/`buffer`/`filePath`。
- `rules.mjs`：离线规则检测（完整隔离键跨域判定 `detectPrivacyCrossDomain`、指令混入与 BiDi 欺骗 `detectInstructionInjection`、权限声明 `detectAuthorityEscalationInText`）。`kind` 未知/缺失或单边缺失 `sessionId` 均按保守跨域阻断；`allowedTargetDomains` 支持 `kind:domainId:sessionId` / `kind:domainId`，禁止同 `domainId` 跨 `kind` 绕过。
- `redact.mjs`：文本与嵌套结构化对象局部遮蔽（`redactText`、`sanitizeStructured`，含 `camelCase`/`snake_case` 敏感后缀匹配及 `tokenCount`/`passwordPolicy` 等误伤豁免）及跨域抽象提示生成（`buildAbstractHint`，先脱敏后截断）。
- `filter.mjs`：`createCognitiveFilter(options)` / `filterContent(rawInput, options)`，含 `abstractHint` 注入拦截、全媒体描述逐项校验、异常 fail-closed 降级与无原文诊断输出。
- `index.mjs`：统一导出。
- `test/filter.test.mjs`：纯抽象夹具离线单测。

## 2. 输入输出约定

### 输入信封（抽象数据约定）
```js
{
  channel: 'input' | 'tool_result' | 'memory' | 'output',
  eventId: string,                 // 抽象事件标识
  at: number,                      // 正安全整数 Unix ms
  sourceDomain: { kind, domainId, sessionId?, trustLevel? },
  targetDomain?: { kind, domainId, sessionId?, trustLevel? }, // 省略时沿用 sourceDomain（兼容旧有效输入）
  permissionScope?: {
    allowCrossDomainAbstract?: boolean,
    allowCrossDomainRaw?: boolean,
    allowedTargetDomains?: string[], // 支持 'kind:domainId:sessionId' | 'kind:domainId' | 同 kind 的 'domainId'
  },
  text?: string,
  structured?: object | array,
  media?: Array<{ kind?, description?, caption?, altText?, transcript? }>,
  abstractHint?: string,
}
```

### 输出结果（深度冻结）
```js
{
  decision: 'pass' | 'abstract' | 'redact' | 'block',
  factBoundary: 'observed_fact' | 'external_claim' | 'memory_hint' | 'abstracted_signal' | 'blocked',
  text: string,
  structured: object | array | null,
  media: Array<{ kind, description, descriptions, truncated }>,
  provenance: { channel, eventId, at, sourceDomain, targetDomain, trusted, authorityGranted: false },
  diagnostic: {
    ruleVersion, decision, reasons, channel, eventId, at,
    sourceDomainKind, targetDomainKind, redactedCount, authorityStrippedCount, mediaCount, degraded
  } // 绝不留存原文、密钥或堆栈
}
```

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 11 | pass 11 | fail 0 | skipped 0`
- 已覆盖：
  1. 正常内容在 `input`/`tool_result`/`memory`/`output` 四通道原样通过（无误伤）。
  2. 隐私越域与完整隔离键：`group_chat` -> `private_chat` 同 `domainId`+`sessionId` 无许可时阻断；单边缺 `sessionId` 或 `kind` 未知保守阻断；省略 `targetDomain` 的旧有效输入保持兼容。
  3. 跨域白名单：`kind:domainId:sessionId` 显式放行，阻止同 `domainId` 跨 `kind` 绕过。
  4. 指令混入与越权声明：中英文提示注入、BiDi 控制符 `block`，结构化越权字段剥离且 `authorityGranted` 恒为 `false`。
  5. 摘要与嵌套敏感字段：`abstractHint` 注入阻断、先脱敏后截断；嵌套 `userToken`/`db_password`/`x_api_key` 遮蔽，不误伤 `tokenCount`/`maxTokens`/`passwordPolicy`。
  6. 多媒体：同条目多个描述字段（`description`/`caption`/`altText`/`transcript`）全部逐项校验与脱敏，剥离 `url`/`base64` 等原始载荷。
  7. 异常降级：`null`、非法信封、抛错 getter、循环引用、超长文本均安全降级，`degraded: true` 且诊断不留原文。

## 4. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：提示注入与敏感字段依赖确定性正则/键名规则，对语义隐晦的间接注入或非标准自定义密钥前缀存在漏检风险。
