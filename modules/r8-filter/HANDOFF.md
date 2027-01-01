# R8 认知滤网 · 上线决策与接入说明 (`modules/r8-filter/`)

> 独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅改动 `modules/r8-filter/`。

## 1. 一页接入与禁用说明（主线接入者必读）

### 最短离线验收命令
```bash
node --test modules/r8-filter/test/*.test.mjs
```
- **通过判据**：`tests 55 | pass 55 | fail 0 | skipped 0`，无未捕获异常或超时。
- **失败判据**：任一测试失败、导出快照变更、诊断出现原文/用户 ID、或性能基线明显退化时禁止上线。

### 最小可运行接入示例（已实测输出 `{"inbound":"pass","out":"pass","stream":"流式回复","rev":"pass","ttl":"short_term"}`）
```js
import { adaptUnifiedInput, createOutboundGuard, guardOutbound, reviewEvent } from './modules/r8-filter/index.mjs';

const tc = { platform: 'qq', eventId: 'evt-1', at: 1735689600000, sourceDomain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' } };
const inbound = adaptUnifiedInput({ text: '抽象输入' }, tc);
const out = guardOutbound({ parts: [inbound.text], upstream: inbound });
const g = createOutboundGuard({ maxActiveTurns: 128, maxBufferChars: 32768 });
const streamText = g.push('t1', '流式回复').emitted + g.flush('t1').emitted;
const rev = reviewEvent(
  { version: 1, eventId: 'evt-1', timestamp: 1735689600000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'su1', topicKey: 't1', value: '安全样本' },
  { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
  { ttlClass: 'short_term' },
);
```

### 禁用与回退规则（防意外放行）
- 本模块无全局状态持久化，回退只需移除主线对 `index.mjs` 的调用或回滚本分支。
- **严禁默认旁路**：默认旁路责任方为主线调用方（桥与宿主适配器）。**关闭保护或回退时，严禁直接跳过本模块将未核准外部内容或跨区记忆原样放行**；应切换为保守阻断占位，或保留单阶段 `guardOutbound` 兜底。
- **严禁重试被阻断内容**：当任一入口返回 `decision === 'block'` 时，**禁止把被阻断原文送回模型重试或二次改写**，必须直接丢弃原文并返回安全占位或抽象提示。

---

## 2. 上下游四阶段接线与责任边界

| 阶段 | 最小可信数据来源（由主线提供） | 适用公开入口 | 错误/阻断时动作 |
|---|---|---|---|
| **入站 (`input`)** | 可信上下文 `trustedContext`（`platform`、`eventId`、`at`、`sourceDomain`、`targetDomain`、`permissionScope`）与多媒体已有文本描述 | `adaptUnifiedInput(rawPayload, trustedContext)` 或 `filterContent({ channel: 'input', ... })` | `block` 时停止传递、不送模型重试；`redact` 时仅传脱敏结果与 `upstream` |
| **工具 (`tool_result`)** | 工具名与所属回合可信 `sourceDomain`、`eventId`、`at` 及 `upstream` | `adaptUnifiedInput(..., { platform: 'tool_result', ... })` 或 `filterContent({ channel: 'tool_result', ... })` | 阻断时仅返回安全占位，不将工具异常堆栈/路径注入模型上下文 |
| **记忆 (`memory`)** | 可信 `targetDomain`、检索域 `domain`、可选可信第三参 `{ ttlClass: 'short_term' \| 'long_term' }` | `reviewEvent(e, targetDomain, options?)` 或 `filterContent({ channel: 'memory', ... })` | `event === null` 时拒绝入库或拒绝跨区注入；`abstract` 时仅注入无 ID 抽象提示 |
| **出站 (`output`)** | 回合唯一 `turnId`、`sourceKey`、可信 `upstream` | 多段用 `guardOutbound({ parts, upstream })`；流式用 `createOutboundGuard()` 的 `push`/`flush`/`abort` | 阻断/超限/`abort` 时立即清空缓冲、丢弃坏尾，禁止发送未校验片段 |

