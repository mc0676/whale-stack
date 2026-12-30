# whale-stack · 仓库目录索引

本文件列出 `whale-stack` 仓库的实际目录与职责分工（更新于 **2026-12-30**，基线 `43d274d`）。
多会话并行评估与阅读切分见工作区文档 `../../docs/项目评估导读.md`。

## 顶层结构

```text
whale-stack/
├── README.md                                 # 项目总览与快速部署指南
├── TREE.md                                   # 本文件：完整目录索引
├── LICENSE                                   # MIT 开源许可
├── THIRD_PARTY.md                            # 第三方依赖与来源说明
├── .gitignore                                # 屏蔽真实配置、*.db、日志、编译产物、人格卡与日记
│
├── contracts/                                # ① 统一配置契约层（示例模板）
│   ├── gateway.example.json
│   ├── cordis.example.yml
│   ├── dsh.env.example
│   ├── budget.example.json
│   └── vision-models.example.json
│
├── bridge/                                   # ② 运行时网关桥接（whale-gateway，Node 22+/24+ node:sqlite）
│   ├── package.json / package-lock.json      #   运行依赖仅 ws；build:panels 使用 esbuild
│   ├── config.example.json
│   ├── deploy/whale-gateway.service
│   ├── docs/                                 #   使用指南、架构与迁移说明
│   ├── adapters/dsh-bridge-context/          #   DSH 宿主适配器（10 文件）
│   │   ├── index.js                          #     上下文注入、启动缓冲、自动会话标题 formatSessionTitle
│   │   ├── bili-reply.mjs                    #     B 站原生私信自动回传与回执对接
│   │   ├── tool-observer.mjs                 #     工具事件监听与显式 retryOf UUID 映射
│   │   ├── request-meter.mjs / history-projection.mjs / tool-history.mjs
│   │   └── chat-agent.mjs / tool-directory.mjs / video-review.mjs / README.md
│   ├── src/                                  #   网关核心源码（46 个源码/页面文件 + 忽略的 bundle）
│   │   ├── index.mjs / config.mjs / bridge.mjs / storage.mjs / queue.mjs / logger.mjs / shared-utils.mjs
│   │   ├── http-routes.mjs                   #     只读/诊断、/audit/delivery、/qzone/daily-stream、显式模型路由
│   │   ├── filters.mjs / attention.mjs / wake-pipeline.mjs / group-window.mjs / small-llm.mjs
│   │   ├── turn-context.mjs / control.mjs / health-observer.mjs / turn-timeline.mjs
│   │   ├── delivery-audit.mjs / delivery-audit-classifier.mjs / budget-view.mjs
│   │   ├── window-sync.mjs / conversation-day.mjs / conversation-index.mjs / day-memory.mjs / day-digest.mjs
│   │   ├── private-window.mjs / private-replay.mjs / memory-view.mjs / memory-admin.mjs
│   │   ├── bili-delivery.mjs / bili-video.mjs / bili-card.mjs
│   │   ├── qq-actions.mjs / qq-video.mjs / fetch-recent.mjs / media-cache.mjs / quoted-media.mjs / browser-tool.mjs
│   │   ├── mood.mjs / mood-input.mjs / whale-media.mjs
│   │   └── studio.html / galaxy.html / operator-client.mjs / operator-panels.mjs
│   └── test/                                 #   53 个 Node 测试文件（*.test.mjs）
│
├── modules/                                  # ③ 独立共享模块（46 文件）
│   ├── tool-trace/                           #   工具追踪、异常分类与完整性审计（9 文件）
│   ├── health-history/                       #   30 天匿名健康/工具/心跳存储（6 文件）
│   ├── health-dashboard/                     #   运行健康面板前端模块（10 文件）
│   └── memory-galaxy/                        #   记忆星图布局、画布渲染与交互 UI（21 文件）
│
├── memory/                                   # ④ 三层记忆与成员绑定（40 文件）
│   ├── memory_graph.py / privacy_guard.py / scan.py / llm.mjs / PROMPTS.md
│   ├── plugin/                               #   dsh-whale-memory（DSH 侧记忆工具插件）
│   └── tools/                                #   formation / group_delta / memory_history / whale_tool / scoped_search
│                                             #   conversation_batch / lifecycle / quote_index / verified_evidence / read_stats
│                                             #   memory_versions / model_budget / pool_clean / bili_sync / qq_history / legacy_* / test_*.py
│
├── tools/                                    # ⑤ 多渠道插件与生态工具（70 文件）
│   ├── bili/                                 #   B 站工具与插件（lib/dm-transport.mjs, lib/dm-fetch.mjs, plugin/*, commands/*, test/*）
│   ├── qzone/plugin/index.js                 #   QQ 空间每日记忆联动插件（03:00 CST 新建 whale-qzone-YYYYMMDD）
│   ├── groups/                               #   群名片同步（whale-groups）、梗百科（memewiki）等
│   ├── browser/                              #   受限浏览器、邮箱与人工接管（whale-browser / whale-view / whale-gui）
│   ├── vision/                               #   视觉路由与生图受限入口（vision-router / see / gen-image）
│   └── ops/                                  #   盘点、回放、表达学习与运维脚本
│
├── whale-media/                              # ⑥ 实时相机/语音/连续通话服务（13 文件，Python + SenseVoice/Pipecat）
├── packaging/                                # ⑦ 部署、隔离发布、补丁、一致性快照与 systemd 模板
├── qa/                                       # ⑧ 离线审计与验收夹具（45 文件：r5-{bili,galaxy,memory,rates,trace}, wake-audit, cache-cost 等）
├── collab/                                   # ⑨ 多窗口协作契约、范围检查脚本与第五轮交接结果（20 文件）
├── reports/                                  # 历史仓库内报告
└── logs/                                     # 运行日志占位（内容被 .gitignore 忽略）
```

## 本地验证基线（2026-12-30 `43d274d`）

- Node 全量测试（`bridge/test` + `modules/*/test` + `tools/bili/test` + `qa/*/*.test.mjs`）：**450 / 454 通过，0 失败，4 跳过**（4 项 `server-sample-required` QQ 原生样本）。
- Python 记忆单测（`memory/tools/test_*.py`）：**8 / 8 通过**。
- 面板构建：`npm --prefix bridge run build:panels` → `bridge/src/operator-panels.bundle.js`（约 `208.9kb`，不入库）。
