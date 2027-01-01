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
- 结果：`tests 54 | pass 54 | fail 0 | skipped 0`
- 已覆盖：
  - 独立打包与跨进程重启（[test/packaging.test.mjs](test/packaging.test.mjs)）、会话清理与中断安全（[test/session.test.mjs](test/session.test.mjs)）及真流式 P0 回归（[test/streaming_p0.test.mjs](test/streaming_p0.test.mjs)）：仅拷贝 11 个运行文件至含中文与空格的临时目录、任意工作目录与干净环境变量下裸导入 `index.mjs` 正常运行并零污染退出；跨进程序列化 `upstream` 后保守阻断；UTF-8 字节限额与全阶段 `diagnostic` 无用户 ID/正文；取消后迟到片段、重复结束、同 `turnId` 异 `sourceKey` 串流、虚拟时钟超时 `sweep()`、单字符/任意两段/随机切分防 `password=` 与邮箱泄漏、非 BMP 代理对拆分及容量打满后恢复均无泄漏。
  - 离线可观测性（[test/observability.test.mjs](test/observability.test.mjs)）：四阶段串联、重启丢失来源、拼接重放、回退单阶段、故障注入与 < 4 KB 脱敏摘要；样本不足返回 `insufficient_data`。
  - 主线可用指标：`decisions`、`degradedCount`、`streamCancelled`、`streamOverflow`、`riskRecallRate`、`falsePositiveRate`、`latencyP50Ms`/`latencyP95Ms`。
  - 待补指标：真实桥/宿主的端到端会话丢弃率、真实 QQ 历史样本误伤/漏出分布、跨进程持久化审计计数。

## 4. 未覆盖项与回退安全注意

- **未覆盖项**：尚未接入真实 `bridge/`、`memory` 分支与 DSH 宿主联合验收；未在服务器隔离副本回放真实 QQ 历史样本；确定性规则对未列入清单的自定义标签名或语义隐晦间接泄漏仍存在漏检风险。
- **回退与关闭保护注意**：本模块无全局副作用与持久化变更，回退只需移除调用方引用或回滚本分支。**关闭保护或回退时严禁直接跳过滤网将未核准外部内容或跨区记忆原样放行**，应切换为保守阻断占位或保留单阶段出口过滤（`guardOutbound`）兜底。