### 关键接线约束
1. **流式 `push`/`flush` vs 分段最终值**：
   - `createOutboundGuard`：调用方只能发送 `push(turnId, chunk, { sourceKey, upstream }).emitted` 与 `flush(turnId).emitted` 的累加结果；`push` 途中会暂留未判明尾部（标签、密钥前缀、代理对、堆栈头），调用方**禁止跳过 `push` 直接发原始分块**，也**禁止在 `abort` 后发送任何残留**。
   - `guardOutbound({ parts, upstream })`：`text` 与 `parts` 由同一最终清洗结果派生（全清空时 `parts` 为 `[]`），避免 `text` 为空而 `parts` 残留哨兵。
2. **跨进程 `upstream` 信任损失**：`VERIFIED_RESULTS` 为进程内 `WeakMap`。经 JSON 序列化或跨进程重启恢复的 `upstream` 会失去内存印记，下游将保守判定为 `block`（`invalid_contract_degraded`），**不能跨进程继承信任**。

### 能力与待验矩阵

| 维度 | 模块已保证 | 主线仍须提供 | 自然流量待验 |
|---|---|---|---|
| **域隔离与权限** | 完整三元组 `(kind, domainId, sessionId)` 隔离；外部内容 `authorityGranted` 恒为 `false`；不信内容自报域/权限/`ttlClass` | 真实可信 `sourceDomain`/`targetDomain`/`permissionScope` 及 `turnId`+`sourceKey` | 真实多群/私聊/工具混合事件下的跨域误阻断率 |
| **敏感与标签防护** | UTF-8 字节限额（单段 32 KiB / 跨段 64 KiB）；跨段/跨行密钥、邮箱、全半角及零宽混淆内省/工具标签与堆栈剥离；`diagnostic` 不含原文与用户 ID | 把所有入站、工具、记忆、出站流量真实路由到对应入口，不留旁路 | 真实 QQ/B 站历史样本与长流式回复下的误伤率与漏出率 |
| **状态与降级** | 上游 `block`/`redact`/`abstract` 单调不降级；受限上游禁止重放未核准新内容；异常 fail-closed | 进程崩溃/重启后的会话重连策略与持久审计落盘 | 真实宿主生命周期下的并发内存水位与超时回收参数 |

---

## 3. 运行文件清单与已测证据

- **运行必需文件（11 个，不含 `test/` 与文档）**：`index.mjs`、`constants.mjs`、`contract.mjs`、`rules.mjs`、`redact.mjs`、`policy.mjs`、`filter.mjs`、`review.mjs`、`adapter.mjs`、`outbound.mjs`、`eval.mjs`。
- **全量离线测试**（`Node v24.16.0` · `win32 x64` · 纯抽象夹具）：`tests 55 | pass 55 | fail 0 | skipped 0`。
  - 覆盖：四通道基线、完整隔离键、多描述媒体、独立真值表（中文技术标记/HTML/代码块/型号/时间/Emoji/路径/占位符）与突变体对照、跨段与随机变形矩阵、中英文及零宽混淆标签全切点、最小打包（中文空格路径/干净环境/跨进程重启）、会话清理与虚拟时钟 `sweep()`、真流式 P0（单字/任意两段/随机切分/非 BMP 代理对）、发送前最后检查及 < 4 KB 离线可观测性摘要（[test/observability.test.mjs](test/observability.test.mjs)、[test/packaging.test.mjs](test/packaging.test.mjs)、[test/presend.test.mjs](test/presend.test.mjs) 等）。
- **性能基线**（种子 `20270101`）：200 字符流式单字符 P50 ~`0.95 ms`（优化前 `14.66 ms`）、128 并发回合 P50 ~`1.61 ms`（优化前 `18.51 ms`）、40 段跨段 ~51 KB P50 ~`1.26 ms`、~31.5 KB 长中文 P50 ~`0.21 ms`、最坏 ReDoS ~`1.04 ms`。

## 4. 局限与剩余风险

- **超限**：单段限 `32 KiB` UTF-8 字节、跨段限 `64 KiB`、结构化限 6 层 / 64 键、流式默认 `128` 并发回合与 `32 KiB` 缓冲；流式遇超长无空白 ASCII 串超 `maxBufferChars` 将触发保守阻断。
- **不支持的语义**：不拉取/解析多媒体二进制或外链（只接已有文本描述）；不执行模型语义级间接注入推理；未接入真实 `bridge/`、`memory` 分支与 DSH 宿主及真实 QQ 历史样本。
