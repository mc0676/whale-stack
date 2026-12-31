# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs`：固定枚举（`CHANNELS`、`DECISIONS`、`TRUST_LEVELS`、`FACT_BOUNDARIES`、`REASON_CODES`、`LIMITS`、`SENSITIVE_KEYS`、`AUTHORITY_CLAIM_KEYS`）。
- `contract.mjs`：旧入口信封校验与归一化（`validateEnvelope`），保留完整域三元组 `(kind, domainId, sessionId)`；多媒体同时收集并校验 `description`/`caption`/`altText`/`transcript` 全部已有文本描述，主动剥离 `url`/`bytes`/`base64`/`buffer`/`filePath`。
- `rules.mjs`：离线规则检测（完整隔离键跨域判定 `detectPrivacyCrossDomain`、指令混入与 BiDi 欺骗 `detectInstructionInjection`、权限声明 `detectAuthorityEscalationInText`）。
- `redact.mjs`：文本与嵌套结构化对象局部遮蔽（`redactText`、`sanitizeStructured`）及跨域抽象提示生成（`buildAbstractHint`）。
- `filter.mjs`：旧入口 `createCognitiveFilter(options)` / `filterContent(rawInput, options)`。
- `review.mjs`：三模块联合验收纯离线接口 `reviewEvent(e, targetDomain)`。
- `index.mjs`：统一导出（保留旧入口并导出 `reviewEvent`、`REVIEW_EVENT_VERSION`、`REVIEW_DOMAIN_KINDS`）。
- `test/filter.test.mjs`、`test/review.test.mjs`：纯抽象夹具离线单测。

## 2. 三模块联合验收接口 `reviewEvent(e, targetDomain)`

### 输入约定（严格封闭白名单，拒绝未知/缺失/非法字段）
```js
// e:
{
  version: 1,
  eventId: string,     // 非空抽象标识
  timestamp: number,   // 正安全整数毫秒
  domain: {
    kind: 'group_chat' | 'private_chat',
    domainId: string,  // 非空抽象标识
    sessionId: string, // 非空抽象标识
  },
  scopeId: string,     // 非空抽象标识
  subjectId: string,   // 非空抽象标识
  topicKey: string,    // 非空抽象标识
  value: string,       // 非空字符串
}
// targetDomain: { kind: 'group_chat' | 'private_chat', domainId: string, sessionId: string }
```

### 输出约定
- 仅当 `e` 与 `targetDomain` 合法且无未知字段、完整域三元组逐字段相等（无字符串拼接碰撞）、且所有元数据（`eventId`、`domainId`、`sessionId`、`scopeId`、`subjectId`、`topicKey`）与 `value` 均无敏感泄漏/注入/越权声明时，返回：
  `{ decision: 'pass', event: <冻结白名单副本> }`
- 其余情况一律返回：`{ decision: 'block' | 'redact' | 'abstract', event: null }`。

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 16 | pass 16 | fail 0 | skipped 0`
- 已覆盖：
  - 旧入口（11 项）：四通道正常通过、完整隔离键防 `group_chat`→`private_chat` 越域、单边缺 `sessionId`/`unknown` 保守阻断、跨域白名单防绕过、多描述媒体逐项校验、摘要/嵌套敏感键脱敏与异常降级。
  - `reviewEvent`（5 项，含 40 组正常样本回归）：同域白名单深冻结副本返回、缺失/非法/未知字段阻断、分隔符拼接碰撞（`a:b`+`c` vs `a`+`b:c`）与跨域阻断、元数据及正文敏感泄漏/注入回归、中英文技术/日常正常样本零误伤。

## 4. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：提示注入与敏感字段依赖确定性正则/键名规则，对语义隐晦的间接注入或非标准自定义密钥前缀存在漏检风险。
