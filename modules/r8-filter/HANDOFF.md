# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅改动 `modules/r8-filter/`。

## 1. 对外接口（从 `index.mjs` 导出）

- **旧入口**：`createCognitiveFilter(options)` / `filterContent(rawInput, options)`（`filter.mjs`，支持 `mode: 'shadow'` 仅观测模式，并在 `output` 通道共用 `guardOutbound`）。
- **联合验收入口**：`reviewEvent(e, targetDomain)`（`review.mjs`），封闭白名单校验 `{ version: 1, eventId, timestamp, domain: { kind, domainId, sessionId }, scopeId, subjectId, topicKey, value }`，逐字段比对防拼接碰撞，仅同完整域且无风险返回 `{ decision: 'pass', event: <冻结副本> }`，否则 `{ decision: 'block' | 'redact' | 'abstract', event: null }`。
- **统一输入适配**：`adaptUnifiedInput(rawPayload, trustedContext)`（`adapter.mjs`），面向 `qq`/`bili`/`web`/`tool_result` 抽象字段；来源与权限仅取 `trustedContext`，分别校验分段文本、嵌套引用与多描述媒体，并做跨段拼接敏感扫描。
- **外发防护**：`guardOutbound(input, options)` / `createOutboundGuard(options)`（`outbound.mjs`），剥离全半角及嵌套内省与边界标签、异常堆栈与工具回执，保留合法 Markdown 与代码块；支持并发回合隔离、坏尾/断流/超限阻断及无原文 `snapshot(turnId)`。
- **批量与影子评估**：`evaluateBatch(cases, { shadow })`（`eval.mjs`），量化风险召回、误伤率、降级计数及 P50/P95 延迟。
- **共享策略**：`policy.mjs`（`VERIFIED_RESULTS` 不可伪造上游登记、`maxDecision` 单调不降级、禁止受限上游重放未核准新内容、`filterMediaItems` 共享媒体校验、无原文/无 ID `buildExplanation`）。

## 2. 离线验收结果

环境：`Node v24.16.0`（`win32 x64`），纯抽象夹具，无联网、无真实样本。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 44 | pass 44 | fail 0 | skipped 0`（含导出与行为快照、独立真值表与突变体对照、安全防旁路与随机变形矩阵、中英文及零宽混淆内省/工具边界标签全切点回归、流式全切点与并发超限、性能基线与差分回归）。
- 性能基线（种子 `20270101`）：流式单字符切割 P50 ~`1.1 ms`（优化前 `14.66 ms`）、128 并发回合 P50 ~`1.8 ms`（优化前 `18.51 ms`）、40 段跨段 ~20KB P50 ~`1.7 ms`、24KB 长中文 P50 ~`0.2 ms`。

## 3. 局限与剩余风险

- 尚未接入真实 `bridge/` 或 DSH 宿主生命周期进行联合验收，线上策略未做任何修改。
- 未在服务器隔离副本回放真实 QQ 历史样本，尚无真实对话分布下的召回/误伤统计。
- 确定性规则对未列入清单的自定义推理标记名、语义隐晦间接泄漏或非标准自定义密钥前缀存在漏检风险。

## 4. 回退说明

本模块完全独立于 `modules/r8-filter/` 内，无全局副作用与持久化变更。若需回退，只需移除调用方对 `modules/r8-filter/index.mjs` 的显式引用，或回滚 `feature/r8-filter` 分支提交即可。
