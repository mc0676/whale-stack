# Codex 服务器只读核对说明（R5 Trace）

本说明仅供 Codex 在取得授权后于服务器上只读运行，**禁止写入正式库、修改配置或发送消息**。本分支开发与自测未连接正式服务器。

## 1. 前置检查（确认仅只读）
`qa/r5-trace/run-audit.mjs` 通过 `node:sqlite` 的 `{ readOnly: true }` 打开数据库，不创建表、不写 WAL、不落盘原文、不保存哈希化正文。建议先对临时副本或低峰期真库运行：

```bash
cd /root/whale-gateway
# 确认目标文件存在（只读）
ls -lh data/gateway.db data/health-history.db data/health-history.key logs/audit-*.jsonl
```

## 2. 运行只读核对命令
从合测后的仓库副本执行（以实际部署路径替换 `<repo>`）：

```bash
# 最近 7 天摘要（Markdown，输出 < 5 KB，不含任何聊天正文/ID/哈希）
node <repo>/qa/r5-trace/run-audit.mjs \
  --mode sqlite \
  --gateway-db /root/whale-gateway/data/gateway.db \
  --health-db /root/whale-gateway/data/health-history.db \
  --health-key /root/whale-gateway/data/health-history.key \
  --audit-log-dir /root/whale-gateway/logs \
  --since-days 7 \
  --slow-ms 5000 \
  --format md

# 如需全量 30 天结构化口径，省略 --since-days 并改用 --format json
```

> 说明：`--health-key` 仅用于在内存中把 `console_turns.trace` 匿名映射到 `hh_turns.id` 以计算 B 站 `biliZeroToolZeroOutbound` 计数；不打印、不落盘、不对消息正文做任何哈希。

## 3. 核对口径提醒
- **禁止用样本量推覆盖率**：历史观测累计 142 条工具记录、40 个不同回合仅代表样本规模。完整率必须使用 `hh_tool_checks` 作为分母：
  - `matched / expected`（仅统计已核对回合，排除 `uncheckedToolTurns`）。
  - 区分 `notObservedByListener`（`call_id IS NULL`）与 `observedNotPersisted`（已监听但未入 `hh_tools`）。
  - 区分 `checkedZeroTools`（工具确实没有调用）与 `unchecked`（宿主未上报核对）。
- **不可观测盲区**：见 `modules/tool-trace/constants.mjs` 的 `UNOBSERVABLE_TOOL_SOURCES`（宿主内部钩子、`whale_video` 嵌套读图、`b_subagent` 子会话、`sendDirectReply`/媒体/工具直发、子进程 HTTP `:3000`、observer 异步 import 竞态、`surface.nodes` 20000 扫描上限）。
- **禁止猜重试**：`sameTurnSameNameRepeats` 不计入重试率，仅显式 `retryOf` 计入 `explicitRetries`。

## 4. 合测验收清单（B → A → C → D → E）
1. 核对 `toolAudit.completeness`、`orphanTotal`、`duplicateCallIds`、`slowCount` 与 `failureBreakdown`。
2. 核对 `operatorMatrix` 五分法（无调用 / 漏记 / 生成未投递 / 通道已确认 / 系统单独通知）。
3. 核对 `deliveryAnomalies.biliZeroToolZeroOutbound`、`unknownReceipts`、`duplicateConfirmations`、`attributionRejected`。
4. 核对 `leakScreening.byCategory` 是否出现非零命中；若出现 `introspect_leak` / `think_tag_leak` / `stack_trace_leak` / `tech_log_leak`，按 `pathGaps` 定位未走统一净化的出口。
5. 确认输出不含原文、片段、参数、结果、账号或正文哈希。
