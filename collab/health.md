# 运行健康、费用与工具统计

只写 modules/health-dashboard/。一套组件内切换三个页签，共同规则见 README.md。

输入 {version:1,from,to,coverage,services,turns,tools}。coverage 为实际有记录的 [{from,to}]。services 为 [{name,state,checkedAt}]。turns 为 [{id,channel,at,endedAt,status,replyCount,requests}]。requests 为 [{id,model,state,input,cached,output,microCny,startedAt,finishedAt}]，input 含 cached，microCny 为百万分之一元。tools 为 [{id,turnId,name,state,startedAt,finishedAt,retryOf}]。ID 均匿名，离线只用统计夹具。
- 健康页分类展示超 60/120 秒、未结束、取消、主动沉默、超时静默和异常未回复。缺关联单列待核，禁止把静默算成故障。明确展示数据覆盖缺口。
- 费用页按北京时间自然日、渠道、模型分组，展示缓存比例、输入输出和已知费用。按请求 ID 去重，null 表示未知，0 是已知零，缺计价不估算。禁止把 input 与 cached 相加。
- 工具页按工具展示调用、失败、重试、P50/P95、慢调用及所属回合，不展示参数原文。无工具明细时不从工具目录数量推断调用次数。
- 测试重复请求、跨日、缺费用、缺结束、空集合、负时长和错误分类。列出需要主线补充的字段，不动真实计量。
