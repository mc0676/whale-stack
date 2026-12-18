# whale-stack · 开源资产树（2026-12-12）

鲸栈：DSH（DeepSeek Harness）+ QQ OneBot v11 的自建聊天栈。
本仓库是**开源可重建的代码资产**；运行时私密（QQ 号、token、群成员、
聊天记录、人格卡、日记、memory.db）不入库，配置走 `contracts/*.example.*` 复制后填值。

**结构一句话**：3 个模块（`bridge/` 桥+心情、`memory/` 记忆、`tools/` 脚本插件）+ 1 个契约层（`contracts/`）；
模块间只有 4 个接口：`import ./mood.mjs`、`inbox.jsonl` 追加、`GET /bridge/export`、`memory.db`。

## 目录结构

```
whale-stack/
├── README.md                          # 本文件：分层说明与部署边界
├── .gitignore                         # 排除 data/ logs/ BAK/ *.db 等运行时产物
│
├── contracts/                         # ④ 配置与契约层
│   └── cordis.example.yml             # DSH patch 模板（QQ/token/路径全占位）
│
├── bridge/                            # ① 运行时与桥接层（whale-gateway）
│   ├── src/                           #   核心 8 模块（bridge/storage/filters/mood/queue/logger/config/index）
│   ├── adapters/dsh-bridge-context/   #   DSH 侧读桥插件
│   ├── test/                          #   6 个测试文件（node --test）
│   ├── deploy/                        #   systemd unit
│   ├── docs/                          #   架构文档（含 MIGRATION-MAP）
│   ├── package.json / package-lock.json / README.md / LICENSE / config.example.json / .gitignore
│   └── node_modules/                  #   （不入库，npm ci 安装）
│
├── memory/                            # ② 记忆与认知层
│   ├── memory_graph.py                #   记忆图：HippoRAG 检索 + 实体/边抽取
│   ├── scan.py                        #   增量扫描：/bridge/export → capture
│   ├── plugin/
│   │   └── index.js                   #   dsh-whale-memory：DSH 读桥 + 召回注入
│   └── tools/                         #   运维 4 件套
│       ├── mem_backup.py              #     每日备份（sqlite 在线备份 + 完整性检查）
│       ├── mem_health.py              #     每日健康一行（告警）
│       ├── mem_ledger.py              #     sha256 账本（防丢防改）
│       └── starmap-export.py          #     星图数据导出
│
└── tools/                             # ③ 脚本与插件（3 组）
    ├── bili/                          #   B站相关
    │   ├── bili-card.mjs              #     视频链接 → QQ 原生卡片
    │   └── plugin/                    #     dsh-bili-whale（客户端/调度/设置页）
    ├── groups/                        #   群相关
    │   ├── whale-groups/plugin/       #     群成员自动维护
    │   ├── whale-qzone/plugin/        #     空间定时发帖
    │   └── memewiki/plugin/           #     梗百科（联网检索 + 可选本地词库）
    └── ops/                           #   运维
        ├── inventory/                 #     全图视野清单（inventory.mjs + scan-map.mjs + 规范）
        ├── forced-map/plugin/         #     强制地图（僵尸插件，未挂载）
        └── scripts/                   #     杂项脚本
            ├── learn-expressions.mjs  #       学表达（群聊说法提取）
            ├── whale-schedule.mjs     #       看门狗（schedule.md 轮询）
            └── run-expressions.sh     #       cron 入口
```

## 敏感数据处理状态

| 类别 | 状态 | 说明 |
|---|---|---|
| QQ 号 / Token | ✅ 已剥离 | `cordis.example.yml` 全占位；`bili-card.mjs` / `whale-groups` / `whale-qzone` 改环境变量 |
| 路径 `/root` | ✅ 已剥离 | 全部改 `$DSH_HOME` 或环境变量，无硬编码 `/root` |
| `memes.db` 词库 | ✅ 已剥离 | `package.json` files 移除；`index.js` 删 `BUNDLED_DB`；`online` 默认 `true` |
| `memory.db` / 审计日志 | ✅ 已隔离 | `.gitignore` 排除 `data/`、`logs/`、`*.db` |
| 人格卡 / 日记 | ✅ 已隔离 | `.gitignore` 排除 `persona-card.md`、`whale-memory.md`、`diary/` |
| `BAK/` 备份 | ✅ 已隔离 | `.gitignore` 排除 `BAK/`、`*.tar.gz` |
| `staged/` 漂移 | ✅ 已隔离 | 以 `server-ref/` 线上为准，`staged/` 不进主干 |

## 部署回服务器流程（待执行）

1. 本地 `whale-stack/` 清理完毕 → 初始化 git → 打包上传
2. 服务器上：`contracts/cordis.example.yml` → `cordis.patch.yml` 填真实值
3. `bridge/config.example.json` → `config.json` 填真实值
4. `memory/`、`tools/` 按 `README.md` 分层部署到 `~/.dsh/`
5. 重启 `dsh-web` + `whale-gateway.service`

## 对照基准

`../server-ref/` 是**线上真实运行代码的只读快照**，仅作审计对照。
所有修改已在本仓库完成，`server-ref/` 保持原样。
