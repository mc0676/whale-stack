# 第三方来源与许可核对

鲸栈自有代码采用根目录 LICENSE 中的 MIT 许可。保留第三方原有署名及许可。以下为开发清单，发布核对尚未完成。

| 范围 | 当前依据 | 发布前检查 |
| --- | --- | --- |
| bridge 运行依赖 ws | bridge/package-lock.json 锁定 8.23.1，MIT。已核对安装包 LICENSE，署名 Einar Otto Stangvik、Arnout Kazemier and contributors、Luigi Pinca and contributors | 安装时 npm ci 保留 bridge/node_modules/ws/LICENSE。分发依赖时随附该文件 |
| tools/groups/memewiki/plugin/index.js | 文件自述移植自 astrbot_plugin_memewiki，标注 MIT | 追溯上游地址、版本、原作者声明和许可原文，安装器已排除该插件。公开源码前仍需核对或从发布树排除 |
| DSH、OneBot 实现、B 站客户端及其他外部插件 | 外部运行环境各自安装 | 逐项区分接口适配、移植与复制，核查适配器、补丁及内嵌资源来源 |

发布前逐文件复核实际分发清单和 Git 历史，排除配置、账号、聊天、面板快照、记忆库与回放。安装器的文件筛选只服务于本地安装，不能证明源码可公开。
