# 第三方来源与许可核对

鲸栈自有代码采用根目录 `LICENSE` 中的 **MIT** 许可。保留第三方原有署名及许可。本文件于 2026-12-28 按仓库锁文件、清单与插件源码完成一轮全量核查。

## 1. 运行与构建依赖（仓库锁文件已核对）

| 组件 / 包 | 版本与范围 | 许可 | 核查结论与分发要求 |
| --- | --- | --- | --- |
| `ws` | `bridge/package-lock.json` 锁定 `8.23.1`（prod） | **MIT** | 运行时唯一 npm 依赖。分发时通过 `npm ci` 保留 `bridge/node_modules/ws/LICENSE` |
| `esbuild` 及平台子包 `@esbuild/*` | `bridge/package-lock.json` 锁定 `0.25.12`（dev） | **MIT** | 仅用于 `npm run build:panels` 打包前端面板脚本，不作为线上运行时依赖 |
| `aiohttp` | `whale-media/requirements.txt`：`>=3.14.4,<4`（可选） | **Apache-2.0** | 仅实时媒体服务安装；独立安装，不随核心仓库源码分发 |
| `pipecat-ai` | `whale-media/requirements.txt`：`==1.19.0`（可选） | **BSD-2-Clause** | 仅实时连续通话服务安装；独立安装，不随核心仓库源码分发 |

## 2. 仓库自有模块（零外部 npm 依赖，MIT）

| 范围 | 依赖 | 说明 |
| --- | --- | --- |
| `bridge/src/`（除 `ws`）、`bridge/adapters/` | Node.js ≥22.5 内置模块（`node:sqlite` 等） | 网关核心与宿主适配器，无其他第三方代码粘贴 |
| `modules/*`（`health-dashboard`、`health-history`、`memory-galaxy`、`tool-trace`） | 纯 ES Module / Node 内置模块 | 可观测与可视化模块 |
| `memory/`（含 `memory/plugin`） | Python 标准库 / Node 内置模块 | 记忆读写、隐私守卫、证据与版本工具 |
| `tools/bili/`（含 `dsh-bili-whale`） | Node 内置模块 | B 站插件、私信多条拉取与只读对账 |
| `tools/vision/`、`tools/browser/`、`tools/ops/`、`tools/groups/whale-groups/`、`tools/groups/whale-qzone/` | Node / Python 标准库 | 外部工具与运维脚本（运行期调用外部服务） |

## 3. 移植 / 参考项

| 路径 | 来源与许可 | 发布边界 |
| --- | --- | --- |
| `tools/groups/memewiki/plugin/` | 文件头自述移植自 AstrBot 插件 `astrbot_plugin_memewiki`（**MIT**）；本地 `memes.db` 已移除 | 默认安装器已排除。公开分发前须补齐上游仓库 URL / 原作者声明 / 许可原文，或直接从发布树排除（注：用户 2026-12-28 已确认放弃梗库 F1） |

## 4. 外部运行环境（独立安装，不随本仓库分发）

| 组件 | 定位 | 核查说明 |
| --- | --- | --- |
| DeepSeek Harness (DSH) | 宿主运行时 | 仅通过插件接口与 HTTP 旁路交互，核心桥不依赖 DSH 内部字段或补丁 |
| SnowLuma / NapCat 等 OneBot v11 实现 | QQ 协议端 | 仅通过标准 OneBot v11 WebSocket 通信 |
| FFmpeg、Chrome、TigerVNC/noVNC、SenseVoice ASR 模型 | 媒体/浏览器可选能力 | 仅服务器按需安装，各自遵循其上游许可（如 FFmpeg LGPL/GPL、模型权重许可） |

## 5. 开源前脱敏边界

- 仓库与 Git 历史已排除：配置密钥（`config.json`、`dsh.env`）、账号/Cookie、真实聊天记录、SQLite 数据库（`*.db`）、备份与回放产物、面板快照。
- `packaging/` 安装筛选仅服务于本地安装，公开源码或发布 Release 前仍须对最终打包清单做一次敏感词扫描。
