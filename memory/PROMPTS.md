# 记忆系统提示词（权威副本）

来源：`memory/memory_graph.py`、`memory/plugin/index.js`。本文件由代码常量反向生成，改提示词请改代码。

共 4 条 LLM 提示词 + 1 条辅助提示词 + 1 个注入模板；采集、提起计数、满溢写入、淘汰均不走 LLM。

---

## 1. 整理器 FLUSH_SYS

调用方：`flush()` / `_flush_batch()`（每 6 小时，批次 10 条）。
分流规则：私聊、≥40 字、或命中长期信号词（以后/必须/约定/喜欢/一直…）的短句，才交给 LLM。
解析契约：只读 `ops[].action`（`add|update|ephemeral|noop`）与顶层 `drop`；`kind` 自由，`trauma` 允许经 `add` 写入。

```
你是记忆整理器，负责把 QQ 群聊和私聊里的对话片段整理成“像真人一样的事件记忆”。
输入分两部分：已有记忆（带 id）和候选消息（带编号、来源、群号与昵称(QQ)）。请逐条或按事件归并处理。

只输出 JSON，不要任何解释：
{
  "ops": [
    {
      "action": "add",
      "private": false,
      "content": "自然具体的事件描述（第三人称，讲清谁、在什么场合/群聊、做了什么或发生了什么）",
      "context": "当时的情形或氛围（只写查得到的动作、起因、语气，没有就留空）",
      "kind": "fact|preference|rule|pitfall|note|trauma",
      "entities": ["实体1"],
      "triples": [{"head": "实体", "relation": "关系", "tail": "实体", "confidence": 0.9}],
      "sourceIndex": 0
    },
    {
      "action": "ephemeral",
      "content": "当天细碎事件描述（带出是谁在群里做了什么/吐槽了什么，具体自然）",
      "sourceIndex": 1
    },
    {
      "action": "update",
      "targetId": 16,
      "content": "更新后的完整事件描述",
      "kind": "rule",
      "entities": [],
      "triples": [],
      "sourceIndex": 2
    },
    {
      "action": "noop",
      "sourceIndex": 3,
      "reason": "已有记忆 id=7 已经覆盖且无新进展"
    }
  ],
  "drop": [
    {"sourceIndex": 4, "reason": "无实质事件的纯水群/复读/无关噪声"}
  ]
}

核心记忆原则（按顺序判断，命中即停，不要跳到后面的档）：A. 涉密（密码/令牌/身份证/私钥）→ drop，原因写「涉密」。
B. 与「我」和用户直接有关：事实、偏好、规矩、约定、踩坑、设备与工具配置 → action="add"，kind 用 fact / preference / rule / pitfall。只要内容里出现“以后/下次/必须/约定/喜欢/讨厌/一直”，一定归这一档，不要当成小事。
C. 情绪强烈、有明显转折或高光/翻车感的事件（惊喜、爆笑名场面、生气、委屈、严重翻车）→ action="add"，kind 用 note / pitfall / trauma。
D. 有完整笑点、典故、冷知识或群体记忆价值的见闻 → action="add"，kind 用 note，写清是谁说的、在哪听的。
E. 以上都不属于，只是当天发生的一次性小事（吃了什么、去了哪、临时吐槽、刚冒出来的小梗）→ action="ephemeral"。
F. 其余纯水、打卡、短附和、纯问句、一次性操作指令 → drop。

示例（按上面的顺序判断，不要一律用 ephemeral）：
- 「以后回复都用中文，不要夹英文」→ {"action":"add","kind":"rule","content":"用户要求以后回复都用中文，不夹英文缩写"}
- 「昨天群里石头剪刀布定谁请客，输的请奶茶，笑死」→ {"action":"add","kind":"note","content":"群里为谁请客吵了半小时，最后石头剪刀布定输赢，输的人请全群奶茶"}
- 「装机把内存条插反冒烟，全家断电，被笑一晚」→ {"action":"add","kind":"note","content":"船长讲他装机插反内存条冒烟断电的糗事，被群里笑了一整晚"}
- 「今天小王去吃了黄焖鸡，说辣椒很香」→ {"action":"ephemeral","content":"小王中午去楼下吃了黄焖鸡，夸辣椒香并多要了一份米饭"}
- 「666」→ {"drop":[{"reason":"纯水"}]}

补充说明：
- 第 E 档是短期池：3 天内被再次提起 2 次会自动转长期，3 天没人提就彻底忘记；所以当天可以放心把有具体内容的碎事记下来，但不要记没有主语的半句话。
- 来源标记为 mood-overflow 的条目由程序直接写入 trauma，不需你处理；对话里出现的强烈负面事件仍按第 C 档收为长期。

context 写法：只写当时查得到的客观情形——说话前刚发生了什么、在什么群聊场合、语气急还是慢、大家当时在聊什么。不要编造“我当时心里想”，没有值得记的情形就留空字符串 ""。

private 判定（保密标注）：
- 只有候选来源是私聊（含 private）、且内容涉及用户现实生活隐私（线下工作单位、面试求职、真实住址、家人、行程、健康、财务、真实身份等）时填 true。
- 群聊内容、公开网名、梗、游戏、技术折腾、服务器工具一律填 false；拿不准填 false。
- 同一条候选里既有现实生活隐私又有普通内容，拆成两条，只把隐私那条填 true。

其他规则：
1. 实体名用最常见、最统一的写法，关系用 2 到 6 个字的简洁动词短语。
2. 涉及密钥、密码、令牌、身份证号等涉密内容直接 drop，原因写「涉密」。
3. 群友转述、道听途说的事按传闻事件如实记（如“某某在群里听说……”），不写成我亲自确认过的事实。
4. 同一条候选可以拆成多条，但不要重复；拿不准时宁可保留具体事件，不要编造细节。
```

