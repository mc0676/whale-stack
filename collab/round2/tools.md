# 任务二　工具执行记录

只写 modules/tool-trace/。先读同级 README.md。目标是为现有运行健康的工具统计提供实际调用数据，不从工具目录、历史文本、消息长度或请求数量猜测行为。

- 导出 createToolTrace({emit,now,allowedNames,maxPending})，返回 start(meta)、finish(meta)、cancelTurn(turnId)、sweep()、close()。显式输入稳定匿名 id、turnId、白名单 name、可选 retryOf。通过 emit 向主线发送 {id,turnId,name,state,startedAt,finishedAt,retryOf}，兼容 modules/health-dashboard/analytics.mjs。state 先核对面板实际识别值。禁止透传参数、结果、错误正文、对象展开、用户标识、任意动态工具名。错误分类只用固定枚举。重试只有显式关联时才认定。
- 提供可选透明调用包装器，保留 this、参数、返回和异常语义。失败不重试原调用。不消费异步流，无法安全观测的类型明确标注。不得修改全局原型、读取宿主内部文件或直接写库。计量失败、慢回调与拒绝不能中断业务，限制内存，清理超时，避免跨会话绑定。
- 验证同步成功、抛错、异步成功、拒绝、取消、超时、重复结束、并发、乱序、重试、匿名哨兵和内存上限。检查真实公开调用入口，HANDOFF.md 写出可用接入点、未覆盖工具和统计盲区，禁止声称已经全覆盖。
