# 任务一　健康记录保留 30 天

只写 modules/health-history/。先读同级 README.md。目标是重启后仍可查看 30 天运行趋势，主线现有聊天正文保留策略不变。

交付 index.mjs，导出 createHealthHistory({db,now})。db 为调用者提供的 node:sqlite DatabaseSync 专用库，不自行打开路径，不关闭外部连接。返回 recordTurn(turn)、recordTool(tool)、heartbeat(at)、snapshot({from,to})、prune()、close()。仅创建独立前缀表和索引，写入失败不影响对话。避免隐藏持久化定时器。
- 对照 bridge/src/operator-panels.mjs 和 modules/health-dashboard/analytics.mjs。接受匿名稳定 ID，禁止使用快照内 t1/r1 临时编号作为跨批唯一标识。原始 ID 到稳定匿名 ID 的映射由主线提供。只白名单保留渠道、模型、枚举状态、计数、耗时及费用。严禁 JSON 整对象落库。不得存正文、账号、请求、参数、输出、路径、错误原文。未知费用不估算。
- recordTool 接受 {id,turnId,name,state,startedAt,finishedAt,retryOf}。重复、乱序和迟到更新幂等，完成不能被早期状态覆盖。按请求 ID 去重，input 已含 cached。snapshot 输出 version:1、from、to、coverage、turns、tools，兼容原面板。工具未接入时为 null。
- 心跳预期间隔 60 秒，相邻有效观测间隔不超过 90 秒才计连续覆盖，空洞不补。禁止按首末消息伪造覆盖。按实际时间保留滚动 30 天并清理孤儿行。验证跨日、重启、负时间、过期数据、无采集、异常、锁冲突和隐私哨兵。记录 30 天抽象夹具性能、数据库体积及建议接入位置。
