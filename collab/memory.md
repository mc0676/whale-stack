# 只读记忆星图

目标是让主人看懂记忆来源、关联和近期使用。只写 modules/memory-galaxy/，共同规则见 README.md。

- 输入 {version:1, asOf, nodes, edges}。节点 {id,kind,label,scope,createdAt,lastUsedAt,hitsRetrieved,hitsInjected,hitsUsed,summary,sourceLabel}。kind 为 person/event/place/preference/knowledge，scope 为已授权的匿名域标签。边 {from,to,kind,strength}，strength 为 0 至 1。仅展示已提供节点和有效边，不推断关系或请求其他域。
- 深色可缩放星图，使用次数对数映射亮度，连线粗细表示强度。支持搜索、类型、来源域、日期筛选，选中聚焦邻居并展开详情。列表可键盘操作。时间轴按创建时间展示新增，缺历史快照时明确标注亮度来自当前统计。
- 大图使用 Canvas、按需绘制、聚合或分层。用抽象编号生成 5000 节点和 10000 边，记录布局耗时和环境，禁止伪造帧率。检查断边、重复 ID、零值与未知值、脚本样式文本、筛选后详情清空。不做写入、编辑或删除。
