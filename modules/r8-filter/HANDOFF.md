# R8 认知滤网 · 交接说明 (`modules/r8-filter/`)

`feature/r8-filter` 分支（基线 `4e30cdb`）的独立离线 Node 24 ESM 模块（零外部依赖、无网络请求、无全局副作用），仅修改 `modules/r8-filter/`。

## 1. 模块结构

- `constants.mjs` / `contract.mjs` / `rules.mjs` / `redact.mjs` / `filter.mjs`：旧入口 `createCognitiveFilter` / `filterContent` 与基础域隔离、可见性及跨段敏感扫描。
- `review.mjs`：三模块联合验收接口 `reviewEvent(e, targetDomain)`。
- `adapter.mjs`：面向 `qq`/`bili`/`web`/`tool_result` 的统一输入适配 `adaptUnifiedInput(rawPayload, trustedContext)`。
- `outbound.mjs`：纯离线外发防护 `guardOutbound(input, options)` 与流式并发防护 `createOutboundGuard(options)`（内省标记嵌套剥离、全半角模型边界标签、异常堆栈与工具错误剥离、合法技术讨论与代码块保留、未判明片段暂留不抢发、坏尾/断流/超限保守阻断及并发回合隔离）。
- `eval.mjs`：批量风险召回与误伤评估 `evaluateBatch(cases)`。
- `index.mjs`：统一导出全部新旧接口。

## 2. 统一输入与外发防护用法

```js
import { adaptUnifiedInput, createOutboundGuard, guardOutbound } from './modules/r8-filter/index.mjs';

// 1) 统一输入（来源与权限仅由调用方 trustedContext 提供）
const inbound = adaptUnifiedInput(
  { segments: [{ kind: 'text', text: '抽象文本' }], media: [{ kind: 'image', description: '图表描述' }] },
  { platform: 'qq', eventId: 'evt-1', at: 1735689600000, sourceDomain: { kind: 'group_chat', domainId: 'd1', sessionId: 's1' } },
);

// 2) 多段外发防护
const multiOut = guardOutbound({ parts: ['第一段回复', '第二段回复'] });

// 3) 流式外发防护（隔离并发回合，坏尾/断流不抢发）
const streamGuard = createOutboundGuard({ maxActiveTurns: 128, maxBufferChars: 32768 });
const chunkRes = streamGuard.push('turn-1', '流式分块内容');
const endRes = streamGuard.flush('turn-1'); // 异常中断调用 streamGuard.abort('turn-1')
```

## 3. 离线验收结果

环境：Node `v24.16.0`（Windows PowerShell），纯抽象夹具。

- 命令：`node --test modules/r8-filter/test/*.test.mjs`
- 结果：`tests 29 | pass 29 | fail 0 | skipped 0`（约 312 ms）
- 已覆盖：
  - 旧入口（11 项）与 `reviewEvent`（6 项）：四通道通过、完整隔离键防越域、白名单冻结复制、拼接碰撞阻断、零宽/控制字符阻断与多语言/Emoji 零误伤。
  - `adaptUnifiedInput` 与 `evaluateBatch`（5 项）：`qq`/`bili`/`web`/`tool_result` 仅采信可信上下文、跨段/跨字段拼接秘密遮蔽、引用/媒体域冲突保守阻断、嵌套引用、60 段性能与超限降级。
  - `guardOutbound` 与 `createOutboundGuard`（7 项）：全半角与嵌套 `<think>`/`<thought>`/`<introspect>`/`<user_message>`/`<analysis>`/`<tool_result>`/`【思考过程】`、模型边界标签、JS/Python 异常堆栈与工具回执剥离；由单一最终清洗结果派生 `text` 与 `parts`，确保全切点 `JSON.stringify` 不含哨兵，坏尾处理与流式一致，合法 Markdown 与代码块保留；提供无原文 `snapshot(turnId)`、断流 `abort` 丢弃坏尾、并发乱序回合隔离、容量超限阻断及批量风险召回 `100%`/误伤 `0%` 评估。

## 4. 剩余风险与未覆盖项

- **未接真实桥与宿主**：尚未接入 `bridge/` 或 DSH 宿主生命周期进行联合验收，线上策略未做任何修改。
- **未测真实历史样本**：仅基于离线抽象夹具验证，尚无服务器隔离副本上的真实 QQ 历史事件召回率/误伤率数据。
- **规则边界**：依赖确定性规则与深度计数扫描，对未列入清单的自定义推理标记名、语义隐晦的间接泄漏或极长跨块堆栈边界仍存在漏检风险。
