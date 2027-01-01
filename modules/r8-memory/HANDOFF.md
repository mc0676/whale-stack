# R8 记忆深化模块 · 上线接入与禁用指南 (`modules/r8-memory/`)

纯离线 Node 24 ESM 建议引擎（零外部依赖、无 `node_modules`、无网络/付费调用、无落库、不改实际注入与权重）。

## 一页接入与禁用速查（主线视角）

- **启用方式**：仅导入运行时 9 文件中的 [index.mjs](index.mjs)，按需调用：
  - **增量账本** `createReviewedLedger()`：接收滤网 `pass` 行，维护可撤回、有界、零原文（仅 SHA-256 `valueHash`）快照，产出无正文 `interests`。
  - **建议选择器** `selectMemorySuggestions()`：在调用方扣除切窗增量与便签预留后的**剩余 UTF-8 字节预算**内，筛选近期相关结构化候选，保持引用完整。
- **立即禁用 / 最小回退**：主线出现任意异常时，关闭调用开关或回退至原有 `formatRecall` 路径（或移除 `modules/r8-memory/` 引用）；本模块未修改 `bridge/`、`memory/`、`contracts/`，回退零副作用。
- **上线失败判据（任一命中即阻断或回退）**：
  1. `node --test modules/r8-memory/test/*.test.mjs` 出现任意失败或跳过；
  2. `selectMemorySuggestions().usedBytes > byteBudget` 或 `stats.crossDomainLeaked > 0`；
  3. 任一 `interests`、`ledger.snapshot()`、`omitted`（不可见域/撤回/非法）或 `diagnostics` 回显原始正文、邮箱或不可信昵称；
  4. `node modules/r8-memory/bench/observability_check.mjs` 返回 `status: "fail"`。
- **最短离线验收命令**：
  ```sh
  node --test modules/r8-memory/test/*.test.mjs && node modules/r8-memory/bench/observability_check.mjs
  ```

---

## 1. 三类核心概念区分

| 概念 | 定位与状态 | 存储内容 | 主线用途 |
|---|---|---|---|
| **记忆账本** `createReviewedLedger` | 有状态、可增量、可撤回、支持快照重启 | 仅 `eventId`、`timestamp`、SHA-256 `valueHash`、域/主体元信息与墓碑（**零原文**） | 跨批次巩固与撤回防复活 |
| **兴趣信号** `interests` | 无正文事实摘要数组 `{ domain, scopeId, subjectId, topicKey, timestamp, eventIds }` | **不含 `value`/正文** | 供下游星系/索引感知已巩固事实，不直接拼入对话提示词 |
| **记忆选择器** `selectMemorySuggestions` | 无状态、只读筛选器 | 按 UTF-8 `byteBudget` 选出带完整 `quote` 的结构化建议与可追溯 `omitted` | 供上下文注入前裁剪与排序，不改实际注入和权重 |

## 2. 可信来源映射、旧数据兼容性与缺失字段处理

- **可信来源映射**：统一由 `(domain.kind, domain.domainId, domain.sessionId, scopeId, subjectId)` 构成无碰撞分区键；`domain.kind` 仅支持 `'group_chat' | 'private_chat'`，身份以平台可信 `authorId`/`qq` 为准，**严禁用昵称（`nickname`）判身份**。
- **与旧数据不兼容项及缺失字段处理**：
  1. **无时区时间字符串**：`parseTimestamp()` 拒绝无时区/纯日期字符串及非法日历（如 `02-30`），不替换为当前时间；接入层须将旧时间补全唯一偏移（如 `+08:00` 或 `Z`）或转为非负整数毫秒。
  2. **缺来源/无法映射身份的存量记录**：`adaptLegacyMemoryRecords()` 保守降级（`downgraded`、`backfilledCount: 0`），绝不推测补全旧证据。
  3. **`ttlClass` 位置与枚举**：滤网必须将 `ttlClass`（`'long_term' | 'short_term'`）置于 `row.event.ttlClass`；错放 `row.ttlClass` 顶层、未知枚举或与 `ephemeral` 冲突一律显式拒绝。
  4. **域格式混用**：`selectMemorySuggestions()` 禁止旧字符串 `sourceDomain` 匹配新版 `domain` 三元组 `trustedScope`，防伪造绕过。

## 3. 永久身份与 `sessionId` 换窗边界（A→B→A 规范）

- **`scopeId` + `subjectId` 是永久隐私与身份隔离边界**：私聊（如 `scope:private:<id>`）与群聊（如 `scope:group:<id>`）严禁通过删除或放宽 `scopeId`/`subjectId` 来换取跨窗连续性。
- **`domain.sessionId` 的正确语义**：`sessionId` 参与分区隔离；若需同域私聊 `A→B→A` 或重开窗口保持连续，`domain.sessionId` 应传入**稳定的会话/频道标识**（而非每次新建的临时 UI 标签页 ID）；若确实需要按临时窗口强隔离，则传入独立临时 `sessionId`。

