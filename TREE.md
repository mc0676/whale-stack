# whale-stack · 仓库目录索引

本文件列出 `whale-stack` 开源仓库的完整目录与职责分工。总体结构为：**网关桥接（`bridge/`） + 三层记忆（`memory/`） + 生态工具（`tools/`） + 统一配置契约（`contracts/`） + 打包运维（`packaging/`）**。

## 目录结构

```text
whale-stack/
├── README.md                                 # 项目总览、核心功能说明与快速部署指南
├── TREE.md                                   # 本文件：完整目录索引
├── LICENSE                                   # MIT 开源许可
├── THIRD_PARTY.md                            # 第三方依赖与来源说明
├── .gitignore                                # 屏蔽真实配置、*.db、日志、人格卡与日记
│
├── contracts/                                # ① 统一配置契约层（唯一权威模板入口）
│   ├── gateway.example.json                  #   whale-gateway 完整示例配置
│   ├── cordis.example.yml                    #   DSH 插件与 OneBot 接入配置模板
│   ├── dsh.env.example                       #   模型 Key、路径与隐私环境变量模板
│   ├── budget.example.json                   #   模型预算与统计模板
│   └── vision-models.example.json            #   视觉模型分级路由模板
│
├── bridge/                                   # ② 运行时桥接、心情与控制台（whale-gateway）
│   ├── package.json / package-lock.json      #   仅依赖 ws（使用 Node 22+ 内置 node:sqlite）
│   ├── config.example.json                   #   与 contracts/gateway.example.json 保持一致
│   ├── README.md                             #   网关架构与特性简述
│   ├── deploy/whale-gateway.service          #   systemd 服务单元示例
│   ├── docs/                                 #   架构设计与迁移文档（ARCHITECTURE / MIGRATION-MAP）
│   ├── adapters/dsh-bridge-context/          #   DSH 插件：上下文注入、模型路由、近期原话工具
│   ├── src/                                  #   网关核心源码（21 个模块 + studio.html 工作台）
│   │   ├── index.mjs / config.mjs / bridge.mjs
│   │   ├── storage.mjs / queue.mjs / filters.mjs / attention.mjs / control.mjs
│   │   ├── turn-context.mjs / conversation-day.mjs / conversation-index.mjs / day-memory.mjs
│   │   ├── fetch-recent.mjs / quoted-media.mjs / media-cache.mjs / private-replay.mjs
│   │   ├── mood.mjs / mood-input.mjs / budget-view.mjs / capability-routes.mjs
│   │   ├── memory-view.mjs / memory-admin.mjs / logger.mjs / studio.html
│   └── test/                                 #   11 个测试文件（node --test，54 项用例）
│
├── memory/                                   # ③ 三层记忆与认知系统
│   ├── memory_graph.py                       #   图谱长期记忆：实体/边、PPR 权重召回、隐私与老化
│   ├── privacy_guard.py                      #   隐私脱敏与隔离规则库
│   ├── scan.py                               #   增量扫描：/bridge/export → 记忆库
│   ├── llm.mjs                               #   通用 LLM 调用封装（支持环境变量覆写）
│   ├── PROMPTS.md                            #   记忆抽取/归纳提示词说明
│   ├── plugin/                               #   dsh-whale-memory（DSH 侧记忆召回与写入插件）
│   └── tools/                                #   P1 形成链路与运维工具集
│       ├── formation.py / conversation_batch.py / activity_worker.py / lifecycle.py
│       ├── group_delta.py / bili_sync.py / pool_clean.py / model_budget.py
│       ├── mem_backup.py / mem_health.py / mem_ledger.py / starmap-export.py
│       └── legacy_*.py / memory_*.py / quote_index.py / qq_history.py / whale_tool.py
│
├── packaging/                                # ④ 一键部署、隔离发布与跨机迁移
│   ├── deploy-dshtoqq.py                     #   一键冷启动部署（--init-config + --verify）
│   ├── release.py / check_release.py         #   版本指纹构建、隔离安装与三次崩溃回滚
│   ├── snapshot.py                           #   跨机 SQLite 一致性快照备份与校验
│   ├── gateway.example.json / budget.example.json
│   ├── patches/dsh-onebot-qq@0.11.3.patch    #   OneBot 插件兼容补丁（steer / 引用修复等）
│   ├── whale-formation.service / .timer      #   P1 记忆形成 systemd 服务与定时器模板
│   ├── start-wsl-qq.ps1                      #   Windows 宿主机拉起 WSL 沙盒脚本
│   └── README.md                             #   隔离安装与故障恢复指南
│
└── tools/                                    # ⑤ 多渠道插件、视觉与运维
    ├── bili/                                 #   B 站卡片（bili-card.mjs）与 dsh-bili-whale 插件
    ├── groups/                               #   群名片同步（whale-groups）、空间（whale-qzone）、梗百科（memewiki）
    ├── vision/                               #   视觉路由（vision-router.mjs）与拆帧看图（see.mjs）
    └── ops/                                  #   全图视野（inventory）、回放审计（replay-*）与验收脚本
```