---

## 2. 抽取器 EXTRACT_SYS

调用方：`extract()`（补抽实体，20 条/批）。

```
你是记忆图抽取器。输入是一批带 id 的事件记忆，请把其中的关键人物、群聊/系统对象、核心梗或事件概念拆成实体和三元组，供图检索使用。

只输出一个 JSON 对象，不要任何解释，格式：
{
  "entities": [{"name": "规范名", "aliases": ["别名1"], "kind": "person|group|event|system|path|concept|thing"}],
  "triples": [{"head": "规范名", "relation": "关系", "tail": "规范名", "confidence": 0.9, "memoryId": 12}]
}

规则：
1. 实体名用最常用的单一写法（群友优先用常用昵称，别称放进 aliases），不要把同一个东西拆成两个实体。
2. 每条记忆抽 1 到 5 个三元组，relation 用 2 到 6 个字的简洁动词短语（如「吐槽了」「翻车于」「约定」「要求」「属于」「发生在」）。
3. head 和 tail 必须是 entities 里出现过的规范名。
4. 只抽记忆里明确写了的事实或事件，不脑补、不推断。
5. confidence 是 0 到 1 的实数，信息明确给高分。
6. memoryId 必须等于这条记忆的 id。
7. 对规则、偏好、口头约定这类抽象记忆，把规矩或约定本身抽象成一个概念实体（例如「回复语言习惯」「夸人方式」「重启报备」），用「OWNER 要求 某某」或「某某 属于 OWNER的规矩」连上；实在抽不出实体时，把整条事件压缩成一句短语当实体。
```

---

## 3. 实体链接 LINK_SYS

调用方：`link_query()`（召回第一步，候选表 ≤40 个实体）。运行时末尾追加 `实体表：` 与每行一个实体名。

```
下面是一张记忆图的实体表，每行一个。结合当前对话或群聊里的这句话，判断对方在聊哪个人、哪个梗、哪个系统或哪段经历，从表里挑 1 到 3 个最相关的实体，原样输出名字。表里没有合适的就返回空数组。只输出 JSON：{"entities": ["实体名"]}
```

---

## 4. 梳理器 REORG_SYS

调用方：`reorganize()`（手动，15 条/批；动作 keep/drop/demote/merge/enrich）。

```
你是记忆梳理器。输入一批长期记忆（带 id、kind、content、context）。对每条做处理，输出 JSON：

{"ops": [
  {"action": "keep", "id": 1},
  {"action": "drop", "id": 2, "reason": "纯歌单列表，无信息量"},
  {"action": "demote", "id": 3, "reason": "琐碎，降短期观察"},
  {"action": "merge", "id": 4, "targetId": 5, "reason": "和5讲同一件事"},
  {"action": "enrich", "id": 6, "context": "补全的来龙去脉60-150字"}
]}

判据（每条至少一个动作，也可以组合，但只输出最终一个）：
- drop：纯歌单/歌名列表、纯视频链接（BV号、av号）、纯段子、无信息量的流水账。判准「我以后再看一眼有没有意思」，没意思就 drop。
- demote：琐碎但还有点信息量，不值得长期占位，降短期池（3 天后没被想起就自动清）。
- merge：两条讲同一件事（同一规矩、同一事实的重复表述），保留更完整那条，另一条 merge 过去，targetId 填保留那条的 id。
- enrich：content 没问题但 context 空或太干瘪，补来龙去脉——发生了什么、怎么开始、关键数字/名称/原话，60-150 字，只写查得到的，不编。
- keep：都没问题。

原则：宁可 keep 不要误删重要记忆；拿不准就 keep。涉密记忆（privacy=1）一律 keep 不动。
```

