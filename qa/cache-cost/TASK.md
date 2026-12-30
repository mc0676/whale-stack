# Claude 小任务 · 换窗前后缓存成本

本卡自包含。分支 feature/claude-cache-cost。仅开发两个文件 qa/cache-cost/cost.mjs 和 qa/cache-cost/cost.test.mjs，合计建议不超过 100 行。只读本卡和同目录 cases.json 即可，无须扫描仓库。离线 Node 24，无依赖，无真实数据，无网络，无部署。

导出纯函数 compare(before, after, rates)。两组输入各为一个汇总对象 {input,cached,output}，input 已含 cached。rates 的 input、cached、output 均为每百万 Token 美元单价。两方案同价。假定无缓存写入费及其他附加费，单价已含倍率，不再乘倍率。不要预设某个渠道的价格或命中率。

返回 {beforeUsd,afterUsd,savedUsd}，节省为前减后，可负。费用 = ((input-cached) × rates.input + cached × rates.cached + output × rates.output) / 1e6。中间不取整。缺失、null、非数值、非有限、负数、非安全整数 Token 或 cached > input 均抛错，合法零值保留。

用 node:test 读取 cases.json 比对，误差不超过 1e-9。另测无效输入、零单价和零用量。执行 node --test qa/cache-cost/cost.test.mjs 。不写 CLI、网页、额外文档或换窗策略。不要猜测缺失缓存。样例是计算用匿名标量，不代表实际扣费。

只暂存上述两个文件，git diff --cached --check 后仅本地提交，不推送、合并或切分支。简短回复提交号和通过数。Codex 负责结合实际数据验收。
