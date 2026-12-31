# 第六轮交接：P1 场景工具与宿主（`feature/r6-registry`）

- 基线：`1098892`（`Prepare R6 isolated Gemini tasks and shared offline interface drafts`）
- 分支：`feature/r6-registry`（工作区 `code/whale-r6-registry`）
- 约束遵守：仅本地离线开发与测试；按第一轮联合验收报告（`reports/第六轮九分支联合验收-20261231.md`）最新分工，本分支额外独占接手 `modules/bili-adapter/index.mjs` 修复 #119/#123，其余冻结文件（`modules/platform-core/protocol.mjs`、`modules/platform-core/test/protocol.test.mjs`）、QQ、旧 OneBot、正式配置与其他工作区均未触碰；零网络、零付费、零私密读取。

## 1. 变更范围（含第一轮验收授权接手的独占入口）

- 修改：
  - `modules/platform-core/index.mjs`
  - `bridge/adapters/platform-v1/host.mjs`
  - `modules/bili-adapter/index.mjs`（第一轮联合验收报告指定由 `registry` 独占修复 #119、#123）
- 新增：
  - `modules/platform-core/test/registry.test.mjs`
  - `bridge/adapters/platform-v1/README.md`
  - `collab/round6/results/registry.md`

## 2. 核心实现摘要

### 2.1 动态注册、插件挂载与生命周期（`modules/platform-core/index.mjs`）
- **兼容既有封口语义并支持动态模式**：`createRegistry()` 默认 `sealOnUse: true`（首次 `begin()` 后封口，完全兼容冻结测试）；传入 `{ dynamic: true }` 时支持运行期 `register()` / `unregister()` / `mount()` 及显式 `seal()`，动态注销会即时从活跃回合回收对应已打开工具。
- **原子插件挂载 `mount(install, { prefix, scenes, effects, service })`**：支持三组插件约定的 `install({ register, service })` 形态，先暂存校验再提交，任一条目越界或冲突时整批回滚且不递增版本号、不发错误事件。
- **只读元信息查询**：`has()`、`get()`、`specs(sceneFilter?)`、`scenes()`、`sealed`、`version`、`size`（绝不暴露 handler）。

### 2.2 场景切换与资源隔离
- **回合内场景切换 `turn.switchScene(nextScene, { keepSourceResources = false })`**：
  - 先校验目标场景名（无效场景原子失败，不破坏当前状态）。
  - 为每个场景纪元维护独立 `AbortController`；切场景立即中止旧纪元信号，旧在途异步 handler 结案或调用 `remember()` 均以 `{ code: 'scene_changed' }` 拒绝，杜绝跨场景 TOCTOU 与资源串台。
  - 立即回收全部已打开工具并默认清空资源表（可选 `keepSourceResources: true` 仅重注原始事件资源，仍清除旧场景 handler 产生的临时引用）。

### 2.3 按需加载、回收机制与 Token 降本
- **两段式渐进暴露 + 零工具短路**：未 `open` 前仅暴露按场景过滤后的工具名目录；若场景内 0 个获准工具，`toolSchemas()` 与 `mountTurn()` 均不注册 `whale_open`（0 字节消耗）。
- **分组紧凑目录与极简 JSON Schema**：导出 `formatDirectory(names, { grouped: true })`（同前缀合并为 `bili.{a,b,c}`）、`toJsonSchema(def)`（按键排序、仅输出最小合法 JSON Schema、无多余字段）与 `estimateSchemaMetrics()`（离线字节/Token 节省量化）。
- **有界窗口与自动回收**：
  - `open(names)` 原子校验、批内去重、受 `maxOpenBatch`（默认 3）与 `maxOpened`（默认 6，超限时 LRU 淘汰最久未用工具）约束；若仅配置 `maxOpened < 3`，自动向下夹紧默认批上限。
  - 支持 `reclaim(names?)` 手动回收、`advanceStep()` + `idleTtlSteps` 步长闲置回收、可选 `reclaimAfterExecute` 单次执行后自动回收。
  - **KV 缓存稳定**：活跃工具列表按打开顺序追加（执行仅更新内部活跃序号，不重排已挂载列表），同场景目录不变时不重注册 `whale_open`。

### 2.4 权限控制与执行期复核
- **双层 Fail-Closed 策略**：支持注册表级 `policy` + 回合级 `authorize` 逻辑与；异步 Promise（附 `.catch` 防未捕获异常）、抛错、非严格布尔 `true` 均按拒绝处理。
- **场景/效果/资源三层护栏**：始终先校验 `def.scenes.includes(scene)` 与可选 `allowedEffects`；`execute` 阶段向策略传入已解析且冻结的 `refs`，支持按资源来源平台/ID 做细粒度鉴权。
- **撤销/拒绝即回收与显式重新打开规则（#100 约定）**：
  - 格式校验失败（进入策略判定前的 `invalid_*` / `missing_param` / `unknown_resource`）不关闭已打开工具。
  - 执行期策略拒绝（含单次参数/资源条件拒绝与执行期撤权）返回 `{ code: 'forbidden' }` 并**立即回收该工具**；列表期撤权在 `list()` / `snapshot()` / `sync()` 时立即回收。
  - 回收后直接再次执行会收到 `{ code: 'not_open' }`；无论更换合法参数还是策略恢复放行，都必须先显式重新 `open([name])` / `whale_open([name])` 通过 `phase: 'open'` 复核。
- **首次 `begin()` 失败不封口（#121 修复）**：将 `if (sealOnUse) sealed = true` 移至 `seedSourceResources()` 成功完成之后；首回合因 `resource_conflict`、`resource_limit` 或参数校验失败时注册表保持未封口，允许继续注册。
- **脱敏观测钩子**：可选 `onEvent` 仅发出标量生命周期元数据（无正文、无参数值、无密钥），回调异常隔离不影响主流程。

