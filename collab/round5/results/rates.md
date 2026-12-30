# 第五轮交接 · 倍率异常独立调查（rates）

- 分支：`feature/r5-rates`
- 基线：`5505762babf433f8ceb763f35a3a1304708d69c6`（任务标签 `local/r5-start`）
- 允许写入范围：`qa/r5-rates/`、`collab/round5/results/rates.md`
- 约束遵守：零生产变更、零依赖、零网络访问、零个人账单数据/截图/站点名/账户信息入库；所有夹具均为抽象合成标量。个人账单核对结果仅在对话中向用户汇报，不写入本仓库。

## 一、提交范围

- `qa/r5-rates/FIELDS.md`：只读口径核查表（`qa/cache-cost/cost.mjs`、`bridge/adapters/dsh-bridge-context/request-meter.mjs`、`bridge/src/budget-view.mjs`、`memory/tools/model_budget.py`）与统一离线对账字段 schema（强制分离额度百分比、账单金额、倍率与 Token 数）。
- `qa/r5-rates/reconcile.mjs`：零依赖纯函数离线对账引擎（Node 24 ES module）。
- `qa/r5-rates/cli.mjs`：离线 CLI（支持 `--fixture`、`--input <file>`、`--stdin` 与 `--format json|markdown`，无文件写入与网络 I/O）。
- `qa/r5-rates/fixtures.json`：抽象合成测试夹具（`ch-alpha`/`ch-beta`/`ch-gamma`、`model-a`/`model-b`、`2026-01-15`/`2026-01-16`）。
- `qa/r5-rates/reconcile.test.mjs`：15 项离线单元测试，覆盖全部验收场景。
- `collab/round5/results/rates.md`：本交接文件。

## 二、既有代码口径核查摘要（只读）

1. `qa/cache-cost/cost.mjs`：仅支持双方案 `{input, cached, output}`（`input` 已含 `cached`）同价对比；缺 `cacheWrite`、推理分离、`inclusive`/`exclusive` 切换、未知缓存上下界、倍率拆分、币种/额度/汇率转换、舍入、最低扣费、退款/赠金、重复/重试/工具续调与跨日对齐。
2. `bridge/adapters/dsh-bridge-context/request-meter.mjs`：`usageOf(u)` 假设 `inputTokens` 不含缓存并校验 `totalTokens === input + outputTokens`；若上游 `inputTokens` 已含缓存会导致返回 `null` 与预留未结算。`reserve()` 用 UTF-8 字节数充当 `size`，`settle()` 只传合计 `prompt_tokens`/`completion_tokens`，丢失缓存拆分。
3. `memory/tools/model_budget.py`：`model_usage` 缺 `cache_read`/`cache_write`/缓存单价/渠道/倍率/币种/汇率/上游 `request_id`；`settle()` 将全部 `prompt_tokens` 按 100% `in_rate` 扣费（缓存命中时高估成本）；整数 `micro_cny/token` 难以无损表达小数元/百万 Token 价格。
4. `bridge/src/budget-view.mjs`：仅按 UTC+8 自然日与 `origin` 汇总，未结算预留混入 `charge`，缺按模型/渠道/倍率/缓存命中率拆分。

## 三、离线工具能力

- 口径检测与防重复计入：`detectInputInclusion()` 对比 `inclusive` 与 `exclusive` 残差；`inclusive` 下 `cacheRead > input` 标为 `excess_cache` 异常且不产出负未命中输入。
- 缓存与推理：`full_hit`/`zero_hit`/`mixed`/`unknown`/`excess`；未知缓存输出 `{min, max}` 上下界而不猜值；支持 `cacheWrite` 与 `reasoningMode: included_in_output | separate_output`。
- 币种、汇率、舍入与财务调整：支持 `USD`/`CNY`/`micro_cny`/`quota` 显式汇率转换（缺汇率返回 `null` 不猜值）；支持 `none`/`half_up`/`half_even`/`ceil`/`floor` 与额度整数量子阶段舍入及 `minCharge`；独立核算 `refund`、`grant` 与 `sharedClient`。
- 严格渠道隔离与别名窗口：`resolveTariff()` 仅精确匹配 `(channel, canonicalModel)` 与生效时间窗口，绝不跨渠道借用价格。
- 异常归因：`classifyDuplicatesAndRetries()` 区分同 `requestId` 重复扣费（已证实）、无 ID 疑似重复（可能原因）、同回合失败后重试与递增输入的工具续调链；`evaluateQuotaSnapshots()` 固定标记 `unitPriceInferable: false`。
- 汇总输出：按请求、模型、渠道与自然日汇总 `listBaseline`、`expectedCost`、`actualCost`、`diff`、`effectiveMultiplier`（仅分母 > 0 时计算）、`explainedRatio`、剩余不确定性、已证实异常、可能原因与最小补充证据。

## 四、复现与实际测试结果

复现命令（仓库根目录）：

```bash
node --test qa/cache-cost/cost.test.mjs
node --test qa/r5-rates/reconcile.test.mjs
node qa/r5-rates/cli.mjs --fixture --format markdown
node collab/round5/check.cjs
git diff --check
```

实际结果：

- `node --test qa/cache-cost/cost.test.mjs`：**4/4 通过，0 失败**（duration 111ms）。
- `node --test qa/r5-rates/reconcile.test.mjs`：**15/15 通过，0 失败**（duration 282ms）。
  - 覆盖：缓存全命中/零命中/混合、`inclusive` 与 `exclusive` 口径识别、未知缓存区间、超额缓存、缓存写入与推理 Token（含/独立）、重复 `requestId`/疑似重复/重试/工具续调链、跨日时区与入账延迟、零费用/零分母保护、`half_up`/`half_even` 与额度量子舍入、`minCharge`/退款/赠金/共享客户端、币种与缺失汇率、严格渠道隔离、模型别名与生效窗口、额度百分比隔离、倍率跳变与缓存未命中归因、离线 CLI（json/markdown）。
- `node qa/r5-rates/cli.mjs --fixture --format markdown`：退出码 0，正确检出合成夹具中的 `multiplier_jump`（2x）、`duplicate_request_id`（1 组）、`intermittent_cache_miss_spike`、`cross_day_settlement_delay` 与 `unpriced_charges:1`。

## 五、未覆盖与待核项

- 未将任何真实账单数据、模型表或平台汇率写入仓库；具体账单逐笔结果仅存于本轮对话答复中。
- 实际生产环境的 `request-meter.mjs` 与 `model_budget.py` 本轮保持只读，未修改计费或预算拦截逻辑。
- 待核实项（需脱敏外部证据）：完整时间窗内的逐笔流水、各渠道/分组计价表及生效时间、上游唯一 `request_id` 与并发会话标识、平台实际汇率与舍入规则。

## 六、回滚与 Codex 集成建议

- 回滚方式：`git revert <commit>` 或丢弃 `qa/r5-rates/` 与 `collab/round5/results/rates.md`（均未触及主干运行代码）。
- 后续若 Codex 获授权改造本地计量口径，建议优先：① 核实各上游 `usage.inputTokens` 是否含缓存后修正 `request-meter.mjs` 的 `usageOf()`；② 在 `model_budget.py` 增加 `cache_read`/`cache_write` 列与独立费率（或浮点/高精度分数），避免缓存命中被按全额输入价结算；③ 将 `budget-view.mjs` 的 `charge` 与 `reserved` 拆分展示。