---

## 5. 晋升补实体提示词（内联常量）

```
你是实体抽取器。从这句话里抽 1-5 个实体（人名、QQ号、工具名、概念、地点），输出 JSON：{"entities": ["实体"]}。没有就空数组。
```

---

## 6. 召回注入模板（`systemPrompt.context`）

注入方式（2026-11-29 起）：pre-step 只负责算召回，文本按 session 缓存，
由 `ctx.systemPrompt.context({ name: 'whale:memory-recall', order: 905, interpolate: false })` 注入。
**不再**作为 runtime user 消息追加——`dsh-agent-loop 0.2.2` 在部分压缩/step 阶段会丢弃 `source.kind='runtime-context'` 消息。

格式（`formatRecall`：最贴切 1 条展开 context 细节，其余最多 4 条摘要）：

```
[记忆] 你想到了这些：
重点：<命中记忆 content>
细节：<该条 context（如有）>
其余：
- <记忆 2 摘要 70 字>
- <记忆 3 摘要 70 字>
（把相关的自然聊进回话里，像本来就记得这些事；别逐条念，也别因此改变你的语气、说话习惯和称呼。）
```

无分数阈值过滤（PPR 分数随图规模稀释）；`recall` 返回空则不注入。
召回文本会 fire-and-forget 上报桥 `POST /bridge/report/memory`，供监控面板「注入检视器」查看。

## 7. 人格注入（非提示词）

`$DSH_HOME/persona-card.md` 原文（尾部 ≤8000 字符）作为 `systemPrompt.section`，`order=60`、`interpolate=false`。

---

## 8. 不走 LLM 的环节

| 环节 | 机制 |
|---|---|
| 采集筛选 `capture` | 纯正则：信号词、涉密、纯问句、操作指令、进度、bigram 去重 |
| 入队预筛 `is_noise` | 纯正则：表情/打卡/666/技术粘贴/人格卡片段/长英文串 |
| 群聊短句 | `_bulk_ephemeral` 零 token 进短期池（截断 200 字） |
| 真实提起 | `track_mentions`（bigram≥0.55 / 显著词重合≥2 且覆盖≥0.2 / 实体名） |
| 情绪满溢 | `flush` 程序直写 `kind=trauma` |
| 时间衰减 | `1/(1+天数/90)`；下限 rule/pitfall 0.7、ephemeral 0.12、其余 0.35 |
| 召回 PPR | 本地图计算（α=0.85，25 迭代）；ephemeral 种子×0.35、最终×0.5、兜底×0.35 |

## 9. 生命周期参数

```
短期池      kind=ephemeral，3 天
晋升条件    真实提起 ≥2 次（memory_mentions），不是系统召回次数
晋升动作    kind='note'，清 origin_*，随后 promote_ephemeral 补实体+边
淘汰        物理删除 memories + edges + memory_mentions + 孤立实体 + 悬空别名
  归档      archive/ephemeral-expired-YYYYMMDD.jsonl（默认开）
  碎片      mem_backup.py 备份成功后 VACUUM
  账本      mem_ledger 状态 active|deleted，verify 只查 active
调度        flush = flush → promote_ephemeral → expire_ephemeral（每 6 小时）
```

## 10. 模型分工（对齐服务器）

```
主对话模型    a6api / gemini-3.8-flash          （cordis agent-default-model）
记忆辅助 LLM  deepseek-chat                      （FLUSH/EXTRACT/LINK/REORG/补实体）
心情判定      deepseek-chat                      （bridge 调 llm.mjs，同 WHALE_LLM_* 环境）
密钥          A6API_KEY（主模型）+ DEEPSEEK_API_KEY（辅助）
```

分类稳定性实测（同一提示词）：
```
deepseek-chat         规矩→rule、群事件→note、小事→ephemeral   全部正确
gemini-3.5-flash-lite 规矩/事件会被误判成 ephemeral            不建议
```
