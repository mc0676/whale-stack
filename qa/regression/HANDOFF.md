# 鲸栈离线回归套件交接文档（`qa/regression`）

- 分支：`feature/regression`（基线提交 `6467993`）
- 授权范围：仅 `qa/regression/`，未修改 `bridge/`、`memory/`、`contracts/`、`collab/`、`packaging/` 或任何既有测试。
- 数据合规：全部离线测试仅使用匿名标量、空结构、临时 SQLite 库与模拟传输（`globalThis.fetch` / 内存桩）；未发起真实 HTTP、QQ 或模型调用，未加载正式配置，未构造任何真实聊天对白或 QQ 原生消息段。

## 1. 启动命令与环境要求

从工作区根目录执行：

```bash
node --test qa/regression/test/*.test.mjs
```

- **Node 版本**：实测 `v24.16.0`（依赖内置 `node:test`、`node:assert/strict` 与 `node:sqlite`）。
- **Python 3（可选）**：仅 `03-budget-metering.test.mjs` 与 `05-timeout-and-restart.test.mjs` 中调用 `memory/tools/model_budget.py` 的 2 个集成用例需要真实 Python 3 解释器。
  - `helpers/env.mjs` 的 `findPython()` 按 `[process.env.WHALE_PYTHON, 'python', 'python3']` 顺序探测并执行版本检查，自动跳过 WindowsApps 的空壳 `python3` 别名。
  - 若环境无可用 Python 3，上述 2 个用例会自动 `skip` 并注明原因。
  - Windows 下如需显式指定解释器，可设置环境变量：`WHALE_PYTHON=C:\Python310\python.exe`（本次实测默认探测到 `python` → Python 3.10.11）。
- **临时目录清理**：每个用例通过 `withTempDir(t)` 创建并自动删除 `os.tmpdir()` 下的临时目录，SQLite 句柄在 `finally` 中显式关闭（修复了初次运行 Windows 下 `t.after` 晚于目录删除触发的 `EPERM`）。

## 2. 文件清单与覆盖矩阵（相对 `bridge/test` 补盲）

