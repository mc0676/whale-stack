# 鲸栈唤醒判定离线评估报告（`qa/wake-audit`）

- 日期：2026-12-29
- 范围：仅新增 `qa/wake-audit/`；未修改任何生产代码（保留 `bridge/src/bridge.mjs` 并行修改原状）、未连接服务器、未发起付费模型调用。
- 合规边界：全部数据来自本地已有文档中的脱敏聚合统计（`docs/待办.md`、`docs/维护交接.md`）与匿名标量测试桩；不含真实聊天原文、QQ 号、群号或数据库记录。

---

## 1. 结论摘要

**当前结论：`HOLD_INSUFFICIENT_SAMPLE`（维持线上 `shadow: true, minConfidence: 0.5`）。**

1. **Window 2 的 `shadowWouldMissReply=0` 不能解读为“0% 漏回应”**：代数反推 2×2 混淆矩阵后，Window 2 中 `repliedTotal = 0`（`TP=0, FP=4, TN=3, FN=0`），尚无任何核心回复样本参与对照。
2. **默认阈值 `0.6` 风险过高**：代码默认 `DEFAULT_WAKE_GATE_CONFIG.minConfidence = 0.6`，在回放 v2 上误拦截 **2/3（66.7%）**，在 `v2 + Window 1` 合并样本上误拦截 **2/4（50.0%）**；当前线上覆盖为 `0.5`（0/4 漏回应，但统计上界仍达 52.7%）。
3. **样本量差距明显**：若要以单侧 95% 置信度、0 漏判证明漏回应率 ≤10%，至少需要 **29 条回复样本**（按 13.6% 旁听回复率约需 **213 条旁听回合**）；距基础 Go 门槛（60 总 / 20 回复 / 40 沉默）仍缺 **53 / 20 / 33** 条（仅计 Window 2）。

---

## 2. 脱敏统计核对（历史记录 vs 本次离线计算）

### 2.1 数据来源汇总

| 数据集 | 类型 | 样本与结果 | 备注 |
|---|---|---|---|
| 基线（2026-12-28 20:23 CST） | 历史记录 | 已计量 27 回合：`@` 5/5 回复（中位输入 13.8K）；旁听 22（`attention` 9 + `random_poke` 13），回复 3 / 沉默 19（86.4% 沉默，中位输入 18.5K–21.1K）；消息间隔 p25/p50/p75 = 3s/8s/22s（≤20s 占 73.6%） | 无逐条文本 |
| 隔离回放 v1 | 历史记录 | `deepseek-flash` 负向示例提示词，22/22 坍缩为 `speak=false, conf=0.15`；沉默拦截 19/19、漏回应 3/3（100.0%） | 已淘汰 |
| 隔离回放 v2（`8a1f8e1`） | 历史记录 + 离线计算 | 0–10 评分，22/22 ok、p50=863ms；沉默 n=19（均值 4.63），回复 n=3（均值 5.67）；v1+v2 共约 ¥0.0532 | 直方图完整 |
| 线上 Window 1（20:58–21:33） | 历史记录 + 离线计算 | `8a1f8e1`（热修前），`wake_gate` 7/7 ok；已收尾 4 次旁听（沉默 3 次均 5 分，回复 1 次 6 分） | 热修前窗口 |
| 线上 Window 2（21:36–23:16） | 历史记录 + 离线反推 | `8e6e7a4`（热修后），`wake_gate` 31/31 ok；`shadowChecks=7, matched=3, wouldBlockSilent=3, wouldMissReply=0` | 无逐分直方图 |

### 2.2 Window 2 混淆矩阵反推（本次离线计算）

依据 `bridge/src/wake-pipeline.mjs` 计数定义：
- `TN = shadowWouldBlockSilent = 3`（`!speak && !replied`）
- `FN = shadowWouldMissReply = 0`（`!speak && replied`）
- `TP = shadowMatchedCore - TN = 3 - 3 = 0`（`speak && replied`）
- `FP = shadowChecks - TP - TN - FN = 7 - 0 - 3 - 0 = 4`（`speak && !replied`）

结果：`repliedTotal = TP + FN = 0`（`replyMissRate = N/A`，不可写成 `0%`）；`silentTotal = TN + FP = 7`（`silentBlockRate = 3/7 = 42.9%`，Wilson 95% CI `[15.8%, 75.0%]`）。

### 2.3 阈值扫描（本次离线计算）

**回放 v2（n=22）**

| 阈值 T (minConf) | TP | FP | TN | FN | 漏回应 (FN/回复) | 漏回应 95% 上界 | 沉默拦截 (TN/沉默) | 沉默拦截 Wilson 95% CI | 核心回合缩减 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| T≥4 (0.4) | 3 | 16 | 3 | 0 | 0/3 (0.0%) | 63.2% | 3/19 (15.8%) | [5.5%, 37.6%] | 13.6% |
| T≥5 (0.5) | 3 | 10 | 9 | 0 | 0/3 (0.0%) | 63.2% | 9/19 (47.4%) | [27.3%, 68.3%] | 40.9% |
| T≥6 (0.6) | 1 | 4 | 15 | 2 | 2/3 (66.7%) | 98.3% | 15/19 (78.9%) | [56.7%, 91.5%] | 77.3% |
| T≥7 (0.7) | 1 | 1 | 18 | 2 | 2/3 (66.7%) | 98.3% | 18/19 (94.7%) | [75.4%, 99.1%] | 90.9% |

**合并视角：`replay_v2 + Window 1`（n=26，仅供参考）**

