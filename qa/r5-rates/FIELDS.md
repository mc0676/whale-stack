# 倍率与计费离线对账字段说明（qa/r5-rates）

本文档记录对既有计量/成本代码的只读口径核查结果，以及本离线对账工具 `reconcile.mjs` 的输入输出字段规范。仅使用抽象字段名与口径定义，不包含任何个人账单、账户信息、请求原文或密钥。

## 一、既有代码适用范围与缺口（只读核查）

| 文件 | 现有口径与适用范围 | 已确认缺口 / 缺失证据 |
| --- | --- | --- |
| `qa/cache-cost/cost.mjs` | 纯函数 `compare(before, after, rates)`；输入 `{input, cached, output}` 且假设 `input` 已含 `cached`；单价为每百万 Token 美元价，假定单价已含倍率。适用于同价双方案缓存命中率对比。 | 不支持 `cacheWrite` 与独立 `reasoning`；不支持 `inclusive`/`exclusive` 切换；`cached` 缺失/null 时直接抛错（不能输出上下界区间）；不拆分模型/分组/渠道倍率；不支持币种/额度单位/汇率转换、舍入、最低扣费、退款/赠金；不识别重复扣费、重试、工具续调与跨日延迟。 |
| `bridge/adapters/dsh-bridge-context/request-meter.mjs` | `usageOf(u)` 计算 `input = u.inputTokens + cached + write`，并校验 `u.totalTokens === input + outputTokens`。适用于 `inputTokens` 仅表示未命中缓存部分的宿主回调。 | ① 若上游返回的 `inputTokens` **已含**缓存读/写，`totalTokens` 校验将失败并使 `usageOf` 返回 `null`，导致预留无法结算；② `reserve()` 传入 `Buffer.byteLength(JSON.stringify(...)) + 128` 作为 `size`（UTF-8 字节数充当 Token 估算，非精确分词）；③ `settle()` 只向 `model_budget.py` 传入合计 `prompt_tokens: usage.input` 与 `completion_tokens: usage.output`，丢失 `cached`/`cacheWrite` 拆分。 |
| `memory/tools/model_budget.py` | SQLite 表 `model_usage` 仅记录 `ticket, turn, day, model, origin, input, output, total, micro_cny, in_rate, out_rate, settled, stamp`；按 UTC+8 自然日 `(stamp+28800)//86400` 归档，用于预算预留与本地结算拦截。 | 缺少 `cache_read`、`cache_write`、缓存读写单价、`channel`、`multiplier`、`currency`、`fx_rate` 与上游 `request_id`；`settle()` 将全部 `prompt_tokens` 按 100% `in_rate` 计费（有缓存命中时显著高估成本）；整数 `micro_cny/token` 单价难以无损表达小数元/百万 Token 价格；未记录供应商实际扣费用于事后对账。 |
| `bridge/src/budget-view.mjs` | 只读汇总 `model_usage` 按 UTC+8 自然日 `calendarDayKey` 与 `origin` 分组输出 `calls/input/output/charge/reserved/pending` 及近 7 日趋势。 | 汇总 `charge` 混入未结算预留（`settled=0` 的 `reserved`）；无按模型/渠道/倍率/缓存命中率拆分；无外部账单、退款、赠金及多客户端共享账户隔离。 |

## 二、四类概念强制分离

对账时以下四类量不得混用或互相反推：

1. **额度页百分比**：如 5 小时 / 周窗口消耗占比、剩余额度百分比。无绝对分母时不可反推唯一 Token 单价或金额。
2. **供应商账单金额**：实际扣费、退款、赠金、余额前后差（带明确币种或额度点数单位）。
3. **渠道/模型/分组倍率**：标价基准之上的缩放系数（例如模型倍率、分组倍率、渠道折扣或溢价倍率）。
4. **原始 Token 数**：`input`、`cacheRead`、`cacheWrite`、`output`、`reasoning`（须先核实 `input` 是否已含 `cacheRead`/`cacheWrite`，以及 `output` 是否已含 `reasoning`）。

## 三、离线对账输入 schema

顶层 JSON 对象：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `currency` | `'USD' \| 'CNY' \| 'micro_cny' \| 'quota'` | 否 | 目标统一核算币种，默认 `'CNY'`。 |
| `timezoneOffsetMinutes` | integer | 否 | 自然日对齐时区偏移（分钟），默认 `480`（UTC+8）。 |
| `primaryClient` | string | 否 | 主客户端标识；若某笔 `clientTag` 与之不同则标记 `sharedClient: true`。 |
| `fx` | object | 否 | 显式汇率配置：`{ usdToCny?, quotaPerUsd?, quotaPerCny? }`。缺必需汇率时不猜值。 |
| `rounding` | object | 否 | `{ mode: 'none'\|'half_up'\|'half_even'\|'ceil'\|'floor', quantum?: number, stage?: 'quota'\|'currency', minCharge?: number }`。 |
| `aliases` | object | 否 | 模型别名映射 `{ [alias]: canonicalModel }`。 |
| `duplicateWindowMs` | integer | 否 | 无 `requestId` 时疑似重复判定窗口（毫秒），默认 `2000`。 |
| `tariffs` | array | 否 | 计价表数组，严禁跨渠道套用。 |
| `records` | array | 是 | 逐笔脱敏消费/退款/赠金记录。 |
| `quotaSnapshots` | array | 否 | 额度百分比或余额前后差快照（仅用于隔离记录，不反推单价）。 |