| 文件 | 覆盖范围 | 相对既有 `bridge/test` 的新增补盲 |
|---|---|---|
| `helpers/env.mjs` | 公共测试辅助 | 临时目录自动回收、环境变量保存/恢复、跨平台 Python 3 探测、零副作用 `createFakeBridge`、`deepFreeze` |
| `test/01-tool-history.test.mjs` | 工具历史节选 | 乱序/穿插 `toolCallId` 配对、重复 ID 跳过、多步同轮调用、工具名/来源/多块过滤、4/5 轮边界、**中断未收尾回合不得折叠（严格契约）**、非 `false` 的 `isError`/pending 关键词保留、状态行截断上限、`quoted`/追问词/非纯文本恢复、ASCII/CJK 术语局部豁免、`deepFreeze` 原数组不变、`snapshotProjection` `clear`/重装/10s 超时/带参或错 `this` 直通/指标记录、`observeRequests` 绑定与 `WHALE_TOOL_HISTORY=off`、`whale-tool-history` 32767/32768 纯文本字节阈值与异常降级 |
| `test/02-group-window.test.mjs` | 群聊换窗 | 30K/40K × 15min（900,000 ms）完整边界矩阵（含 40K+900s 双生效）、无效计量项跳过与 `NaN`/`Infinity` 防御、最新回合覆盖/在途回合阻断/跨会话穿插/非法 `chat` 与 `sid`、经 `Control` 落盘 SQLite 重启后的判定延续 |
| `test/03-budget-metering.test.mjs` | 预算计量 | `usageOf` 缓存/部分缓存/零输出/总量不一致/不安全整数、`toolResultBytes` 全变体 UTF-8 字节、`biliChannel` 变体与自定义环境变量、`readBudget` 策略余量（含超支归零、非整数置 `null`、只读不改 mtime/size、坏 JSON/坏库）、`TurnTrace.report` 32 条上限/部分合并/非法指标清洗、`observeRequests` + `model_budget.py` 强制模式（未绑定、媒体块、`maxTokens=0`、缺库、预留-结算、异常未确认、回合请求数/工具字节上限、超额记账误差、`bili-chat` 自主预算与 `chatReserve` 且不发 `/report/turn-stage`） |
| `test/04-isolation-and-expiry.test.mjs` | 跨域隔离与过期未完事项 | `MoodStore`（`peer`/`bond`/`global`/天花板/`sourceChat`）、`GatewayStorage`（游标/`resetCursor`/标注/路由/穿插增量）、`DayMemory`（错源/`privacy=1`/退役/停用/非可信私聊/非主人群管）、`DayDigest`（跨群 `closeIds` 拒关、主人+B站共享、48h 精确 TTL、`mentioned_count<2`、续期与过期新建、上限 3 `dropped`、`prune`、**`LIMIT 20` 饥饿严格契约**）、`turn_annotations` 精确 TTL 与 `pendingEvidence` 保护钉、`Control` 错位拒写与 180s/30s/300s/24h 边界、`observeRequests` 300s 绑定过期 |
| `test/05-timeout-and-restart.test.mjs` | 超时不发消息与重启恢复 | `observeRequests` 群不发 `waiting` / 空白 `text-delta` 不解除定时 / 其余可见块解除 / 替换绑定防旧定时、适配器 `turn/end` 原因映射、**`ETIMEDOUT` 误判为 `failed`（严格契约）**、`Control` 30s 前抑制 / `waiting` 后超时不重复发 / 15s 内回复取消通知 / `blocked` 状态 / 超时后 `outgoing()` 返回 `null`、磁盘 SQLite 重启恢复（`GatewayStorage` / `Control` / `DayDigest` / `ConversationDay` / `MoodStore` / `model_budget.py` 跨进程累计与未结算预留） |
| `test/06-qq-native-samples.test.mjs` | QQ 原生媒体空结构守卫与待验占位 | `segmentCounts`/`resolveQuote`/`sampleQQVideo` 空与非法标量守卫（零上游调用）+ 4 个显式 `skip` 服务器侧待验项 |

## 3. 连续两次离线实测结果

在 `C:\Users\vomag\Pictures\claude\code\whale-regression`（Windows PowerShell 5.1，Node `v24.16.0`，Python `3.10.11`）连续两次执行 `node --test qa/regression/test/*.test.mjs`：

| 轮次 | 总计 | 通过 | 失败 | 跳过 | 取消 | 耗时 | 退出码 |
|---|---|---|---|---|---|---|---|
| Run 1 | 37 | 30 | 3 | 4 | 0 | 1067.56 ms | 1 |
| Run 2 | 37 | 30 | 3 | 4 | 0 | 1000.66 ms | 1 |

- **一致性结论**：两次运行的通过、失败、跳过数量及失败断言完全一致，无抖动、无残留新临时目录（`qa/regression` 自身临时目录全部回收；Run 1/2 之前遗留的其他 14 个 `whale-bili-test-*` 等目录非本套件产生，未触碰；本次初次尝试时因 `t.after` 注册顺序产生的 6 个目录已核对原因并在第二次编辑后未再新增）。
- **为什么退出码为 1**：任务卡明确要求“只报告复现步骤和失败断言，禁止通过改生产实现或弱化断言变绿”。3 个失败全部命中生产代码真实缺陷（见第 4 节）。
- **4 个显式 skip**：均为缺少正式服务器脱敏 QQ 原生样本、禁止构造消息的待验项（见第 5 节）。

## 4. 发现的待主线修复缺陷（按风险排序）

### 【高风险】1. `projectHistory` 在新回合开始时未清空挂起 `calls`，导致中断回合的未完成工具调用在 5 轮后被误折叠

