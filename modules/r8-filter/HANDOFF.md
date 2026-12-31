# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs`：固定枚举（`CHANNELS`、`DECISIONS`、`TRUST_LEVELS`、`FACT_BOUNDARIES`、`REASON_CODES`、`LIMITS`、`SENSITIVE_KEYS`、`AUTHORITY_CLAIM_KEYS`）。
- `contract.mjs`：信封校验、域三元组归一化、C0/DEL/C1/BiDi/孤立代理项与可见字符校验（`hasVisibleText`，阻断纯 `U+200B`/零宽字符，保留 Emoji ZWJ/组合字符/多语言文本）及多媒体多描述归一化。
- `rules.mjs`：离线规则检测（完整隔离键跨域判定、指令混入与 BiDi 欺骗、权限声明）。
- `redact.mjs`：文本与嵌套结构化对象局部遮蔽及跨域抽象提示生成。
- `filter.mjs`：旧入口 `createCognitiveFilter(options)` / `filterContent(rawInput, options)`。
- `review.mjs`：三模块联合验收纯离线接口 `reviewEvent(e, targetDomain)`。
- `adapter.mjs`：面向 `qq`/`bili`/`web`/`tool_result` 的纯离线统一输入适配 `adaptUnifiedInput(rawPayload, trustedContext)`（仅采信调用方 `trustedContext`，忽略内容自称来源与权限；分别校验分段文本、引用作者与各媒体描述；不跨域转交）。
- `eval.mjs`：批量风险召回与误伤评估 `evaluateBatch(cases)`（仅输出计数与枚举，不留原文）。
- `index.mjs`：统一导出全部新旧接口。
- `test/filter.test.mjs`、`test/review.test.mjs`、`test/unified.test.mjs`：纯抽象夹具离线单测。

## 2. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 19 | pass 19 | fail 0 | skipped 0`
- 已覆盖：
  - 旧入口（11 项）：四通道正常通过、完整隔离键防越域、单边缺 `sessionId`/`unknown` 保守阻断、跨域白名单防绕过、多描述媒体逐项校验、摘要/嵌套敏感键脱敏与异常降级。
  - `reviewEvent`（5 项 + 可见性 1 项）：白名单冻结复制、缺失/非法/未知字段阻断、分隔符拼接碰撞与跨域阻断、元数据及正文隐私回归、40 组正常样本与 Emoji ZWJ/组合字符/多语言零误伤、纯 `U+200B`/零宽/控制字符/孤立代理项阻断。
  - `adaptUnifiedInput` 与 `evaluateBatch`（2 项）：`qq`/`bili`/`web`/`tool_result` 仅采信可信上下文、分段/引用作者/媒体描述分别校验、不跨域转交，批量风险召回率 `100%`、正常误伤率 `0%`。

## 3. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：提示注入与敏感字段依赖确定性正则/键名规则，对语义隐晦的间接注入、词内穿插零宽字符混淆或非标准自定义密钥前缀存在漏检风险。
