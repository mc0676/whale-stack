# 跨窗口记忆缺口与重试

工作区 code/whale-r5-memory，分支 feature/r5-memory。执行前先读同目录 README.md。

只可写入

- `bridge/src/window-sync.mjs`
- `bridge/src/conversation-day.mjs`
- `bridge/src/day-digest.mjs`
- `bridge/test/r5-memory-*.test.mjs`
- `qa/r5-memory/`
- `collab/round5/results/memory.md`

## 目标
核实并修复预算不足时只装入最新完整问答，较旧未读问答之后是否永久丢失。重点看 window-sync.mjs 的 floorSeq、created_seq、earliestSelectedSeq、omittedExchanges、generation 和回执，区别首次窗口历史边界与未读缺口。先证明缺陷，不能直接删掉历史下限。

## 约束
- A→B→A→B、多轮反复跳转仅补目标未见的有效原文。保持最近完整问答优先，给可补读的旧缺口公平机会。放不下、只见摘要、被截断、发送失败和取消不算读过。超大单组不能让其他组饿死，禁止无限重复提示。
- 代次、重启、晚到确认、重复确认、并发、04:00 跨日、原文过期、撤回及权限收回都需覆盖。保留上一轮 hostGeneration、directQuoteSeq 和 quoteClipped/quoteMissing 保护。严格区分本人和其他管理员，不放宽群域及 B 站关联。不能把内省、工具输出、未确认发送写入原文。
- 保留当前默认总字节上限与显式 8 KiB 测试配置。直接引用和用户原文优先。禁止自动提高预算、改长期记忆权重或付费召回。需要新存储先交替代方案，不动生产库。

## 验收
先用序号、长度与模拟确认复现，再给修复前后选入、遗漏、重复、重试和实际字节对比。覆盖 0 组、只容 1 组、多组及持续新增。复跑 window-sync、window-ack-boundary、r3-core-window-sync、r4-memory 和 day-digest 原测试。不修改桥入口，需要补的参数写入交接。

完成后按 README.md 检查、交接并本地提交。