- **位置**：`bridge/adapters/dsh-bridge-context/history-projection.mjs` 第 37–40 行。
- **失败用例**：`qa/regression/test/01-tool-history.test.mjs` — `strict contract: interrupted originating turn without final assistant response must not fold its call`
- **复现命令**：`node --test qa/regression/test/01-tool-history.test.mjs`
- **失败断言**：`actual: 1, expected: 0`（`assert.equal(out.trimmed, 0)`）。
- **根因分析**：遇到新的 `role: 'user' && source.kind === 'plugin:dsh-onebot'` 消息时，代码重置了 `user = m; active = true;`，但未执行 `calls.clear()`。一旦上一回合只有 `tool-call` / `tool-result` 而没有最终助手文本回复（中断/取消/超时），其 `calls` 会顺延挂载到下一个正常收尾回合上，并在 5 个完整回合后被误判为“已收尾回合”而折叠节选，违背注释契约 *"Require a final assistant response in the originating turn... Never fold a pending call."*。
- **建议修复方向**：在 `if (m?.role === 'user' && m.source?.kind === 'plugin:dsh-onebot')` 分支内增加 `calls.clear();`。

### 【中风险】2. `DayDigest.selectForTurn` 对 `open_loops` 先全局 `LIMIT 20` 再按 `chat_id` 过滤，导致低频会话未完事项被饥饿丢弃

- **位置**：`bridge/src/day-digest.mjs` 第 483–490 行。
- **失败用例**：`qa/regression/test/04-isolation-and-expiry.test.mjs` — `strict contract: DayDigest.selectForTurn must not starve a chat open loop behind 21 newer loops in other chats`
- **复现命令**：`node --test qa/regression/test/04-isolation-and-expiry.test.mjs`
- **失败断言**：`actual: 0, expected: 1`（`assert.equal(sel.openLoopCount, 1)`）。
- **根因分析**：查询 `SELECT * FROM open_loops WHERE status = 'open' AND expires_at > ? AND mentioned_count < 2 ORDER BY updated_at DESC LIMIT 20` 未按当前会话域（`chat_id = ?` 或主人私聊域 `IN (...)`）过滤，而是先全局截断 20 条再在 JS 中判断 `sameDomain`。当其他群/私聊合计有 >=20 条更新的未完事项时，当前会话合法、未过期、未提及的事项会被完全饥饿丢弃。
- **建议修复方向**：将 `sameDomain` 过滤下推至 SQL `WHERE` 子句（普通群/陌生人私聊：`chat_id = ?`；主人私聊域：`chat_id IN (...)`），再 `ORDER BY updated_at DESC LIMIT 2`。

### 【低风险】3. 适配器 `turn/end` 超时判定正则漏匹配 `ETIMEDOUT` 错误码，导致误报 `failed` 而非 `timeout`

- **位置**：`bridge/adapters/dsh-bridge-context/index.js` 第 194 行。
- **失败用例**：`qa/regression/test/05-timeout-and-restart.test.mjs` — `adapter apply maps turn/end reasons to timeout/cancelled/blocked outcomes via mocked fetch`
- **复现命令**：`node --test qa/regression/test/05-timeout-and-restart.test.mjs`
- **失败断言**：`mid: '2'`（`reason: { kind: 'error', error: { code: 'ETIMEDOUT', message: '' } }`）期望 `outcome: 'timeout'`，实际收到 `outcome: 'failed'`。
- **根因分析**：正则 `/timeout|timed out|超时/i` 无法匹配 Node/POSIX 常见网络超时错误码 `ETIMEDOUT`（以及 `ECONNRESET`/`ABORT_ERR` 中带超时语义的 `ETIMEDOUT` 变体）。这会导致 `Control.stop()` 将超时错误记为 `请求失败`，在私聊场景下还会触发一次多余的 `这次处理出错了，没能继续。` 延迟提示（而真实 `timeout` 应静默结束）。
- **建议修复方向**：将判定正则扩展为 `/timeout|timed out|etimedout|超时/i`（可顺便评估 `ERR_REQUEST_TIMEOUT` 等错误码）。

## 5. 服务器侧待验矩阵与断言（QQ 原生媒体，缺失真实样本）

