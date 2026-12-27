# 只读操作员面板

控制台顶部的“记忆星图”和“运行健康”对应 #galaxy 和 #health。沿用本机操作员访问方式，需要已认证的控制台入口。不要在聊天或日志中粘贴带令牌的链接。

## 构建与联测

从 whale-stack 根目录运行。Node 24，Python 3。npm ci 适用于干净的构建工作区。构建依赖 esbuild 仅用于本地生成单个脚本，生产服务无需安装。

```sh
npm --prefix bridge ci --include=dev
npm --prefix bridge run build:panels
node --test bridge/test/*.test.mjs modules/*/test/*.test.mjs qa/regression/test/*.test.mjs
python -B memory/tools/test_operator_graph.py
node qa/dashboard-smoke.cjs
```

最后一项使用本机已有的 playwright-core，可用 WHALE_PLAYWRIGHT_CORE 指定模块绝对路径，WHALE_BROWSER_EXE 指定 Chromium 系浏览器路径。测试通过请求拦截加载本地页面和匿名夹具，包含 1440/390 宽度、拒绝访问、关闭后迟到请求。不能代替真机、实际代理和正式授权数据验证。

## 发布边界

- 桥入口、studio.html、operator-panels.mjs、memory-admin.mjs、memory/tools/memory_history.py 和生成的 bridge/src/operator-panels.bundle.js 一起验证和发布。构建产物由 Git 忽略，每次变更前端都要重新生成。只有鉴权后的 console/debug HTML 内嵌此脚本，不提供模块目录静态下载。缺失资源会显示构建提示。旧 Python 入口不能替代新版。
- POST operator/panels 复用 operator/history 的回环、Bearer 和 X-Whale-Operator 校验。未增加公开授权。核对反向代理限制、WHALE_HISTORY_SCRIPT、WHALE_MEMORY_DB、WHALE_GATEWAY_DB 及解释器。不得为使外部访问可用而关闭鉴权。
- 星图仅含当前群最近最多 500 个可见的活跃版本。沿用 safe 的来源证据逐条校验。当前群摘要可含原有可见信息，按敏感数据保护。人物编号仅本次有效。版本时间按 UTC 解析。每条记录聚合去重来源 ID 的命中次数，跨记录不宜相加。未知时间、权重及缺列保持未知。
- 运行健康是打开时的全渠道快照。最多读取最近 24 小时 256 个回合，只投影匿名字段。未采集连续覆盖记录和逐次工具执行详情，费用仅使用已有 microCny。重新打开获取新快照。
- 这批没有正式迁库、重启、推送。正式上线前需另行核对生产差异与上一批未部署修复，备份对应文件，回退时成组恢复。
