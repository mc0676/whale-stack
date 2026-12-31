# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs` / `contract.mjs` / `rules.mjs` / `redact.mjs`：基础枚举、信封与可见性校验、完整隔离键规则、跨段遮蔽与无 ID 抽象提示。
- `policy.mjs`：统一离线策略核心（`DECISION_SEVERITY`、`maxDecision`、`extractUpstreamState`、`buildExplanation`、`toShadowResult`），确保四阶段单调不降级（`block > abstract > redact > pass`），禁止上游 `block`/`redact`/`abstract` 在下游被原文覆盖，且所有可解释原因与抽象呈现不含原文和可识别 ID。
- `filter.mjs`：旧入口 `createCognitiveFilter(options)` / `filterContent(rawInput, options)`（支持 `mode: 'shadow'` 仅观测模式，并在 `output` 通道共用 `guardOutbound`）。
- `review.mjs`：三模块联合验收接口 `reviewEvent(e, targetDomain)`。
- `adapter.mjs`：面向 `qq`/`bili`/`web`/`tool_result` 的统一输入适配 `adaptUnifiedInput(rawPayload, trustedContext)`（支持 `upstream` 单调继承，区分策略阻断与契约/异常降级）。
- `outbound.mjs`：外发防护 `guardOutbound(input, options)` 与流式并发防护 `createOutboundGuard(options)`（支持 `upstream` 单调继承与无原文 `snapshot(turnId)`）。
- `eval.mjs`：批量与影子评估 `evaluateBatch(cases, { shadow })`（分离观测与强制结果、显式统计 `degradedCount`、无真实输出，并量化误伤率、漏出率及 P50/P95 延迟）。
- `index.mjs`：统一导出全部新旧接口。

## 2. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 33 | pass 33 | fail 0 | skipped 0`（约 382 ms）
- 已覆盖：
  - 旧入口（11 项）、`reviewEvent`（6 项）、`adaptUnifiedInput` 与 `evaluateBatch`（5 项）、`guardOutbound` 与 `createOutboundGuard`（7 项）。
  - 统一策略与影子评估（4 项）：跨阶段 `upstream` `block`/`redact`/`abstract` 单调不可逆覆盖、无原文/无 ID 可解释原因与抽象提示、`createCognitiveFilter({ mode: 'shadow' })` 及 `evaluateBatch(..., { shadow: true })` 观测/强制分离与降级可见、抽象样本矩阵（同名人物跨区、跨渠道、嵌套引用、多媒体、流式回执与 `abort` 取消）误伤 `0%`、漏出 `0%` 与延迟测量。

## 3. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收，线上策略未做任何修改。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：确定性规则对未列入清单的自定义推理标记名、语义隐晦的间接泄漏或非标准自定义密钥前缀仍存在漏检风险。
