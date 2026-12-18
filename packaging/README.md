# 隔离安装与故障恢复

已在 Windows 验证隔离安装与启动。推荐 Node.js 24、npm、Python 3.10 以上和带 JSON 函数的 SQLite。先在源码根目录选择仓库外的专用私有路径。

```sh
R="$HOME/.whale-test"
python3 packaging/release.py install --home "$R"
python3 packaging/release.py status --home "$R"
```

安装按清单复制源码并执行 npm ci。缓存齐全时可加 --offline。首次生成 config.json，保留已有配置。安装不会启动服务。外部宿主、插件注册、数据库准备和模型凭据需单独配置。

新实例 isolatedInstall 默认开启，禁止上游连接，开启 dryRun，关闭心情判定，使用独立的数据目录。切换到实际环境前核对私有配置、授权、令牌、数据路径和预算，再在私有配置中设置 isolatedInstall 为 false。已有配置不会重写。预算样例不自动生效。不要接入真实群或生产数据库。

```sh
python3 packaging/release.py run --home "$R"
# 停止后切换到上一版，再手动启动
python3 packaging/release.py rollback --home "$R"
```

run 遇异常退出会重试。300 秒内累计三次异常退出后停止。指定 --rollback-on-crash 且存在上一版时可切换一次并重新启动。检查 health.json 和 release.json。仅切换程序版本，配置和数据保持原位。涉及数据库变更时先备份并验证旧版可读性。进程卡死、消息投递结果不明需单独排查。

记忆管理需设置 WHALE_MEMORY_DB 和 WHALE_GATEWAY_DB，指向同一套隔离数据。操作接口仅供本机使用，配置 downstream.httpAccessToken 并在请求头传 Bearer 令牌和 X-Whale-Operator 值 1。

群聊回放默认关闭。仅在获准的隔离环境为桥和宿主设置 WHALE_PRIVATE_REPLAY，指向同一个仓库外私有绝对路径，确保宿主能加载回放模块。文件可能包含完整对话、工具和提示词。WHALE_REPLAY_DAYS 默认 1，最多 7，清理依赖后续写入。停用后自行核查残留。超限会截断或跳过，宿主流记录无法证明供应商最终收到的报文。


## SQLite 数据迁移

先关闭写入端并保留原机。跨库一致性依赖停写，同步中的多个 SQLite 文件无法靠逐个备份获得同一时刻的数据。目标使用新的外部私有目录，不能把快照放进仓库或上传公开位置。快照是明文。只处理 gateway.db、memory/memory.db、memory/formation.db、memory/background.db、budget.db 中存在的文件。

```sh
# 源机，标准安装
python3 packaging/snapshot.py backup --data "$R/data" --snapshot "$HOME/whale-cut"
# 旧版分散安装改用以下命令，两种备份方式选一
# python3 packaging/snapshot.py backup --from-env --snapshot "$HOME/whale-cut"
python3 packaging/snapshot.py verify --snapshot "$HOME/whale-cut"
# 通过私有加密通道转移后，目标机先恢复到不存在的目录，再安装
NEW="$HOME/whale-local"
python3 packaging/snapshot.py restore --snapshot "$HOME/whale-cut" --data "$NEW/data"
python3 packaging/release.py install --home "$NEW"
python3 packaging/release.py status --home "$NEW"
```

旧环境按明确设置的 WHALE_GATEWAY_DB、WHALE_MEMORY_DB、WHALE_FORMATION_LEDGER、WHALE_BACKGROUND_LEDGER、WHALE_BUDGET_DB 选择文件。未设置的项会跳过，务必对照输出文件名单。SHA-256 与 SQLite quick_check 用于发现损坏，校验清单应由受信来源提供。工具不覆盖目录，不迁移密钥或运行配置。

## 本地切换与切回

1. 盘点 Node、Python、SQLite、磁盘、端口、时区、OneBot 和宿主版本。另行保全人格卡、群配置、未消化 inbox、宿主会话、B 站游标和投递回执。密钥和登录资料通过私有渠道独立配置。
2. 先用空数据执行 `python3 -B packaging/check_release.py`。需 npm 已缓存锁定依赖。正式数据库只在服务器侧验证。检查模型与记忆脚本路径，确认旧环境变量不会指向原机。
3. 保持目标机定时器停用。核验数据库、群范围、权限、隐私规则和监听认证。原机停止收发后再恢复 QQ 登录、确认机器人身份、切换 OneBot 地址。只运行一套消费者。先核验 P1，再逐项恢复任务。待确认投递须先核实，避免重发。
4. 切回前停止新端写入，单独保存切换后数据并核对回执。无新增写入可恢复原机。有新增写入先对账，禁止旧库覆盖新库。程序 rollback 不回滚数据。
