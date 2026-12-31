# 第六轮交接 · B 站浏览与视频（`feature/r6-browse`）

工作区：`code/whale-r6-browse` · 分支：`feature/r6-browse` · 基线：`1098892`。

## 范围与改动文件

严格限定在任务卡允许路径内，未修改冻结的 `modules/bili-adapter/index.mjs`、`modules/platform-core/*`、`bridge/*` 或任何既有测试：

- `modules/bili-adapter/browse/core.mjs`（新增）：复用现有视频核心与弹幕/评论/候选视频规整逻辑，并提供 `createBrowseCoreService`（外部服务装配）与 `createMockBrowseService`（离线确定性夹具）。
- `modules/bili-adapter/browse/index.mjs`（新增）：导出 `install({ register, service })`、`BROWSE_TOOL_SPECS` 及相关辅助函数，将搜索、推荐、解析、观看、精看、评论阅读、视频弹幕与收藏拆成可按需自由打开的小工具。
- `modules/bili-adapter/browse/test/browse.test.mjs`（新增）：离线单测与 `createBiliAdapter` / `createHost` 边界联调测试。
- `collab/round6/results/browse.md`（新增）：本交接记录。

## 工具清单与场景 / 权限边界

全部工具符合 `bili.browse_*` 前缀、标量参数约束（无路由字段）与 `allowed.browse` 场景/效果边界：

| 工具名 | 职责 | `effect` | `scenes` | 参数 |
| --- | --- | --- | --- | --- |
| `bili.browse_feed` | 获取默认浏览推荐流（最小空参数入口）并登记引用 | `read` | `browse` | `{}`（空参数） |
| `bili.browse_search` | 关键词搜索候选视频并登记引用 | `read` | `browse`, `watch` | `query: text`, `page: int` (1–5) |
| `bili.browse_recommend` | 获取分页推荐视频流并登记引用 | `read` | `browse` | `page: int` (1–10), `limit: int` (1–20) |
| `bili.browse_resolve` | 校验 BV / B 站链接 / `b23.tv` 短链并登记引用 | `read` | `browse`, `watch` | `input: text` |
| `bili.browse_watch` | 观看视频概览（元信息、全部字幕、抽帧计划与识图描述） | `read` | `browse`, `watch` | `video: ref` |
| `bili.browse_inspect` | 精看指定秒数（`detail` 九宫格、`frame` 单帧、`subtitles` 60 秒字幕） | `read` | `browse`, `watch` | `video: ref`, `mode: text`, `at: int` |
| `bili.browse_comments` | 评论阅读（`hot` 热评 / `latest` 最新 + 分页） | `read` | `browse`, `watch` | `video: ref`, `sort: text`, `page: int` (1–10) |
| `bili.browse_danmaku` | 视频弹幕（`hotspots` 去刷屏热区汇总 / `range` 指定秒数起 60 秒） | `read` | `browse`, `watch` | `video: ref`, `mode: text`, `at: int` |
| `bili.browse_favorites` | 浏览收藏夹视频列表并登记引用 | `read` | `browse` | `folder: text`, `page: int` (1–10) |
| `bili.browse_favorite` | 将已登记视频保存到收藏夹（带 `actionId` 幂等回执） | `save` | `browse`, `watch` | `video: ref`, `folder: text` |

设计要点：
- **按需自由选择**：所有工具默认不在模型工具集内，按 `whale_open`（每批最多 3 项）按需打开；在 `watch` 场景隐藏仅限逛站发现的 `feed`、`recommend` 与 `favorites`，避免干扰专注看片。
- **引用与跨回合隔离**：默认流（`feed`）、搜索、推荐、解析、收藏夹浏览返回的合法视频（支持标准 BV 号及普通模拟服务提供的合法标量 `id`，同时拒绝非法外链与非 `bili/video` 项）均通过 `ctx.remember` 登记为 `platform: 'bili', kind: 'video'` 资源；所有消费 `video: ref` 的工具均强校验 `platform === 'bili' && kind === 'video'`，拒绝跨平台或非视频资源。
- **预绑定兼容与冲突守卫**：若入站 `source.content` 已携带同一 `bvid` 的 `bili/video` 资源（标题可能不同），再次搜索到时沿用该预绑定资源不误报 `resource_conflict`；若同 ID 被非视频资源占用，仍严格抛出 `resource_conflict`。
- **保存权限与安全卫生**：`bili.browse_favorite` 标记为 `effect: 'save'`，在当前冻结的 `createBiliAdapter` 只读闸门下可正常注册但不可见、不可打开；所有外部标题/评论/弹幕剥离 HTML 标签与控制字符，附带 `sourceWarning` 提示注入边界，并清除任何 `/tmp/` 本地路径。

## 复用现有视频核心

- `tools/bili/commands/frame-plan.mjs`：`framePlan(duration, 'overview' | 'detail' | 'frame', at)`，统一 10 分钟一页（最多 6 页 / 3600 秒）与 `detail`/`frame` 精确时间点计算及 `duration_limit` / `invalid_timestamp` 校验。
- `bridge/src/bili-video.mjs`：`extractDirectBvid`、`isB23ShortUrl`、`isValidBiliInput`、`resolveBiliInput`（配合注入的 `fetchImpl`）、`compactVideo`（全量字幕状态与 60 秒分段切片）。
- `bridge/adapters/dsh-bridge-context/video-review.mjs`：`createVideoReview`（同回合九宫格去重识图与 `/tmp/` 路径剥离）、`videoOutput`、`videoGuidance`。
- 弹幕处理沿用 `tools/bili/commands/debrief.mjs` 的 XML 解析、刷屏波剔除（占比 >30% 且 >=20 条）与 30 秒分桶热区算法，纯离线可测。