## 4. 职责边界矩阵（模块保证 / 主线提供 / 自然流量待验）

| 维度 | 模块能保证什么 | 主线仍须提供什么 | 自然流量待验什么 |
|---|---|---|---|
| **预算与裁剪** | 严格 `usedBytes <= byteBudget`（含中文/换行/JSON 转义），完整保留 `quote`，防高频水话淹没 | 准确计算剩余预算（如 `12288 - 切窗增量 - 便签预留`）后再传入 `byteBudget` | 真实对话下 `2K/4K/8K` 注入覆盖率与回答质量 |
| **隐私与隔离** | `interests`/快照零原文，不可见域/撤回/非法候选不回显原始 `id`/正文 | 可信 `authorId` 与 `scopeId` 映射、撤回事件流同步送入 `retract()` | 真实群私混合、多端同人不同权限零泄露 |
| **时效与保护** | 长期事实不因默认 30 天误删，`short_term` 1 年前不背书当下行动，保护 `explicitRemember`/`importantExperience` | 滤网准确标注 `row.event.ttlClass`，提供显式时区/毫秒时间戳 | 真实长周期（30 天+）冷热查询与误强化率 |
| **持久化与重启** | 原子快照校验、单调淘汰水位线防墓碑淘汰复活 | 将 `ledger.snapshot()` JSON 落盘并在进程启动时传入 `createReviewedLedger({ snapshot })` | 真实 SQLite/文件落盘读写延迟与重启恢复稳定性 |

## 5. 最小运行文件与已实测最小例子

仅需以下 9 个 ESM 文件（可置于任意工作目录或中文空格路径，无需 `test/`、`bench/` 或 `node_modules`）：
`index.mjs`、`constants.mjs`、`validate.mjs`、`engine.mjs`、`reviewed.mjs`、`ledger.mjs`、`selector.mjs`、`adapter.mjs`、`lifecycle.mjs`。

```js
import {
  createReviewedLedger,
  selectMemorySuggestions,
  toTrustedScope,
  SELECTOR_CATEGORIES,
} from './index.mjs';

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const domain = { kind: 'private_chat', domainId: 'dm_main', sessionId: 'stable_chat_u1' };
const ledger = createReviewedLedger();
const { interests } = ledger.ingest([
  { decision: 'pass', event: { version: 1, eventId: 'e1', timestamp: T0 - 2000, domain, scopeId: 'private:u1', subjectId: 'u1', topicKey: 'pref:tea', value: 'oolong' } },
  { decision: 'pass', event: { version: 1, eventId: 'e2', timestamp: T0 - 1000, domain, scopeId: 'private:u1', subjectId: 'u1', topicKey: 'pref:tea', value: 'oolong' } },
], T0);
const remainingBudget = 12288 - 8192 - 1200; // 2896
const sel = selectMemorySuggestions({
  asOf: T0,
  trustedScope: toTrustedScope({ domain, scopeId: 'private:u1', subjectId: 'u1' }),
  query: { topicKeys: ['pref:tea'] },
  byteBudget: remainingBudget,
  candidates: [{ id: 'c1', domain, scopeId: 'private:u1', subjectId: 'u1', topicKey: 'pref:tea', category: SELECTOR_CATEGORIES.FACT, value: 'oolong', timestamp: T0 - 1000, verified: true }],
});
// 实测输出: {"interests":1,"selected":1,"usedBytes":231,"crossDomainLeaked":0}
```

## 6. 当前离线实测证据

- **最小接入示例**：`{"interests":1,"selected":1,"usedBytes":231,"crossDomainLeaked":0}`（退出码 `0`）。
- **全量离线单测**（`node --test modules/r8-memory/test/*.test.mjs`）：**75/75 通过**（0 失败，0 跳过；含隐私全 JSON 哨兵、严格时间解析、最小打包三时区/跨进程重启、独立真值表、2896 剩余字节衔接与 505 撤回防复活）。
- **离线可观测性自检**（`node modules/r8-memory/bench/observability_check.mjs`）：通过（296 字节 <= 4KB，`status: "pass"`，`simulatedOnly: true`）。
- **隔离性能基准**（`node modules/r8-memory/bench/benchmark.mjs`，`Node v24.16.0`）：`engine_20k_mem_5k_ev` p50 `98.08 ms`、`engine_5k_mem_5k_ev` p50 `42.92 ms`、`selector_5k_cjk_quotes_8k_budget` p50 `10.37 ms`、`ledger_restart_vs_full_consistency_2k` p50 `24.89 ms`。
