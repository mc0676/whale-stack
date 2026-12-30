# 第五轮并行开发

代码基线 5505762babf433f8ceb763f35a3a1304708d69c6。任务提交另有本地标签 local/r5-start。每个窗口仅在自己的 worktree 工作，先读根目录 AGENTS.md 和 docs/待办.md 的当前部分，再读本卡。共同约定不授予发布权限。

- [B 站原生私信收发](bili.md) · feature/r5-bili · code/whale-r5-bili
- [工具追踪与消息出口核对](trace.md) · feature/r5-trace · code/whale-r5-trace
- [跨窗口记忆缺口与重试](memory.md) · feature/r5-memory · code/whale-r5-memory
- [记忆星图整页重设计](galaxy.md) · feature/r5-galaxy · code/whale-r5-galaxy
- [倍率异常独立调查](rates.md) · feature/r5-rates · code/whale-r5-rates

## 边界
- 仅本地隔离开发和测试，按项目要求分段阅读，单次输出低于 5 KB。不能接正式服务器、真实库、真实群或付费接口，禁止发送消息、改正式配置、访问密钥或推送。不构造 QQ 原生段及用户对白，使用项目允许的抽象标量、传输模拟或原有合规测试。
- 不切换其他分支，不改其他工作区、公共任务卡、AGENTS、公共文档、依赖清单或既有测试断言。不要改正在观察的群聊策略。跨分支依赖写入结果文档，由 Codex 集成。技术难点先完成独立部分，明确未覆盖项。
- A 拥有 B 站发送与桥路由，B 只观察并核对，不能触发发送。C 负责记忆选择和确认，不改消息传输。D 只处理独立星图前端。E 只做离线核算，不能写健康库。禁止任意目录内放置原始账单、聊天记录、凭据、数据库、依赖副本或截图作为提交产物。
- 每卡交接必须写在 collab/round5/results/对应英文标识.md，含提交范围、复现、实际测试命令及结果、证据、未覆盖、回滚与需要 Codex 接入的事项。保持零付费。不用模型评价人格自然度。
- 完工执行 node collab/round5/check.cjs、git diff --check、git diff --cached --check。只提交本分支允许文件，提交后重跑范围检查并给出提交号和 git status --short。不要合并、部署、推送。检查器覆盖已提交、暂存、未暂存及非忽略的新文件，不能替代人工审查。

## Codex 验收
固定五个 HEAD，先看边界、回归及未提交状态，再用临时副本按 B → A → C → D → E 合测。A 与 B 核对实际出站归属，A 与 C 核对跨渠道可见性。D 需重建产物并检查独立页。E 只核对脱敏口径。无授权不改生产、不发外部消息。
