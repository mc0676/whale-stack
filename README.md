# whale-stack · 鲸栈

**DeepSeek Harness（DSH）+ QQ OneBot v11 / B站** 的自建多端聊天栈，集成消息增强网关、三层图谱记忆、情绪状态机与 Web 对话控制台。

- 本仓库为**完全脱敏、可从零冷启动重建**的开源代码资产。
- 运行时私密数据（QQ 号、API Key、Token、群成员名单、聊天记录、人格卡、`memory.db` 等）均不入库，所有配置通过 `contracts/` 统一示例模板派生。

```
QQ 协议端（SnowLuma / NapCat） ──WS──┐
                                      ├──▶ whale-gateway (:3010) ──WS──▶ DSH (dsh-onebot-qq + bridge-context)
B 站私信 / 直播 / 评论（dsh-bili）──HTTP──┘         │                          │
                                                    ├── SQLite 上下文 & 当日记忆  ├── 长期图谱记忆 (memory_graph.py)
                                                    ├── 情绪状态机 (mood.mjs)    ├── 视觉路由 (vision-router.mjs)
                                                    └── Web 工作台 (/bridge/console)
```

---

## 核心功能说明

### 1. 多端消息桥接与会话隔离（`bridge/`）
- **标准 OneBot v11 透传与零侵入适配**：上下游 WebSocket 只传递标准 OneBot v11 帧；配合 `dsh-bridge-context` 插件，保持上游 `dsh-onebot-qq` 核心逻辑极简并支持快速迁移到其他后端。
- **QQ 群 / QQ 私聊 / B 站三线统一**：B 站私信、评论与直播事件通过 `/bridge/channel/inbound` 接入同一网关与控制台，与 QQ 群/私聊同级享受去重、合并、当日记忆与状态追踪。
- **群/私聊身份严格区分**：群聊消息展示 `[头衔]昵称(QQ)` 并在提示词中说明解析规则（防止把头衔或 QQ 号误认成人名）；私聊与调试目标列表严格使用纯 QQ 昵称或备注，绝不串用某一个群里的群名片。
- **连发防抖、`steer` 思考中插队与富媒体展开**：同一发送者短时连发自动合并（斜杠指令直通）；AI 思考过程中再次被 `@` 时支持直接 `steer` 插入当前回合，而非僵硬排队；支持引用展开、合并转发递归解析与媒体本地缓存清理。

### 2. 群聊触发与节制机制
- **多路触发与持久化开关**：支持 `@`、引用回复（可核验原消息作者）、关键词唤醒、随机插话，以及按群持久化的管理员指令状态机（`潜水 / 巡游 / 漂流 / 鲸栈游 / 换气 / 声呐`）。
- **主人 3 分钟活跃门控注意力机制（`attention`）**：未直接 `@` 时，只有当真实非机器人成员在过去或未来 3 分钟（`anchorWindowMs: 180000`）内同步发言，才会激活注意力接话；安静群里主人单方面自说自话不会反复自触发。
- **3 人复读阈值（`repeatEcho`）与防探测（`probeBait`）**：默认同一句话需 **3 名不同真实成员**连续复读才触发跟风（且进入冷却防刷屏）；非管理员发送未 `@` 的斜杠探测指令时自动拦截或按角色反问。
- **`<内省>` 静音退场与 `@` 冷却**：每轮末尾支持输出 `<内省>...</内省>`（由桥自动剥离记录心情，不发给对面）；话题结束或不想插嘴时仅输出 `<内省>` 即可静音退场，且群聊 `@` 同群最多每 3 分钟 1 次。