### 2.6 `modules/bili-adapter/index.mjs` 独占加固（#119、#123 修复）
- **异步策略拒绝防崩溃（#119）**：对 `policy(ctx)` 返回的 Promise/thenable 使用 `Promise.resolve(granted).catch(() => {})` 吞掉异步拒绝并严格返回 `false`，同步抛错同样捕获并返回 `false`，彻底消除 `UnhandledPromiseRejection`。
- **消除缺参/非法描述裸 `TypeError`（#123）**：
  - 入口 `createBiliAdapter(options)`、`plugins`、`services` 与 `start(input, startOptions)` 全部前置对象类型校验，缺失或非对象参数稳定抛出带 `.code` 的错误（`invalid_options` / `bad_plugin` / `wrong_platform_or_scene` / `invalid_id`）。
  - 插件 `register(def, fn)` 先通过 `capability(def)` 校验描述结构，再做 `plugin_boundary` 边界检查，非法描述（`null`、缺字段、非数组 `scenes` 等）统一返回稳定错误码而非原生 `TypeError`。

### 2.5 独立宿主适配入口（`bridge/adapters/platform-v1/host.mjs`）
- 完整保留 `createHost(registry)` 既有接口（`start`、`snapshot`、`whale_open`、`call`、`close`、`dispose`），新增 `switchScene`、`reclaim`、`step`、`toolSchemas`、`metrics`、`get`、`activeTurns`。
- 新增 `mountTurn(hostTurn, toolSink, options?)` 与 `createHostAdapter(registry, options?)`：仅依赖最小鸭子类型 `{ register(toolDef) -> unregister }`，零 DSH 内部依赖，自动完成 `whale_open`（及可选 `whale_close`）与业务工具的动态注册/卸载、LRU 淘汰同步、权限撤销卸载与异常容错清理。

## 3. 离线测试与实测结果

执行命令：
```powershell
node --test modules/platform-core/test/*.test.mjs
```

实测结果：**17 / 17 通过，0 失败，耗时 ~207 ms**
- 既有冻结测试 `modules/platform-core/test/protocol.test.mjs`：**6 / 6 通过**
- 新增专项测试 `modules/platform-core/test/registry.test.mjs`：**11 / 11 通过**，覆盖：
  1. 动态注册、插件边界原子回滚、动态注销实时回收与显式 `seal()`
  2. 场景切换回收工具、过期资源、中止旧纪元在途任务及 `keepSourceResources`
  3. 有界 `maxOpened` LRU 淘汰、KV 缓存顺序保持、`idleTtlSteps` 步长回收与手动回收
  4. 双层 Fail-Closed 策略、`allowedEffects`、执行期 `refs` 资源级鉴权与撤销即回收
  5. 12 工具 B 站场景实测 Token 节省（开场 0 打开时相对全量工具降幅 >80%，相对当前场景降幅 >50%，零授权场景暴露 0 字节）、`whale_open` 描述 KV 缓存稳定
  6. 独立宿主适配器 `createHostAdapter` / `mountTurn` 无 DSH 离线完整生命周期（含 `whale_close`、`turnId` 防泄漏、场景切换卸载、全打开自动隐藏 `whale_open`）
  7. 与 `createBiliAdapter`（`browse` / `dm` / `social` 三组插件）联调
  8. `reclaimAfterExecute`、步长 TTL 宿主同步、`safeToolErrors`、`turnId` 复用与容错清理
  9. **#121 回归**：首回合 `resource_conflict` / `resource_limit` 失败不封死注册表，可继续 `register`，成功后封口
  10. **#100 回归**：分离验证格式错（不回收）、参数策略拒绝（回收+`not_open`+显式重开后放行）、执行期撤权（回收+恢复后仍需重开）、列表期撤权（回收+恢复后仍需重开）
  11. **#119 / #123 回归**：监听 `process.on('unhandledRejection')` 验证异步拒绝策略零未捕获拒绝、零业务调用；验证非法插件描述与缺参/空参均抛稳定 `.code` 错误且非原生 `TypeError`

## 4. 跨分支集成与兼容说明（供 Codex 审核）

- **与 `feature/r6-core`（`protocol.mjs`）兼容性**：`toJsonSchema(def)` 不重复调用 `capability(def)`，而是直接读取 `def.params` 并对未来新增标量类型做安全回退，避免 `r6-core` 扩展 `capability` 返回字段时发生字段冲突。
- **与 `feature/r6-browse` / `dm` / `social` 及 `bili-adapter` 兼容性**：完全保留 `createRegistry` / `createHost` 原有签名与 `host.dispose` 无 `this` 绑定语义；B 站接入层可直接用 `mountTurn(bili.start(...), toolSink)` 挂载到任意宿主。
- **与 DSH 真实插件接线**：本分支未修改 `bridge/adapters/dsh-bridge-context/`（不在任务卡允许路径内），薄胶水示例已记录在 `bridge/adapters/platform-v1/README.md`，可由 Codex 在合并后按需接入。

## 5. 未覆盖项

- 未在真实 DSH 进程内进行在线联调（按 R6 规则仅离线开发与测试，不改 `dsh-bridge-context` 及正式配置）。
- 未接入真实 B 站三组插件实现（本分支仅使用离线模拟插件与冻结 `bili-adapter/index.mjs` 验证契约，真实联调由 `feature/r6-qa` 与 Codex 合并后复跑）。
- Token 统计采用确定性 UTF-8 字节 `/ 4` 估算，未调用真实付费模型 Tokenizer。

## 6. 回滚方法

- `git revert <commit>` 即可完整回滚本分支提交，不影响任何配置、依赖或既有模块。
