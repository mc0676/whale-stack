# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs` / `contract.mjs` / `rules.mjs` / `redact.mjs`：基础枚举、信封与可见性校验、完整隔离键规则、跨段遮蔽与无 ID 抽象提示。
- `policy.mjs`：统一离线策略核心（`VERIFIED_RESULTS` 不可伪造上游登记、`DECISION_SEVERITY`、`maxDecision`、`extractUpstreamState`、`isUnapprovedReplayAfterRedact`、`buildExplanation`、`toShadowResult`）。拒绝伪造或标签与 `diagnostic` 不一致的 `upstream`；当上游已受限（`redact`/`abstract`/`block`）时，严禁下游重放未经核准的新内容，仅允许继续传递已核准的脱敏/抽象结果。
- `filter.mjs`：旧入口 `createCognitiveFilter(options)` / `filterContent(rawInput, options)`（支持 `mode: 'shadow'` 仅观测模式，并在 `output` 通道共用 `guardOutbound`）。
- `review.mjs`：三模块联合验收接口 `reviewEvent(e, targetDomain)`。
- `adapter.mjs`：面向 `qq`/`bili`/`web`/`tool_result` 的统一输入适配 `adaptUnifiedInput(rawPayload, trustedContext)`（支持 `upstream` 单调继承，区分策略阻断与契约/异常降级）。
- `outbound.mjs`：外发防护 `guardOutbound(input, options)` 与流式并发防护 `createOutboundGuard(options)`（支持 `upstream` 单调继承与无原文 `snapshot(turnId)`）。
- `eval.mjs`：批量与影子评估 `evaluateBatch(cases, { shadow })`（分离观测与强制结果、显式统计 `degradedCount`、无真实输出，并量化误伤率、漏出率及 P50/P95 延迟）。
- `index.mjs`：统一导出全部新旧接口。

## 2. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 41 | pass 41 | fail 0 | skipped 0`（约 580 ms）
- 已覆盖：
  - 旧入口（11 项）、`reviewEvent`（6 项）、`adaptUnifiedInput` 与 `evaluateBatch`（5 项）、`guardOutbound` 与 `createOutboundGuard`（7 项）。
  - 安全防旁路与随机变形矩阵（3 项）：复现并阻断 `adaptUnifiedInput` `redact` 后下游重放未核准新秘密值（覆盖 `guardOutbound`/`adaptUnifiedInput`/`filterContent`/`createOutboundGuard`），拒绝伪造与标签不一致上游，30 组随机切点变形矩阵覆盖全部出口零泄漏。
  - 性能收敛与差分回归（2 项，[perf.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-filter/modules/r8-filter/test/perf.test.mjs)，与生产入口隔离）：
    - 环境：`Node v24.16.0` · `win32 x64 (12 vCPU)` · PRNG 种子 `20270101` · 预热 5 轮 / 实测 25 轮（并发 128 回合为预热 2 轮 / 实测 10 轮）。
    - 优化手段：在 `outbound.mjs` 模块加载期预编译 `INTROSPECTION_MATCHERS` 正则并加 `<`/`＜` 快速路径，避免每块编译 28~56 个 `RegExp`；`closedSet` 改用 `Set` $O(1)$ FIFO 淘汰并在退出时显式清空 `buffer`。
    - 对照结果（优化前 -> 优化后）：流式单字符切割 200 字符 P50 `14.66 ms -> 0.927 ms`（P95 `19.445 ms -> 1.361 ms`）；128 并发回合 P50 `18.512 ms -> 1.492 ms`（P95 `23.116 ms -> 2.61 ms`）；40 段跨段 ~20KB P50 `4.064 ms -> 1.157 ms`；24KB 长中文 P50 `0.626 ms -> 0.221 ms`；最坏 ReDoS 样本 `2.46 ms -> 1.21 ms`。
    - 未做优化部分及原因：`redact.mjs` 跨段正则与 `filter.mjs` 深层结构冻结本身 P50 已低于 `0.2 ms`，继续微优化会增加复杂度且收益极低，故保持原实现以优先保障可读性与隐私安全不降级。
  - 独立参考真值表与反例修复（3 项，[reference.test.mjs](file:///C:/Users/vomag/Pictures/claude/code/whale-r8-filter/modules/r8-filter/test/reference.test.mjs)）：手工真值表分组覆盖中文技术标记、HTML 示例、代码块、型号、普通时间、emoji、安全/泄漏路径、异常占位符与内省/工具标记，交叉比对整段、随机切分、流式与多入口（含故意错误突变体对照证明断言有效）；发现并修复 `filterContent`/`adaptUnifiedInput` 的深层 `structured` 字符串叶子未剥离 `<think>`/`<tool_result>` 标记的最小反例。

## 3. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收，线上策略未做任何修改。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：确定性规则对未列入清单的自定义推理标记名、语义隐晦的间接泄漏或非标准自定义密钥前缀仍存在漏检风险。
