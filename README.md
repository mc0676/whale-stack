# whale-stack · 用途与分层

开发版见[隔离安装与恢复](packaging/README.md)及[第三方来源清单](THIRD_PARTY.md)。发布前仍需完成统一验收和授权核对。

鲸栈：DSH（DeepSeek Harness）+ QQ OneBot v11 的自建聊天栈。
**本仓库是开源可重建的代码资产**；运行时私密（QQ 号、token、群成员、
聊天记录、人格卡、日记、memory.db）不入库，配置一律走 `contracts/*.example.*` 复制后填值。

## 目录

| 目录 | 层 | 说明 |
|---|---|---|
| `bridge/` | 运行时与桥接 | `whale-gateway`：上游 DSH WS ↔ 下游 OneBot v11，SQLite 上下文落库、审计日志、心情（`src/mood.mjs`，同进程模块） |
| `memory/` | 记忆与认知 | `memory_graph.py`（记忆图召回）、`scan.py`（`/bridge/export` 增量归纳）、`llm.mjs`（通用 LLM helper）、`tools/`（备份/体检/账本/星图）、`plugin/dsh-whale-memory`（DSH 读桥） |
| `tools/bili` | B 站相关 | `bili-card.mjs`（视频→QQ 原生卡片）+ `dsh-bili-whale` 插件（养鱼/日记/调度） |
| `tools/groups` | 群相关 | `whale-groups`（群成员映射）、`whale-qzone`（QQ 空间）、`memewiki`（群聊梗检索） |
| `tools/ops` | 运维 | `inventory`（全图视野清单）、`forced-map`（map.md 强制注入）、`scripts`（定时/表达学习） |
| `contracts/` | 配置与契约 | 所有脱敏示例配置模板的统一入口（见下表） |

### 统一配置模板（`contracts/`）

| 模板文件 | 部署目标路径 | 用途 |
|---|---|---|
| `contracts/gateway.example.json` | `<gateway>/config.json`（与 `bridge/config.example.json` 保持一致） | `whale-gateway` 网关、桥接、触发器、复读与心情配置 |
| `contracts/cordis.example.yml` | `<DSH_HOME>/profiles/web/cordis.patch.yml` | DSH 插件、OneBot 接入、`bridge-context` 提示词覆写与模型默认项 |
| `contracts/dsh.env.example` | `<DSH_HOME>/dsh.env` | 模型 Key、记忆库/账本路径、隐私隔离环境变量 |
| `contracts/budget.example.json` | `<DSH_HOME>/memory/budget.json` | 模型预算策略与额度计数初始化模板 |
| `contracts/vision-models.example.json` | `<DSH_HOME>/vision-models.json` | 视觉路由默认模型映射 |

### 快速部署（开发者一键起步）

Linux 本机或 Windows WSL2 环境可直接用一键脚本部署网关、插件、记忆系统并初始化缺省配置（已有配置绝不覆盖）：

```sh
# Linux 本机（WSL 内执行用 --target local；Windows 宿主机向 WSL 部署用 --target wsl）
python3 packaging/deploy-dshtoqq.py --target local --init-config --verify
```

初始化完成后只需填入 3 处本机信息即可启动：
1. `<DSH_HOME>/dsh.env`：填入 `DEEPSEEK_API_KEY`（及可信 QQ 白名单 `WHALE_TRUSTED_QQS`）
2. `<gateway>/config.json` 与 `<DSH_HOME>/profiles/web/cordis.patch.yml`：填入 `botQQ`、`adminUsers` 与允许的 `groups` / `groupAllowFrom`
3. 启动网关与宿主：`cd <gateway> && node src/index.mjs`；另一终端启动 `dsh web`

三个模块只靠 4 个接口耦合：`import ./mood.mjs`、`inbox.jsonl` 追加、`GET /bridge/export`、`memory.db`。

## 对照基准

`../server-ref/` 是**线上真实运行代码的只读快照**，仅作审计对照，
不参与本仓库的修改与部署。改动一律在本仓库进行。

## 部署回服务器的边界

- 服务端配置：`contracts/cordis.example.yml` → 服务器上复制为 `cordis.patch.yml` 并填真实值；
  `bridge/config.example.json` → `config.json`。
- 目录映射：仓库 `bridge/` == 线上 `/root/whale-gateway`（服务名 `whale-gateway` 保留）。
- 数据目录（`bridge/data/`、`bridge/logs/`、`~/.dsh/` 下的运行产物）
  永不覆盖、永不入库。

## 敏感红线

不得入库：真实 QQ 号与 token、`memes.db` 等词库数据、聊天记录、
审计日志、人格卡与日记、`memory.db`、服务器主机名与密钥路径。