| 阈值 T (minConf) | TP | FP | TN | FN | 漏回应 (FN/回复) | 漏回应 95% 上界 | 沉默拦截 (TN/沉默) | 沉默拦截 Wilson 95% CI | 核心回合缩减 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| T≥4 (0.4) | 4 | 19 | 3 | 0 | 0/4 (0.0%) | 52.7% | 3/22 (13.6%) | [4.7%, 33.3%] | 11.5% |
| T≥5 (0.5) | 4 | 13 | 9 | 0 | 0/4 (0.0%) | 52.7% | 9/22 (40.9%) | [23.3%, 61.3%] | 34.6% |
| T≥6 (0.6) | 2 | 4 | 18 | 2 | 2/4 (50.0%) | 90.2% | 18/22 (81.8%) | [61.5%, 92.7%] | 76.9% |
| T≥7 (0.7) | 1 | 1 | 21 | 3 | 3/4 (75.0%) | 98.7% | 21/22 (95.5%) | [78.2%, 99.2%] | 92.3% |

### 2.4 最小样本量参考（单侧 95% 置信度，按 13.6% 旁听回复率估算）

| 目标漏回应上界 | 所需零漏回复样本数 | 估算所需旁听回合数 |
|---:|---:|---:|
| ≤5% | 59 | ~433 |
| ≤10% | 29 | ~213 |
| ≤15% | 19 | ~140 |
| ≤20% | 14 | ~103 |

---

## 3. 离线实测发现的 5 项统计/判定口径缺陷（D1–D5）

以下缺陷均已在 [03-accounting-defects.test.mjs](test/03-accounting-defects.test.mjs) 中以匿名桩稳定复现（未改动生产代码）：

| 编号 | 位置 | 现象与影响 |
|---|---|---|
| D1 | `wake-pipeline.mjs` `recordCoreOutcome` / `_runShadowCheck` | 核心回合结束若早于异步 `_runShadowCheck` 返回，样本既不入 `shadowChecks` 也不入 `settledShadow`，随后写入孤儿 `pendingShadow`，**会丢弃快回复/快沉默对照样本（可能低估漏回应）**。 |
| D2 | `wake-pipeline.mjs` `_evaluateBatch` / `_runShadowCheck` | `shadow: true` 下，`_evaluateBatch` 对从未启动核心回合的旁听批次累加 `gate.evaluated/speak/silence` 并写入 `pendingShadow`（上限 256），而 `_runShadowCheck` 不累加 `gate.evaluated`，导致**口径分裂且 `pendingShadow` 被无回合条目挤占**。 |
| D3 | `wake-pipeline.mjs` `_runShadowCheck` | 调用 `_buildPrompt` 未传 `topics`，而 `_enqueueGateCandidate` 传入 `attentionCfg.topics`，导致 **shadow 评估与主动模式提示词漂移**（缺失 `关注话题=...`）。 |
| D4 | `queue.mjs` `mergeEvents` ↔ `wake-pipeline.mjs` | 同发送人连发合并将 `event.message_id` 改写为末条 ID（如 `10 → 11`），而 `_runShadowCheck` 登记的是首条 ID `10`，导致 `recordCoreOutcome(chat, '11', true)` **键失配并丢样**。 |
| D5 | `wake-pipeline.mjs` `_evaluateBatch` | 命中 `skippedCooldown`（及同类前置跳过）时未清空 `st.buffer`，后续每条消息立即再次触发 `skippedCooldown += 1`，**虚增跳过计数且冷却后仍用陈旧缓冲消息送检**。 |

**对 `bridge/scripts/replay-wake-gate.mjs` 的 2 项改进建议（未改现脚本）**：
1. 增加 `--min-confidence` 参数，避免离线回放固定使用代码默认 `0.6` 而与线上 `0.5` 错位。
2. 增报 `extraWakeCount` 或支持窗口级命中判定，防止批内选中了不同 `mid` 时将同窗口合理唤醒误算为 `missedReply`。

---

## 4. 未验证项

- 2026-12-28 23:16 CST 之后的线上 shadow 新增样本未拉取（按本次边界未连接服务器）。
- Window 2 无逐分直方图，无法单独做阈值扫描。
- 自然流量下的 L2 关键词（含「洄」）与跨发送人连发样本尚待累积。

---

## 5. 复现命令与验证结果

从 `C:\Users\vomag\Pictures\claude\code\whale-stack` 执行：

```powershell
node qa/wake-audit/run-audit.mjs --format md
node --test qa/wake-audit/test/*.test.mjs
# 后续从服务器导出脱敏 /bridge/wake-stats JSON 后可直接离线评估：
node qa/wake-audit/run-audit.mjs --wake-stats <path-to-sanitized.json> --format md
```

本次验证实测（Windows PowerShell 5.1，Node v24）：
- `node qa/wake-audit/run-audit.mjs --format md`：退出码 `0`，正确输出 Window 2 `TP=0, FP=4, TN=3, FN=0`、`repliedTotal=0` 告警与 `HOLD_INSUFFICIENT_SAMPLE`。
- `node --test qa/wake-audit/test/*.test.mjs`：连续两次均退出码 `0`：
  - Run 1：`16 pass / 0 fail / 0 skip`（537 ms）
  - Run 2：`16 pass / 0 fail / 0 skip`（453 ms）
- 覆盖文件：[recorded-stats.json](data/recorded-stats.json)、[metrics.mjs](lib/metrics.mjs)、[run-audit.mjs](run-audit.mjs)、[01-metrics-and-samples.test.mjs](test/01-metrics-and-samples.test.mjs)、[02-wake-pipeline-invariants.test.mjs](test/02-wake-pipeline-invariants.test.mjs)、[03-accounting-defects.test.mjs](test/03-accounting-defects.test.mjs)。
