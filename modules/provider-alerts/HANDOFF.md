# 上游模型接口异常与额度告警模块 · 交接说明 (`modules/provider-alerts/`)

- 分支：`feature/r6-quota`
- 唯一写入路径：`modules/provider-alerts/`（零外部依赖，Node 24 原生 ESM，无后台定时器，不发聊天消息，不切换模型，不改动既有模块/桥/费用页/B 站限额）
- 复用已有代码：直接复用 `modules/tool-trace/sanitize.mjs`（`isValidTs`、`sanitizeAnonymousId`、`classifyError`）与 `modules/tool-trace/constants.mjs`（`ERROR_KINDS`）；单测侧通过 `bridge/src/delivery-audit-classifier.mjs`（`classifyOutboundRisk`）交叉验证脱敏与安全提示语。

## 1. 目录结构

```text
modules/provider-alerts/
├── index.mjs              # 统一对外导出
├── constants.mjs          # 异常分类、原因码、告警/恢复事件类型、默认阈值、安全提示语枚举
├── classify.mjs           # classifyProviderError(input)：纯内存瞬态识别，区分 quota / rate_limit / network / auth / server / client / local_limit / unknown
├── sanitize.mjs           # 上游/模型/匿名 ID 白名单校验、冻结脱敏运维事件构造、群聊技术日志泄漏检测
├── monitor.mjs            # createProviderAlertMonitor({ emit, now, thresholds, recoverySuccessThreshold, maxProviders, onEmitError })
├── wrapper.mjs            # wrapProviderCall(monitor, fn, opts)：只读观测包装器（不重试、不切模型、不消费 Response 流）
├── test/
│   ├── classify.test.mjs  # 402 insufficient_user_quota、限流、网络/超时/DNS/502/504、本地预算与 B 站限额排除
│   ├── monitor.test.mjs   # 3 次 402 + 69 笔完成历史回放、跨上游隔离、混合异常、恢复后再告警、emit 故障隔离
│   └── safety.test.mjs    # 密钥/原文/URL/群号/堆栈哨兵零泄漏审计、群聊技术日志检测、mock 传输包装器语义保真
└── HANDOFF.md             # 本文档
```

## 2. 核心行为与契约

1. **异常分类 (`classifyProviderError`)**：
   - `quota`：HTTP `402`、`insufficient_user_quota`、`insufficient_quota`（含 429 + `insufficient_quota`）、`insufficient_balance`、`credit_balance_too_low`、`billing_hard_limit_reached`、`quota_exceeded`。
   - `rate_limit`：HTTP `429`/`529`、`rate_limit_exceeded`、`overloaded_error`、`concurrency_limit`（不与余额不足混淆）。
   - `network`：`fetch failed` 嵌套 `.cause`（循环保护）、`ECONNREFUSED`/`ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`/TLS 错误、`TimeoutError`、`HTTP 502/504/522/524`。
   - `local_limit`：本地预算（`budget`、`origin-daily-limit`、`circuit-open`）与 B 站分享限额（`bili_share_limit` 等）显式隔离，**不触发上游额度告警**。
   - `auth` / `server` / `client` / `unknown`：独立分类，不误报为余额不足。
2. **告警去重与恢复检测 (`createProviderAlertMonitor`)**：
   - 按清洗后的 `provider` 独立建状态；无效或缺失 `provider` 拒收，**绝不允许不同上游的成功互相清除告警**。
   - 默认阈值：`quota: 1`（首次即告警，`severity: 'critical'`）、`rate_limit: 3`、`network: 3`（均可配置或显式设 `null` 关闭）。
   - 连续同类异常仅发 1 条 `provider_alert`（后续计入 `suppressedCount`）；仅当**同一上游**成功达到 `recoverySuccessThreshold`（默认 `1`）时，发出 1 条 `provider_recovered`（携带 `incidentId`、`failureCount`、`suppressedCount`、`durationMs`），后续持续成功不再重复通知。
   - 恢复后再次发生额度不足会开启新 `incidentId` 重新告警。
   - `emit` 同步抛错、异步 reject 或永不 resolve 均被隔离，不中断调用方，仅以固定枚举 `'emit_threw'`/`'emit_rejected'` 通知 `onEmitError`。
3. **脱敏与禁向群聊泄漏**：
   - 原始 `message`、`stack`、`body`、`headers`、`Authorization`、API Key、URL、群号/QQ 号仅在分类阶段瞬态读取，**绝不进入运维事件、状态快照或内部缓存**。
   - 输出事件固定 `channel: 'ops'`、`deliverToChat: false` 且 `Object.freeze`。
   - 提供 `detectProviderTechLogLeak(text)` 与 `safeUserNoticeFor(kind)`（对齐 `delivery-audit-classifier.mjs` 的 `SAFE_FIXED_NOTICES`）供主线群聊出站防泄漏复核；本模块本身不发送任何消息。

## 3. 建议主线接入点（本分支未改动主线）

- `bridge/src/small-llm.mjs`（`SmallLlmClient.run`）与 `bridge/adapters/dsh-bridge-context/request-meter.mjs` / `memory/llm.mjs` 上游调用处：按各自上游标识调用 `monitor.recordOutcome(...)` 或 `monitor.wrap(...)`，并将 `emit` 接到只读运维事件流/健康观测。
- 群聊回复兜底处：禁止透传上游错误文本，可结合 `safeUserNoticeFor(kind)` 与既有 `delivery-audit-classifier.mjs`。

## 4. 离线验证命令与结果

- 环境：Node `v24.16.0`（Windows PowerShell 5.1）
- 命令：`node --test modules/provider-alerts/test/*.test.mjs`
- 结果：**13 / 13 通过，0 失败，0 跳过**（含历史 `3 次 402 insufficient_user_quota + 69 笔完成` 离线回放、跨上游隔离、哨兵零泄漏审计与 mock 传输测试）。

## 5. 未验证项与回退

- **未验证项**：尚未接入真实 `bridge/`、`SmallLlmClient`、`request-meter.mjs` 或 `memory/llm.mjs` 跑真实宿主链路；未在 Linux/WSL 环境复跑；未接入线上真实上游报错样本（仅覆盖离线标量与模拟传输）。
- **回退方式**：本模块零全局副作用、无持久化，删除 `modules/provider-alerts/` 或移除主线显式调用即可完全回退。