### 3. 三层记忆系统与隐私边界（`memory/` + `bridge/`）
- **第一层 · 近期原话与增量推送**：桥内置 SQLite（`node:sqlite` WAL）按会话维护未读游标，每轮仅注入未读群聊增量；模型可按需调用 `whale_recent_chat` 工具自定义拉取 1–100 条历史原话并支持 `beforeSeq` 翻页及按 QQ 号过滤。
- **第二层 · 跨渠道当日记忆（04:00 滚动）**：汇总当天（次日凌晨 `04:00` 清零）经过安全过滤的公开片段与主人私聊/B 站私信，使模型即使 `/new` 换新窗口也能记得当天发生了什么，同时严格隔离群聊隐私。
- **第三层 · 长期图谱记忆与 P1 提炼（`memory_graph.py` + `formation.py`）**：
  - 使用实体-边图谱 + 个性化 PageRank（PPR）乘以记忆权重进行关联召回，支持词法兜底与过期老化。
  - `whale-formation`（P1）按批次调用 LLM 从合规聊天中提炼长期事件与人物记忆，内建卡死自恢复、超时/失效源消息自动过期与 SHA-256 账本校验（`mem_ledger.py`）。
  - **隐私红线硬隔离**：配置 `WHALE_SKIP_STRANGER_PRIVATE_RECALL=1` 后，非可信用户的私聊绝不召回群聊或主人记忆池。

### 4. 情绪状态机与对话工作台（`mood.mjs` + `/bridge/console`）
- **量化情绪与驱动力系统**：通过 `<内省>` 或历史消息判定情绪（`joy / anger / sorrow / fear` 等）与驱动力变化，支持高分边际递减增长效率、自然衰减回基线与溢出冷却。
- **内嵌 Web 工作台（`/bridge/console`）**：无需额外前端构建工具，网关同端口直接提供直观调试面板，查看对话列表（含群/私聊/B 站头像与昵称）、情绪趋势曲线、时间流、模型按会话自动/手动路由、当日与长期回忆注入全文以及回合诊断信息。

### 5. 视觉看图与生态工具（`tools/` + `packaging/`）
- **视觉路由与读图（`tools/vision/`）**：基于像素指标（宽高、颜色直方图、边密度等）分流到对应模型档位；支持长截图/GIF 四格拆帧与视频抽帧拼接。
- **B 站与群生态工具**：`bili-card.mjs`（视频转 QQ 原生卡片）、`dsh-bili-whale`（私信调度与动态）、`whale-groups`（定时同步群名单与头衔至 `whale-groups.md`）、`whale-qzone`、`model_budget.py` 额度守卫。
- **开发者一键部署 & 隔离发布机制**：支持 `deploy-dshtoqq.py` 秒级增量覆盖与初始化，也支持 `packaging/release.py`（版本指纹校验、三次崩溃自动回滚）与 `packaging/snapshot.py`（跨机 SQLite 数据备份迁移）。

---

## 目录分层

| 目录 | 说明 |
|---|---|
| `bridge/` | `whale-gateway` 核心代码（`src/`）、DSH 适配器（`adapters/dsh-bridge-context/`）、单元测试（`test/`）与 systemd 模板（`deploy/`） |
| `memory/` | 图谱记忆引擎（`memory_graph.py`）、隐私守卫（`privacy_guard.py`）、DSH 记忆插件（`plugin/`）、P1 形成/备份/体检/账本/预算工具（`tools/`） |
| `contracts/` | 全部脱敏配置示例模板的**唯一权威入口**（`gateway.example.json`、`cordis.example.yml`、`dsh.env.example`、`budget.example.json`、`vision-models.example.json`） |
| `packaging/` | 一键部署脚本（`deploy-dshtoqq.py`）、版本化隔离安装/回滚（`release.py`、`check_release.py`）、跨机备份（`snapshot.py`）、`dsh-onebot-qq` 补丁、WSL 启动脚本与服务模板 |
| `tools/` | B 站插件与卡片（`tools/bili/`）、群名片与空间扩展（`tools/groups/`）、视觉路由（`tools/vision/`）及运维审计脚本（`tools/ops/`） |

详见 [完整目录索引（TREE.md）](TREE.md)、[网关说明（bridge/README.md）](bridge/README.md) 与 [隔离安装及迁移手册（packaging/README.md）](packaging/README.md)。

---

## 统一配置模板（`contracts/`）

