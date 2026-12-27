# 第二轮并行开发

基线 5bd768f，已上线。先执行 git branch --show-current 和 git status --short。按当前分支只读一张任务卡。沿用上级 AGENTS.md 及 collab/README.md 的隐私和隔离规则，第二轮的路径和交付范围以下表为准。

|分支|工作区|任务卡|唯一可写目录|
|---|---|---|---|
|feature/r2-health-history|code/whale-r2-health-history|history.md|modules/health-history/|
|feature/r2-tool-trace|code/whale-r2-tool-trace|tools.md|modules/tool-trace/|
|feature/r2-galaxy-timeline|code/whale-r2-galaxy-timeline|galaxy.md|modules/memory-galaxy/|

三个分支并行，不依赖另两个分支存在。禁止修改桥、全局依赖或其他工作区。不得访问服务器、本机其他数据、外部服务和真实账号。不要读取 .git 历史里的样本。仅使用匿名标量、结构化计数、抽象节点、内存库、临时库和模拟传输。禁止伪造对话和原生事件。不得发送消息。不要创建第二个控制台或公开 URL。

- Node 24 ESM，零新增外部依赖。测试放授权目录 test/*.test.mjs。新接口以显式调用为准，不自动注册或改全局对象。注入时钟可重复测试。缺值用 null，数字零不等于缺失。时间均 Unix 毫秒，区间左闭右开，展示北京时间。
- 每个工作区补充本模块 HANDOFF.md，写清接口、接入代码片段、验证命令、未测边界及回退办法。与工具、健康页面的对接由主线完成。只提交本次改动到当前分支，不推送、不合并、不部署。中文汇报 git 提交号、改动路径、测试与限制。