## 外部注入服务契约（`services.browse`）

插件不直连网络、不读真实凭据、不派生子进程；缺失或部分实现的服务按 fail-closed 返回 `service_unavailable`：

- `feed({ signal })`（供空参数 `bili.browse_feed` 调用，支持数组、`{ items }`、`{ videos }`、`{ list }` 及空值 `[]`/`{}`/`null`/`undefined`）
- `search({ query, page, signal })`
- `recommend({ page, limit, signal })`
- `resolve({ input, signal })` 或 `fetch(url, init)`（仅用于 `b23.tv` 短链；直接 BV / `bilibili.com/video/BV...` 离线可解析）
- `watch({ resource, bvid, signal })`（可选配合 `visionTools` 或 `review` 对九宫格进行识图）
- `inspect({ resource, bvid, mode, at, signal })`（未提供时 `mode: 'subtitles'` 可复用本回合已缓存的 `watch` 字幕）
- `comments({ resource, bvid, sort, page, signal })`
- `danmaku({ resource, bvid, mode, at, signal })`（支持对象数组或 B 站弹幕 XML）
- `listFavorites({ folder, page, signal })`
- `favorite({ resource, bvid, folder, actionId, signal })`

## 离线测试命令与结果

```text
node --test modules/bili-adapter/browse/test/browse.test.mjs modules/platform-core/test/protocol.test.mjs bridge/test/bili-video.test.mjs bridge/test/audit-round6.test.mjs
```

结果：**31 / 31 通过，0 失败，0 跳过**（其中新增 `browse.test.mjs` 11 / 11，冻结基线 `protocol.test.mjs` 6 / 6、`bili-video.test.mjs` 10 / 10、`audit-round6.test.mjs` 4 / 4）；`git diff 1098892 --check` 通过。

覆盖点：
1. `createBiliAdapter` 命名空间约束（拒绝注册到 `dm`/`social`）、场景隔离（`dm`/`social`/`browse`/`watch`）、只读闸门拦截 `bili.browse_favorite`。
2. `bili.browse_feed` 空参数入口与 `service.feed` 调用：验证 `[]`/`{}`/`{ items: [] }`/`null`/`undefined` 空结果返回且不产生无效引用；验证返回 BV 与普通模拟 `id` 时自动登记引用并可供后续 `watch`/`comments` 使用、跨回合隔离、非法外链/跨平台项过滤，以及保留带分页的 `bili.browse_recommend` 并行可用。
3. 完整按需打开链路：`search` → `watch`（同回合缓存）→ `comments`（`hot`/`latest`）→ `danmaku`（刷屏剔除 + 热区 + 60 秒分段）→ `inspect`（`detail`/`frame`/`subtitles` + 越界时间戳报错）。
4. `recommend`、`favorites` 读取、XML 弹幕解析与 HTML 实体解码、超 3600 秒 `duration_limit`。
5. `createVideoReview` 复用：同回合只派发 1 批识图、部分失败标为 `partial`、输出不含 `/tmp/` 路径。
6. `resolve` 离线处理 BV / 完整 URL / 注入 `fetchImpl` 的 `b23.tv` 重定向，拒绝非法域名与恶意跳转，无注入服务时不发外网请求。
7. `bili.browse_favorite`（`effect: 'save'`）在显式授权宿主下可保存并返回回执、重复保存标 `alreadySaved`、回合中撤销策略立即驱逐工具并拒绝调用。
8. `processing` 状态不缓存、`inspect(subtitles)` 复用 `watch` 缓存、非法 `mode`/`sort`/`query`/`page`、非 B 站或非视频资源拒绝、跨回合引用隔离、预绑定资源兼容与冲突校验、以及 `dispose()` 触发 `AbortSignal` 取消在途调用。

## 第一轮联调返工说明（对应验收报告 #4）

- 保留带分页参数的 `bili.browse_recommend({ page, limit })`。
- 在 `browse` 场景新增空参数只读工具 `bili.browse_feed({})`，调用注入的 `service.feed({ signal })`，并同步补齐 `createBrowseCoreService` 与 `createMockBrowseService` 的 `feed` 接口。
- 兼容普通模拟服务返回的合法标量视频 `id` 及各类空返回（`[]`/`{}`/`{ items: [] }`/`null`/`undefined`），确保后续 `watch`/`comments` 等工具可直接消费本回合登记的资源引用，且非法外链/非 `bili` 项被安全忽略。

## 未覆盖项与合入前注意事项

1. **真实 B 站接口与线上视频 worker 未实测**：本轮严格离线执行，未访问真实 Cookie/凭据、B 站 API 或 `systemd-run`/`local-watch.mjs` 抽帧进程；合入后需由外部服务层将真实 B 站只读抓取与 `bili-video.mjs` worker 注入 `services.browse`。
2. **`bili.browse_favorite` 收藏写入受共享入口冻结闸门保护**：当前 `modules/bili-adapter/index.mjs` 对所有 `effect !== 'read'` 返回 `false`，因此收藏写入工具在线上接入前需等 Codex 审核策略与回执契约后再在共享入口放行。
3. **跨组接口对接说明**：`createRegistry` / `createHost` 若在 `feature/r6-core` 或 `feature/r6-registry` 中扩展可选参数或协议字段，本插件严格遵守当前 v1 `protocol.mjs` 的必填标量参数与 `resource` 字段集合，无需改动即可兼容；若未来 `protocol.mjs` 新增可选参数或资源元数据字段，可进一步精简 `page`/`at` 传参。
4. **`bridge/test/r6-boundaries.test.mjs` 未在本工作区复跑**：该测试依赖 `bridge/node_modules/ws`，当前隔离 worktree 未安装依赖（按约定不动 `bridge/` 与依赖清单）。