| 模板文件 | 目标运行时路径 | 用途 |
|---|---|---|
| `contracts/gateway.example.json` | `<gateway>/config.json`（与 `bridge/config.example.json` 一致） | `whale-gateway` 端口、触发器、3 人复读、3 分钟注意力门控、心情配置 |
| `contracts/cordis.example.yml` | `<DSH_HOME>/profiles/web/cordis.patch.yml` | DSH 插件注册、OneBot 参数、`bridge-context` 提示词覆写与模型配置 |
| `contracts/dsh.env.example` | `<DSH_HOME>/dsh.env` | 模型 API Key、记忆库/账本路径、陌生人私聊隔离等环境变量 |
| `contracts/budget.example.json` | `<DSH_HOME>/memory/budget.json` | P1/自动任务模型额度统计与价格表 |
| `contracts/vision-models.example.json` | `<DSH_HOME>/vision-models.json` | 视觉路由默认模型档位映射 |

---

## 快速部署（3 分钟上手）

前置要求：**Node.js >= 22.5.0**、**Python >= 3.10**（含 `sqlite3`）、**DSH + OneBot v11 协议端**（如 SnowLuma / NapCat）。

### 1. 克隆并用一键脚本初始化环境
```sh
git clone https://github.com/mc0676/whale-stack.git
cd whale-stack

# Linux / WSL 本机部署并生成初始配置 + 空 memory.db（不覆盖已有配置）
# Windows 宿主机向 WSL 部署时把 --target local 改为 --target wsl
python3 packaging/deploy-dshtoqq.py --target local --init-config --verify
```
可选参数：`--gateway-dir <路径>`（默认 `/root/whale-gateway`）、`--dsh-home <路径>`（默认 `/root/.dsh`）。

### 2. 填写 3 项本机必需参数
1. **`<DSH_HOME>/dsh.env`**：填入模型 Key（如 `DEEPSEEK_API_KEY`）以及主人白名单 `WHALE_TRUSTED_QQS`。
2. **`<gateway>/config.json`**：填入 `behavior.botQQ`、`behavior.adminUsers`、`behavior.groups`（以及按需启用 `trigger.attention`）。
3. **`<DSH_HOME>/profiles/web/cordis.patch.yml`**：填入 `dsh-onebot` 中的 `botQQ`、`adminUsers`、`groupAllowFrom` 与 `llm-pi-ai` 模型地址/API Key 环境变量名。

### 3. 启动网关与 DSH
```sh
# 终端 1：加载环境变量并启动 whale-gateway
set -a && . /root/.dsh/dsh.env && set +a
cd /root/whale-gateway && node src/index.mjs

# 终端 2：启动 DSH Web 宿主
dsh web --port 3080 --no-open
```
启动后访问 `http://127.0.0.1:3010/healthz` 确认上下游已连通，打开 `http://127.0.0.1:3010/bridge/console` 进入工作台。

---

## 常用群控指令与测试命令

- **群内/私聊管理员指令**（默认前缀 `鲸` 或 `!`，可在 `config.json` 自定义 `behavior.commands`）：
  `潜水`（静默下线）、`巡游`（恢复上线）、`漂流`（免打扰）、`鲸栈游` / `插话`（开关随机插话）、`换气` / `重置`（重置会话）、`声呐` / `状态`（查询状态）、`命令` / `帮助`（查看帮助）。私聊管理员发送可全局下发到所有群。
- **本地验证套件**：
```sh
node --test bridge/test/*.test.mjs              # 网关与适配器单元测试（54 项）
node --test tools/bili/test/scheduler.test.mjs  # B 站调度器测试（8 项）
python3 -B packaging/check_release.py           # 隔离安装、配置保留与崩溃回滚测试
```

---

## 安全与开源边界

- 严禁将任何真实 QQ 号、UID、API Key、Cookie、服务器 IP/域名、`config.json`、`dsh.env`、`cordis.patch.yml`、`persona-card.md`、`*.db` 或聊天/审计日志提交到版本库（`.gitignore` 已屏蔽，提交前建议再做正则扫库）。
- 许可与第三方依赖声明见 [LICENSE](LICENSE) 与 [THIRD_PARTY.md](THIRD_PARTY.md)。
