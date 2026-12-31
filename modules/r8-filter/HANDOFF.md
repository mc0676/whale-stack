# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs`：固定枚举（`CHANNELS`、`DECISIONS`、`TRUST_LEVELS`、`FACT_BOUNDARIES`、`REASON_CODES`、`LIMITS`、`SENSITIVE_KEYS`、`AUTHORITY_CLAIM_KEYS`）。
- `contract.mjs`：抽象信封校验与归一化（`validateEnvelope`），仅接受多媒体已有文本描述，主动剥离 `url` / `bytes` / `base64` / `buffer` / `filePath`。
- `rules.mjs`：离线规则检测（隐私越域 `detectPrivacyCrossDomain`、指令混入与 BiDi 欺骗 `detectInstructionInjection`、权限声明 `detectAuthorityEscalationInText`）。
- `redact.mjs`：文本与结构化对象局部遮蔽（`redactText`、`sanitizeStructured`）及跨域抽象提示生成（`buildAbstractHint`）。
- `filter.mjs`：`createCognitiveFilter(options)` / `filterContent(rawInput, options)`，含异常 fail-closed 降级与无原文诊断输出。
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
  targetDomain?: { kind, domainId, sessionId?, trustLevel? },
  permissionScope?: {
    allowCrossDomainAbstract?: boolean,
    allowCrossDomainRaw?: boolean,
    allowedTargetDomains?: string[],
  },
  text?: string,
  structured?: object | array,
  media?: Array<{ kind?, description | caption | altText | transcript }>,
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
  media: Array<{ kind, description, truncated }>,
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
- 结果：`tests 6 | pass 6 | fail 0 | skipped 0`
- 已覆盖：
  1. 正常内容在 `input` / `tool_result` / `memory` / `output` 四通道原样通过（无误伤）。
  2. 隐私越域：私密域跨区默认 `block`，显式允许抽象跨区时降为 `abstract` 且不透传原文。
  3. 指令混入与越权声明：中英文提示注入、BiDi 控制符 `block`，结构化越权字段剥离且 `authorityGranted` 恒为 `false`。
  4. 敏感字段：API key / Bearer / 连接串 / 口令 / 输出 PII 局部遮蔽为 `[REDACTED:...]`，诊断无原文。
  5. 多媒体：仅保留已有描述并剥离 `url` / `base64` 等原始载荷，描述内注入直接阻断。
  6. 异常降级：`null`、非法信封、抛错 getter、循环引用、超长文本均安全降级为 `block` 或局部截断，`degraded: true` 且不漏原文。

## 4. 未覆盖项

- 尚未接入真实桥（`bridge/`）或 DSH 宿主生命周期进行联调。
- 尚未在服务器隔离副本上使用真实 QQ 历史事件回放验证召回率与误伤率。
- 未包含外部模型语义分类或策略规则热更新。