### `tariffs[]` 计价表项

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `channel` | string | 渠道/路由标识，严格精确匹配（无跨渠道回退）。 |
| `model` | string | 规范模型名（或经过 `aliases` 映射后的名称）。 |
| `currency` | string | 单价单位（默认 `'USD'`），每 1,000,000 Token 价格。 |
| `inputRate` | number | 未命中输入单价（每 1M Token）。 |
| `cacheReadRate` | number \| null | 缓存读取单价（每 1M Token）；缺省时标记不确定。 |
| `cacheWriteRate` | number \| null | 缓存写入单价（每 1M Token）；未提供且 `cacheWrite > 0` 时标记缺失。 |
| `outputRate` | number | 输出单价（每 1M Token）。 |
| `reasoningRate` | number \| null | 独立推理输出单价（仅 `reasoningMode: 'separate_output'` 时生效，缺省取 `outputRate`）。 |
| `inputMode` | `'inclusive' \| 'exclusive'` | 渠道 `input` 是否已包含 `cacheRead`。 |
| `inputIncludesCacheWrite` | boolean | 当 `inputMode='inclusive'` 时，`input` 是否同时包含 `cacheWrite`（默认 `false`）。 |
| `reasoningMode` | `'included_in_output' \| 'separate_output'` | `output` 是否已包含 `reasoning`（默认 `'included_in_output'`）。 |
| `modelMultiplier` | number | 标价基础上的模型倍率（默认 `1`）。 |
| `groupMultiplier` | number | 分组倍率（默认 `1`）。 |
| `channelMultiplier` | number | 渠道倍率（默认 `1`）。 |
| `discount` | number | 折扣系数（默认 `1`，如 `0.9` 表示九折）。 |
| `minCharge` | number | 单笔最低扣费（计价表币种，默认 `0`）。 |
| `effectiveFrom` / `effectiveTo` | ISO string | 生效时间窗口（可选，半开或闭区间均按时间戳比较）。 |

### `records[]` 记录项

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 本地行标识（可选，仅用于输出索引）。 |
| `requestId` | string \| null | 上游请求唯一标识（脱敏）。同 `requestId` 多笔 `charge` 判为已证实重复扣费。 |
| `turnId` | string \| null | 会话回合标识（脱敏）。用于识别同回合失败后重试（`retry_attempt`）。 |
| `clientTag` | string \| null | 调用方/客户端标识，用于区分共享账户的其他客户端消费。 |
| `kind` | `'charge' \| 'refund' \| 'grant'` | 记录类型，默认 `'charge'`。退款与赠金独立核算，不混入毛扣费。 |
| `status` | `'ok' \| 'failed' \| 'aborted' \| 'error'` | 请求状态，默认 `'ok'`。 |
| `requestedAt` | ISO / epoch | 请求发起时间。 |
| `billedAt` | ISO / epoch | 入账时间（若与 `requestedAt` 跨自然日则标记 `crossDayShift: true`）。 |
| `channel` | string | 渠道/路由标识。 |
| `model` | string | 账单模型名（将通过 `aliases` 归一化）。 |
| `input` | integer \| null | 输入 Token 数（按 `inputMode` 解释）。 |
| `cacheRead` | integer \| null | 缓存读取 Token 数；`null`/`undefined` 表示未知，输出上下界区间而不猜值。 |
| `cacheWrite` | integer \| null | 缓存写入 Token 数（默认 `0`）。 |
| `output` | integer \| null | 输出 Token 数。 |
| `reasoning` | integer \| null | 推理 Token 数（默认 `0`）。 |
| `inputMode` | `'inclusive' \| 'exclusive'` | 单笔覆盖口径（可选）。 |
| `inputIncludesCacheWrite` | boolean | 单笔覆盖（可选）。 |
| `reasoningMode` | `'included_in_output' \| 'separate_output'` | 单笔覆盖（可选）。 |
| `modelMultiplier` / `groupMultiplier` / `channelMultiplier` / `discount` | number | 单笔显式倍率覆盖（可选）。 |
| `actualCost` | number \| null | 实际扣费金额（退款/赠金填正数或按 `kind` 归集）。 |
| `actualCurrency` | string | `actualCost` 的币种或点数单位（默认取顶层 `currency`）。 |
| `minCharge` | number | 单笔覆盖最低扣费（可选）。 |
| `routeNote` | string | 脱敏路由备注（例如回退标记）。 |

### `quotaSnapshots[]` 额度与余额快照项

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `label` | string | 快照说明。 |
| `windowType` | `'5h' \| 'weekly' \| 'balance_diff' \| 'other'` | 窗口类型。 |
| `usedPercent` | number \| null | 窗口消耗百分比（0–100）。 |
| `balanceBefore` / `balanceAfter` | number \| null | 余额前后值。 |
| `currency` | string | 余额币种。 |
| `periodStart` / `periodEnd` | ISO string | 统计起止时间。 |

工具对所有 `quotaSnapshots` 固定输出 `unitPriceInferable: false`，禁止仅凭百分比或余额差反推唯一单价。

## 四、有效倍率与差额定义

- `listBaseline`：不乘 `modelMultiplier`/`groupMultiplier`/`channelMultiplier`/`discount` 的标价基准（`cacheRead` 未知时返回 `{min, max}` 区间）。
- `expectedCost`：按显式倍率、折扣、最低扣费与舍入计算后的应扣金额（`cacheRead` 未知时返回 `{min, max}` 区间）。
- `diff`：`actualCost - expectedCost`（仅当两者均为确定标量时计算）。
- `effectiveMultiplier`：`actualCost / listBaseline`，**仅在 `listBaseline > 0` 且均为确定值时计算**；否则返回 `null`（严禁产出 `NaN` 或 `Infinity`）。
- `explainedRatio`：汇总层 `(actualChargeTotal - |diffTotal|) / actualChargeTotal` 截断至 `[0, 1]`（仅在分母大于零且全量可算时计算）。
