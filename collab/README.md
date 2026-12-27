# 鲸栈并行开发约定

当前分支以 `feature/r2-` 开头时，使用 [第二轮入口](round2/README.md) 的任务和可写目录。下方表格仅适用于第一轮。

从工作区根目录运行 git branch --show-current，严格匹配下表，只执行本分支的一张任务卡。源码基准为 10e7c27，交付给主线维护者合并。上级 AGENTS.md 继续适用。无需读取其他工作区、服务器、私有配置或聊天数据。

|分支|任务卡|唯一可写目录|
|---|---|---|
|feature/memory-galaxy|memory.md|modules/memory-galaxy/|
|feature/health-dashboard|health.md|modules/health-dashboard/|
|feature/regression|regression.md|qa/regression/|

- 先检查 git status。仅在指定目录里开发和测试，不改 studio.html、桥、已有测试、依赖锁或共享文档。遇到核心问题写进本目录 HANDOFF.md，不直接修主线。不切分支、不推送、不部署、不访问服务器、不使用任何外部付费服务。
- 无真实聊天、昵称、标识、密钥或原始日志。可构造数字统计和抽象图节点，禁止编造聊天、QQ 原生事件和缺失段。处理外部文本用 textContent。禁用外部网络、CDN、遥测和持久化私有数据。
- 两个页面都用原生 ESM，入口 index.mjs 导出 mount(container, snapshot)，返回 {update(next), destroy()}。样式限制在容器内，销毁后清理事件、定时器及动画。snapshot.version 为数字 1，时间为 Unix 毫秒，数据由主线鉴权后注入，组件不自行请求。缺项显示未知，不用演示数据兜底。demo.html 仅手动预览，明确标记演示。
- 使用 Node 24 内置 node:test，测试放本目录 test/*.test.mjs。页面检查桌面与移动布局、空数据、异常字段、重复挂载和销毁。HANDOFF.md 写清启动命令、字段与单位、已跑结果、未覆盖项、集成示例和限制。完成后只提交本目录到当前本地分支，报告提交号和 git status，不合并。