因本地无正式服务器脱敏 QQ 原生事件样本且禁止编造消息，以下 4 类已在 `test/06-qq-native-samples.test.mjs` 中显式 `skip`，须在服务器私有隔离副本中回放真实脱敏样本验证：

| 序号 | 能力 | 所需真实样本形态（仅在服务器内使用） | 必须断言的契约 |
|---|---|---|---|
| 1 | QQ 原生引用（`resolveQuote` + `composeTurn`） | 群/私聊带 `reply` 段的原生消息，含同群引用、跨群引用、`sender.user_id` 不一致、前文已含被引用消息、超长引用原文 | 1) `get_msg` 按 `message_id` 精确匹配；2) 作者 QQ 号取可信字段且跨群/伪造作者回退 `stored`；3) `direct` 紧邻当前消息兜底，即使前文已有也不只给行号；4) 超限先裁背景再裁引用并标注 `quoteClipped` |
| 2 | QQ 原生合并转发（`quoteText`） | 含 `forward`/`node` 段的真实转发（单层、>=2 层嵌套、>8 节点、重复/循环 ID） | 1) `depth >= 2`、`nodes >= 8`、`calls >= 2`、循环 `id` 均触发 `[合并转发·已截断]` 或 `[更多节点已省略]`；2) `allowForward=false` 时不调用 `get_forward_msg` 并输出 `[合并转发·未展开]`；3) 单节点回查失败返回 `[合并转发·回查失败]` 且不抛异常 |
| 3 | QQ 原生图片与表情包（`cacheInboundImages` + `pruneMediaCache`） | 真实 `image`（含 PNG/JPG/GIF/WEBP 及 `sub_type=1` 表情包）、`mface`/`marketface` 消息段 | 1) 魔数识别扩展名正确（不依赖 URL 后缀）；2) 超 `maxFileBytes` 不落盘但保留 `media_refs` 摘要；3) 过期/超容清理后文件删除、`local_path` 置空、`summary` 保留且 `fetchRecentMessages` 仍展示摘要 |
| 4 | QQ 原生视频与视频文件（`sampleQQVideo`） | 当前消息或直接引用含 `video` 或 `mp4/mov/m4v/webm/mkv` `file` 段（含 >64MB 文件） | 1) 非 `group`/`private` 或非当前有效回合直接拒接；2) >64MB 返回 `video_too_large`；3) `file` 段按会话类型调用 `get_group_file_url`/`get_private_file_url`；4) 并发调用返回 `video_busy`；5) 正常返回 6 帧 JPEG 并在 300s 后自动清理临时文件 |

## 6. 平台限制与主线集成建议

- **Windows 平台限制**：
  1. 系统 `python3` 可能是 Microsoft Store 占位符，建议主线/CI 在 Windows 文档中说明设置 `WHALE_PYTHON`。
  2. SQLite WAL 模式下必须在 `rmSync` 之前显式 `close()` 所有连接，否则 Windows 会报 `EPERM`。本套件已在所有磁盘库测试中使用 `try/finally` 显式关闭，但建议留意 `bridge/test` 中同类测试的跨平台兼容性。
  3. 未在 Linux 上复跑，建议主线合入后在服务器/WSL（Node 24 + `python3`）复跑 `node --test qa/regression/test/*.test.mjs`。
- **主线集成方式**：
  1. 本分支仅新增 `qa/regression/` 目录，合并时零冲突。
  2. 主线维护者可按第 4 节优先级依次修复 `history-projection.mjs`、`day-digest.mjs`、`index.js` 后复跑本套件，预期从 `30 pass / 3 fail / 4 skip` 收敛至 `33 pass / 0 fail / 4 skip`。
  3. 如需接入 `bridge/package.json` 的测试脚本，可由主线维护者追加 `node --test qa/regression/test/*.test.mjs`（本分支未改 `bridge/package.json`）。
  4. 本套件的 3 个严格契约失败与预期设计一致，请勿通过弱化断言使其变绿。
