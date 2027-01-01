# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅改动 `modules/r8-filter/`。

## 1. 运行必需文件（共 11 个，不含 `test/` 与文档）

`index.mjs`、`constants.mjs`、`contract.mjs`、`rules.mjs`、`redact.mjs`、`policy.mjs`、`filter.mjs`、`review.mjs`、`adapter.mjs`、`outbound.mjs`、`eval.mjs`。

## 2. 对外接口与最小接入示例

- **旧入口**：`createCognitiveFilter(options)` / `filterContent(rawInput, options)`（支持 `mode: 'shadow'` 仅观测模式）。
- **联合验收入口**：`reviewEvent(e, targetDomain, options?)`（`options.ttlClass` 仅接受 `'short_term' | 'long_term'`，未传保持 8 字段旧结构，拒绝自报）。
- **统一输入适配**：`adaptUnifiedInput(rawPayload, trustedContext)`（仅采信 `trustedContext`）。
- **外发防护**：`guardOutbound(input, options)` / `createOutboundGuard(options)`（UTF-8 字节限额、并发隔离、`sourceKey` 同号异源阻断、可选 `now`/`turnTimeoutMs` 离线 `sweep()` 清理、坏尾/断流/超限阻断及容量恢复不漏检）。
- **离线评估**：`evaluateBatch(cases, { shadow })`。

```js
import { adaptUnifiedInput, guardOutbound, reviewEvent } from './modules/r8-filter/index.mjs';

const inbound = adaptUnifiedInput(
  { text: '抽象输入文本' },
  { platform: 'qq', eventId: 'evt-1', at: 1735689600000, sourceDomain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' } },
);
const outbound = guardOutbound({ parts: [inbound.text], upstream: inbound });
const reviewed = reviewEvent(
  { version: 1, eventId: 'evt-1', timestamp: 1735689600000, domain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' }, scopeId: 'sc1', subjectId: 'su1', topicKey: 't1', value: '安全样本' },
  { kind: 'group_chat', domainId: 'd1', sessionId: 's1' },
  { ttlClass: 'short_term' },
);
```

## 3. 离线验收结果

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 55 | pass 55 | fail 0 | skipped 0`
- 已覆盖：
  - 独立打包与跨进程重启（[test/packaging.test.mjs](test/packaging.test.mjs)）、会话清理与中断安全（[test/session.test.mjs](test/session.test.mjs)）、真流式 P0 回归（[test/streaming_p0.test.mjs](test/streaming_p0.test.mjs)）及发送前最后检查（[test/presend.test.mjs](test/presend.test.mjs)）：覆盖 11 个运行文件裸导入、跨进程序列化 `upstream` 阻断、UTF-8 字节限额、取消/重放/同号异源/虚拟时钟清理、单字与随机切分零泄漏、非 BMP 代理对拆分、以及输入→多段/流式→撤回→异常降级端到端与整段一致性。
  - 离线可观测性（[test/observability.test.mjs](test/observability.test.mjs)）：四阶段串联、重启丢失来源、拼接重放、回退单阶段、故障注入与 < 4 KB 脱敏摘要；样本不足返回 `insufficient_data`。
  - 主线可用指标：`decisions`、`degradedCount`、`streamCancelled`、`streamOverflow`、`riskRecallRate`、`falsePositiveRate`、`latencyP50Ms`/`latencyP95Ms`。
  - 待补指标：真实桥/宿主的端到端会话丢弃率、真实 QQ 历史样本误伤/漏出分布、跨进程持久化审计计数。

## 4. 未覆盖项与回退安全注意

- **超限、误伤与不支持的语义**：
  - **超限**：单段文本限 `32 KiB` UTF-8 字节、跨段总长限 `64 KiB`、结构化嵌套限 6 层 / 64 键、流式默认 `128` 并发回合与 `32 KiB` 缓冲，超限一律保守降级阻断。
  - **误伤边界**：独立真值表与 40+ 样本回归已验证中文技术标记、HTML 示例、围栏代码块、型号、时间戳、Emoji ZWJ 及 `tokenCount`/`passwordPolicy` 等零误伤；但流式遇超长无空白 ASCII 串超 `maxBufferChars` 会触发超限阻断。
  - **不支持的语义**：不直接拉取/解析多媒体二进制或外链（只接已有文本描述）；不执行模型语义级间接注入推理；不信任内容自报来源或权限；未接入真实 `bridge/`、`memory` 分支与 DSH 宿主及真实 QQ 历史样本。
- **回退与关闭保护注意**：本模块无全局副作用与持久化变更，回退只需移除调用方引用或回滚本分支。**关闭保护或回退时严禁直接跳过滤网将未核准外部内容或跨区记忆原样放行**，应切换为保守阻断占位或保留单阶段出口过滤（`guardOutbound`）兜底。
